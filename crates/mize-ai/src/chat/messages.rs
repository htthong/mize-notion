use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::prompt::{ActiveReminderContext, ClientTimeContext};
use crate::vision::optimize_image_data_url;

use super::budget::ProgressLedger;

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

fn default_true() -> bool {
    true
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

fn append_assistant_tool_summaries(msg: &IncomingChatMessage, text: &mut String) {
    let Some(parts) = &msg.parts else {
        return;
    };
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
    if summaries.is_empty() {
        return;
    }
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

fn collect_message_attachments(
    msg: &IncomingChatMessage,
    text: &mut String,
    image_urls: &mut Vec<String>,
) {
    let Some(atts) = &msg.experimental_attachments else {
        return;
    };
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

fn merge_user_message_into_prev(
    prev_msg: &mut Value,
    text: &str,
    image_urls: Vec<String>,
) -> bool {
    let Some(prev_obj) = prev_msg.as_object_mut() else {
        return false;
    };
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
    true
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
            append_assistant_tool_summaries(msg, &mut text);
        }
        if Some(idx) == last_user_idx {
            text = format!("{prefix}{text}");
        }

        let mut image_urls = Vec::new();
        collect_message_attachments(msg, &mut text, &mut image_urls);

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

        let prev_is_user = role == "user"
            && out
                .last()
                .and_then(|m| m.get("role"))
                .and_then(Value::as_str)
                == Some("user");

        if prev_is_user {
            if let Some(prev_msg) = out.last_mut() {
                if merge_user_message_into_prev(prev_msg, &text, image_urls) {
                    continue;
                }
            }
            continue;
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
    let has_task_plan_proposal = ledger
        .mutations
        .iter()
        .any(|m| m.starts_with("proposeTaskPlan"));
    let has_saved_images = !ledger.saved_images.is_empty();
    let has_rendered_pages = !ledger.rendered_pages.is_empty();
    let context_has_unref_assets = fresh_context_block.contains("CHƯA chèn vào main.md");
    let has_uninserted_in_ledger = ledger
        .saved_images
        .iter()
        .any(|s| s.contains("chưa chèn vào main.md"));
    let has_update_content = ledger
        .mutations
        .iter()
        .any(|m| m.starts_with("updateContent:"));
    let has_pending_uninserted_images =
        context_has_unref_assets || (has_uninserted_in_ledger && !has_update_content);

    let skip_repeat_clause = if has_rendered_pages || has_saved_images {
        "KHÔNG lặp lại các thao tác đã hoàn tất, trang tài liệu đã xem hoặc cắt trùng ảnh đã lưu ở trên"
    } else {
        "KHÔNG lặp lại các bước tra cứu hoặc thay đổi đã hoàn tất ở trên"
    };

    let follow_up_action = if has_content_diff_proposal {
        "đã có đề xuất contentDiff chờ người dùng duyệt — KHÔNG gọi lại updateContent trừ khi còn thiếu nội dung hoặc trang khác cần cập nhật."
    } else if has_task_plan_proposal {
        "đã có đề xuất proposeTaskPlan chờ người dùng duyệt — KHÔNG tạo/sửa trùng các việc đó, chỉ hoàn tất phần còn thiếu (nếu có) rồi báo ngắn gọn."
    } else if has_pending_uninserted_images {
        "nếu ngữ cảnh trang mới nhất vẫn còn ảnh trong assets/ chưa chèn vào main.md thì gọi updateContent với baseUpdated mới nhất (gọi getPage trước nếu nội dung bị cắt) để chèn đúng vị trí rồi báo kết quả ngắn gọn."
    } else {
        "nếu yêu cầu còn phần cần ghi/cập nhật trang hoặc công việc thì thực hiện nốt với baseUpdated mới nhất (gọi getPage trước nếu nội dung trang bị cắt), ngược lại tổng hợp kết quả ngắn gọn, đúng trọng tâm."
    };

    conv.push(json!({
        "role": "user",
        "content": format!(
            "[Hệ thống — Tự động nén ngữ cảnh & tiếp tục ({attempt}/{max_attempts})]: Ngữ cảnh các bước trước đã được rút gọn và trạng thái trang hiện tại đã được làm mới. Hãy tiếp tục hoàn tất phần còn lại của yêu cầu ban đầu; {skip_repeat_clause}; {follow_up_action}"
        ),
    }));

    conv
}
