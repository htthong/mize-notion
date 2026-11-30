use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde::Serialize;
use tauri::ipc::Channel;
use tauri::State;

use mize_app::{
    AiChatRequest, AiStreamEvent, CachedChatFileMeta, CachedDocumentPage, ChatCacheStats,
    CleanupResult, ExtractOptions, ExtractedDocument, RenderedDocumentImage,
};
use mize_domain::{ChatMessageRecord, ChatSessionSummary};

use super::{err_str, DesktopState};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedDocPutOut {
    pub meta: CachedChatFileMeta,
    pub manifest: String,
}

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
    extract_images: Option<bool>,
    max_images: Option<usize>,
) -> Result<ExtractedDocument, String> {
    let cleaned_b64: String = bytes_base64
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    let bytes = BASE64
        .decode(cleaned_b64)
        .map_err(|_| "Dữ liệu tệp không hợp lệ.".to_string())?;
    let defaults = ExtractOptions::default();
    let options = ExtractOptions {
        extract_images: extract_images.unwrap_or(defaults.extract_images),
        max_images: max_images.unwrap_or(defaults.max_images),
    };
    state
        .app
        .extract_document_with_options(filename, mime_type, bytes, options)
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

#[tauri::command]
pub async fn chat_file_cache_put(
    state: State<'_, DesktopState>,
    filename: String,
    mime_type: Option<String>,
    bytes_base64: String,
    pages: Option<Vec<CachedDocumentPage>>,
    total_pages: Option<usize>,
    is_scanned: Option<bool>,
) -> Result<CachedDocPutOut, String> {
    let cleaned_b64: String = bytes_base64
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    let bytes = BASE64
        .decode(cleaned_b64)
        .map_err(|_| "Dữ liệu tệp không hợp lệ.".to_string())?;
    let (meta, manifest) = state
        .app
        .cache_chat_document(filename, mime_type, bytes, pages, total_pages, is_scanned)
        .await
        .map_err(err_str)?;
    Ok(CachedDocPutOut { meta, manifest })
}

#[tauri::command]
pub async fn chat_file_read_bytes(
    state: State<'_, DesktopState>,
    file_id: String,
) -> Result<String, String> {
    let bytes = state
        .app
        .read_cached_file_bytes(&file_id)
        .await
        .map_err(err_str)?
        .ok_or_else(|| "Tệp không còn trong bộ nhớ đệm (cache).".to_string())?;
    Ok(BASE64.encode(&bytes))
}

#[tauri::command]
pub async fn chat_cache_stats(state: State<'_, DesktopState>) -> Result<ChatCacheStats, String> {
    state.app.chat_cache_stats().await.map_err(err_str)
}

#[tauri::command]
pub async fn chat_cache_clear(state: State<'_, DesktopState>) -> Result<CleanupResult, String> {
    state.app.clear_chat_cache().await.map_err(err_str)
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn ai_render_pdf_response(
    state: State<'_, DesktopState>,
    request_id: String,
    ok: bool,
    mime: Option<String>,
    bytes_base64: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    page: Option<usize>,
    total_pages: Option<usize>,
    error: Option<String>,
) -> Result<(), String> {
    if !ok {
        let msg = error
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "Không render được trang PDF.".to_string());
        state.pdf_renderer.complete_render(&request_id, Err(msg));
        return Ok(());
    }

    let cleaned_b64: String = bytes_base64
        .unwrap_or_default()
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    let bytes = match BASE64.decode(&cleaned_b64) {
        Ok(b) if !b.is_empty() => b,
        _ => {
            state
                .pdf_renderer
                .complete_render(&request_id, Err("Dữ liệu ảnh render PDF không hợp lệ.".into()));
            return Ok(());
        }
    };

    state.pdf_renderer.complete_render(
        &request_id,
        Ok(RenderedDocumentImage {
            mime: mime.unwrap_or_else(|| "image/webp".to_string()),
            bytes,
            width: width.unwrap_or(0),
            height: height.unwrap_or(0),
            page: page.unwrap_or(1),
            total_pages: total_pages.unwrap_or(1),
        }),
    );
    Ok(())
}
