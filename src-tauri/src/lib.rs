mod android_bridge;
mod commands;
mod events;
mod keychain;
mod os_notify;
mod pdf_render;
mod protocol;
#[cfg(desktop)]
mod tray;
mod update;

use std::fs;
#[cfg(any(desktop, test))]
use std::path::Path;
use std::path::PathBuf;
#[cfg(desktop)]
use std::sync::atomic::Ordering;
use std::sync::Arc;

use tauri::Manager;

use mize_app::MizeApp;
use mize_domain::SecretStore;

use commands::DesktopState;
use events::TauriEventSink;
use keychain::KeychainSecretStore;
use pdf_render::TauriDocumentRenderer;

#[derive(Debug, Clone, PartialEq, Eq)]
struct DataDirResolution {
    dir: PathBuf,
    single_dir_mode: bool,
}

#[cfg(any(desktop, test))]
fn looks_like_workspace(dir: &Path) -> bool {
    dir.join("pages").is_dir() && dir.join("package.json").is_file()
}

#[cfg(any(desktop, test))]
fn resolve_against_cwd(raw: &str, cwd: Option<&Path>) -> PathBuf {
    let p = PathBuf::from(raw);
    if p.is_absolute() {
        p
    } else if let Some(base) = cwd {
        base.join(p)
    } else {
        p
    }
}

#[cfg(any(desktop, test))]
fn parse_cli_data_dir(args: &[String]) -> Option<String> {
    let mut i = 1usize;
    while i < args.len() {
        let arg = &args[i];
        if let Some(val) = arg.strip_prefix("--data-dir=") {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        } else if arg == "--data-dir" || arg == "-d" {
            if let Some(next) = args.get(i + 1) {
                let trimmed = next.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
            i += 1;
        }
        i += 1;
    }
    None
}

#[cfg(any(desktop, test))]
fn resolve_data_dir_from(
    args: &[String],
    env_data_dir: Option<&str>,
    appimage_env: Option<&str>,
    current_exe: Option<&Path>,
    cwd: Option<&Path>,
    fallback_app_data_dir: PathBuf,
) -> DataDirResolution {
    if let Some(cli_val) = parse_cli_data_dir(args) {
        return DataDirResolution {
            dir: resolve_against_cwd(&cli_val, cwd),
            single_dir_mode: true,
        };
    }

    if let Some(env_val) = env_data_dir.map(str::trim).filter(|s| !s.is_empty()) {
        return DataDirResolution {
            dir: resolve_against_cwd(env_val, cwd),
            single_dir_mode: true,
        };
    }

    let launcher_dir = appimage_env
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|p| Path::new(p).parent())
        .or_else(|| current_exe.and_then(|p| p.parent()));

    if let Some(base) = launcher_dir {
        let portable = base.join("mize-data");
        if portable.is_dir() {
            return DataDirResolution {
                dir: portable,
                single_dir_mode: true,
            };
        }
    }

    if let Some(cwd_path) = cwd {
        if looks_like_workspace(cwd_path) {
            return DataDirResolution {
                dir: cwd_path.to_path_buf(),
                single_dir_mode: false,
            };
        }
        if let Some(parent) = cwd_path.parent() {
            if looks_like_workspace(parent) {
                return DataDirResolution {
                    dir: parent.to_path_buf(),
                    single_dir_mode: false,
                };
            }
        }
    }

    DataDirResolution {
        dir: fallback_app_data_dir,
        single_dir_mode: false,
    }
}

#[cfg(desktop)]
fn resolve_config_dir(app: &tauri::AppHandle) -> DataDirResolution {
    let args: Vec<String> = std::env::args().collect();
    let env_data_dir = std::env::var("MIZE_DATA_DIR").ok();
    let appimage_env = std::env::var("APPIMAGE").ok();
    let current_exe = std::env::current_exe().ok();
    let cwd = std::env::current_dir().ok();
    let fallback = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("mize-notion"));

    let resolved = resolve_data_dir_from(
        &args,
        env_data_dir.as_deref(),
        appimage_env.as_deref(),
        current_exe.as_deref(),
        cwd.as_deref(),
        fallback,
    );
    let _ = fs::create_dir_all(&resolved.dir);
    resolved
}

#[cfg(mobile)]
fn resolve_config_dir(app: &tauri::AppHandle) -> DataDirResolution {
    let dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("mize-notion"));
    let _ = fs::create_dir_all(&dir);
    DataDirResolution {
        dir,
        single_dir_mode: true,
    }
}

struct TauriNetworkMeteredPort<R: tauri::Runtime>(tauri::AppHandle<R>);

#[async_trait::async_trait]
impl<R: tauri::Runtime> mize_domain::NetworkMeteredPort for TauriNetworkMeteredPort<R> {
    async fn is_metered(&self) -> bool {
        android_bridge::is_network_metered(&self.0).await
    }
}

