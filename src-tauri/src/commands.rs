use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::State;
use tokio::sync::watch;

use mize_ai::{
    extract_file_bytes, list_models, run_chat_stream, AiChatRequest, AiRuntimeConfig,
    AiStreamEvent, ExtractedDocument, MAX_UPLOAD_BYTES,
};
use mize_app::{MizeApp, SECRET_AI_API_KEY};
use mize_domain::{
    AssetRef, ChatMessageRecord, CleanupResult, FullTextHit, IndexView, MediaInput, PageDetail,
    PageMeta, PublicSettings, RebuildStats, SecretStore, SettingsPatch, UnusedAssetItem,
};
use mize_storage::WorkspaceWatcher;

pub struct DesktopState {
    pub app: Arc<MizeApp>,
    pub secrets: Arc<dyn SecretStore>,
    watcher: Mutex<Option<WorkspaceWatcher>>,
    active_chats: Mutex<HashMap<String, watch::Sender<bool>>>,
}

impl DesktopState {
    pub fn new(app: Arc<MizeApp>, secrets: Arc<dyn SecretStore>) -> Self {
        Self {
            app,
            secrets,
            watcher: Mutex::new(None),
            active_chats: Mutex::new(HashMap::new()),
        }
    }

    pub fn restart_watcher(&self, root: &Path) {
        let app_c = self.app.clone();
        let next = WorkspaceWatcher::start(root, move |paths| {
            let app_inner = app_c.clone();
            tauri::async_runtime::spawn(async move {
                let _ = app_inner.handle_external_fs_change(paths).await;
            });
        })
        .ok();
        let mut guard = self.watcher.lock().unwrap();
        *guard = next;
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PagePatchArg {
    pub title: Option<String>,
    pub body: Option<String>,
    pub parent_id: Option<String>,
    pub icon: Option<Option<String>>,
    pub rename_folder: Option<bool>,
    pub unlink_child_id: Option<String>,
}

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

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseEntry {
    pub name: String,
    pub has_pages: bool,
    pub has_index: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseResponse {
    pub path: String,
    pub parent: Option<String>,
    pub entries: Vec<BrowseEntry>,
    pub drives: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MkdirOut {
    pub path: String,
}

fn err_str<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

#[tauri::command]
pub async fn pages_list(
    state: State<'_, DesktopState>,
    q: Option<String>,
) -> Result<IndexView, String> {
    state.app.list_pages(q.as_deref()).await.map_err(err_str)
}

#[tauri::command]
pub async fn pages_create(
    state: State<'_, DesktopState>,
    title: String,
    parent_id: String,
) -> Result<PageMeta, String> {
    state
        .app
        .create_page(&title, &parent_id)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn pages_get(
    state: State<'_, DesktopState>,
    id: String,
) -> Result<PageDetail, String> {
    state
        .app
        .get_page(&id)
        .await
        .map_err(err_str)?
        .ok_or_else(|| format!("page not found: {id}"))
}

#[tauri::command]
pub async fn pages_update(
    state: State<'_, DesktopState>,
    id: String,
    patch: PagePatchArg,
) -> Result<PageMeta, String> {
    if patch.title.is_none()
        && patch.body.is_none()
        && patch.parent_id.is_none()
        && patch.unlink_child_id.is_none()
        && patch.icon.is_none()
    {
        return Err("nothing to update: provide title, body, parentId, icon, and/or unlinkChildId".to_string());
    }

    let mut meta: Option<PageMeta> = None;
    if let Some(title) = patch.title {
        meta = Some(
            state
                .app
                .rename_page(&id, &title, patch.rename_folder == Some(true))
                .await
                .map_err(err_str)?,
        );
    }
    if let Some(icon_opt) = patch.icon {
        meta = Some(state.app.set_icon(&id, icon_opt).await.map_err(err_str)?);
    }
    if let Some(body) = patch.body {
        meta = Some(state.app.update_body(&id, &body).await.map_err(err_str)?);
    }
    if let Some(parent_id) = patch.parent_id {
        meta = Some(state.app.reparent(&id, &parent_id).await.map_err(err_str)?);
    }
    if let Some(child_id) = patch.unlink_child_id {
        state
            .app
            .unlink_child(&id, &child_id)
            .await
            .map_err(err_str)?;
        let view = state.app.list_pages(None).await.map_err(err_str)?;
        meta = view.pages.into_iter().find(|p| p.id == id);
    }

    meta.ok_or_else(|| format!("page not found: {id}"))
}

#[tauri::command]
pub async fn pages_delete(
    state: State<'_, DesktopState>,
    id: String,
    permanent: bool,
) -> Result<serde_json::Value, String> {
    if permanent {
        let deleted = state.app.delete_permanently(&id).await.map_err(err_str)?;
        Ok(serde_json::json!({ "deleted": deleted }))
    } else {
        let entry = state.app.move_to_trash(&id).await.map_err(err_str)?;
        serde_json::to_value(entry).map_err(err_str)
    }
}

#[tauri::command]
pub async fn pages_restore(
    state: State<'_, DesktopState>,
    id: String,
) -> Result<PageMeta, String> {
    state.app.restore_page(&id).await.map_err(err_str)
}

#[tauri::command]
pub async fn pages_rebuild(state: State<'_, DesktopState>) -> Result<RebuildStats, String> {
    state.app.rebuild_index().await.map_err(err_str)
}

#[tauri::command]
pub async fn pages_search(
    state: State<'_, DesktopState>,
    q: String,
) -> Result<Vec<FullTextHit>, String> {
    state.app.search_content(&q, 30).await.map_err(err_str)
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
pub async fn settings_get(state: State<'_, DesktopState>) -> Result<PublicSettings, String> {
    state.app.get_settings().await.map_err(err_str)
}

#[tauri::command]
pub async fn settings_update(
    state: State<'_, DesktopState>,
    patch: SettingsPatch,
) -> Result<PublicSettings, String> {
    let root_before = state.app.current_root().await;
    let out = state.app.save_settings(patch).await.map_err(err_str)?;
    let root_after = state.app.current_root().await;
    if root_after != root_before {
        state.restart_watcher(&root_after);
    }
    Ok(out)
}

#[tauri::command]
pub async fn ai_has_key(state: State<'_, DesktopState>) -> Result<bool, String> {
    Ok(state
        .secrets
        .get(SECRET_AI_API_KEY)
        .await
        .map_err(err_str)?
        .map(|s| !s.is_empty())
        .unwrap_or(false))
}

#[tauri::command]
pub async fn ai_list_models(
    state: State<'_, DesktopState>,
    base_url: Option<String>,
    api_key: Option<String>,
) -> Result<Vec<String>, String> {
    let settings = state.app.get_settings().await.map_err(err_str)?;
    let stored_key = state
        .secrets
        .get(SECRET_AI_API_KEY)
        .await
        .map_err(err_str)?
        .unwrap_or_default();
    let eff_key = api_key
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or(stored_key);
    let eff_base = base_url
        .map(|s| s.trim().to_string())
        .unwrap_or(settings.ai.base_url);
    list_models(&eff_base, &eff_key).await.map_err(err_str)
}

#[tauri::command]
pub async fn ai_extract_document(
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
    if bytes.len() > MAX_UPLOAD_BYTES {
        return Err("Tệp quá lớn (tối đa 10 MB).".to_string());
    }
    tokio::task::spawn_blocking(move || {
        extract_file_bytes(&filename, mime_type.as_deref(), &bytes)
    })
    .await
    .map_err(err_str)?
    .map_err(err_str)
}

#[tauri::command]
pub async fn ai_chat_stream(
    state: State<'_, DesktopState>,
    run_id: String,
    request: AiChatRequest,
    on_event: Channel<AiStreamEvent>,
) -> Result<(), String> {
    let settings = state.app.get_settings().await.map_err(err_str)?;
    let api_key = state
        .secrets
        .get(SECRET_AI_API_KEY)
        .await
        .map_err(err_str)?
        .unwrap_or_default();
    if api_key.trim().is_empty() {
        return Err("missing API key — thêm trong Cài đặt (⚙)".to_string());
    }

    let (tx, rx) = watch::channel(false);
    {
        let mut guard = state.active_chats.lock().unwrap();
        guard.insert(run_id.clone(), tx);
    }

    let cfg = AiRuntimeConfig {
        api_key,
        base_url: settings.ai.base_url,
        model: settings.ai.model,
    };

    let res = run_chat_stream(state.app.as_ref(), &cfg, request, rx, |ev| {
        let _ = on_event.send(ev);
    })
    .await;

    {
        let mut guard = state.active_chats.lock().unwrap();
        guard.remove(&run_id);
    }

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
    let tx = {
        let guard = state.active_chats.lock().unwrap();
        guard.get(&run_id).cloned()
    };
    if let Some(sender) = tx {
        let _ = sender.send(true);
    }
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

fn list_drives() -> Vec<String> {
    if cfg!(windows) {
        let drives: Vec<String> = (b'A'..=b'Z')
            .map(|c| format!("{}:\\", c as char))
            .filter(|d| Path::new(d).is_dir())
            .collect();
        if drives.is_empty() {
            vec!["C:\\".to_string()]
        } else {
            drives
        }
    } else {
        vec!["/".to_string()]
    }
}

#[tauri::command]
pub async fn fs_browse(path: String) -> Result<BrowseResponse, String> {
    let q = path.trim().to_string();
    tokio::task::spawn_blocking(move || {
        if q.is_empty() {
            return Ok(BrowseResponse {
                path: String::new(),
                parent: None,
                entries: Vec::new(),
                drives: list_drives(),
            });
        }
        let p = PathBuf::from(&q);
        if !p.is_absolute() {
            return Err("đường dẫn phải là tuyệt đối".to_string());
        }
        if !p.is_dir() {
            return Err("thư mục không tồn tại".to_string());
        }
        let parent = p
            .parent()
            .filter(|par| *par != p.as_path())
            .map(|par| par.to_string_lossy().to_string());

        let dirents = fs::read_dir(&p).map_err(|_| "không mở được thư mục".to_string())?;
        let mut entries = Vec::new();
        for d in dirents.flatten() {
            if !d.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                continue;
            }
            let Ok(name) = d.file_name().into_string() else {
                continue;
            };
            if name.starts_with('.') && name != ".mize" {
                continue;
            }
            let full = d.path();
            let has_pages = full.join("pages").is_dir();
            let has_index = full.join(".mize").join("cache.db").is_file()
                || full.join(".mize").join("index.json").is_file();
            entries.push(BrowseEntry {
                name,
                has_pages,
                has_index,
            });
        }
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(BrowseResponse {
            path: p.to_string_lossy().to_string(),
            parent,
            entries,
            drives: Vec::new(),
        })
    })
    .await
    .map_err(err_str)?
}

#[tauri::command]
pub async fn fs_mkdir(path: String, name: String) -> Result<MkdirOut, String> {
    let trimmed_name = name.trim().to_string();
    if trimmed_name.is_empty()
        || trimmed_name == "."
        || trimmed_name == ".."
        || trimmed_name
            .chars()
            .any(|c| matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || c.is_control())
    {
        return Err("tên thư mục không hợp lệ".to_string());
    }
    let base = PathBuf::from(path.trim());
    if !base.is_absolute() {
        return Err("đường dẫn phải là tuyệt đối".to_string());
    }
    let dir = base.join(&trimmed_name);
    tokio::task::spawn_blocking(move || {
        if dir.exists() {
            return Err("thư mục đã tồn tại".to_string());
        }
        fs::create_dir(&dir).map_err(err_str)?;
        Ok(MkdirOut {
            path: dir.to_string_lossy().to_string(),
        })
    })
    .await
    .map_err(err_str)?
}
