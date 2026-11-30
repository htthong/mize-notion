use std::collections::BTreeMap;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use futures_util::StreamExt;
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::watch;
use uuid::Uuid;

use mize_domain::text::extract_image_refs;
use mize_domain::{AiWorkspacePort, DomainError};

use crate::prompt::{
    build_context_block_with_images, build_opencode_headers, build_static_system_prompt,
    build_tree_snapshot, truncate_body, BODY_CONTEXT_LIMIT, TREE_SNAPSHOT_LIMIT,
};
use crate::tools::{execute_tool_with_media, tool_definitions, ToolInjectedImage};
use crate::vision::{optimize_image_data_url, prepare_vision_image, VISION_MAX_DIM};

pub const MAX_STEPS: usize = 12;
pub const MAX_AUTO_PAGE_IMAGES: usize = 4;
pub const DEFAULT_MODEL: &str = "gpt-4o-mini";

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
    pub messages: Vec<IncomingChatMessage>,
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
            "user" | "assistant" | "system" => msg.role.as_str(),
            _ => continue,
        };

        let mut text = extract_text_from_message(msg);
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

#[derive(Default)]
struct PendingToolCall {
    id: String,
    name: String,
    arguments: String,
}

fn process_sse_data_line(
    data_str: &str,
    step_text: &mut String,
    tool_calls: &mut BTreeMap<usize, PendingToolCall>,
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
                        entry.id = id.to_string();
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
            }
        }
    }

    Ok(false)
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

    let detail = match request.page_id.as_deref().filter(|s| !s.is_empty()) {
        Some(pid) => match app.get_page(pid).await? {
            Some(d) => Some(d),
            None => return Err(DomainError::NotFound(format!("page not found: {pid}"))),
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
    if request.include_page_images {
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

    let current_body_snap = detail
        .as_ref()
        .map(|d| truncate_body(&d.body, BODY_CONTEXT_LIMIT));
    let current_ctx = match (&detail, &current_body_snap) {
        (Some(d), Some(b)) => Some((&d.meta, b)),
        _ => None,
    };

    let context_block =
        build_context_block_with_images(&tree, current_ctx, &page_image_refs, view.trash.len());
    let system_prompt = build_static_system_prompt();
    let mut conversation =
        build_openai_messages(system_prompt, &context_block, &request.messages, &preloaded_images);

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

    for step in 0..MAX_STEPS {
        if *cancel_rx.borrow() {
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
                    if process_sse_data_line(data_part, &mut step_text, &mut tool_calls, &mut emit)?
                    {
                        done_stream = true;
                        break;
                    }
                }
            }
        }

        if !done_stream && !line_buf.trim().is_empty() {
            if let Some(data_part) = line_buf.trim().strip_prefix("data:") {
                let _ =
                    process_sse_data_line(data_part, &mut step_text, &mut tool_calls, &mut emit)?;
            }
        }

        if tool_calls.is_empty() {
            break;
        }

        let mut assistant_tool_calls = Vec::new();
        let mut tool_result_msgs = Vec::new();
        let mut step_injected_images: Vec<ToolInjectedImage> = Vec::new();

        for (_, tc) in tool_calls {
            let call_id = if tc.id.is_empty() {
                format!("call_{}", Uuid::new_v4().simple())
            } else {
                tc.id
            };
            let parsed_args: Value = serde_json::from_str(tc.arguments.trim())
                .unwrap_or_else(|_| Value::Object(serde_json::Map::new()));

            emit(AiStreamEvent::ToolCall {
                tool_call_id: call_id.clone(),
                tool_name: tc.name.clone(),
                args: parsed_args.clone(),
            });

            let tool_out = execute_tool_with_media(app, &tc.name, parsed_args).await;
            let result = tool_out.result;
            for img in tool_out.injected_images {
                if step_injected_images.len() < 6 {
                    step_injected_images.push(img);
                }
            }

            emit(AiStreamEvent::ToolResult {
                tool_call_id: call_id.clone(),
                tool_name: tc.name.clone(),
                result: result.clone(),
            });

            assistant_tool_calls.push(json!({
                "id": call_id,
                "type": "function",
                "function": {
                    "name": tc.name,
                    "arguments": tc.arguments,
                }
            }));

            tool_result_msgs.push(json!({
                "role": "tool",
                "tool_call_id": call_id,
                "content": serde_json::to_string(&result).unwrap_or_else(|_| "{}".to_string()),
            }));
        }

        conversation.push(json!({
            "role": "assistant",
            "content": if step_text.is_empty() { Value::Null } else { Value::String(step_text) },
            "tool_calls": assistant_tool_calls,
        }));
        conversation.extend(tool_result_msgs);

        if !step_injected_images.is_empty() {
            let labels: Vec<&str> = step_injected_images
                .iter()
                .map(|i| i.label.as_str())
                .collect();
            let mut img_parts = Vec::with_capacity(step_injected_images.len() + 1);
            img_parts.push(json!({
                "type": "text",
                "text": format!(
                    "[Ảnh vừa đọc từ tool: {}]",
                    labels.join(", ")
                ),
            }));
            for img in step_injected_images {
                img_parts.push(json!({
                    "type": "image_url",
                    "image_url": { "url": img.data_url },
                }));
            }
            conversation.push(json!({
                "role": "user",
                "content": img_parts,
            }));
        }

        emit(AiStreamEvent::StepFinish { step });
    }

    emit(AiStreamEvent::Done {
        message_id: format!("msg_{}", Uuid::new_v4().simple()),
    });
    Ok(())
}
