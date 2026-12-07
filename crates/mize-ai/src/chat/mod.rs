mod budget;
mod messages;
mod sse;

use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

use futures_util::StreamExt;
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::watch;
use uuid::Uuid;

use mize_domain::text::extract_image_refs;
use mize_domain::{AiWorkspacePort, DomainError, TaskFilter};

use crate::opencode_reasoning::{
    detect_opencode_provider_bucket, is_reasoning_effort_400_error, OpenCodeProviderBucket,
    OpenCodeReasoningStore, ReasoningEffort, ResolvedReasoningPlan,
};
use crate::prompt::{
    build_context_block_full, build_opencode_headers, build_static_system_prompt,
    build_tree_snapshot, truncate_body, ResolvedTimeContext, BODY_CONTEXT_LIMIT,
    TREE_SNAPSHOT_LIMIT,
};
use crate::tools::{execute_tool_with_options, tool_definitions, ToolInjectedImage};
use crate::vision::{prepare_vision_image, VISION_MAX_DIM};

use budget::MAX_STALL_STREAK;
use sse::{allocate_unique_stream_id, process_sse_data_line, PendingToolCall, SseStepResult};

pub use budget::{
    tool_action_group, ProgressLedger, StallDetector, StepBudget, DEFAULT_MODEL,
    MAX_AUTO_COMPACTS, MAX_AUTO_PAGE_IMAGES, MAX_RAW_ROUNDS, MAX_RECENT_TOOL_IMAGE_TURNS,
    MAX_SAME_GROUP_MERGE, MAX_STEPS, MAX_STEP_INJECTED_IMAGES,
};
pub use messages::{
    build_compacted_continuation, build_openai_messages, prune_old_tool_images, AiChatRequest,
    IncomingAttachment, IncomingChatMessage, IncomingPart,
};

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

#[derive(Debug, Clone)]
pub struct AiRuntimeConfig {
    pub api_key: String,
    pub base_url: String,
    pub model: String,
}

#[derive(Clone, Default)]
pub struct ChatStreamOptions {
    pub endpoint_base_override: Option<String>,
    pub reasoning_store: Option<Arc<OpenCodeReasoningStore>>,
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
                let Ok(Some(asset)) = app.read_page_asset(&d.meta.id, &img_ref.file_name).await
                else {
                    continue;
                };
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

fn parse_http_error_message(status: u16, err_text: &str) -> String {
    serde_json::from_str::<Value>(err_text)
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
        })
}

async fn read_sse_step_stream<F>(
    response: reqwest::Response,
    cancel_rx: &mut watch::Receiver<bool>,
    seen_stream_ids: &mut HashSet<String>,
    emit: &mut F,
) -> Result<Option<SseStepResult>, DomainError>
where
    F: FnMut(AiStreamEvent),
{
    let mut byte_stream = response.bytes_stream();
    let mut line_buf = String::new();
    let mut acc = SseStepResult::default();
    let mut done_stream = false;

    while !done_stream {
        let next_chunk = tokio::select! {
            _ = cancel_rx.changed() => return Ok(None),
            item = byte_stream.next() => item,
        };
        let Some(chunk_res) = next_chunk else {
            break;
        };
        let chunk =
            chunk_res.map_err(|e| DomainError::Network(format!("Lỗi đọc stream AI: {e}")))?;
        line_buf.push_str(&String::from_utf8_lossy(&chunk));

        while let Some(nl_pos) = line_buf.find('\n') {
            let raw_line = line_buf[..nl_pos].trim_end_matches('\r').to_string();
            line_buf.drain(..=nl_pos);
            let Some(data_part) = raw_line.strip_prefix("data:") else {
                continue;
            };
            if process_sse_data_line(data_part, &mut acc, seen_stream_ids, emit)? {
                done_stream = true;
                break;
            }
        }
    }

    if !done_stream && !line_buf.trim().is_empty() {
        if let Some(data_part) = line_buf.trim().strip_prefix("data:") {
            let _ = process_sse_data_line(data_part, &mut acc, seen_stream_ids, emit)?;
        }
    }

    Ok(Some(acc))
}

struct StepRequestCtx<'a> {
    client: &'a reqwest::Client,
    endpoint: &'a str,
    api_key: &'a str,
    model: &'a str,
    tools_schema: &'a [Value],
    opencode_headers: Option<&'a [(&'static str, String)]>,
    opencode_bucket: Option<OpenCodeProviderBucket>,
    reasoning_plan: Option<&'a ResolvedReasoningPlan>,
    reasoning_store: &'a OpenCodeReasoningStore,
}

