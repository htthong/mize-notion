use std::collections::BTreeMap;

use serde_json::Value;

pub const MAX_STEPS: usize = 24;
pub const MAX_RAW_ROUNDS: usize = 48;
pub const MAX_SAME_GROUP_MERGE: usize = 6;
pub const MAX_STEP_INJECTED_IMAGES: usize = 8;
pub const MAX_AUTO_COMPACTS: usize = 2;
pub const MAX_RECENT_TOOL_IMAGE_TURNS: usize = 2;
pub const MAX_AUTO_PAGE_IMAGES: usize = 4;
pub const DEFAULT_MODEL: &str = "gpt-4o-mini";
pub(super) const MAX_STALL_STREAK: usize = 3;

fn o_is_proposal(obj: Option<&serde_json::Map<String, Value>>) -> bool {
    obj.and_then(|o| o.get("proposal"))
        .and_then(Value::as_bool)
        == Some(true)
}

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
