use tauri::{AppHandle, Emitter};

use mize_domain::{AppEvent, EventSink};

pub const EVENT_PAGES_CHANGED: &str = "pages:changed";
pub const EVENT_SYNC_STATUS: &str = "sync:status";
pub const EVENT_SYNC_CONFLICT: &str = "sync:conflict";
pub const EVENT_SYNC_SECRET_WARNING: &str = "sync:secret-warning";
#[cfg(desktop)]
pub const EVENT_SYNC_CLOSE_BLOCKED: &str = "sync:close-blocked";
pub const EVENT_NOTIFICATIONS_CHANGED: &str = "notifications:changed";
pub const EVENT_NOTIFICATIONS_TRIGGERED: &str = "notifications:triggered";
pub const EVENT_TASKS_CHANGED: &str = "tasks:changed";

pub(crate) fn event_name(event: &AppEvent) -> &'static str {
    match event {
        AppEvent::PagesChanged { .. } => EVENT_PAGES_CHANGED,
        AppEvent::SyncStatus(_) => EVENT_SYNC_STATUS,
        AppEvent::SyncConflict(_) => EVENT_SYNC_CONFLICT,
        AppEvent::SyncSecretWarning(_) => EVENT_SYNC_SECRET_WARNING,
        AppEvent::NotificationsChanged => EVENT_NOTIFICATIONS_CHANGED,
        AppEvent::ReminderTriggered(_) => EVENT_NOTIFICATIONS_TRIGGERED,
        AppEvent::TasksChanged => EVENT_TASKS_CHANGED,
    }
}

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
        let name = event_name(&event);
        match event {
            AppEvent::PagesChanged { reason, touched_ids } => {
                let _ = self.app.emit(
                    name,
                    serde_json::json!({ "reason": reason, "touchedIds": touched_ids }),
                );
            }
            AppEvent::SyncStatus(state) => {
                let _ = self.app.emit(name, state);
            }
            AppEvent::SyncConflict(conflicts) => {
                let _ = self.app.emit(name, conflicts);
            }
            AppEvent::SyncSecretWarning(warnings) => {
                let _ = self.app.emit(name, warnings);
            }
            AppEvent::NotificationsChanged => {
                let _ = self.app.emit(name, ());
            }
            AppEvent::ReminderTriggered(item) => {
                let _ = self.app.emit(name, item);
            }
            AppEvent::TasksChanged => {
                crate::android_bridge::refresh_today_widget(&self.app);
                let _ = self.app.emit(name, ());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use mize_domain::{ReminderItem, ReminderStatus, ReminderTargetKind};

    use super::*;

    fn sample_reminder() -> ReminderItem {
        ReminderItem {
            id: "rem_1".to_string(),
            source_key: Some("task:p1:1".to_string()),
            title: "Check notes".to_string(),
            body: Some("Details".to_string()),
            fire_at: "2026-12-01T09:00:00.000Z".to_string(),
            snoozed_from: None,
            status: ReminderStatus::Fired,
            popup_acked: true,
            target_kind: Some(ReminderTargetKind::Task),
            target_id: Some("p1".to_string()),
            created_at: "2026-12-01T08:00:00.000Z".to_string(),
            updated_at: "2026-12-01T09:00:00.000Z".to_string(),
        }
    }

    #[test]
    fn notification_events_map_to_expected_event_names() {
        assert_eq!(
            event_name(&AppEvent::NotificationsChanged),
            "notifications:changed"
        );
        assert_eq!(
            event_name(&AppEvent::ReminderTriggered(sample_reminder())),
            "notifications:triggered"
        );
        assert_eq!(event_name(&AppEvent::TasksChanged), "tasks:changed");
    }

    #[test]
    fn reminder_triggered_payload_serializes_camel_case_fields() {
        let val = serde_json::to_value(sample_reminder()).unwrap();
        assert_eq!(val["id"], "rem_1");
        assert_eq!(val["sourceKey"], "task:p1:1");
        assert_eq!(val["fireAt"], "2026-12-01T09:00:00.000Z");
        assert_eq!(val["status"], "fired");
        assert_eq!(val["popupAcked"], true);
        assert_eq!(val["targetKind"], "task");
        assert_eq!(val["targetId"], "p1");
    }
}
