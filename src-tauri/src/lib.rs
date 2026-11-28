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
                secrets,
                sink,
            ))?);
            let root = tauri::async_runtime::block_on(mize_app.current_root());
            tauri::async_runtime::spawn(mize_app::run_auto_sync_loop(mize_app.clone()));
            let state = DesktopState::new(mize_app);
            state.restart_watcher(&root);
            app.manage(state);
            if let Some(win) = app.get_webview_window("main") {
                let is_dark = matches!(win.theme(), Ok(tauri::Theme::Dark));
                commands::settings::apply_window_theme(&win, is_dark);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::pages::pages_list,
            commands::pages::pages_create,
            commands::pages::pages_get,
            commands::pages::pages_update,
            commands::pages::pages_delete,
            commands::pages::pages_restore,
            commands::pages::pages_rebuild,
            commands::pages::pages_search,
            commands::media::media_save,
            commands::media::media_scan_unused,
            commands::media::media_delete_unused,
            commands::settings::settings_get,
            commands::settings::settings_update,
            commands::settings::fs_browse,
            commands::settings::fs_mkdir,
            commands::settings::open_external_url,
            commands::settings::window_set_theme,
            commands::ai::ai_has_key,
            commands::ai::ai_list_models,
            commands::ai::ai_extract_document,
            commands::ai::ai_chat_stream,
            commands::ai::ai_chat_abort,
            commands::ai::chat_history_load,
            commands::ai::chat_history_save,
            commands::sync::sync_get_state,
            commands::sync::sync_now,
            commands::sync::sync_resolve_conflict,
            commands::sync::sync_get_conflict_diff,
            commands::sync::sync_github_list_repos,
            commands::sync::sync_github_verify,
            commands::sync::sync_github_get_user,
            commands::sync::sync_github_login_token,
            commands::sync::sync_github_logout,
            commands::sync::sync_github_create_repo,
            commands::sync::sync_github_device_start,
            commands::sync::sync_github_device_poll,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Mize-Notion Desktop");
}
