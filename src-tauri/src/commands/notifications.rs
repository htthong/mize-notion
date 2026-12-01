use std::sync::atomic::Ordering;

use tauri::State;

use mize_domain::{NotificationSnapshot, ReminderItem, UpsertReminderInput};

use super::{err_str, DesktopState};

pub const DEFAULT_TEST_DELAY_SECS: i64 = 5;
pub const MAX_TEST_DELAY_SECS: i64 = 86_400 * 365;

pub(crate) fn normalize_test_delay_secs(delay_secs: Option<i64>) -> Result<i64, String> {
    let secs = delay_secs.unwrap_or(DEFAULT_TEST_DELAY_SECS);
    if !(-MAX_TEST_DELAY_SECS..=MAX_TEST_DELAY_SECS).contains(&secs) {
        return Err(format!(
            "delaySecs must be between -{} and {} seconds",
            MAX_TEST_DELAY_SECS, MAX_TEST_DELAY_SECS
        ));
    }
    Ok(secs)
}

#[tauri::command]
pub async fn notifications_snapshot(
    state: State<'_, DesktopState>,
) -> Result<NotificationSnapshot, String> {
    state.app.notifications_snapshot().await.map_err(err_str)
}

#[tauri::command]
pub async fn notifications_upsert_reminder(
    state: State<'_, DesktopState>,
    input: UpsertReminderInput,
) -> Result<ReminderItem, String> {
    state.app.upsert_reminder(input).await.map_err(err_str)
}

#[tauri::command]
pub async fn notifications_snooze(
    state: State<'_, DesktopState>,
    id: String,
    new_fire_at: String,
) -> Result<ReminderItem, String> {
    state
        .app
        .snooze_reminder(&id, &new_fire_at)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn notifications_dismiss(
    state: State<'_, DesktopState>,
    id: String,
) -> Result<ReminderItem, String> {
    state.app.dismiss_reminder(&id).await.map_err(err_str)
}

#[tauri::command]
pub async fn notifications_dismiss_all(state: State<'_, DesktopState>) -> Result<usize, String> {
    state
        .app
        .dismiss_all_notifications()
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn notifications_ack_popup(
    state: State<'_, DesktopState>,
    ids: Vec<String>,
) -> Result<usize, String> {
    state.app.ack_missed_popup(ids).await.map_err(err_str)
}

#[tauri::command]
pub async fn notifications_delete(
    state: State<'_, DesktopState>,
    id: String,
) -> Result<(), String> {
    state.app.delete_reminder(&id).await.map_err(err_str)
}

#[tauri::command]
pub async fn notifications_schedule_test(
    state: State<'_, DesktopState>,
    delay_secs: Option<i64>,
    title: Option<String>,
) -> Result<ReminderItem, String> {
    let secs = normalize_test_delay_secs(delay_secs)?;
    state
        .app
        .schedule_test_reminder(secs, title)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub fn tray_consume_open_notifications(state: State<'_, DesktopState>) -> bool {
    state
        .pending_open_ai_notifications
        .swap(false, Ordering::SeqCst)
}

#[cfg(test)]
mod tests {
    use mize_domain::ReminderTargetKind;

    use super::*;

    #[test]
    fn normalize_test_delay_secs_defaults_to_5_and_accepts_bounds() {
        assert_eq!(normalize_test_delay_secs(None), Ok(5));
        assert_eq!(normalize_test_delay_secs(Some(0)), Ok(0));
        assert_eq!(normalize_test_delay_secs(Some(-180)), Ok(-180));
        assert_eq!(
            normalize_test_delay_secs(Some(MAX_TEST_DELAY_SECS)),
            Ok(MAX_TEST_DELAY_SECS)
        );
        assert_eq!(
            normalize_test_delay_secs(Some(-MAX_TEST_DELAY_SECS)),
            Ok(-MAX_TEST_DELAY_SECS)
        );
    }

    #[test]
    fn normalize_test_delay_secs_rejects_out_of_range_values() {
        assert!(normalize_test_delay_secs(Some(MAX_TEST_DELAY_SECS + 1)).is_err());
        assert!(normalize_test_delay_secs(Some(-MAX_TEST_DELAY_SECS - 1)).is_err());
        assert!(normalize_test_delay_secs(Some(i64::MAX)).is_err());
        assert!(normalize_test_delay_secs(Some(i64::MIN)).is_err());
    }

    #[test]
    fn upsert_reminder_input_deserializes_camel_case_fields() {
        let input: UpsertReminderInput = serde_json::from_str(
            r#"{
                "sourceKey": "task:pg1:1",
                "title": "Review PR",
                "fireAt": "2026-12-01T10:00:00Z",
                "targetKind": "task",
                "targetId": "pg1"
            }"#,
        )
        .unwrap();

        assert_eq!(input.id, None);
        assert_eq!(input.source_key.as_deref(), Some("task:pg1:1"));
        assert_eq!(input.title, "Review PR");
        assert_eq!(input.body, None);
        assert_eq!(input.fire_at, "2026-12-01T10:00:00Z");
        assert_eq!(input.target_kind, Some(ReminderTargetKind::Task));
        assert_eq!(input.target_id.as_deref(), Some("pg1"));
    }
}
