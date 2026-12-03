use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mize_app::CloseSyncOutcome;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Listener, Manager, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tokio::sync::Notify;

use crate::commands::{self, ClosePhase, DesktopState};
use crate::events;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CloseDecision {
    DestroyImmediately,
    IgnoreInFlight,
    HideToTray,
    SyncAndQuit,
}

pub(crate) fn decide_close_action(
    phase: ClosePhase,
    quitting: bool,
    minimize_to_tray: bool,
) -> CloseDecision {
    match phase {
        ClosePhase::ForceClose | ClosePhase::HoldOnce => CloseDecision::DestroyImmediately,
        ClosePhase::Closing => CloseDecision::IgnoreInFlight,
        ClosePhase::Idle => {
            if !quitting && minimize_to_tray {
                CloseDecision::HideToTray
            } else {
                CloseDecision::SyncAndQuit
            }
        }
    }
}

pub(crate) fn close_blocked_reason(outcome: CloseSyncOutcome) -> Option<&'static str> {
    match outcome {
        CloseSyncOutcome::AllowClose => None,
        CloseSyncOutcome::HoldForConflict => Some("conflict"),
        CloseSyncOutcome::HoldForSecrets => Some("secrets"),
    }
}

pub(crate) fn apply_close_request_state(
    close_phase: &Mutex<ClosePhase>,
    quitting_flag: &AtomicBool,
    closing_main_window: &AtomicBool,
    reopen_after_close: &AtomicBool,
    minimize_to_tray: bool,
) -> (CloseDecision, bool) {
    let mut phase_guard = close_phase.lock().unwrap_or_else(|e| e.into_inner());
    let phase = *phase_guard;
    let quitting = quitting_flag.load(Ordering::SeqCst);
    let decision = decide_close_action(phase, quitting, minimize_to_tray);
    let should_exit = match decision {
        CloseDecision::DestroyImmediately => {
            closing_main_window.store(false, Ordering::SeqCst);
            reopen_after_close.store(false, Ordering::SeqCst);
            let exit = phase == ClosePhase::HoldOnce || quitting;
            if phase == ClosePhase::HoldOnce {
                quitting_flag.store(true, Ordering::SeqCst);
                *phase_guard = ClosePhase::ForceClose;
            }
            exit
        }
        CloseDecision::IgnoreInFlight => false,
        CloseDecision::HideToTray | CloseDecision::SyncAndQuit => {
            *phase_guard = ClosePhase::Closing;
            closing_main_window.store(true, Ordering::SeqCst);
            false
        }
    };
    (decision, should_exit)
}

pub(crate) fn commit_post_flush_branch(
    initial_decision: CloseDecision,
    close_phase: &Mutex<ClosePhase>,
    quitting: &AtomicBool,
    hiding_to_tray: &AtomicBool,
) -> bool {
    let _phase_guard = close_phase.lock().unwrap_or_else(|e| e.into_inner());
    let is_real_quit =
        initial_decision == CloseDecision::SyncAndQuit || quitting.load(Ordering::SeqCst);
    if !is_real_quit {
        // Keep close_phase == Closing and closing_main_window == true until destroy() finishes
        // so concurrent tray reopen/close requests defer instead of acting on the dying window.
        hiding_to_tray.store(true, Ordering::SeqCst);
    }
    is_real_quit
}

pub(crate) fn finish_hide_to_tray_cleanup(
    close_phase: &Mutex<ClosePhase>,
    closing_main_window: &AtomicBool,
    hiding_to_tray: &AtomicBool,
) {
    let mut phase_guard = close_phase.lock().unwrap_or_else(|e| e.into_inner());
    if *phase_guard == ClosePhase::Closing {
        *phase_guard = ClosePhase::Idle;
    }
    closing_main_window.store(false, Ordering::SeqCst);
    hiding_to_tray.store(false, Ordering::SeqCst);
}