async fn send_chat_step_request(
    ctx: &StepRequestCtx<'_>,
    conversation: &[Value],
    cancel_rx: &mut watch::Receiver<bool>,
) -> Result<Option<(reqwest::Response, Option<ReasoningEffort>)>, DomainError> {
    let max_attempts = ctx
        .reasoning_plan
        .map_or(1, |p| p.candidates.len().saturating_add(1));

    for attempt in 0..max_attempts {
        if *cancel_rx.borrow() {
            return Ok(None);
        }

        let active_effort = match (ctx.opencode_bucket, ctx.reasoning_plan) {
            (Some(bucket), Some(plan)) => {
                ctx.reasoning_store
                    .active_effort(bucket, ctx.model, &plan.candidates)
            }
            _ => None,
        };

        let mut payload = json!({
            "model": ctx.model,
            "messages": conversation,
            "tools": ctx.tools_schema,
            "stream": true,
        });
        if let Some(effort) = active_effort {
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("reasoning_effort".to_string(), json!(effort.as_str()));
            }
        }

        let mut req_builder = ctx
            .client
            .post(ctx.endpoint)
            .header(AUTHORIZATION, format!("Bearer {}", ctx.api_key))
            .header(CONTENT_TYPE, "application/json")
            .json(&payload);

        if let Some(headers) = ctx.opencode_headers {
            for (k, v) in headers {
                req_builder = req_builder.header(*k, v);
            }
        }

        let response = tokio::select! {
            _ = cancel_rx.changed() => return Ok(None),
            res = req_builder.send() => {
                res.map_err(|e| DomainError::Network(format!("Lỗi kết nối AI endpoint: {e}")))?
            }
        };

        if response.status().is_success() {
            return Ok(Some((response, active_effort)));
        }

        let status = response.status().as_u16();
        let err_text = response.text().await.unwrap_or_default();

        if let (Some(bucket), Some(plan), Some(sent_effort)) =
            (ctx.opencode_bucket, ctx.reasoning_plan, active_effort)
        {
            if attempt + 1 < max_attempts && is_reasoning_effort_400_error(status, &err_text) {
                ctx.reasoning_store.record_effort_rejection(
                    bucket,
                    ctx.model,
                    &plan.candidates,
                    sent_effort,
                    &err_text,
                );
                continue;
            }
        }

        return Err(DomainError::Network(parse_http_error_message(
            status, &err_text,
        )));
    }

    Err(DomainError::Network(
        "AI API lỗi HTTP 400 (reasoning_effort)".to_string(),
    ))
}

struct ToolRoundOutcome {
    assistant_tool_calls: Vec<Value>,
    tool_result_msgs: Vec<Value>,
    step_injected_images: Vec<ToolInjectedImage>,
    round_records: Vec<(String, Value, Value)>,
}

