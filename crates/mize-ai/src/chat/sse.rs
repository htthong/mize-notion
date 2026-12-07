use std::collections::{BTreeMap, HashSet};

use serde_json::{json, Value};
use uuid::Uuid;

use mize_domain::DomainError;

use super::AiStreamEvent;

#[derive(Default)]
pub(super) struct PendingToolCall {
    pub(super) provider_id: String,
    pub(super) stream_id: String,
    pub(super) name: String,
    pub(super) arguments: String,
    pub(super) emitted_call: bool,
    pub(super) last_progress_bytes: usize,
}

#[derive(Default)]
pub(super) struct SseStepResult {
    pub(super) text: String,
    pub(super) reasoning: String,
    pub(super) tool_calls: BTreeMap<usize, PendingToolCall>,
}

const STREAM_TOOL_PROGRESS_STEP_BYTES: usize = 1536;

pub(super) fn allocate_unique_stream_id(
    base: &str,
    seen_stream_ids: &mut HashSet<String>,
) -> String {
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

fn accumulate_tool_call_delta(
    tc: &Value,
    tool_calls: &mut BTreeMap<usize, PendingToolCall>,
    seen_stream_ids: &mut HashSet<String>,
    emit: &mut dyn FnMut(AiStreamEvent),
) {
    let idx = tc.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
    let entry = tool_calls.entry(idx).or_default();
    if let Some(id) = tc.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        entry.provider_id = id.to_string();
    }
    if let Some(func) = tc.get("function") {
        if let Some(name) = func.get("name").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            entry.name.push_str(name);
        }
        if let Some(arg_chunk) = func.get("arguments").and_then(Value::as_str) {
            entry.arguments.push_str(arg_chunk);
        }
    }
    if entry.name.is_empty() || entry.arguments.is_empty() {
        return;
    }
    if entry.stream_id.is_empty() {
        entry.stream_id = allocate_unique_stream_id(&entry.provider_id, seen_stream_ids);
    }
    let cur_len = entry.arguments.len();
    let reached_step = cur_len
        >= entry
            .last_progress_bytes
            .saturating_add(STREAM_TOOL_PROGRESS_STEP_BYTES);
    if !entry.emitted_call || reached_step {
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

pub(super) fn process_sse_data_line(
    data_str: &str,
    acc: &mut SseStepResult,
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

    let Some(delta) = chunk
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|c| c.first())
        .and_then(|c| c.get("delta"))
    else {
        return Ok(false);
    };

    let reasoning_chunk = delta
        .get("reasoning_content")
        .and_then(Value::as_str)
        .filter(|r| !r.is_empty())
        .or_else(|| {
            delta
                .get("reasoning")
                .and_then(Value::as_str)
                .filter(|r| !r.is_empty())
        });
    if let Some(reasoning) = reasoning_chunk {
        acc.reasoning.push_str(reasoning);
    }

    if let Some(content) = delta
        .get("content")
        .and_then(Value::as_str)
        .filter(|c| !c.is_empty())
    {
        acc.text.push_str(content);
        emit(AiStreamEvent::TextDelta {
            delta: content.to_string(),
        });
    }
    if let Some(tcs) = delta.get("tool_calls").and_then(Value::as_array) {
        for tc in tcs {
            accumulate_tool_call_delta(tc, &mut acc.tool_calls, seen_stream_ids, emit);
        }
    }

    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn process_sse_streams_tool_call_progress_with_stable_id_and_throttle() {
        let mut acc = SseStepResult::default();
        let mut seen_stream_ids = HashSet::new();
        let mut events = Vec::new();

        // Chunk 0: tool name only (empty args) — waits for first arg chunk before emitting
        let chunk0 = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_abc","function":{"name":"updateContent","arguments":""}}]}}]}"#;
        assert!(!process_sse_data_line(chunk0, &mut acc, &mut seen_stream_ids, &mut |e| events.push(e)).unwrap());
        assert!(events.is_empty());

        // Chunk 1: first args chunk emits immediately with _streaming: true
        let chunk1 = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"pageId\":\"zc3e\""}}]}}]}"#;
        assert!(!process_sse_data_line(chunk1, &mut acc, &mut seen_stream_ids, &mut |e| events.push(e)).unwrap());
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
        assert!(!process_sse_data_line(&small, &mut acc, &mut seen_stream_ids, &mut |e| events.push(e)).unwrap());
        assert_eq!(events.len(), 1);

        // Chunk 3: pushes past 1536 bytes -> emits updated progress with same id
        let large = format!(
            r#"{{"choices":[{{"delta":{{"tool_calls":[{{"index":0,"function":{{"arguments":"{}"}}}}]}}}}]}}"#,
            "b".repeat(1500)
        );
        assert!(!process_sse_data_line(&large, &mut acc, &mut seen_stream_ids, &mut |e| events.push(e)).unwrap());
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
        let mut acc = SseStepResult::default();
        let mut events = Vec::new();
        let c0 = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"getPage","arguments":"{\"id\":\"a\"}"}}]}}]}"#;
        process_sse_data_line(c0, &mut acc, &mut seen, &mut |e| events.push(e)).unwrap();
        let c1 = format!(
            r#"{{"choices":[{{"delta":{{"tool_calls":[{{"index":0,"id":"late_real_id","function":{{"arguments":"{}"}}}}]}}}}]}}"#,
            " ".repeat(1600)
        );
        process_sse_data_line(&c1, &mut acc, &mut seen, &mut |e| events.push(e)).unwrap();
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
        assert_eq!(acc.tool_calls[&0].provider_id, "late_real_id");
    }

    #[test]
    fn process_sse_accumulates_reasoning_content_silently_without_duplicating_alias() {
        let mut acc = SseStepResult::default();
        let mut seen = HashSet::new();
        let mut events = Vec::new();

        // Reasoning-only chunk must NOT emit TextDelta or error
        let r1 = r#"{"choices":[{"delta":{"role":"assistant","content":null,"reasoning_content":"Step 1. "}}]}"#;
        assert!(!process_sse_data_line(r1, &mut acc, &mut seen, &mut |e| events.push(e)).unwrap());
        assert!(events.is_empty());

        // Dual reasoning_content + reasoning on same delta must NOT double-append
        let r2 = r#"{"choices":[{"delta":{"reasoning_content":"Step 2. ","reasoning":"Step 2. "}}]}"#;
        assert!(!process_sse_data_line(r2, &mut acc, &mut seen, &mut |e| events.push(e)).unwrap());

        // Fallback to delta.reasoning when reasoning_content is null/absent
        let r3 = r#"{"choices":[{"delta":{"reasoning_content":null,"reasoning":"Step 3."}}]}"#;
        assert!(!process_sse_data_line(r3, &mut acc, &mut seen, &mut |e| events.push(e)).unwrap());

        // Empty/null reasoning chunks are ignored cleanly
        let r4 = r#"{"choices":[{"delta":{"reasoning_content":"","reasoning":null}}]}"#;
        assert!(!process_sse_data_line(r4, &mut acc, &mut seen, &mut |e| events.push(e)).unwrap());

        // User-visible content still emits normally
        let c1 = r#"{"choices":[{"delta":{"content":"Final answer"}}]}"#;
        assert!(!process_sse_data_line(c1, &mut acc, &mut seen, &mut |e| events.push(e)).unwrap());

        assert_eq!(acc.reasoning, "Step 1. Step 2. Step 3.");
        assert_eq!(acc.text, "Final answer");
        assert_eq!(events.len(), 1);
        assert!(matches!(&events[0], AiStreamEvent::TextDelta { delta } if delta == "Final answer"));
    }
}