pub(crate) fn apply_sync_close_outcome(
    outcome: CloseSyncOutcome,
    close_phase: &Mutex<ClosePhase>,
    quitting: &AtomicBool,
    closing_main_window: &AtomicBool,
    reopen_after_close: &AtomicBool,
) -> Option<&'static str> {
    if let Some(reason) = close_blocked_reason(outcome) {
        *close_phase.lock().unwrap_or_else(|e| e.into_inner()) = ClosePhase::HoldOnce;
        // Pre-flight ruling: reset quitting & closing_main_window so resolving conflicts
        // restores normal tray-hide behavior on subsequent X clicks when minimize_to_tray is enabled.
        quitting.store(false, Ordering::SeqCst);
        closing_main_window.store(false, Ordering::SeqCst);
        reopen_after_close.store(false, Ordering::SeqCst);
        Some(reason)
    } else {
        *close_phase.lock().unwrap_or_else(|e| e.into_inner()) = ClosePhase::ForceClose;
        quitting.store(true, Ordering::SeqCst);
        closing_main_window.store(false, Ordering::SeqCst);
        reopen_after_close.store(false, Ordering::SeqCst);
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TrayQuitAction {
    RunWindowlessSync { should_spawn: bool },
    WaitInFlightClose,
    CloseMainWindow,
}

pub(crate) fn plan_tray_quit_action(
    phase_guard: &mut ClosePhase,
    quitting: &AtomicBool,
    reopen_after_close: &AtomicBool,
    hiding_to_tray: &AtomicBool,
    pending_quit_sync: &AtomicBool,
    has_main_window: bool,
) -> TrayQuitAction {
    quitting.store(true, Ordering::SeqCst);
    reopen_after_close.store(false, Ordering::SeqCst);
    if !has_main_window || hiding_to_tray.load(Ordering::SeqCst) {
        let should_spawn = !pending_quit_sync.swap(true, Ordering::SeqCst);
        TrayQuitAction::RunWindowlessSync { should_spawn }
    } else if *phase_guard == ClosePhase::Closing {
        TrayQuitAction::WaitInFlightClose
    } else {
        TrayQuitAction::CloseMainWindow
    }
}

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

fn spawn_windowless_quit_sync(app: &AppHandle, already_claimed: bool) {
    let st = app.state::<DesktopState>();
    if !already_claimed && st.pending_quit_sync.swap(true, Ordering::SeqCst) {
        return;
    }
    let app_c = app.clone();
    drop(tauri::async_runtime::spawn(async move {
        let st = app_c.state::<DesktopState>();
        let _ = st.app.sync_before_close(Duration::from_secs(4)).await;
        st.pending_quit_sync.store(false, Ordering::SeqCst);
        app_c.exit(0);
    }));
}

/// Gives the WebView a short grace window on close so debounced editor saves can flush to disk,
/// then either hides to tray with background sync or runs bounded close sync before quitting.
pub fn attach_main_window_close_flush(win: &WebviewWindow) {
    let win_c = win.clone();
    win.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            let app = win_c.app_handle().clone();
            let state = app.state::<DesktopState>();
            let minimize_to_tray = state.minimize_to_tray.load(Ordering::Relaxed);
            let (decision, should_exit) = apply_close_request_state(
                &state.close_phase,
                &state.quitting,
                &state.closing_main_window,
                &state.reopen_after_close,
                minimize_to_tray,
            );

            api.prevent_close();
            match decision {
                CloseDecision::IgnoreInFlight => return,
                CloseDecision::DestroyImmediately => {
                    let _ = win_c.destroy();
                    if should_exit {
                        app.exit(0);
                    }
                    return;
                }
                CloseDecision::HideToTray | CloseDecision::SyncAndQuit => {}
            }

            let notify = Arc::new(Notify::new());
            let notify_once = notify.clone();
            let listener_id = app.once("mize:close-ready", move |_| {
                notify_once.notify_one();
            });
            let _ = win_c.emit("mize:prepare-close", ());

            let win_destroy = win_c.clone();
            let app_cleanup = app.clone();
            drop(tauri::async_runtime::spawn(async move {
                let _ = tokio::time::timeout(Duration::from_millis(600), notify.notified()).await;
                app_cleanup.unlisten(listener_id);

                let st = app_cleanup.state::<DesktopState>();
                let is_real_quit = commit_post_flush_branch(
                    decision,
                    &st.close_phase,
                    &st.quitting,
                    &st.hiding_to_tray,
                );

                if !is_real_quit {
                    if win_destroy.destroy().is_ok() {
                        // Wait for the event loop to drain the queued Destroy before clearing hiding_to_tray.
                        let destroyed_ack = Arc::new(Notify::new());
                        let ack_c = destroyed_ack.clone();
                        if app_cleanup
                            .run_on_main_thread(move || ack_c.notify_one())
                            .is_ok()
                        {
                            let _ = tokio::time::timeout(
                                Duration::from_millis(250),
                                destroyed_ack.notified(),
                            )
                            .await;
                        }
                    }
                    finish_hide_to_tray_cleanup(
                        &st.close_phase,
                        &st.closing_main_window,
                        &st.hiding_to_tray,
                    );
                    let app_bg = st.app.clone();
                    drop(tauri::async_runtime::spawn(async move {
                        app_bg.sync_background_if_dirty().await;
                    }));
                    if !st.quitting.load(Ordering::SeqCst)
                        && st.reopen_after_close.swap(false, Ordering::SeqCst)
                    {
                        let wants_notif = st
                            .pending_open_ai_notifications
                            .swap(false, Ordering::SeqCst);
                        show_or_recreate_main_window(&app_cleanup, wants_notif);
                    }
                    return;
                }

                let outcome = st.app.sync_before_close(Duration::from_secs(4)).await;
                if let Some(reason) = apply_sync_close_outcome(
                    outcome,
                    &st.close_phase,
                    &st.quitting,
                    &st.closing_main_window,
                    &st.reopen_after_close,
                ) {
                    let _ = app_cleanup.emit(
                        events::EVENT_SYNC_CLOSE_BLOCKED,
                        serde_json::json!({ "reason": reason }),
                    );
                } else {
                    let _ = win_destroy.destroy();
                    app_cleanup.exit(0);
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
        if app_c.state::<DesktopState>().quitting.load(Ordering::SeqCst) {
            return;
        }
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
                let (main_win, action) = {
                    let st = app.state::<DesktopState>();
                    let mut phase_guard =
                        st.close_phase.lock().unwrap_or_else(|e| e.into_inner());
                    let main_win = app.get_webview_window("main");
                    let action = plan_tray_quit_action(
                        &mut phase_guard,
                        &st.quitting,
                        &st.reopen_after_close,
                        &st.hiding_to_tray,
                        &st.pending_quit_sync,
                        main_win.is_some(),
                    );
                    (main_win, action)
                };
                match action {
                    TrayQuitAction::RunWindowlessSync { should_spawn } => {
                        if should_spawn {
                            spawn_windowless_quit_sync(app, true);
                        }
                    }
                    TrayQuitAction::WaitInFlightClose => {}
                    TrayQuitAction::CloseMainWindow => {
                        if !main_win.is_some_and(|win| win.close().is_ok()) {
                            spawn_windowless_quit_sync(app, false);
                        }
                    }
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

    #[test]
    fn decide_close_action_distinguishes_tray_hide_from_real_quit_and_double_close() {
        use crate::commands::ClosePhase;

        // quitting == false, minimize_to_tray == true, phase == Idle -> HideToTray
        assert_eq!(
            decide_close_action(ClosePhase::Idle, false, true),
            CloseDecision::HideToTray
        );
        // quitting == true, minimize_to_tray == true, phase == Idle -> SyncAndQuit
        assert_eq!(
            decide_close_action(ClosePhase::Idle, true, true),
            CloseDecision::SyncAndQuit
        );
        // quitting == false, minimize_to_tray == false, phase == Idle -> SyncAndQuit
        assert_eq!(
            decide_close_action(ClosePhase::Idle, false, false),
            CloseDecision::SyncAndQuit
        );
        // quitting == true, minimize_to_tray == false, phase == Idle -> SyncAndQuit
        assert_eq!(
            decide_close_action(ClosePhase::Idle, true, false),
            CloseDecision::SyncAndQuit
        );
        // phase == HoldOnce -> DestroyImmediately (bấm X lần 2 luôn thoát ngay)
        assert_eq!(
            decide_close_action(ClosePhase::HoldOnce, false, true),
            CloseDecision::DestroyImmediately
        );
        assert_eq!(
            decide_close_action(ClosePhase::HoldOnce, false, false),
            CloseDecision::DestroyImmediately
        );
        assert_eq!(
            decide_close_action(ClosePhase::HoldOnce, true, true),
            CloseDecision::DestroyImmediately
        );
        // phase == ForceClose -> DestroyImmediately
        assert_eq!(
            decide_close_action(ClosePhase::ForceClose, false, true),
            CloseDecision::DestroyImmediately
        );
        assert_eq!(
            decide_close_action(ClosePhase::ForceClose, true, false),
            CloseDecision::DestroyImmediately
        );
        // phase == Closing -> IgnoreInFlight (tránh chạy chồng close sequence)
        assert_eq!(
            decide_close_action(ClosePhase::Closing, false, true),
            CloseDecision::IgnoreInFlight
        );
        assert_eq!(
            decide_close_action(ClosePhase::Closing, true, false),
            CloseDecision::IgnoreInFlight
        );
    }

    #[test]
    fn hold_once_resets_quitting_and_second_close_exits_immediately() {
        let phase = Mutex::new(ClosePhase::Idle);
        let quitting = AtomicBool::new(true); // originated from Tray "quit"
        let closing = AtomicBool::new(false);
        let reopen = AtomicBool::new(true);

        let (decision, should_exit) =
            apply_close_request_state(&phase, &quitting, &closing, &reopen, true);
        assert_eq!(decision, CloseDecision::SyncAndQuit);
        assert!(!should_exit);
        assert_eq!(*phase.lock().unwrap(), ClosePhase::Closing);
        assert!(closing.load(Ordering::SeqCst));

        // Conflict holds window once and clears quitting & closing_main_window.
        let reason = apply_sync_close_outcome(
            CloseSyncOutcome::HoldForConflict,
            &phase,
            &quitting,
            &closing,
            &reopen,
        );
        assert_eq!(reason, Some("conflict"));
        assert_eq!(*phase.lock().unwrap(), ClosePhase::HoldOnce);
        assert!(!quitting.load(Ordering::SeqCst));
        assert!(!closing.load(Ordering::SeqCst));
        assert!(!reopen.load(Ordering::SeqCst));

        // Second X click while still in HoldOnce forces immediate destroy + app exit.
        let (second_decision, second_exit) =
            apply_close_request_state(&phase, &quitting, &closing, &reopen, true);
        assert_eq!(second_decision, CloseDecision::DestroyImmediately);
        assert!(second_exit);
        assert!(quitting.load(Ordering::SeqCst));
        assert_eq!(*phase.lock().unwrap(), ClosePhase::ForceClose);
    }

    #[test]
    fn secrets_block_and_hide_to_tray_escalation_behave_consistently() {
        let phase = Mutex::new(ClosePhase::Closing);
        let quitting = AtomicBool::new(false);
        let closing = AtomicBool::new(true);
        let reopen = AtomicBool::new(false);
        let hiding = AtomicBool::new(false);

        // If Tray "quit" flips quitting=true during 600ms flush, HideToTray escalates to SyncAndQuit.
        quitting.store(true, Ordering::SeqCst);
        let escalated = commit_post_flush_branch(
            CloseDecision::HideToTray,
            &phase,
            &quitting,
            &hiding,
        );
        assert!(escalated);
        assert!(!hiding.load(Ordering::SeqCst));
        assert_eq!(*phase.lock().unwrap(), ClosePhase::Closing);
        assert!(closing.load(Ordering::SeqCst));

        let reason = apply_sync_close_outcome(
            CloseSyncOutcome::HoldForSecrets,
            &phase,
            &quitting,
            &closing,
            &reopen,
        );
        assert_eq!(reason, Some("secrets"));
        assert_eq!(*phase.lock().unwrap(), ClosePhase::HoldOnce);
        assert!(!quitting.load(Ordering::SeqCst));

        // AllowClose transitions to ForceClose + quitting=true.
        assert_eq!(
            apply_sync_close_outcome(
                CloseSyncOutcome::AllowClose,
                &phase,
                &quitting,
                &closing,
                &reopen,
            ),
            None
        );
        assert_eq!(*phase.lock().unwrap(), ClosePhase::ForceClose);
        assert!(quitting.load(Ordering::SeqCst));
    }

    #[test]
    fn hide_to_tray_keeps_closing_until_post_destroy_cleanup() {
        let phase = Mutex::new(ClosePhase::Closing);
        let quitting = AtomicBool::new(false);
        let closing = AtomicBool::new(true);
        let reopen = AtomicBool::new(false);
        let pending = AtomicBool::new(false);
        let hiding = AtomicBool::new(false);

        // Stage 1 (before win_destroy.destroy()): marks hiding_to_tray but keeps Closing state.
        let is_real_quit = commit_post_flush_branch(
            CloseDecision::HideToTray,
            &phase,
            &quitting,
            &hiding,
        );
        assert!(!is_real_quit);
        assert!(hiding.load(Ordering::SeqCst));
        assert_eq!(*phase.lock().unwrap(), ClosePhase::Closing);
        assert!(closing.load(Ordering::SeqCst));

        // Concurrent tray open or second CloseRequested during destroy() must still defer/ignore.
        assert!(try_defer_reopen_while_closing(
            &closing, &reopen, &pending, true
        ));
        assert!(reopen.load(Ordering::SeqCst));
        assert!(pending.load(Ordering::SeqCst));
        assert_eq!(
            decide_close_action(*phase.lock().unwrap(), false, true),
            CloseDecision::IgnoreInFlight
        );

        // Stage 2 (after destroy completes): restores Idle, clears closing_main_window and hiding_to_tray.
        finish_hide_to_tray_cleanup(&phase, &closing, &hiding);
        assert_eq!(*phase.lock().unwrap(), ClosePhase::Idle);
        assert!(!closing.load(Ordering::SeqCst));
        assert!(!hiding.load(Ordering::SeqCst));

        // Unconditionally clears hiding_to_tray even if called from error fallback, and preserves ForceClose.
        let forced_phase = Mutex::new(ClosePhase::ForceClose);
        let forced_closing = AtomicBool::new(true);
        let forced_hiding = AtomicBool::new(true);
        finish_hide_to_tray_cleanup(&forced_phase, &forced_closing, &forced_hiding);
        assert_eq!(*forced_phase.lock().unwrap(), ClosePhase::ForceClose);
        assert!(!forced_closing.load(Ordering::SeqCst));
        assert!(!forced_hiding.load(Ordering::SeqCst));
    }

    #[test]
    fn plan_tray_quit_action_covers_windowless_in_flight_and_open_window_cases() {
        // 1a. Windowless (no main window) -> RunWindowlessSync { should_spawn: true }, claims pending_quit_sync
        let mut phase = ClosePhase::Idle;
        let quitting = AtomicBool::new(false);
        let reopen = AtomicBool::new(true);
        let hiding = AtomicBool::new(false);
        let pending_quit_sync = AtomicBool::new(false);
        assert_eq!(
            plan_tray_quit_action(
                &mut phase,
                &quitting,
                &reopen,
                &hiding,
                &pending_quit_sync,
                false
            ),
            TrayQuitAction::RunWindowlessSync { should_spawn: true }
        );
        assert!(quitting.load(Ordering::SeqCst));
        assert!(!reopen.load(Ordering::SeqCst));
        assert!(pending_quit_sync.load(Ordering::SeqCst));

        // 1b. Second click while pending_quit_sync is already claimed -> should_spawn: false
        assert_eq!(
            plan_tray_quit_action(
                &mut phase,
                &quitting,
                &reopen,
                &hiding,
                &pending_quit_sync,
                false
            ),
            TrayQuitAction::RunWindowlessSync { should_spawn: false }
        );

        // 1c. Main window still present in manager but hiding_to_tray already committed -> RunWindowlessSync
        let mut phase_hiding = ClosePhase::Closing;
        let quitting_hiding = AtomicBool::new(false);
        let reopen_hiding = AtomicBool::new(true);
        let hiding_active = AtomicBool::new(true);
        let pending_hiding = AtomicBool::new(false);
        assert_eq!(
            plan_tray_quit_action(
                &mut phase_hiding,
                &quitting_hiding,
                &reopen_hiding,
                &hiding_active,
                &pending_hiding,
                true
            ),
            TrayQuitAction::RunWindowlessSync { should_spawn: true }
        );
        assert!(quitting_hiding.load(Ordering::SeqCst));
        assert!(!reopen_hiding.load(Ordering::SeqCst));
        assert!(pending_hiding.load(Ordering::SeqCst));

        // 2. Main window open, !hiding_to_tray, Closing -> WaitInFlightClose (does not claim pending_quit_sync)
        let mut phase_closing = ClosePhase::Closing;
        let quitting_closing = AtomicBool::new(false);
        let reopen_closing = AtomicBool::new(true);
        let hiding_false = AtomicBool::new(false);
        let pending_closing = AtomicBool::new(false);
        assert_eq!(
            plan_tray_quit_action(
                &mut phase_closing,
                &quitting_closing,
                &reopen_closing,
                &hiding_false,
                &pending_closing,
                true
            ),
            TrayQuitAction::WaitInFlightClose
        );
        assert!(quitting_closing.load(Ordering::SeqCst));
        assert!(!reopen_closing.load(Ordering::SeqCst));
        assert!(!pending_closing.load(Ordering::SeqCst));

        // 3. Main window open, !hiding_to_tray, Idle / HoldOnce / ForceClose -> CloseMainWindow
        for initial_phase in [ClosePhase::Idle, ClosePhase::HoldOnce, ClosePhase::ForceClose] {
            let mut p = initial_phase;
            let q = AtomicBool::new(false);
            let r = AtomicBool::new(true);
            let h = AtomicBool::new(false);
            let pqs = AtomicBool::new(false);
            assert_eq!(
                plan_tray_quit_action(&mut p, &q, &r, &h, &pqs, true),
                TrayQuitAction::CloseMainWindow
            );
            assert!(q.load(Ordering::SeqCst));
            assert!(!r.load(Ordering::SeqCst));
            assert!(!pqs.load(Ordering::SeqCst));
        }
    }
}