async fn execute_tool_calls_round<F>(
    app: &dyn AiWorkspacePort,
    tool_calls: BTreeMap<usize, PendingToolCall>,
    active_time_ctx: &ResolvedTimeContext,
    review_edits_before_apply: bool,
    cancel_rx: &mut watch::Receiver<bool>,
    seen_stream_ids: &mut HashSet<String>,
    emit: &mut F,
) -> Option<ToolRoundOutcome>
where
    F: FnMut(AiStreamEvent),
{
    let mut assistant_tool_calls = Vec::new();
    let mut tool_result_msgs = Vec::new();
    let mut step_injected_images: Vec<ToolInjectedImage> = Vec::new();
    let mut round_records: Vec<(String, Value, Value)> = Vec::with_capacity(tool_calls.len());

    for (_, tc) in tool_calls {
        if *cancel_rx.borrow() {
            return None;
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
            allocate_unique_stream_id(&api_call_id, seen_stream_ids)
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
            _ = cancel_rx.changed() => return None,
            out = execute_tool_with_options(
                app,
                &tc.name,
                parsed_args.clone(),
                active_time_ctx,
                review_edits_before_apply,
            ) => out,
        };
        let mut result = tool_out.result;
        if !tool_out.injected_images.is_empty() {
            let remaining_slots =
                MAX_STEP_INJECTED_IMAGES.saturating_sub(step_injected_images.len());
            let take_count = tool_out.injected_images.len().min(remaining_slots);
            let omitted = tool_out.injected_images.len().saturating_sub(take_count);
            step_injected_images.extend(tool_out.injected_images.into_iter().take(take_count));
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

    Some(ToolRoundOutcome {
        assistant_tool_calls,
        tool_result_msgs,
        step_injected_images,
        round_records,
    })
}

fn push_step_images_or_note(
    conversation: &mut Vec<Value>,
    step_injected_images: Vec<ToolInjectedImage>,
    near_limit_note: Option<&str>,
) {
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
        prune_old_tool_images(conversation, MAX_RECENT_TOOL_IMAGE_TURNS);
    } else if let Some(note) = near_limit_note {
        conversation.push(json!({
            "role": "user",
            "content": note,
        }));
    }
}

pub async fn run_chat_stream<F>(
    app: &dyn AiWorkspacePort,
    config: &AiRuntimeConfig,
    request: AiChatRequest,
    cancel_rx: watch::Receiver<bool>,
    emit: F,
) -> Result<(), DomainError>
where
    F: FnMut(AiStreamEvent),
{
    run_chat_stream_with_options(
        app,
        config,
        request,
        cancel_rx,
        emit,
        ChatStreamOptions::default(),
    )
    .await
}

pub async fn run_chat_stream_with_options<F>(
    app: &dyn AiWorkspacePort,
    config: &AiRuntimeConfig,
    request: AiChatRequest,
    mut cancel_rx: watch::Receiver<bool>,
    mut emit: F,
    options: ChatStreamOptions,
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
    let effective_base = options
        .endpoint_base_override
        .as_deref()
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .unwrap_or(base);
    let endpoint = format!("{effective_base}/chat/completions");
    let model = if config.model.trim().is_empty() {
        DEFAULT_MODEL
    } else {
        config.model.trim()
    };

    let opencode_headers = build_opencode_headers(
        (!trimmed_base.is_empty()).then_some(trimmed_base),
        request.session_id.as_deref(),
        request.page_id.as_deref(),
    );
    let opencode_bucket = detect_opencode_provider_bucket(base);
    let reasoning_store = options
        .reasoning_store
        .unwrap_or_else(OpenCodeReasoningStore::global);
    let reasoning_plan = if let Some(bucket) = opencode_bucket {
        let plan = tokio::select! {
            _ = cancel_rx.changed() => return Ok(()),
            p = reasoning_store.resolve_plan(
                bucket,
                base,
                effective_base,
                config.api_key.trim(),
                model,
            ) => p,
        };
        Some(plan)
    } else {
        None
    };

    let client = reqwest::Client::new();
    let tools_schema = tool_definitions();
    let step_req_ctx = StepRequestCtx {
        client: &client,
        endpoint: &endpoint,
        api_key: config.api_key.trim(),
        model,
        tools_schema: &tools_schema,
        opencode_headers: opencode_headers.as_deref(),
        opencode_bucket,
        reasoning_plan: reasoning_plan.as_ref(),
        reasoning_store: reasoning_store.as_ref(),
    };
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

        let Some((response, _final_effort)) =
            send_chat_step_request(&step_req_ctx, &conversation, &mut cancel_rx).await?
        else {
            return Ok(());
        };

        let Some(step) =
            read_sse_step_stream(response, &mut cancel_rx, &mut seen_stream_ids, &mut emit).await?
        else {
            return Ok(());
        };

        if step.tool_calls.is_empty() {
            break;
        }

        let Some(round) = execute_tool_calls_round(
            app,
            step.tool_calls,
            &active_time_ctx,
            request.review_edits_before_apply,
            &mut cancel_rx,
            &mut seen_stream_ids,
            &mut emit,
        )
        .await
        else {
            return Ok(());
        };

        let mut assistant_msg = json!({
            "role": "assistant",
            "content": if step.text.is_empty() { Value::Null } else { Value::String(step.text.clone()) },
            "tool_calls": round.assistant_tool_calls,
        });
        let requires_replay = reasoning_plan
            .as_ref()
            .is_some_and(|p| p.requires_reasoning_content);
        if !step.reasoning.is_empty() {
            if let Some(obj) = assistant_msg.as_object_mut() {
                obj.insert(
                    "reasoning_content".to_string(),
                    Value::String(step.reasoning),
                );
            }
        } else if requires_replay {
            if let Some(obj) = assistant_msg.as_object_mut() {
                obj.insert(
                    "reasoning_content".to_string(),
                    Value::String(String::new()),
                );
            }
        }
        conversation.push(assistant_msg);
        conversation.extend(round.tool_result_msgs);

        let round_refs: Vec<(&str, &Value, &Value)> = round
            .round_records
            .iter()
            .map(|(n, a, r)| (n.as_str(), a, r))
            .collect();
        let round_name_refs: Vec<&str> = round_refs.iter().map(|(n, _, _)| *n).collect();
        ledger.record_round(&step.text, &round_refs);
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

        push_step_images_or_note(
            &mut conversation,
            round.step_injected_images,
            near_limit_note,
        );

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
                    _ = cancel_rx.changed() => return Ok(()),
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
