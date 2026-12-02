pub mod ai;
pub mod media;
pub mod notifications;
pub mod pages;
pub mod settings;
pub mod sync;
pub mod tasks;

use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use mize_app::{MizeApp, WorkspaceWatcher};

use crate::pdf_render::TauriDocumentRenderer;

pub struct DesktopState {
    pub app: Arc<MizeApp>,
    pub pdf_renderer: Arc<TauriDocumentRenderer>,
    watcher: Mutex<Option<WorkspaceWatcher>>,
    pub quitting: AtomicBool,
    pub minimize_to_tray: AtomicBool,
    pub pending_open_ai_notifications: AtomicBool,
    pub creating_main_window: AtomicBool,
    pub closing_main_window: AtomicBool,
    pub reopen_after_close: AtomicBool,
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
            watcher: Mutex::new(None),
            quitting: AtomicBool::new(false),
            minimize_to_tray: AtomicBool::new(minimize_to_tray),
            pending_open_ai_notifications: AtomicBool::new(false),
            creating_main_window: AtomicBool::new(false),
            closing_main_window: AtomicBool::new(false),
            reopen_after_close: AtomicBool::new(false),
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
        let mut guard = self.watcher.lock().unwrap_or_else(|e| e.into_inner());
        *guard = next;
    }
}

pub(crate) fn err_str<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}