#[cfg(any(desktop, test))]
fn should_prevent_exit_on_request(
    quitting: bool,
    minimize_to_tray: bool,
    pending_quit_sync: bool,
) -> bool {
    pending_quit_sync || (!quitting && minimize_to_tray)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(android_bridge::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init());

    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_dialog::init());

    builder
        .register_uri_scheme_protocol("mize-media", |ctx, req| {
            let state = ctx.app_handle().state::<DesktopState>();
            protocol::handle_mize_media(state.app.as_ref(), req)
        })
        .setup(|app| {
            let handle = app.handle().clone();
            let resolved = resolve_config_dir(&handle);
            let keychain_store = Arc::new(KeychainSecretStore::new_with_app(
                &resolved.dir,
                resolved.single_dir_mode,
                Some(handle.clone()),
            ));
            #[cfg(mobile)]
            tauri::async_runtime::block_on(keychain_store.migrate_legacy_plaintext_on_startup());
            let secrets: Arc<dyn SecretStore> = keychain_store;
            let sink = Arc::new(TauriEventSink::new(handle.clone()));
            let pdf_renderer = Arc::new(TauriDocumentRenderer::new(handle.clone()));

            let mize_app = Arc::new(tauri::async_runtime::block_on(
                MizeApp::open_with_renderer(resolved.dir, secrets, sink, pdf_renderer.clone()),
            )?);
            #[cfg(mobile)]
            os_notify::init_mobile_notifications(&handle);
            tauri::async_runtime::block_on(
                mize_app.register_notification_channel(Arc::new(os_notify::OsNotificationChannel::new(
                    mize_app.clone(),
                    handle.clone(),
                ))),
            );
            tauri::async_runtime::block_on(
                mize_app.register_network_port(Arc::new(TauriNetworkMeteredPort(handle.clone()))),
            );
            let initial_tray = tauri::async_runtime::block_on(mize_app.get_settings())
                .map(|s| s.notifications.minimize_to_tray)
                .unwrap_or(false);
            #[cfg(desktop)]
            let root = tauri::async_runtime::block_on(mize_app.current_root());
            tauri::async_runtime::spawn(mize_app::run_auto_sync_loop(mize_app.clone()));
            tauri::async_runtime::spawn(mize_app::run_reminder_loop(mize_app.clone()));
            let state = DesktopState::new(mize_app, pdf_renderer, initial_tray);
            #[cfg(desktop)]
            state.restart_watcher(&root);
            app.manage(state);
            #[cfg(desktop)]
            {
                if let Err(e) = tray::setup_tray(app) {
                    eprintln!("tray setup failed: {e}");
                }
                if let Some(win) = app.get_webview_window("main") {
                    let is_dark = matches!(win.theme(), Ok(tauri::Theme::Dark));
                    commands::settings::apply_window_theme(&win, is_dark);
                    tray::attach_main_window_close_flush(&win);
                }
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
            commands::pages::pages_list_templates,
            commands::pages::pages_create_from_template,
            commands::pages::pages_apply_template,
            commands::pages::pages_clone_builtin_template,
            commands::pages::pages_save_as_template,
            commands::media::media_save,
            commands::media::media_scan_unused,
            commands::media::media_delete_unused,
            commands::media::media_list_page_assets,
            commands::settings::settings_get,
            commands::settings::settings_update,
            commands::settings::fs_browse,
            commands::settings::fs_mkdir,
            commands::settings::open_external_url,
            commands::settings::window_set_theme,
            commands::settings::app_platform_info,
            update::app_check_android_update,
            commands::mobile::mobile_consume_pending_intents,
            commands::mobile::mobile_read_shared_file,
            commands::mobile::mobile_biometric_status,
            commands::mobile::mobile_biometric_authenticate,
            commands::ai::ai_has_key,
            commands::ai::ai_list_models,
            commands::ai::ai_extract_document,
            commands::ai::ai_chat_stream,
            commands::ai::ai_chat_abort,
            commands::ai::chat_history_load,
            commands::ai::chat_history_save,
            commands::ai::chat_sessions_list,
            commands::ai::chat_session_load,
            commands::ai::chat_session_save,
            commands::ai::chat_session_delete,
            commands::ai::chat_file_cache_put,
            commands::ai::chat_file_read_bytes,
            commands::ai::chat_cache_stats,
            commands::ai::chat_cache_clear,
            commands::ai::ai_render_pdf_response,
            commands::sync::sync_get_state,
            commands::sync::sync_now,
            commands::sync::sync_on_resume,
            commands::sync::sync_on_background,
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
            commands::sync::sync_on_focus,
            commands::sync::sync_list_page_versions,
            commands::sync::sync_get_page_version_diff,
            commands::sync::sync_restore_page_version,
            commands::sync::app_force_close,
            commands::sync::app_reset_close_hold,
            commands::notifications::notifications_snapshot,
            commands::notifications::notifications_upsert_reminder,
            commands::notifications::notifications_snooze,
            commands::notifications::notifications_dismiss,
            commands::notifications::notifications_dismiss_all,
            commands::notifications::notifications_ack_popup,
            commands::notifications::notifications_delete,
            commands::notifications::notifications_schedule_test,
            commands::notifications::notifications_permission_state,
            commands::notifications::notifications_request_permission,
            commands::notifications::notifications_open_settings,
            commands::notifications::notifications_consume_open_target,
            commands::notifications::tray_consume_open_notifications,
            commands::tasks::tasks_list,
            commands::tasks::tasks_get,
            commands::tasks::tasks_create,
            commands::tasks::tasks_update,
            commands::tasks::tasks_toggle,
            commands::tasks::tasks_reschedule_overdue,
            commands::tasks::tasks_delete,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Mize-Notion")
        .run(
            |#[cfg_attr(mobile, allow(unused_variables))] app_handle,
             #[cfg_attr(mobile, allow(unused_variables))] event| {
                #[cfg(desktop)]
                match event {
                    tauri::RunEvent::ExitRequested { api, code, .. } if code.is_none() => {
                        let st = app_handle.state::<DesktopState>();
                        if should_prevent_exit_on_request(
                            st.quitting.load(Ordering::SeqCst),
                            st.minimize_to_tray.load(Ordering::Relaxed),
                            st.pending_quit_sync.load(Ordering::SeqCst),
                        ) {
                            api.prevent_exit();
                        }
                    }
                    #[cfg(target_os = "macos")]
                    tauri::RunEvent::Reopen {
                        has_visible_windows: false,
                        ..
                    } => {
                        tray::show_or_recreate_main_window(app_handle, false);
                    }
                    _ => {}
                }
            },
        );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "mize-resolve-test-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn cli_data_dir_space_and_equals_forms() {
        let cwd = PathBuf::from("/tmp/work");
        let fallback = PathBuf::from("/tmp/fallback");

        let res1 = resolve_data_dir_from(
            &[
                "mize".into(),
                "--some-gtk-flag".into(),
                "--data-dir".into(),
                "notes-here".into(),
            ],
            Some("/tmp/env"),
            None,
            None,
            Some(&cwd),
            fallback.clone(),
        );
        assert_eq!(
            res1,
            DataDirResolution {
                dir: cwd.join("notes-here"),
                single_dir_mode: true,
            }
        );

        let abs = std::env::temp_dir().join("mize-abs-dir");
        let res2 = resolve_data_dir_from(
            &["mize".into(), format!("--data-dir={}", abs.display())],
            None,
            None,
            None,
            Some(&cwd),
            fallback,
        );
        assert_eq!(
            res2,
            DataDirResolution {
                dir: abs,
                single_dir_mode: true,
            }
        );
    }

    #[test]
    fn env_data_dir_overrides_portable_and_fallback() {
        let cwd = PathBuf::from("/tmp/work");
        let fallback = PathBuf::from("/tmp/fallback");
        let res = resolve_data_dir_from(
            &["mize".into()],
            Some("custom-dir"),
            None,
            None,
            Some(&cwd),
            fallback,
        );
        assert_eq!(
            res,
            DataDirResolution {
                dir: cwd.join("custom-dir"),
                single_dir_mode: true,
            }
        );
    }

    #[test]
    fn portable_sibling_mize_data_used_when_present() {
        let base = temp_dir("portable");
        let portable = base.join("mize-data");
        fs::create_dir_all(&portable).unwrap();
        let appimage_path = base.join("Mize-Notion.AppImage");
        let fallback = base.join("fallback");

        let res = resolve_data_dir_from(
            &["mize".into()],
            None,
            Some(appimage_path.to_str().unwrap()),
            None,
            None,
            fallback,
        );
        assert_eq!(
            res,
            DataDirResolution {
                dir: portable,
                single_dir_mode: true,
            }
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn falls_back_to_app_data_dir_when_unconfigured() {
        let base = temp_dir("fallback");
        let fallback = base.join("app_data");
        let exe = base.join("bin").join("mize-desktop");

        let res = resolve_data_dir_from(
            &["mize".into()],
            None,
            None,
            Some(&exe),
            Some(&base),
            fallback.clone(),
        );
        assert_eq!(
            res,
            DataDirResolution {
                dir: fallback,
                single_dir_mode: false,
            }
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn exit_request_is_prevented_for_tray_or_pending_quit_sync() {
        assert!(should_prevent_exit_on_request(false, true, false));
        assert!(!should_prevent_exit_on_request(true, true, false));
        assert!(should_prevent_exit_on_request(true, true, true));
        assert!(!should_prevent_exit_on_request(false, false, false));
        assert!(should_prevent_exit_on_request(false, false, true));
    }
}
