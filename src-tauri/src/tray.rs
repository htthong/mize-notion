use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Listener, Manager, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tokio::sync::Notify;

use crate::commands::{self, DesktopState};

struct ResetCreatingGuard(AppHandle);

impl Drop for ResetCreatingGuard {
    fn drop(&mut self) {
        self.0
            .state::<DesktopState>()
            .creating_main_window
            .store(false, Ordering::SeqCst);
    }
}

/// Claims the single-creator slot for recreating the `"main"` window.
/// Always upgrades `pending_open` to `true` when `open_notifications` is requested,
/// and returns `Some(prev_pending)` only if the caller won the creation race.
pub(crate) fn try_begin_window_create(
    creating: &AtomicBool,
    pending_open: &AtomicBool,
    open_notifications: bool,
) -> Option<bool> {
    let prev_pending = if open_notifications {
        pending_open.swap(true, Ordering::SeqCst)
    } else {
        pending_open.load(Ordering::SeqCst)
    };
    if creating
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
    {
        Some(prev_pending)
    } else {
        None
    }
}

/// Restores `pending_open` to `false` when window creation fails or an existing window took over,
/// preserving `true` if a prior or concurrent request already asked to open notifications.
pub(crate) fn rollback_pending_open(
    pending_open: &AtomicBool,
    open_notifications: bool,
    prev_pending: bool,
) {
    if open_notifications && !prev_pending {
        pending_open.store(false, Ordering::SeqCst);
    }
}

pub(crate) fn try_defer_reopen_while_closing(
    closing: &AtomicBool,
    reopen_after_close: &AtomicBool,
    pending_open: &AtomicBool,
    open_notifications: bool,
) -> bool {
    if !closing.load(Ordering::SeqCst) {
        return false;
    }
    if open_notifications {
        pending_open.store(true, Ordering::SeqCst);
    }
    reopen_after_close.store(true, Ordering::SeqCst);
    if closing.load(Ordering::SeqCst) {
        return true;
    }
    !reopen_after_close.swap(false, Ordering::SeqCst)
}

fn focus_existing_main_window(app: &AppHandle, win: &WebviewWindow, open_notifications: bool) {
    let _ = win.unminimize();
    let _ = win.show();
    let _ = win.set_focus();
    if open_notifications {
        let _ = app.emit("tray:open-ai-notifications", ());
    }
}

/// Gives the WebView a short grace window on close so debounced editor saves can flush to disk.
pub fn attach_main_window_close_flush(win: &WebviewWindow) {
    let win_c = win.clone();
    win.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            let app = win_c.app_handle().clone();
            let state = app.state::<DesktopState>();
            if state
                .closing_main_window
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_err()
            {
                api.prevent_close();
                return;
            }
            api.prevent_close();

            let notify = Arc::new(Notify::new());
            let notify_once = notify.clone();
            let listener_id = app.once("mize:close-ready", move |_| {
                notify_once.notify_one();
            });
            let _ = win_c.emit("mize:prepare-close", ());

            let win_destroy = win_c.clone();
            let app_cleanup = app.clone();
            drop(tauri::async_runtime::spawn(async move {
                let _ = tokio::time::timeout(Duration::from_millis(350), notify.notified()).await;
                app_cleanup.unlisten(listener_id);
                let _ = win_destroy.destroy();
                let st = app_cleanup.state::<DesktopState>();
                st.closing_main_window.store(false, Ordering::SeqCst);
                if !st.quitting.load(Ordering::SeqCst)
                    && st.reopen_after_close.swap(false, Ordering::SeqCst)
                {
                    let wants_notif = st
                        .pending_open_ai_notifications
                        .swap(false, Ordering::SeqCst);
                    show_or_recreate_main_window(&app_cleanup, wants_notif);
                }
            }));
        }
    });
}

