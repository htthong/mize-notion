pub mod ai;
pub mod media;
pub mod mobile;
pub mod notifications;
pub mod pages;
pub mod settings;
pub mod sync;
pub mod tasks;

use std::collections::VecDeque;
use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use mize_app::MizeApp;
#[cfg(desktop)]
use mize_app::WorkspaceWatcher;

use crate::android_bridge::AndroidPendingIntent;
use crate::pdf_render::TauriDocumentRenderer;

#[cfg(any(desktop, test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClosePhase {
    Idle,
    Closing,
    HoldOnce,
    ForceClose,
}

pub struct DesktopState {
    pub app: Arc<MizeApp>,
    pub pdf_renderer: Arc<TauriDocumentRenderer>,
    #[cfg(desktop)]
    watcher: Mutex<Option<WorkspaceWatcher>>,
    #[cfg(desktop)]
    pub quitting: AtomicBool,
    pub minimize_to_tray: AtomicBool,
    pub pending_open_ai_notifications: AtomicBool,
    pub pending_notification_taps: Mutex<VecDeque<i32>>,
    pub pending_mobile_intents: Mutex<VecDeque<AndroidPendingIntent>>,
    #[cfg(desktop)]
    pub creating_main_window: AtomicBool,
    #[cfg(desktop)]
    pub closing_main_window: AtomicBool,
    #[cfg(desktop)]
    pub reopen_after_close: AtomicBool,
    #[cfg(desktop)]
    pub close_phase: Mutex<ClosePhase>,
    #[cfg(desktop)]
    pub(crate) hiding_to_tray: AtomicBool,
    #[cfg(desktop)]
    pub(crate) pending_quit_sync: AtomicBool,
}

impl DesktopState {
    pub fn new(
        app: Arc<MizeApp>,
        pdf_renderer: Arc<TauriDocumentRenderer>,
        minimize_to_tray: bool,
    ) -> Self {
        Self {
            app,
            pdf_renderer,
            #[cfg(desktop)]
            watcher: Mutex::new(None),
            #[cfg(desktop)]
            quitting: AtomicBool::new(false),
            minimize_to_tray: AtomicBool::new(minimize_to_tray),
            pending_open_ai_notifications: AtomicBool::new(false),
            pending_notification_taps: Mutex::new(VecDeque::new()),
            pending_mobile_intents: Mutex::new(VecDeque::new()),
            #[cfg(desktop)]
            creating_main_window: AtomicBool::new(false),
            #[cfg(desktop)]
            closing_main_window: AtomicBool::new(false),
            #[cfg(desktop)]
            reopen_after_close: AtomicBool::new(false),
            #[cfg(desktop)]
            close_phase: Mutex::new(ClosePhase::Idle),
            #[cfg(desktop)]
            hiding_to_tray: AtomicBool::new(false),
            #[cfg(desktop)]
            pending_quit_sync: AtomicBool::new(false),
        }
    }

    #[cfg(desktop)]
    pub fn restart_watcher(&self, root: &Path) {
        let app_c = self.app.clone();
        let next = WorkspaceWatcher::start(root, move |paths| {
            let app_inner = app_c.clone();
            tauri::async_runtime::spawn(async move {
                let _ = app_inner.handle_external_fs_change(paths).await;
            });
        })
        .ok();
        let mut guard = self.watcher.lock().unwrap_or_else(|e| e.into_inner());
        *guard = next;
    }

    #[cfg(mobile)]
    pub fn restart_watcher(&self, _root: &Path) {}
}

pub(crate) fn err_str<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}
