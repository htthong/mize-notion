use std::collections::{BTreeMap, HashSet};

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use futures_util::StreamExt;
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::watch;
use uuid::Uuid;

use mize_domain::text::extract_image_refs;
use mize_domain::{AiWorkspacePort, DomainError, TaskFilter};

use crate::prompt::{
    build_context_block_full, build_opencode_headers, build_static_system_prompt,
    build_tree_snapshot, truncate_body, ActiveReminderContext, ClientTimeContext,
    ResolvedTimeContext, BODY_CONTEXT_LIMIT, TREE_SNAPSHOT_LIMIT,
};
use crate::tools::{execute_tool_with_options, tool_definitions, ToolInjectedImage};
use crate::vision::{optimize_image_data_url, prepare_vision_image, VISION_MAX_DIM};

pub const MAX_STEPS: usize = 24;
pub const MAX_RAW_ROUNDS: usize = 48;
pub const MAX_SAME_GROUP_MERGE: usize = 6;
pub const MAX_STEP_INJECTED_IMAGES: usize = 8;
pub const MAX_AUTO_COMPACTS: usize = 2;
pub const MAX_RECENT_TOOL_IMAGE_TURNS: usize = 2;
pub const MAX_AUTO_PAGE_IMAGES: usize = 4;
pub const DEFAULT_MODEL: &str = "gpt-4o-mini";
const MAX_STALL_STREAK: usize = 3;

pub fn tool_action_group(tool_name: &str) -> &'static str {
    match tool_name {
        "renderDocumentPage" => "render_document",
        "searchDocument" | "readDocumentPages" => "read_document",
        "saveDocumentImageToPage" => "save_document_image",
        "listPageImages" | "readPageImage" => "inspect_page_image",
        "getPage" | "searchPages" | "searchContent" | "listTemplates" => "read_notes",
        "updateContent"
        | "createSubPage"
        | "createPageFromTemplate"
        | "savePageAsTemplate"
        | "renamePage"
        | "movePage"
        | "moveToTrash"
        | "restorePage" => "edit_notes",
        "listTasks" => "read_tasks",
        "createTask" | "updateTask" | "completeTask" | "rescheduleTasks" | "deleteTask"
        | "proposeTaskPlan" => "edit_tasks",
        _ => "other",
    }
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct StepBudget {
    pub logical_steps: usize,
    pub raw_rounds: usize,
    pub last_group: Option<&'static str>,
    pub same_group_streak: usize,
}

impl StepBudget {
    pub fn record_tool_round(&mut self, tool_names: &[&str]) -> usize {
        self.raw_rounds += 1;
        let uniform_group = tool_names.first().and_then(|first| {
            let g = tool_action_group(first);
            if tool_names.iter().all(|t| tool_action_group(t) == g) {
                Some(g)
            } else {
                None
            }
        });

        match (uniform_group, self.last_group) {
            (Some(g), Some(prev))
                if g == prev && self.same_group_streak < MAX_SAME_GROUP_MERGE =>
            {
                self.same_group_streak += 1;
            }
            _ => {
                self.logical_steps += 1;
                self.last_group = uniform_group;
                self.same_group_streak = 0;
            }
        }
        self.logical_steps
    }

    pub fn should_warn_near_limit(&self) -> bool {
        self.logical_steps + 2 >= MAX_STEPS || self.raw_rounds + 2 >= MAX_RAW_ROUNDS
    }

    pub fn is_exhausted(&self) -> bool {
        self.logical_steps >= MAX_STEPS || self.raw_rounds >= MAX_RAW_ROUNDS
    }
}

#[derive(Debug, Default, Clone)]
pub struct ProgressLedger {
    pub rendered_pages: BTreeMap<String, Vec<u64>>,
    pub saved_images: Vec<String>,
    pub mutations: Vec<String>,
    pub last_note: Option<String>,
}

