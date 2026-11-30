use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde::{Deserialize, Serialize};
use tauri::State;

use mize_domain::{AssetRef, CleanupResult, MediaInput, PageAssetInfo, UnusedAssetItem};

use super::{err_str, DesktopState};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaSaveArg {
    pub page_id: String,
    pub filename: String,
    pub mime: String,
    pub base64: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaSaveOut {
    pub path: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaScanOut {
    pub items: Vec<UnusedAssetItem>,
    pub total_bytes: u64,
}

#[tauri::command]
pub async fn media_save(
    state: State<'_, DesktopState>,
    input: MediaSaveArg,
) -> Result<MediaSaveOut, String> {
    let cleaned_b64: String = input.base64.chars().filter(|c| !c.is_whitespace()).collect();
    let data = BASE64
        .decode(cleaned_b64)
        .map_err(|_| "invalid base64 media data".to_string())?;
    if data.is_empty() {
        return Err("invalid base64 media data".to_string());
    }
    let path = state
        .app
        .save_media(
            &input.page_id,
            MediaInput {
                name: input.filename,
                mime: input.mime,
                data,
            },
        )
        .await
        .map_err(err_str)?;
    Ok(MediaSaveOut { path })
}

#[tauri::command]
pub async fn media_scan_unused(state: State<'_, DesktopState>) -> Result<MediaScanOut, String> {
    let items = state.app.scan_unused_media().await.map_err(err_str)?;
    let total_bytes = items.iter().map(|i| i.size_bytes).sum();
    Ok(MediaScanOut { items, total_bytes })
}

#[tauri::command]
pub async fn media_delete_unused(
    state: State<'_, DesktopState>,
    items: Vec<AssetRef>,
) -> Result<CleanupResult, String> {
    state.app.delete_unused_media(items).await.map_err(err_str)
}

#[tauri::command]
pub async fn media_list_page_assets(
    state: State<'_, DesktopState>,
    page_id: String,
) -> Result<Vec<PageAssetInfo>, String> {
    state.app.list_page_assets(&page_id).await.map_err(err_str)
}