pub fn show_or_recreate_main_window(app: &AppHandle, open_notifications: bool) {
    let state = app.state::<DesktopState>();
    if state.quitting.load(Ordering::SeqCst) {
        return;
    }
    if try_defer_reopen_while_closing(
        &state.closing_main_window,
        &state.reopen_after_close,
        &state.pending_open_ai_notifications,
        open_notifications,
    ) {
        return;
    }

    if let Some(win) = app.get_webview_window("main") {
        let wants_notif = open_notifications
            || state
                .pending_open_ai_notifications
                .swap(false, Ordering::SeqCst);
        focus_existing_main_window(app, &win, wants_notif);
        return;
    }

    let Some(prev_pending) = try_begin_window_create(
        &state.creating_main_window,
        &state.pending_open_ai_notifications,
        open_notifications,
    ) else {
        return;
    };

    let app_c = app.clone();
    // Create WebView2 off the main event loop thread to avoid `wry#583` deadlocks on Windows.
    drop(tauri::async_runtime::spawn_blocking(move || {
        let _guard = ResetCreatingGuard(app_c.clone());
        if let Some(win) = app_c.get_webview_window("main") {
            let state = app_c.state::<DesktopState>();
            let wants_notif = open_notifications
                || state
                    .pending_open_ai_notifications
                    .swap(false, Ordering::SeqCst);
            focus_existing_main_window(&app_c, &win, wants_notif);
            return;
        }

        let built = app_c
            .config()
            .app
            .windows
            .first()
            .and_then(|win_cfg| WebviewWindowBuilder::from_config(&app_c, win_cfg).ok())
            .and_then(|builder| builder.build().ok());

        if let Some(win) = built {
            let is_dark = matches!(win.theme(), Ok(tauri::Theme::Dark));
            commands::settings::apply_window_theme(&win, is_dark);
            attach_main_window_close_flush(&win);
            let _ = win.set_focus();
        } else {
            let state = app_c.state::<DesktopState>();
            rollback_pending_open(
                &state.pending_open_ai_notifications,
                open_notifications,
                prev_pending,
            );
        }
    }));
}

pub fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let open_item = MenuItem::with_id(app, "open", "Mở Mize", true, None::<&str>)?;
    let notif_item = MenuItem::with_id(app, "notifications", "Xem thông báo AI", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "Thoát hoàn toàn", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open_item, &notif_item, &quit_item])?;

    let mut builder = TrayIconBuilder::with_id("mize-tray")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("Mize-Notion");
    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_or_recreate_main_window(app, false),
            "notifications" => show_or_recreate_main_window(app, true),
            "quit" => {
                let st = app.state::<DesktopState>();
                st.quitting.store(true, Ordering::SeqCst);
                st.reopen_after_close.store(false, Ordering::SeqCst);
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.close();
                    let app_fallback = app.clone();
                    drop(tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(600)).await;
                        app_fallback.exit(0);
                    }));
                } else {
                    app.exit(0);
                }
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle().clone();
                drop(tauri::async_runtime::spawn(async move {
                    let has_unread = app
                        .state::<DesktopState>()
                        .app
                        .notifications_snapshot()
                        .await
                        .map(|s| !s.unread.is_empty())
                        .unwrap_or(false);
                    show_or_recreate_main_window(&app, has_unread);
                }));
            }
        })
        .build(app)?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn try_begin_window_create_guards_concurrent_calls_and_preserves_notifications() {
        let creating = AtomicBool::new(false);
        let pending = AtomicBool::new(false);

        assert_eq!(try_begin_window_create(&creating, &pending, false), Some(false));
        assert!(creating.load(Ordering::SeqCst));
        assert!(!pending.load(Ordering::SeqCst));

        // Second overlapping click wants notifications while window build is still running.
        assert_eq!(try_begin_window_create(&creating, &pending, true), None);
        assert!(pending.load(Ordering::SeqCst));

        // Build failure rollback clears `pending` only when prev_pending was false and caller set it.
        let creating2 = AtomicBool::new(false);
        let pending2 = AtomicBool::new(false);
        let prev = try_begin_window_create(&creating2, &pending2, true).unwrap();
        assert!(!prev);
        assert!(pending2.load(Ordering::SeqCst));
        rollback_pending_open(&pending2, true, prev);
        assert!(!pending2.load(Ordering::SeqCst));

        // If pending was already true prior to the failed attempt, rollback preserves it.
        pending2.store(true, Ordering::SeqCst);
        rollback_pending_open(&pending2, true, true);
        assert!(pending2.load(Ordering::SeqCst));
    }

    #[test]
    fn try_defer_reopen_while_closing_records_deferred_reopen_and_notifications() {
        let closing = AtomicBool::new(false);
        let reopen = AtomicBool::new(false);
        let pending = AtomicBool::new(false);

        assert!(!try_defer_reopen_while_closing(
            &closing, &reopen, &pending, true
        ));
        assert!(!reopen.load(Ordering::SeqCst));
        assert!(!pending.load(Ordering::SeqCst));

        closing.store(true, Ordering::SeqCst);
        assert!(try_defer_reopen_while_closing(
            &closing, &reopen, &pending, false
        ));
        assert!(reopen.load(Ordering::SeqCst));
        assert!(!pending.load(Ordering::SeqCst));

        assert!(try_defer_reopen_while_closing(
            &closing, &reopen, &pending, true
        ));
        assert!(reopen.load(Ordering::SeqCst));
        assert!(pending.load(Ordering::SeqCst));
    }
}