impl ProgressLedger {
    pub fn record_round(&mut self, step_text: &str, calls: &[(&str, &Value, &Value)]) {
        let trimmed_note = step_text.trim();
        if !trimmed_note.is_empty() {
            let truncated: String = trimmed_note.chars().take(240).collect();
            self.last_note = Some(if trimmed_note.chars().count() > 240 {
                format!("{truncated}…")
            } else {
                truncated
            });
        }

        for &(name, args, result) in calls {
            let obj = result.as_object();
            if let Some(o) = obj {
                if o.get("error").and_then(Value::as_str).is_some()
                    || o.get("needsConfirm").and_then(Value::as_bool) == Some(true)
                {
                    continue;
                }
            }
            match name {
                "renderDocumentPage" => {
                    let file = obj
                        .and_then(|o| o.get("fileName"))
                        .and_then(Value::as_str)
                        .unwrap_or("tài liệu")
                        .to_string();
                    if let Some(page) = obj
                        .and_then(|o| o.get("page"))
                        .and_then(Value::as_u64)
                        .or_else(|| args.get("page").and_then(Value::as_u64))
                    {
                        let list = self.rendered_pages.entry(file).or_default();
                        if !list.contains(&page) {
                            list.push(page);
                            list.sort_unstable();
                        }
                    }
                }
                "saveDocumentImageToPage" => {
                    if let Some(o) = obj {
                        let page = o.get("sourcePage").and_then(Value::as_u64).unwrap_or(0);
                        let rel = o
                            .get("relPath")
                            .and_then(Value::as_str)
                            .or_else(|| o.get("fileName").and_then(Value::as_str))
                            .unwrap_or("");
                        if o_is_proposal(Some(o)) {
                            let page_id = o.get("pageId").and_then(Value::as_str).unwrap_or("");
                            self.mutations
                                .push(format!("propose(contentDiff): trang {page_id}"));
                        }
                        if !rel.is_empty() {
                            let appended = o.get("appended").and_then(Value::as_bool) == Some(true);
                            let state = if o_is_proposal(Some(o)) {
                                "chờ user duyệt chèn"
                            } else if appended {
                                "đã chèn vào note"
                            } else {
                                "chưa chèn vào main.md"
                            };
                            self.saved_images
                                .push(format!("trang {page} -> {rel} ({state})"));
                        }
                    }
                }
                "updateContent" => {
                    if o_is_proposal(obj) {
                        let page_id = obj
                            .and_then(|o| o.get("pageId"))
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        self.mutations
                            .push(format!("propose(contentDiff): trang {page_id}"));
                    } else if let Some(id) = obj
                        .and_then(|o| o.get("meta"))
                        .and_then(|m| m.get("id"))
                        .and_then(Value::as_str)
                    {
                        self.mutations.push(format!("updateContent: trang {id}"));
                    }
                }
                "createSubPage"
                | "createPageFromTemplate"
                | "savePageAsTemplate"
                | "renamePage"
                | "movePage"
                | "moveToTrash"
                | "restorePage" => {
                    let title_or_id = obj
                        .and_then(|o| o.get("title").or_else(|| o.get("id")))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    self.mutations.push(format!("{name}: {title_or_id}"));
                }
                "createTask" | "updateTask" | "completeTask" => {
                    let task_obj = obj.and_then(|o| o.get("task")).and_then(Value::as_object);
                    let title = task_obj
                        .and_then(|t| t.get("title"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let id = task_obj
                        .and_then(|t| t.get("id"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    self.mutations.push(format!("{name}: {title} ({id})"));
                }
                "rescheduleTasks" => {
                    let count = obj.and_then(|o| o.get("count")).and_then(Value::as_u64).unwrap_or(0);
                    let target = obj
                        .and_then(|o| o.get("targetDate"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    self.mutations
                        .push(format!("rescheduleTasks: {count} việc -> {target}"));
                }
                "deleteTask" => {
                    let id = obj.and_then(|o| o.get("id")).and_then(Value::as_str).unwrap_or("");
                    self.mutations.push(format!("deleteTask: {id}"));
                }
                "proposeTaskPlan" => {
                    let summary = obj
                        .and_then(|o| o.get("summary"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let count = obj
                        .and_then(|o| o.get("items"))
                        .and_then(Value::as_array)
                        .map_or(0, Vec::len);
                    self.mutations
                        .push(format!("proposeTaskPlan ({count} mục): {summary}"));
                }
                _ => {}
            }
        }
    }

    pub fn saved_image_count(&self) -> usize {
        self.saved_images.len()
    }

    pub fn render_summary(&self, compact_attempt: usize, max_compacts: usize) -> String {
        let mut lines = vec![format!(
            "[TÓM TẮT TIẾN ĐỘ TRƯỚC KHI NÉN NGỮ CẢNH ({compact_attempt}/{max_compacts})]"
        )];
        if !self.rendered_pages.is_empty() {
            lines.push("- Trang tài liệu đã xem:".to_string());
            for (file, pages) in &self.rendered_pages {
                let page_strs: Vec<String> = pages.iter().map(u64::to_string).collect();
                lines.push(format!("  • {file}: trang {}", page_strs.join(", ")));
            }
        }
        if !self.saved_images.is_empty() {
            lines.push(format!(
                "- Ảnh đã cắt & lưu vào assets/ ({} ảnh):",
                self.saved_images.len()
            ));
            let skip = self.saved_images.len().saturating_sub(30);
            if skip > 0 {
                lines.push(format!("  • …({skip} ảnh đầu đã tóm tắt)"));
            }
            for item in self.saved_images.iter().skip(skip) {
                lines.push(format!("  • {item}"));
            }
        }
        if !self.mutations.is_empty() {
            lines.push("- Thay đổi trang đã thực hiện:".to_string());
            let skip = self.mutations.len().saturating_sub(15);
            for m in self.mutations.iter().skip(skip) {
                lines.push(format!("  • {m}"));
            }
        }
        if let Some(note) = &self.last_note {
            lines.push(format!("- Ghi chú gần nhất của bạn: {note}"));
        }
        lines.join("\n")
    }
}

#[derive(Debug, Default, Clone)]
pub struct StallDetector {
    pub last_signature: Option<String>,
    pub repeat_streak: usize,
    pub error_round_streak: usize,
}

impl StallDetector {
    pub fn record_round(&mut self, calls: &[(&str, &Value, &Value)]) -> bool {
        if calls.is_empty() {
            self.last_signature = None;
            self.repeat_streak = 0;
            self.error_round_streak = 0;
            return false;
        }
        let sig = calls
            .iter()
            .map(|(name, args, _)| {
                format!(
                    "{name}:{}",
                    serde_json::to_string(args).unwrap_or_else(|_| "{}".to_string())
                )
            })
            .collect::<Vec<_>>()
            .join("|");

        if self.last_signature.as_deref() == Some(&sig) {
            self.repeat_streak += 1;
        } else {
            self.last_signature = Some(sig);
            self.repeat_streak = 1;
        }

        let all_errored = calls.iter().all(|(_, _, res)| {
            res.as_object()
                .and_then(|o| o.get("error"))
                .and_then(Value::as_str)
                .is_some()
        });
        if all_errored {
            self.error_round_streak += 1;
        } else {
            self.error_round_streak = 0;
        }

        self.repeat_streak >= MAX_STALL_STREAK || self.error_round_streak >= MAX_STALL_STREAK
    }
}

pub fn prune_old_tool_images(conversation: &mut [Value], keep_recent: usize) {
    let mut tool_img_indices: Vec<usize> = Vec::new();
    for (idx, msg) in conversation.iter().enumerate() {
        if msg.get("role").and_then(Value::as_str) != Some("user") {
            continue;
        }
        let Some(parts) = msg.get("content").and_then(Value::as_array) else {
            continue;
        };
        let is_tool_img = parts.first().and_then(|p| p.get("type")).and_then(Value::as_str)
            == Some("text")
            && parts
                .first()
                .and_then(|p| p.get("text"))
                .and_then(Value::as_str)
                .is_some_and(|t| t.starts_with("[Ảnh vừa đọc từ tool:"))
            && parts
                .iter()
                .any(|p| p.get("type").and_then(Value::as_str) == Some("image_url"));
        if is_tool_img {
            tool_img_indices.push(idx);
        }
    }

    if tool_img_indices.len() <= keep_recent {
        return;
    }
    let prune_count = tool_img_indices.len() - keep_recent;
    for &idx in &tool_img_indices[..prune_count] {
        let header = conversation[idx]
            .get("content")
            .and_then(Value::as_array)
            .and_then(|a| a.first())
            .and_then(|p| p.get("text"))
            .and_then(Value::as_str)
            .unwrap_or("[Ảnh vừa đọc từ tool]")
            .to_string();
        if let Some(obj) = conversation[idx].as_object_mut() {
            obj.insert(
                "content".to_string(),
                Value::String(format!(
                    "{header}\n(Ảnh cũ đã tự động rút gọn để tiết kiệm ngữ cảnh; gọi lại tool nếu cần xem lại.)"
                )),
            );
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum AiStreamEvent {
    TextDelta {
        delta: String,
    },
    ToolCall {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        #[serde(rename = "toolName")]
        tool_name: String,
        args: Value,
    },
    ToolResult {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        #[serde(rename = "toolName")]
        tool_name: String,
        result: Value,
    },
    StepFinish {
        step: usize,
    },
    Done {
        #[serde(rename = "messageId")]
        message_id: String,
    },
    Error {
        message: String,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingAttachment {
    pub name: Option<String>,
    pub content_type: Option<String>,
    pub url: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingPart {
    #[serde(rename = "type")]
    pub kind: String,
    pub text: Option<String>,
    #[serde(default)]
    pub tool_name: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingChatMessage {
    pub role: String,
    pub content: Option<String>,
    pub parts: Option<Vec<IncomingPart>>,
    #[serde(rename = "experimental_attachments")]
    pub experimental_attachments: Option<Vec<IncomingAttachment>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatRequest {
    pub page_id: Option<String>,
    #[serde(default = "default_true")]
    pub include_tree: bool,
    #[serde(default = "default_true")]
    pub include_page_images: bool,
    pub session_id: Option<String>,
    #[serde(default)]
    pub client_time: Option<ClientTimeContext>,
    #[serde(default)]
    pub active_reminders: Vec<ActiveReminderContext>,
    #[serde(default)]
    pub review_edits_before_apply: bool,
    pub messages: Vec<IncomingChatMessage>,
}

fn o_is_proposal(obj: Option<&serde_json::Map<String, Value>>) -> bool {
    obj.and_then(|o| o.get("proposal"))
        .and_then(Value::as_bool)
        == Some(true)
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone)]
pub struct AiRuntimeConfig {
    pub api_key: String,
    pub base_url: String,
    pub model: String,
}

fn extract_text_from_message(msg: &IncomingChatMessage) -> String {
    if let Some(c) = msg.content.as_deref() {
        if !c.is_empty() {
            return c.to_string();
        }
    }
    if let Some(parts) = &msg.parts {
        let mut out = String::new();
        for p in parts {
            if p.kind == "text" {
                if let Some(t) = p.text.as_deref() {
                    out.push_str(t);
                }
            }
        }
        return out;
    }
    String::new()
}

fn decode_text_data_url(url: &str) -> Option<String> {
    if !url.starts_with("data:") {
        return None;
    }
    let (header, body) = url.split_once(',')?;
    if header.contains(";base64") {
        let bytes = BASE64.decode(body).ok()?;
        Some(String::from_utf8_lossy(&bytes).into_owned())
    } else {
        Some(body.to_string())
    }
}

pub fn build_openai_messages(
    system_prompt: &str,
    context_block: &str,
    incoming: &[IncomingChatMessage],
    preloaded_images: &[(String, String)],
) -> Vec<Value> {
    let mut out = Vec::with_capacity(incoming.len() + 1);
    out.push(json!({
        "role": "system",
        "content": system_prompt,
    }));

    let last_user_idx = incoming.iter().rposition(|m| m.role == "user");
    let prefix = format!("[NGỮ CẢNH HIỆN TẠI]\n{context_block}\n[/NGỮ CẢNH HIỆN TẠI]\n\n");

    for (idx, msg) in incoming.iter().enumerate() {
        let role = match msg.role.as_str() {
            "user" | "assistant" => msg.role.as_str(),
            _ => continue,
        };

        let mut text = extract_text_from_message(msg);
        if role == "assistant" {
            if let Some(parts) = &msg.parts {
                let summaries: Vec<String> = parts
                    .iter()
                    .filter(|p| p.kind == "tool-summary" || p.summary.is_some())
                    .filter_map(|p| {
                        let s = p.summary.as_deref().map(str::trim).filter(|s| !s.is_empty())?;
                        match p.tool_name.as_deref().map(str::trim).filter(|n| !n.is_empty()) {
                            Some(tn) if !s.starts_with(tn) => Some(format!("{tn}: {s}")),
                            _ => Some(s.to_string()),
                        }
                    })
                    .take(25)
                    .collect();
                if !summaries.is_empty() {
                    if !text.is_empty() {
                        text.push_str("\n\n");
                    }
                    text.push_str("[Thao tác đã thực hiện ở lượt trước:\n");
                    for s in &summaries {
                        text.push_str("- ");
                        text.push_str(s);
                        text.push('\n');
                    }
                    text.push(']');
                }
            }
        }
        if Some(idx) == last_user_idx {
            text = format!("{prefix}{text}");
        }

        let mut image_urls = Vec::new();
        if let Some(atts) = &msg.experimental_attachments {
            for att in atts {
                let ct = att.content_type.as_deref().unwrap_or("");
                if ct.starts_with("image/") && att.url.starts_with("data:image/") {
                    image_urls.push(optimize_image_data_url(&att.url));
                } else if ct.starts_with("text/") && att.url.starts_with("data:") {
                    if let Some(decoded) = decode_text_data_url(&att.url) {
                        if !text.is_empty() {
                            text.push_str("\n\n");
                        }
                        text.push_str(&decoded);
                    }
                }
            }
        }

        if Some(idx) == last_user_idx && !preloaded_images.is_empty() {
            if !text.is_empty() {
                text.push_str("\n\n");
            }
            text.push_str("[ẢNH TRONG TRANG HIỆN TẠI ĐƯỢC ĐÍNH KÈM TRỰC QUAN]\n");
            for (label, data_url) in preloaded_images {
                text.push_str(&format!("- {label}\n"));
                image_urls.push(data_url.clone());
            }
            text.push_str("[/ẢNH TRONG TRANG HIỆN TẠI]");
        }

        let can_merge_user = role == "user"
            && out
                .last()
                .and_then(|m| m.get("role"))
                .and_then(Value::as_str)
                == Some("user");

        if can_merge_user {
            if let Some(prev_obj) = out.last_mut().and_then(Value::as_object_mut) {
                let mut merged_parts: Vec<Value> = match prev_obj.get("content") {
                    Some(Value::String(s)) if !s.is_empty() => {
                        vec![json!({ "type": "text", "text": s })]
                    }
                    Some(Value::Array(arr)) => arr.clone(),
                    _ => Vec::new(),
                };
                if !text.is_empty() {
                    merged_parts.push(json!({ "type": "text", "text": text }));
                }
                for url in image_urls {
                    merged_parts.push(json!({
                        "type": "image_url",
                        "image_url": { "url": url }
                    }));
                }
                let all_text_only = merged_parts
                    .iter()
                    .all(|p| p.get("type").and_then(Value::as_str) == Some("text"));
                if all_text_only {
                    let combined = merged_parts
                        .iter()
                        .filter_map(|p| p.get("text").and_then(Value::as_str))
                        .collect::<Vec<_>>()
                        .join("\n\n");
                    prev_obj.insert("content".to_string(), Value::String(combined));
                } else {
                    prev_obj.insert("content".to_string(), Value::Array(merged_parts));
                }
                continue;
            }
        }

        if role == "user" && !image_urls.is_empty() {
            let mut content_parts = Vec::new();
            if !text.is_empty() {
                content_parts.push(json!({ "type": "text", "text": text }));
            }
            for url in image_urls {
                content_parts.push(json!({
                    "type": "image_url",
                    "image_url": { "url": url }
                }));
            }
            out.push(json!({
                "role": "user",
                "content": content_parts,
            }));
        } else {
            out.push(json!({
                "role": role,
                "content": text,
            }));
        }
    }

    out
}

pub fn build_compacted_continuation(
    system_prompt: &str,
    fresh_context_block: &str,
    original_messages: &[IncomingChatMessage],
    ledger: &ProgressLedger,
    attempt: usize,
    max_attempts: usize,
) -> Vec<Value> {
    let mut conv =
        build_openai_messages(system_prompt, fresh_context_block, original_messages, &[]);
    let summary = ledger.render_summary(attempt, max_attempts);

    if conv
        .last()
        .and_then(|m| m.get("role"))
        .and_then(Value::as_str)
        == Some("assistant")
    {
        if let Some(obj) = conv.last_mut().and_then(Value::as_object_mut) {
            let prev = obj
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let merged = if prev.is_empty() {
                summary
            } else {
                format!("{prev}\n\n{summary}")
            };
            obj.insert("content".to_string(), Value::String(merged));
        }
    } else {
        conv.push(json!({
            "role": "assistant",
            "content": summary,
        }));
    }

    let has_content_diff_proposal = ledger
        .mutations
        .iter()
        .any(|m| m.starts_with("propose(contentDiff):"));
    let follow_up_action = if has_content_diff_proposal {
        "đã có đề xuất contentDiff chờ người dùng duyệt — KHÔNG gọi lại updateContent trừ khi còn thiếu nội dung/ảnh khác."
    } else {
        "nếu đã đủ ảnh thì gọi updateContent ngay với baseUpdated mới nhất rồi báo kết quả ngắn gọn, đúng trọng tâm."
    };

    conv.push(json!({
        "role": "user",
        "content": format!(
            "[Hệ thống — Tự động nén ngữ cảnh & tiếp tục ({attempt}/{max_attempts})]: Ngữ cảnh các bước trước đã được rút gọn và trạng thái trang hiện tại đã được làm mới. Hãy tiếp tục hoàn tất phần còn lại của yêu cầu ban đầu; KHÔNG lặp lại các trang đã xem hoặc cắt trùng các ảnh đã lưu ở trên; {follow_up_action}"
        ),
    }));

    conv
}

#[derive(Default)]
struct PendingToolCall {
    provider_id: String,
    stream_id: String,
    name: String,
    arguments: String,
    emitted_call: bool,
    last_progress_bytes: usize,
}

const STREAM_TOOL_PROGRESS_STEP_BYTES: usize = 1536;

fn allocate_unique_stream_id(base: &str, seen_stream_ids: &mut HashSet<String>) -> String {
    let seed = if base.trim().is_empty() {
        format!("call_{}", Uuid::new_v4().simple())
    } else {
        base.to_string()
    };
    if seen_stream_ids.insert(seed.clone()) {
        return seed;
    }
    let mut suffix = 2usize;
    loop {
        let candidate = format!("{seed}#{suffix}");
        if seen_stream_ids.insert(candidate.clone()) {
            return candidate;
        }
        suffix += 1;
    }
}

fn process_sse_data_line(
    data_str: &str,
    step_text: &mut String,
    tool_calls: &mut BTreeMap<usize, PendingToolCall>,
    seen_stream_ids: &mut HashSet<String>,
    emit: &mut dyn FnMut(AiStreamEvent),
) -> Result<bool, DomainError> {
    let trimmed = data_str.trim();
    if trimmed.is_empty() {
        return Ok(false);
    }
    if trimmed == "[DONE]" {
        return Ok(true);
    }

    let chunk: Value = serde_json::from_str(trimmed)
        .map_err(|e| DomainError::Network(format!("SSE JSON error: {e}")))?;

    if let Some(err_obj) = chunk.get("error") {
        let msg = err_obj
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("LLM provider returned an error");
        return Err(DomainError::Network(msg.to_string()));
    }

    let Some(choice) = chunk
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|c| c.first())
    else {
        return Ok(false);
    };

    if let Some(delta) = choice.get("delta") {
        if let Some(content) = delta.get("content").and_then(Value::as_str) {
            if !content.is_empty() {
                step_text.push_str(content);
                emit(AiStreamEvent::TextDelta {
                    delta: content.to_string(),
                });
            }
        }
        if let Some(tcs) = delta.get("tool_calls").and_then(Value::as_array) {
            for tc in tcs {
                let idx = tc.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                let entry = tool_calls.entry(idx).or_default();
                if let Some(id) = tc.get("id").and_then(Value::as_str) {
                    if !id.is_empty() {
                        entry.provider_id = id.to_string();
                    }
                }
                if let Some(func) = tc.get("function") {
                    if let Some(name) = func.get("name").and_then(Value::as_str) {
                        if !name.is_empty() {
                            entry.name.push_str(name);
                        }
                    }
                    if let Some(arg_chunk) = func.get("arguments").and_then(Value::as_str) {
                        entry.arguments.push_str(arg_chunk);
                    }
                }
                if !entry.name.is_empty() && !entry.arguments.is_empty() {
                    if entry.stream_id.is_empty() {
                        entry.stream_id =
                            allocate_unique_stream_id(&entry.provider_id, seen_stream_ids);
                    }
                    let cur_len = entry.arguments.len();
                    if !entry.emitted_call
                        || cur_len
                            >= entry
                                .last_progress_bytes
                                .saturating_add(STREAM_TOOL_PROGRESS_STEP_BYTES)
                    {
                        entry.emitted_call = true;
                        entry.last_progress_bytes = cur_len;
                        emit(AiStreamEvent::ToolCall {
                            tool_call_id: entry.stream_id.clone(),
                            tool_name: entry.name.clone(),
                            args: json!({
                                "_streaming": true,
                                "_streamingBytes": cur_len,
                            }),
                        });
                    }
                }
            }
        }
    }

    Ok(false)
}

struct LoadedChatContext {
    context_block: String,
    preloaded_images: Vec<(String, String)>,
    time_ctx: ResolvedTimeContext,
}

async fn load_chat_context(
    app: &dyn AiWorkspacePort,
    request: &AiChatRequest,
    require_page_exists: bool,
    load_preloaded_images: bool,
) -> Result<LoadedChatContext, DomainError> {
    let detail = match request.page_id.as_deref().filter(|s| !s.is_empty()) {
        Some(pid) => match app.get_page(pid).await? {
            Some(d) => Some(d),
            None if require_page_exists => {
                return Err(DomainError::NotFound(format!("page not found: {pid}")));
            }
            None => None,
        },
        None => None,
    };

    let view = app.list_pages(None).await?;
    let tree = if request.include_tree {
        build_tree_snapshot(&view.pages, TREE_SNAPSHOT_LIMIT)
    } else {
        build_tree_snapshot(&[], TREE_SNAPSHOT_LIMIT)
    };

    let page_image_refs = detail
        .as_ref()
        .map(|d| extract_image_refs(&d.body))
        .unwrap_or_default();

    let mut preloaded_images: Vec<(String, String)> = Vec::new();
    if load_preloaded_images && request.include_page_images {
        if let Some(d) = &detail {
            for img_ref in &page_image_refs {
                if preloaded_images.len() >= MAX_AUTO_PAGE_IMAGES {
                    break;
                }
                if let Ok(Some(asset)) = app.read_page_asset(&d.meta.id, &img_ref.file_name).await {
                    if !asset.mime.starts_with("image/") {
                        continue;
                    }
                    let mime = asset.mime.clone();
                    let bytes = asset.bytes;
                    if let Ok(Ok(prepared)) = tokio::task::spawn_blocking(move || {
                        prepare_vision_image(&bytes, Some(&mime), VISION_MAX_DIM)
                    })
                    .await
                    {
                        preloaded_images.push((
                            format!("./assets/{}", img_ref.file_name),
                            prepared.data_url,
                        ));
                    }
                }
            }
        }
    }

    let unreferenced_assets = match &detail {
        Some(d) => app
            .list_page_assets(&d.meta.id)
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|a| a.mime.starts_with("image/") && !a.referenced)
            .collect(),
        None => Vec::new(),
    };

    let current_body_snap = detail
        .as_ref()
        .map(|d| truncate_body(&d.body, BODY_CONTEXT_LIMIT));
    let current_ctx = match (&detail, &current_body_snap) {
        (Some(d), Some(b)) => Some((&d.meta, b)),
        _ => None,
    };

    let time_ctx = ResolvedTimeContext::from_client_or_local(request.client_time.as_ref());
    let tasks = app.list_tasks(TaskFilter::default()).await.unwrap_or_default();

    let context_block = build_context_block_full(
        &tree,
        current_ctx,
        &page_image_refs,
        &unreferenced_assets,
        view.trash.len(),
        Some(&time_ctx),
        &tasks,
        &request.active_reminders,
    );

    Ok(LoadedChatContext {
        context_block,
        preloaded_images,
        time_ctx,
    })
}

pub async fn run_chat_stream<F>(
    app: &dyn AiWorkspacePort,
    config: &AiRuntimeConfig,
    request: AiChatRequest,
    mut cancel_rx: watch::Receiver<bool>,
    mut emit: F,
) -> Result<(), DomainError>
where
    F: FnMut(AiStreamEvent),
{
    if config.api_key.trim().is_empty() {
        return Err(DomainError::AuthRequired(
            "missing API key — thêm trong Cài đặt (⚙)".to_string(),
        ));
    }
    if request.messages.is_empty() {
        return Err(DomainError::Validation("messages are required".to_string()));
    }

    let initial_ctx = load_chat_context(app, &request, true, true).await?;
    let mut active_time_ctx = initial_ctx.time_ctx;
    let system_prompt = build_static_system_prompt();
    let mut conversation = build_openai_messages(
        system_prompt,
        &initial_ctx.context_block,
        &request.messages,
        &initial_ctx.preloaded_images,
    );

    let trimmed_base = config.base_url.trim();
    let base = if trimmed_base.is_empty() {
        "https://api.openai.com/v1"
    } else {
        trimmed_base.trim_end_matches('/')
    };
    let endpoint = format!("{base}/chat/completions");
    let model = if config.model.trim().is_empty() {
        DEFAULT_MODEL
    } else {
        config.model.trim()
    };

    let opencode_headers = build_opencode_headers(
        if trimmed_base.is_empty() {
            None
        } else {
            Some(trimmed_base)
        },
        request.session_id.as_deref(),
        request.page_id.as_deref(),
    );

    let client = reqwest::Client::new();
    let tools_schema = tool_definitions();
    let mut budget = StepBudget::default();
    let mut ledger = ProgressLedger::default();
    let mut stall = StallDetector::default();
    let mut auto_compacts: usize = 0;
    let mut warned_near_limit = false;
    let mut hit_step_limit = false;
    let mut stalled = false;
    let mut seen_stream_ids: HashSet<String> = HashSet::new();

    loop {
        if *cancel_rx.borrow() {
            return Ok(());
        }
        if budget.is_exhausted() {
            hit_step_limit = true;
            break;
        }

        let payload = json!({
            "model": model,
            "messages": conversation,
            "tools": tools_schema,
            "stream": true,
        });

        let mut req_builder = client
            .post(&endpoint)
            .header(AUTHORIZATION, format!("Bearer {}", config.api_key.trim()))
            .header(CONTENT_TYPE, "application/json")
            .json(&payload);

        if let Some(headers) = &opencode_headers {
            for (k, v) in headers {
                req_builder = req_builder.header(*k, v);
            }
        }

        let response = tokio::select! {
            _ = cancel_rx.changed() => {
                return Ok(());
            }
            res = req_builder.send() => {
                res.map_err(|e| DomainError::Network(format!("Lỗi kết nối AI endpoint: {e}")))?
            }
        };

        if !response.status().is_success() {
            let status = response.status().as_u16();
            let err_text = response.text().await.unwrap_or_default();
            let parsed_msg = serde_json::from_str::<Value>(&err_text)
                .ok()
                .and_then(|v| {
                    v.get("error")
                        .and_then(|e| e.get("message"))
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .unwrap_or_else(|| {
                    if err_text.trim().is_empty() {
                        format!("AI API lỗi HTTP {status}")
                    } else {
                        format!("HTTP {status}: {}", err_text.trim())
                    }
                });
            return Err(DomainError::Network(parsed_msg));
        }

        let mut byte_stream = response.bytes_stream();
        let mut line_buf = String::new();
        let mut step_text = String::new();
        let mut tool_calls: BTreeMap<usize, PendingToolCall> = BTreeMap::new();
        let mut done_stream = false;

        while !done_stream {
            let next_chunk = tokio::select! {
                _ = cancel_rx.changed() => {
                    return Ok(());
                }
                item = byte_stream.next() => item,
            };

            let Some(chunk_res) = next_chunk else {
                break;
            };
            let chunk = chunk_res
                .map_err(|e| DomainError::Network(format!("Lỗi đọc stream AI: {e}")))?;
            line_buf.push_str(&String::from_utf8_lossy(&chunk));

            while let Some(nl_pos) = line_buf.find('\n') {
                let raw_line = line_buf[..nl_pos].trim_end_matches('\r').to_string();
                line_buf.drain(..=nl_pos);

                if let Some(data_part) = raw_line.strip_prefix("data:") {
                    if process_sse_data_line(
                        data_part,
                        &mut step_text,
                        &mut tool_calls,
                        &mut seen_stream_ids,
                        &mut emit,
                    )? {
                        done_stream = true;
                        break;
                    }
                }
            }
        }

        if !done_stream && !line_buf.trim().is_empty() {
            if let Some(data_part) = line_buf.trim().strip_prefix("data:") {
                let _ = process_sse_data_line(
                    data_part,
                    &mut step_text,
                    &mut tool_calls,
                    &mut seen_stream_ids,
                    &mut emit,
                )?;
            }
        }

        if tool_calls.is_empty() {
            break;
        }

        let mut assistant_tool_calls = Vec::new();
        let mut tool_result_msgs = Vec::new();
        let mut step_injected_images: Vec<ToolInjectedImage> = Vec::new();
        let mut round_records: Vec<(String, Value, Value)> = Vec::with_capacity(tool_calls.len());

        for (_, tc) in tool_calls {
            if *cancel_rx.borrow() {
                return Ok(());
            }
            let api_call_id = if tc.provider_id.is_empty() {
                if tc.stream_id.is_empty() {
                    format!("call_{}", Uuid::new_v4().simple())
                } else {
                    tc.stream_id.clone()
                }
            } else {
                tc.provider_id.clone()
            };
            let stream_call_id = if tc.stream_id.is_empty() {
                allocate_unique_stream_id(&api_call_id, &mut seen_stream_ids)
            } else {
                tc.stream_id
            };
            let parsed_args: Value = serde_json::from_str(tc.arguments.trim())
                .unwrap_or_else(|_| Value::Object(serde_json::Map::new()));

            emit(AiStreamEvent::ToolCall {
                tool_call_id: stream_call_id.clone(),
                tool_name: tc.name.clone(),
                args: parsed_args.clone(),
            });

            let tool_out = tokio::select! {
                _ = cancel_rx.changed() => {
                    return Ok(());
                }
                out = execute_tool_with_options(
                    app,
                    &tc.name,
                    parsed_args.clone(),
                    &active_time_ctx,
                    request.review_edits_before_apply,
                ) => out,
            };
            let mut result = tool_out.result;
            if !tool_out.injected_images.is_empty() {
                let remaining_slots =
                    MAX_STEP_INJECTED_IMAGES.saturating_sub(step_injected_images.len());
                let take_count = tool_out.injected_images.len().min(remaining_slots);
                let omitted = tool_out.injected_images.len().saturating_sub(take_count);
                for img in tool_out.injected_images.into_iter().take(take_count) {
                    step_injected_images.push(img);
                }
                if omitted > 0 {
                    if let Some(obj) = result.as_object_mut() {
                        obj.insert("loaded".to_string(), json!(false));
                        obj.insert("imageOmitted".to_string(), json!(true));
                        let hint = if tc.name == "readPageImage" {
                            format!(
                                "Đã đạt giới hạn tối đa {MAX_STEP_INJECTED_IMAGES} ảnh/bước nên ảnh này chưa được đính kèm. Hãy gọi lại readPageImage ở bước sau (tối đa {MAX_STEP_INJECTED_IMAGES} ảnh/bước)."
                            )
                        } else {
                            format!(
                                "Đã đạt giới hạn tối đa {MAX_STEP_INJECTED_IMAGES} ảnh/bước nên ảnh này chưa được đính kèm. Hãy gọi lại {} ở bước sau (khuyến nghị tối đa {MAX_STEP_INJECTED_IMAGES} ảnh/bước).",
                                tc.name
                            )
                        };
                        obj.insert("note".to_string(), json!(hint));
                    }
                }
            }

            emit(AiStreamEvent::ToolResult {
                tool_call_id: stream_call_id,
                tool_name: tc.name.clone(),
                result: result.clone(),
            });

            assistant_tool_calls.push(json!({
                "id": api_call_id,
                "type": "function",
                "function": {
                    "name": tc.name,
                    "arguments": tc.arguments,
                }
            }));

            tool_result_msgs.push(json!({
                "role": "tool",
                "tool_call_id": api_call_id,
                "content": serde_json::to_string(&result).unwrap_or_else(|_| "{}".to_string()),
            }));
            round_records.push((tc.name, parsed_args, result));
        }

        conversation.push(json!({
            "role": "assistant",
            "content": if step_text.is_empty() { Value::Null } else { Value::String(step_text.clone()) },
            "tool_calls": assistant_tool_calls,
        }));
        conversation.extend(tool_result_msgs);

        let round_refs: Vec<(&str, &Value, &Value)> = round_records
            .iter()
            .map(|(n, a, r)| (n.as_str(), a, r))
            .collect();
        let round_name_refs: Vec<&str> = round_refs.iter().map(|(n, _, _)| *n).collect();
        ledger.record_round(&step_text, &round_refs);
        let is_stalled = stall.record_round(&round_refs);
        let logical_step = budget.record_tool_round(&round_name_refs);

        let near_limit_note = if !is_stalled
            && !budget.is_exhausted()
            && !warned_near_limit
            && budget.should_warn_near_limit()
        {
            warned_near_limit = true;
            if auto_compacts < MAX_AUTO_COMPACTS {
                Some("[Hệ thống: Nhịp bước hiện tại sắp được tự động nén ngữ cảnh để tiếp tục; nếu bạn đã xong việc khảo sát hoặc lưu ảnh thì hãy thực hiện bước tiếp theo, không cần lặp lại thao tác cũ.]")
            } else {
                Some("[Hệ thống: Bạn sắp chạm giới hạn bước tối đa cuối cùng của lượt này. Hãy hoàn tất thao tác ghi nội dung (như updateContent) ngay ở bước kế tiếp và báo kết quả ngắn gọn, đúng trọng tâm.]")
            }
        } else {
            None
        };

        if !step_injected_images.is_empty() {
            let labels: Vec<&str> = step_injected_images
                .iter()
                .map(|i| i.label.as_str())
                .collect();
            let mut header = format!("[Ảnh vừa đọc từ tool: {}]", labels.join(", "));
            if let Some(note) = near_limit_note {
                header.push_str("\n\n");
                header.push_str(note);
            }
            let mut msg_parts = Vec::with_capacity(step_injected_images.len() + 1);
            msg_parts.push(json!({
                "type": "text",
                "text": header,
            }));
            for img in step_injected_images {
                msg_parts.push(json!({
                    "type": "image_url",
                    "image_url": { "url": img.data_url },
                }));
            }
            conversation.push(json!({
                "role": "user",
                "content": msg_parts,
            }));
            prune_old_tool_images(&mut conversation, MAX_RECENT_TOOL_IMAGE_TURNS);
        } else if let Some(note) = near_limit_note {
            conversation.push(json!({
                "role": "user",
                "content": note,
            }));
        }

        emit(AiStreamEvent::StepFinish {
            step: logical_step.saturating_sub(1),
        });

        if is_stalled {
            stalled = true;
            hit_step_limit = true;
            break;
        }

        if budget.is_exhausted() {
            if auto_compacts < MAX_AUTO_COMPACTS && !*cancel_rx.borrow() {
                auto_compacts += 1;
                let compact_id = format!("compact_{}", Uuid::new_v4().simple());
                emit(AiStreamEvent::ToolCall {
                    tool_call_id: compact_id.clone(),
                    tool_name: "compactContext".to_string(),
                    args: json!({
                        "attempt": auto_compacts,
                        "maxAttempts": MAX_AUTO_COMPACTS,
                    }),
                });
                let refreshed = tokio::select! {
                    _ = cancel_rx.changed() => {
                        return Ok(());
                    }
                    res = load_chat_context(app, &request, false, false) => res?,
                };
                active_time_ctx = refreshed.time_ctx;
                conversation = build_compacted_continuation(
                    system_prompt,
                    &refreshed.context_block,
                    &request.messages,
                    &ledger,
                    auto_compacts,
                    MAX_AUTO_COMPACTS,
                );
                emit(AiStreamEvent::ToolResult {
                    tool_call_id: compact_id,
                    tool_name: "compactContext".to_string(),
                    result: json!({
                        "compacted": true,
                        "attempt": auto_compacts,
                        "maxAttempts": MAX_AUTO_COMPACTS,
                        "savedImagesCount": ledger.saved_image_count(),
                    }),
                });
                budget = StepBudget::default();
                warned_near_limit = false;
                continue;
            }
            hit_step_limit = true;
            break;
        }
    }

    if *cancel_rx.borrow() {
        return Ok(());
    }

    if hit_step_limit {
        let notice = if stalled {
            format!(
                "⚠️ Mình tạm dừng vì phát hiện công cụ lặp lại cùng một thao tác/lỗi {MAX_STALL_STREAK} lần liên tiếp. Các ảnh đã lưu ({}) vẫn được giữ trong thư mục assets — bạn có thể kiểm tra lại hướng dẫn hoặc nhắn \"tiếp tục\" để thử lại.",
                ledger.saved_image_count()
            )
        } else {
            format!(
                "⚠️ Đã dùng hết {auto_compacts} lần tự động nén ngữ cảnh ({MAX_STEPS} bước / {MAX_RAW_ROUNDS} vòng mỗi lượt). Các ảnh đã lưu ({}) vẫn được giữ lại — bạn có thể nhắn \"tiếp tục\" để mình hoàn tất phần còn lại.",
                ledger.saved_image_count()
            )
        };
        emit(AiStreamEvent::TextDelta { delta: notice });
    }

    emit(AiStreamEvent::Done {
        message_id: format!("msg_{}", Uuid::new_v4().simple()),
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn process_sse_streams_tool_call_progress_with_stable_id_and_throttle() {
        let mut step_text = String::new();
        let mut tool_calls = BTreeMap::new();
        let mut seen_stream_ids = HashSet::new();
        let mut events = Vec::new();

        // Chunk 0: tool name only (empty args) — waits for first arg chunk before emitting
        let chunk0 = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_abc","function":{"name":"updateContent","arguments":""}}]}}]}"#;
        assert!(!process_sse_data_line(chunk0, &mut step_text, &mut tool_calls, &mut seen_stream_ids, &mut |e| events.push(e)).unwrap());
        assert!(events.is_empty());

        // Chunk 1: first args chunk emits immediately with _streaming: true
        let chunk1 = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"pageId\":\"zc3e\""}}]}}]}"#;
        assert!(!process_sse_data_line(chunk1, &mut step_text, &mut tool_calls, &mut seen_stream_ids, &mut |e| events.push(e)).unwrap());
        assert_eq!(events.len(), 1);
        match &events[0] {
            AiStreamEvent::ToolCall {
                tool_call_id,
                tool_name,
                args,
            } => {
                assert_eq!(tool_call_id, "call_abc");
                assert_eq!(tool_name, "updateContent");
                assert_eq!(args["_streaming"], true);
                assert!(args["_streamingBytes"].as_u64().unwrap() > 0);
            }
            _ => panic!("expected ToolCall"),
        }

        // Chunk 2: small delta below throttle (< 1536 bytes) should NOT emit yet
        let small = format!(
            r#"{{"choices":[{{"delta":{{"tool_calls":[{{"index":0,"function":{{"arguments":"{}"}}}}]}}}}]}}"#,
            "a".repeat(200)
        );
        assert!(!process_sse_data_line(&small, &mut step_text, &mut tool_calls, &mut seen_stream_ids, &mut |e| events.push(e)).unwrap());
        assert_eq!(events.len(), 1);

        // Chunk 3: pushes past 1536 bytes -> emits updated progress with same id
        let large = format!(
            r#"{{"choices":[{{"delta":{{"tool_calls":[{{"index":0,"function":{{"arguments":"{}"}}}}]}}}}]}}"#,
            "b".repeat(1500)
        );
        assert!(!process_sse_data_line(&large, &mut step_text, &mut tool_calls, &mut seen_stream_ids, &mut |e| events.push(e)).unwrap());
        assert_eq!(events.len(), 2);
        match &events[1] {
            AiStreamEvent::ToolCall {
                tool_call_id,
                args,
                ..
            } => {
                assert_eq!(tool_call_id, "call_abc");
                assert_eq!(args["_streaming"], true);
                assert!(args["_streamingBytes"].as_u64().unwrap() > 1600);
            }
            _ => panic!("expected throttled ToolCall"),
        }
    }

    #[test]
    fn allocate_stream_id_disambiguates_duplicate_provider_ids_and_keeps_late_sse_id_stable() {
        let mut seen = HashSet::new();
        assert_eq!(allocate_unique_stream_id("call_0", &mut seen), "call_0");
        assert_eq!(allocate_unique_stream_id("call_0", &mut seen), "call_0#2");
        assert_eq!(allocate_unique_stream_id("call_0", &mut seen), "call_0#3");

        // Late provider id arriving after synthesized stream_id must not alter emitted stream_id
        let mut step_text = String::new();
        let mut tool_calls = BTreeMap::new();
        let mut events = Vec::new();
        let c0 = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"getPage","arguments":"{\"id\":\"a\"}"}}]}}]}"#;
        process_sse_data_line(c0, &mut step_text, &mut tool_calls, &mut seen, &mut |e| events.push(e)).unwrap();
        let c1 = format!(
            r#"{{"choices":[{{"delta":{{"tool_calls":[{{"index":0,"id":"late_real_id","function":{{"arguments":"{}"}}}}]}}}}]}}"#,
            " ".repeat(1600)
        );
        process_sse_data_line(&c1, &mut step_text, &mut tool_calls, &mut seen, &mut |e| events.push(e)).unwrap();
        assert_eq!(events.len(), 2);
        let id0 = match &events[0] {
            AiStreamEvent::ToolCall { tool_call_id, .. } => tool_call_id.clone(),
            _ => panic!("expected ToolCall"),
        };
        let id1 = match &events[1] {
            AiStreamEvent::ToolCall { tool_call_id, .. } => tool_call_id.clone(),
            _ => panic!("expected ToolCall"),
        };
        assert_eq!(id0, id1);
        assert_eq!(tool_calls[&0].provider_id, "late_real_id");
    }
}
