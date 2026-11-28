mod commands;
mod events;
mod keychain;
mod protocol;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use tauri::Manager;

use mize_app::MizeApp;
use mize_domain::SecretStore;

use commands::DesktopState;
use events::TauriEventSink;
use keychain::KeychainSecretStore;

fn looks_like_workspace(dir: &Path) -> bool {
    dir.join("pages").is_dir() && dir.join("package.json").is_file()
}

fn resolve_config_dir(app: &tauri::AppHandle) -> PathBuf {
    if let Ok(cwd) = std::env::current_dir() {
        if looks_like_workspace(&cwd) {
            return cwd;
        }
        if let Some(parent) = cwd.parent() {
            if looks_like_workspace(parent) {
                return parent.to_path_buf();
            }
        }
    }
    let data_dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("mize-notion"));
    let _ = fs::create_dir_all(&data_dir);
    data_dir
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .register_uri_scheme_protocol("mize-media", |ctx, req| {
            let state = ctx.app_handle().state::<DesktopState>();
            protocol::handle_mize_media(state.app.as_ref(), req)
        })
        .setup(|app| {
            let handle = app.handle().clone();
            let config_dir = resolve_config_dir(&handle);
            let secrets: Arc<dyn SecretStore> = Arc::new(KeychainSecretStore);
            let sink = Arc::new(TauriEventSink::new(handle));

            let mize_app = Arc::new(tauri::async_runtime::block_on(MizeApp::open(
                config_dir,
                secrets.clone(),
                sink,
            ))?);
            let root = tauri::async_runtime::block_on(mize_app.current_root());
            let state = DesktopState::new(mize_app, secrets);
            state.restart_watcher(&root);
            app.manage(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::pages_list,
            commands::pages_create,
            commands::pages_get,
            commands::pages_update,
            commands::pages_delete,
            commands::pages_restore,
            commands::pages_rebuild,
            commands::pages_search,
            commands::media_save,
            commands::media_scan_unused,
            commands::media_delete_unused,
            commands::settings_get,
            commands::settings_update,
            commands::fs_browse,
            commands::fs_mkdir,
            commands::ai_has_key,
            commands::ai_list_models,
            commands::ai_extract_document,
            commands::ai_chat_stream,
            commands::ai_chat_abort,
            commands::chat_history_load,
            commands::chat_history_save,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Mize-Notion Desktop");
}
