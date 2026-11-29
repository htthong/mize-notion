use tauri::{AppHandle, Emitter};

use mize_domain::{AppEvent, EventSink};

pub struct TauriEventSink {
    app: AppHandle,
}

impl TauriEventSink {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl EventSink for TauriEventSink {
    fn emit(&self, event: AppEvent) {
        match event {
            AppEvent::PagesChanged { reason, touched_ids } => {
                let _ = self.app.emit(
                    "pages:changed",
                    serde_json::json!({ "reason": reason, "touchedIds": touched_ids }),
                );
            }
            AppEvent::SyncStatus(state) => {
                let _ = self.app.emit("sync:status", state);
            }
            AppEvent::SyncConflict(conflicts) => {
                let _ = self.app.emit("sync:conflict", conflicts);
            }
            AppEvent::SyncSecretWarning(warnings) => {
                let _ = self.app.emit("sync:secret-warning", warnings);
            }
        }
    }
}
