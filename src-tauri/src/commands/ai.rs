use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use tauri::ipc::Channel;
use tauri::State;

use mize_app::{AiChatRequest, AiStreamEvent, ExtractedDocument};
use mize_domain::{ChatMessageRecord, ChatSessionSummary};

use super::{err_str, DesktopState};

#[tauri::command]
pub async fn ai_has_key(state: State<'_, DesktopState>) -> Result<bool, String> {
    state.app.has_ai_key().await.map_err(err_str)
}

#[tauri::command]
pub async fn ai_list_models(
    state: State<'_, DesktopState>,
    base_url: Option<String>,
    api_key: Option<String>,
) -> Result<Vec<String>, String> {
    state
        .app
        .list_ai_models(base_url.as_deref(), api_key.as_deref())
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn ai_extract_document(
    state: State<'_, DesktopState>,
    filename: String,
    mime_type: Option<String>,
    bytes_base64: String,
) -> Result<ExtractedDocument, String> {
    let cleaned_b64: String = bytes_base64
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    let bytes = BASE64
        .decode(cleaned_b64)
        .map_err(|_| "Dữ liệu tệp không hợp lệ.".to_string())?;
    state
        .app
        .extract_document(filename, mime_type, bytes)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn ai_chat_stream(
    state: State<'_, DesktopState>,
    run_id: String,
    request: AiChatRequest,
    on_event: Channel<AiStreamEvent>,
) -> Result<(), String> {
    let res = state
        .app
        .run_ai_chat(run_id, request, |ev| {
            let _ = on_event.send(ev);
        })
        .await;

    if let Err(err) = res {
        let msg = err.to_string();
        let _ = on_event.send(AiStreamEvent::Error {
            message: msg.clone(),
        });
        return Err(msg);
    }

    Ok(())
}

#[tauri::command]
pub async fn ai_chat_abort(
    state: State<'_, DesktopState>,
    run_id: String,
) -> Result<(), String> {
    state.app.abort_ai_chat(&run_id);
    Ok(())
}

#[tauri::command]
pub async fn chat_history_load(
    state: State<'_, DesktopState>,
    page_id: String,
) -> Result<Vec<ChatMessageRecord>, String> {
    state.app.load_chat_history(&page_id).await.map_err(err_str)
}

#[tauri::command]
pub async fn chat_history_save(
    state: State<'_, DesktopState>,
    page_id: String,
    messages: Vec<ChatMessageRecord>,
) -> Result<(), String> {
    state
        .app
        .save_chat_history(&page_id, messages)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn chat_sessions_list(
    state: State<'_, DesktopState>,
    context_key: Option<String>,
) -> Result<Vec<ChatSessionSummary>, String> {
    state
        .app
        .list_chat_sessions(context_key.as_deref())
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn chat_session_load(
    state: State<'_, DesktopState>,
    session_id: String,
) -> Result<Vec<ChatMessageRecord>, String> {
    state
        .app
        .load_chat_session(&session_id)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn chat_session_save(
    state: State<'_, DesktopState>,
    session_id: String,
    context_key: String,
    title: String,
    messages: Vec<ChatMessageRecord>,
) -> Result<Option<ChatSessionSummary>, String> {
    state
        .app
        .save_chat_session(&session_id, &context_key, &title, messages)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn chat_session_delete(
    state: State<'_, DesktopState>,
    session_id: String,
) -> Result<(), String> {
    state
        .app
        .delete_chat_session(&session_id)
        .await
        .map_err(err_str)
}
