use std::sync::atomic::Ordering;

use serde::Serialize;
use tauri::{AppHandle, State};

use mize_domain::{
    NotificationSnapshot, ReminderItem, ReminderTargetKind, UpsertReminderInput,
};

use crate::os_notify::reminder_notification_id;

use super::{err_str, mobile::ingest_android_intents, DesktopState};

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NotificationOpenTarget {
    pub reminder_id: Option<String>,
    pub target_kind: Option<ReminderTargetKind>,
    pub target_id: Option<String>,
    pub open_thread: bool,
}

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

#[tauri::command]
pub async fn notifications_permission_state(
    #[cfg_attr(desktop, allow(unused_variables))] app: AppHandle,
) -> Result<String, String> {
    #[cfg(mobile)]
    {
        use tauri_plugin_notification::NotificationExt;
        app.notification()
            .permission_state()
            .map(|s| s.to_string())
            .map_err(err_str)
    }
    #[cfg(desktop)]
    {
        Ok("granted".to_string())
    }
}

#[tauri::command]
pub async fn notifications_request_permission(
    #[cfg_attr(desktop, allow(unused_variables))] app: AppHandle,
) -> Result<String, String> {
    #[cfg(mobile)]
    {
        use tauri_plugin_notification::NotificationExt;
        app.notification()
            .request_permission()
            .map(|s| s.to_string())
            .map_err(err_str)
    }
    #[cfg(desktop)]
    {
        Ok("granted".to_string())
    }
}

#[tauri::command]
pub async fn notifications_open_settings(
    #[cfg_attr(not(target_os = "android"), allow(unused_variables))] app: AppHandle,
) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        crate::android_bridge::open_notification_settings(&app).await
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(())
    }
}

pub(crate) fn resolve_open_target_from_snapshot(
    snap: &NotificationSnapshot,
    notification_id: i32,
) -> NotificationOpenTarget {
    let matched = snap
        .unread
        .iter()
        .chain(snap.scheduled.iter())
        .chain(snap.history.iter())
        .find(|item| reminder_notification_id(&item.id) == notification_id);

    match matched {
        Some(item) => NotificationOpenTarget {
            reminder_id: Some(item.id.clone()),
            target_kind: item.target_kind,
            target_id: item.target_id.clone(),
            open_thread: true,
        },
        None => NotificationOpenTarget {
            reminder_id: None,
            target_kind: None,
            target_id: None,
            open_thread: true,
        },
    }
}

#[tauri::command]
pub async fn notifications_consume_open_target(
    app: AppHandle,
    state: State<'_, DesktopState>,
) -> Result<Option<NotificationOpenTarget>, String> {
    ingest_android_intents(&app, &state).await;
    let tap_id = state
        .pending_notification_taps
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .drain(..)
        .next_back();
    let tray_flag = state
        .pending_open_ai_notifications
        .swap(false, Ordering::SeqCst);

    if let Some(nid) = tap_id {
        let snap = state.app.notifications_snapshot().await.map_err(err_str)?;
        return Ok(Some(resolve_open_target_from_snapshot(&snap, nid)));
    }
    if tray_flag {
        return Ok(Some(NotificationOpenTarget {
            reminder_id: None,
            target_kind: None,
            target_id: None,
            open_thread: true,
        }));
    }
    Ok(None)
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

    #[test]
    fn resolve_open_target_from_snapshot_matches_deterministic_notification_id() {
        let rem = ReminderItem {
            id: "rem_xyz_99".to_string(),
            source_key: Some("task:t_abc".to_string()),
            title: "Nộp báo cáo".to_string(),
            body: None,
            fire_at: "2026-12-05T09:00:00Z".to_string(),
            snoozed_from: None,
            status: mize_domain::ReminderStatus::Fired,
            popup_acked: false,
            target_kind: Some(ReminderTargetKind::Task),
            target_id: Some("t_abc".to_string()),
            created_at: "2026-12-05T08:00:00Z".to_string(),
            updated_at: "2026-12-05T09:00:00Z".to_string(),
        };
        let snap = NotificationSnapshot {
            unread: vec![rem.clone()],
            missed_popup: vec![],
            scheduled: vec![],
            history: vec![],
        };
        let nid = reminder_notification_id(&rem.id);
        let target = resolve_open_target_from_snapshot(&snap, nid);
        assert_eq!(target.reminder_id.as_deref(), Some("rem_xyz_99"));
        assert_eq!(target.target_kind, Some(ReminderTargetKind::Task));
        assert_eq!(target.target_id.as_deref(), Some("t_abc"));
        assert!(target.open_thread);

        let fallback = resolve_open_target_from_snapshot(&snap, nid + 1);
        assert_eq!(fallback.reminder_id, None);
        assert!(fallback.open_thread);
    }
}
