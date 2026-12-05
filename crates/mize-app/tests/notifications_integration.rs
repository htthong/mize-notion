use std::fs;
use std::sync::{Arc, Mutex};
use std::time::Duration as StdDuration;

use async_trait::async_trait;
use chrono::{Duration, SecondsFormat, Utc};
use tempfile::TempDir;

use mize_app::{
    run_reminder_loop, InMemorySecretStore, MizeApp, NoopEventSink, MAX_OS_SCHEDULED_REMINDERS,
};
use mize_domain::{
    AppEvent, CreateTaskInput, DomainError, EventSink, NotificationChannel,
    NotificationSettingsPatch, NotificationStore, ReminderItem, ReminderStatus, ReminderTargetKind,
    SettingsPatch, UpsertReminderInput,
};
use mize_storage::SqliteIndexCache;

#[derive(Default)]
struct SpyChannel {
    live_items: Mutex<Vec<ReminderItem>>,
    missed_batches: Mutex<Vec<usize>>,
    scheduled_batches: Mutex<Vec<Vec<ReminderItem>>>,
    cleared_batches: Mutex<Vec<Vec<String>>>,
}

#[async_trait]
impl NotificationChannel for SpyChannel {
    async fn deliver_live(&self, item: &ReminderItem) -> Result<(), DomainError> {
        self.live_items.lock().unwrap().push(item.clone());
        Ok(())
    }

    async fn notify_missed_batch(&self, count: usize) -> Result<(), DomainError> {
        self.missed_batches.lock().unwrap().push(count);
        Ok(())
    }

    async fn sync_scheduled(&self, upcoming: &[ReminderItem]) -> Result<(), DomainError> {
        self.scheduled_batches
            .lock()
            .unwrap()
            .push(upcoming.to_vec());
        Ok(())
    }

    async fn clear_delivered(&self, reminder_ids: &[String]) -> Result<(), DomainError> {
        self.cleared_batches
            .lock()
            .unwrap()
            .push(reminder_ids.to_vec());
        Ok(())
    }
}

#[derive(Default)]
struct SpySink {
    events: Mutex<Vec<AppEvent>>,
}

impl SpySink {
    fn take_events(&self) -> Vec<AppEvent> {
        std::mem::take(&mut *self.events.lock().unwrap())
    }
}

impl EventSink for SpySink {
    fn emit(&self, event: AppEvent) {
        self.events.lock().unwrap().push(event);
    }
}

fn iso_offset(delta: Duration) -> String {
    (Utc::now() + delta).to_rfc3339_opts(SecondsFormat::Millis, true)
}

#[tokio::test]
async fn startup_sweep_populates_missed_popup_before_ui_subscribes() {
    let tmp = TempDir::new().unwrap();

    {
        let app = MizeApp::open(
            tmp.path(),
            Arc::new(InMemorySecretStore::new()),
            Arc::new(NoopEventSink),
        )
        .await
        .unwrap();

        app.upsert_reminder(UpsertReminderInput {
            id: None,
            source_key: Some("task:page1:line1".to_string()),
            title: "Overdue on startup".to_string(),
            body: Some("Check note".to_string()),
            fire_at: iso_offset(Duration::minutes(-10)),
            target_kind: Some(ReminderTargetKind::Task),
            target_id: Some("page1".to_string()),
        })
        .await
        .unwrap();
    }

    let reopened = MizeApp::open(
        tmp.path(),
        Arc::new(InMemorySecretStore::new()),
        Arc::new(NoopEventSink),
    )
    .await
    .unwrap();

    let snap = reopened.notifications_snapshot().await.unwrap();
    assert_eq!(snap.missed_popup.len(), 1);
    assert_eq!(snap.unread.len(), 1);
    assert_eq!(snap.missed_popup[0].status, ReminderStatus::Missed);
    assert!(!snap.missed_popup[0].popup_acked);
}

#[tokio::test]
async fn tick_due_notifies_registered_channels_and_emits_events() {
    let tmp = TempDir::new().unwrap();
    let sink = Arc::new(SpySink::default());
    let app = MizeApp::open(tmp.path(), Arc::new(InMemorySecretStore::new()), sink.clone())
        .await
        .unwrap();

    let channel = Arc::new(SpyChannel::default());
    app.register_notification_channel(channel.clone()).await;

    let created = app
        .upsert_reminder(UpsertReminderInput {
            id: None,
            source_key: None,
            title: "Due right now".to_string(),
            body: None,
            fire_at: iso_offset(Duration::seconds(-10)),
            target_kind: Some(ReminderTargetKind::Page),
            target_id: Some("pg123".to_string()),
        })
        .await
        .unwrap();
    let _ = sink.take_events();

    let outcome = app.tick_due_reminders().await.unwrap();
    assert_eq!(outcome.live.len(), 1);
    assert!(outcome.missed.is_empty());
    assert_eq!(outcome.live[0].id, created.id);
    assert_eq!(outcome.live[0].status, ReminderStatus::Fired);

    let live_items = channel.live_items.lock().unwrap().clone();
    assert_eq!(live_items, outcome.live);
    assert!(channel.missed_batches.lock().unwrap().is_empty());

    let events = sink.take_events();
    assert!(events
        .iter()
        .any(|e| matches!(e, AppEvent::ReminderTriggered(item) if item == &outcome.live[0])));
    assert!(events
        .iter()
        .any(|e| matches!(e, AppEvent::NotificationsChanged)));
}

#[tokio::test]
async fn schedule_test_reminder_negative_delay_triggers_missed_popup_immediately() {
    let tmp = TempDir::new().unwrap();
    let sink = Arc::new(SpySink::default());
    let app = MizeApp::open(tmp.path(), Arc::new(InMemorySecretStore::new()), sink.clone())
        .await
        .unwrap();

    let item = app
        .schedule_test_reminder(-180, Some("Test quá giờ".into()))
        .await
        .unwrap();

    assert_eq!(item.title, "Test quá giờ");
    assert_eq!(item.status, ReminderStatus::Missed);
    assert!(!item.popup_acked);

    let snap = app.notifications_snapshot().await.unwrap();
    assert!(snap.missed_popup.iter().any(|r| r.id == item.id));

    let events = sink.take_events();
    assert!(events
        .iter()
        .any(|e| matches!(e, AppEvent::NotificationsChanged)));
}

#[tokio::test]
async fn settings_persists_notification_sound_and_defaults_true_for_legacy() {
    let tmp = TempDir::new().unwrap();
    fs::write(
        tmp.path().join("settings.json"),
        r#"{"version":2,"ai":{"baseUrl":"","model":"gpt-4o-mini"},"dataDir":"","sync":{"enabled":false,"repo":"","branch":"main","autoSyncSec":45,"oauthClientId":""}}"#,
    )
    .unwrap();

    {
        let app = MizeApp::open(
            tmp.path(),
            Arc::new(InMemorySecretStore::new()),
            Arc::new(NoopEventSink),
        )
        .await
        .unwrap();

        let initial = app.get_settings().await.unwrap();
        assert!(initial.notifications.sound_enabled);
        assert!(initial.notifications.os_enabled);
        assert!(!initial.notifications.minimize_to_tray);

        let updated = app
            .save_settings(SettingsPatch {
                notifications: Some(NotificationSettingsPatch {
                    sound_enabled: Some(false),
                    os_enabled: Some(false),
                    minimize_to_tray: Some(true),
                }),
                ..Default::default()
            })
            .await
            .unwrap();
        assert!(!updated.notifications.sound_enabled);
        assert!(!updated.notifications.os_enabled);
        assert!(updated.notifications.minimize_to_tray);
    }

    let reopened = MizeApp::open(
        tmp.path(),
        Arc::new(InMemorySecretStore::new()),
        Arc::new(NoopEventSink),
    )
    .await
    .unwrap();
    let persisted = reopened.get_settings().await.unwrap();
    assert!(!persisted.notifications.sound_enabled);
    assert!(!persisted.notifications.os_enabled);
    assert!(persisted.notifications.minimize_to_tray);

    let raw = fs::read_to_string(tmp.path().join("settings.json")).unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(parsed["notifications"]["soundEnabled"], serde_json::json!(false));
    assert_eq!(parsed["notifications"]["osEnabled"], serde_json::json!(false));
    assert_eq!(parsed["notifications"]["minimizeToTray"], serde_json::json!(true));
}

#[tokio::test]
async fn switching_data_dir_sweeps_new_workspace_reminders() {
    let ws_a = TempDir::new().unwrap();
    let ws_b = TempDir::new().unwrap();

    {
        let cache_b = SqliteIndexCache::open(ws_b.path()).unwrap();
        let now_iso = iso_offset(Duration::minutes(-30));
        cache_b
            .upsert_reminder(&ReminderItem {
                id: "rem_b1".to_string(),
                source_key: None,
                title: "Missed in workspace B".to_string(),
                body: None,
                fire_at: iso_offset(Duration::minutes(-15)),
                snoozed_from: None,
                status: ReminderStatus::Scheduled,
                popup_acked: false,
                target_kind: None,
                target_id: None,
                created_at: now_iso.clone(),
                updated_at: now_iso,
            })
            .await
            .unwrap();
    }

    let sink = Arc::new(SpySink::default());
    let app = MizeApp::open(ws_a.path(), Arc::new(InMemorySecretStore::new()), sink.clone())
        .await
        .unwrap();
    assert!(app.notifications_snapshot().await.unwrap().missed_popup.is_empty());
    let _ = sink.take_events();

    app.save_settings(SettingsPatch {
        data_dir: Some(ws_b.path().to_string_lossy().to_string()),
        ..Default::default()
    })
    .await
    .unwrap();

    let snap = app.notifications_snapshot().await.unwrap();
    assert_eq!(snap.missed_popup.len(), 1);
    assert_eq!(snap.missed_popup[0].id, "rem_b1");
    assert!(sink
        .take_events()
        .iter()
        .any(|e| matches!(e, AppEvent::NotificationsChanged)));
}

#[tokio::test]
async fn snooze_dismiss_ack_and_delete_reminder_lifecycle() {
    let tmp = TempDir::new().unwrap();
    let app = MizeApp::open(
        tmp.path(),
        Arc::new(InMemorySecretStore::new()),
        Arc::new(NoopEventSink),
    )
    .await
    .unwrap();

    let channel = Arc::new(SpyChannel::default());
    app.register_notification_channel(channel.clone()).await;

    let missed_src = app
        .upsert_reminder(UpsertReminderInput {
            id: None,
            source_key: Some("task:p1:1".to_string()),
            title: "Past grace item".to_string(),
            body: None,
            fire_at: iso_offset(Duration::seconds(-300)),
            target_kind: Some(ReminderTargetKind::Task),
            target_id: Some("p1".to_string()),
        })
        .await
        .unwrap();

    let outcome = app.tick_due_reminders().await.unwrap();
    assert!(outcome.live.is_empty());
    assert_eq!(outcome.missed.len(), 1);
    assert_eq!(*channel.missed_batches.lock().unwrap(), vec![1]);

    assert_eq!(
        app.ack_missed_popup(vec![missed_src.id.clone()])
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        app.ack_missed_popup(vec![missed_src.id.clone()])
            .await
            .unwrap(),
        0
    );
    let snap = app.notifications_snapshot().await.unwrap();
    assert!(snap.missed_popup.is_empty());
    assert_eq!(snap.unread.len(), 1);

    let snoozed = app
        .snooze_reminder(&missed_src.id, &iso_offset(Duration::minutes(15)))
        .await
        .unwrap();
    assert_eq!(snoozed.status, ReminderStatus::Scheduled);
    assert!(snoozed.snoozed_from.is_some());

    let dismissed = app.dismiss_reminder(&missed_src.id).await.unwrap();
    assert_eq!(dismissed.status, ReminderStatus::Dismissed);
    let snap_after_dismiss = app.notifications_snapshot().await.unwrap();
    assert!(snap_after_dismiss.unread.is_empty());
    assert_eq!(snap_after_dismiss.history.len(), 1);
    assert_eq!(snap_after_dismiss.history[0].id, missed_src.id);

    // Snoozing from history brings it back to scheduled
    app.snooze_reminder(&missed_src.id, &iso_offset(Duration::minutes(20)))
        .await
        .unwrap();
    let snap_re_snoozed = app.notifications_snapshot().await.unwrap();
    assert!(snap_re_snoozed.history.is_empty());
    assert_eq!(snap_re_snoozed.scheduled.len(), 1);

    assert!(app.delete_reminder_by_source("task:p1:1").await.unwrap());
    assert!(!app.delete_reminder_by_source("task:p1:1").await.unwrap());

    let r1 = app
        .upsert_reminder(UpsertReminderInput {
            id: None,
            source_key: None,
            title: "Bulk 1".to_string(),
            body: None,
            fire_at: iso_offset(Duration::seconds(-5)),
            target_kind: None,
            target_id: None,
        })
        .await
        .unwrap();
    let r2 = app
        .upsert_reminder(UpsertReminderInput {
            id: None,
            source_key: None,
            title: "Bulk 2".to_string(),
            body: None,
            fire_at: iso_offset(Duration::seconds(-3)),
            target_kind: None,
            target_id: None,
        })
        .await
        .unwrap();
    app.tick_due_reminders().await.unwrap();
    assert_eq!(app.notifications_snapshot().await.unwrap().unread.len(), 2);

    assert_eq!(app.dismiss_all_notifications().await.unwrap(), 2);
    assert!(app.notifications_snapshot().await.unwrap().unread.is_empty());

    app.delete_reminder(&r1.id).await.unwrap();
    app.delete_reminder(&r2.id).await.unwrap();
}

#[tokio::test]
async fn schedule_test_reminder_positive_delay_defaults_blank_title() {
    let tmp = TempDir::new().unwrap();
    let sink = Arc::new(SpySink::default());
    let app = MizeApp::open(tmp.path(), Arc::new(InMemorySecretStore::new()), sink.clone())
        .await
        .unwrap();

    let item = app
        .schedule_test_reminder(60, Some("   ".to_string()))
        .await
        .unwrap();
    assert_eq!(item.title, "Nhắc hẹn thử nghiệm");
    assert_eq!(item.status, ReminderStatus::Scheduled);

    let snap = app.notifications_snapshot().await.unwrap();
    assert_eq!(snap.scheduled.len(), 1);
    assert!(snap.missed_popup.is_empty());
    assert!(sink
        .take_events()
        .iter()
        .any(|e| matches!(e, AppEvent::NotificationsChanged)));
}

#[tokio::test]
async fn run_reminder_loop_wakes_immediately_on_new_reminder_and_delivers_live() {
    let tmp = TempDir::new().unwrap();
    let sink = Arc::new(SpySink::default());
    let app = Arc::new(
        MizeApp::open(tmp.path(), Arc::new(InMemorySecretStore::new()), sink.clone())
            .await
            .unwrap(),
    );

    let channel = Arc::new(SpyChannel::default());
    app.register_notification_channel(channel.clone()).await;

    let handle = tokio::spawn(run_reminder_loop(app.clone()));
    tokio::time::sleep(StdDuration::from_millis(30)).await;

    let item = app
        .upsert_reminder(UpsertReminderInput {
            id: None,
            source_key: None,
            title: "Dynamic wake test".to_string(),
            body: None,
            fire_at: iso_offset(Duration::milliseconds(150)),
            target_kind: None,
            target_id: None,
        })
        .await
        .unwrap();

    let deadline = tokio::time::Instant::now() + StdDuration::from_secs(3);
    let mut delivered = false;
    while tokio::time::Instant::now() < deadline {
        if channel
            .live_items
            .lock()
            .unwrap()
            .iter()
            .any(|r| r.id == item.id)
        {
            delivered = true;
            break;
        }
        tokio::time::sleep(StdDuration::from_millis(25)).await;
    }

    handle.abort();
    assert!(
        delivered,
        "run_reminder_loop did not wake and deliver within 3s"
    );
    assert!(sink
        .take_events()
        .iter()
        .any(|e| matches!(e, AppEvent::ReminderTriggered(r) if r.id == item.id)));
}

#[tokio::test]
async fn schedule_test_reminder_rejects_extreme_delay_without_panicking() {
    let tmp = TempDir::new().unwrap();
    let app = MizeApp::open(
        tmp.path(),
        Arc::new(InMemorySecretStore::new()),
        Arc::new(NoopEventSink),
    )
    .await
    .unwrap();

    let max_err = app
        .schedule_test_reminder(i64::MAX, None)
        .await
        .expect_err("i64::MAX delay should return validation error");
    assert!(matches!(max_err, DomainError::Validation(_)));

    let min_err = app
        .schedule_test_reminder(i64::MIN, None)
        .await
        .expect_err("i64::MIN delay should return validation error");
    assert!(matches!(min_err, DomainError::Validation(_)));
}

#[tokio::test]
async fn os_scheduler_caps_upcoming_at_48_and_clears_delivered_on_dismiss() {
    let tmp = TempDir::new().unwrap();
    let app = MizeApp::open(
        tmp.path(),
        Arc::new(InMemorySecretStore::new()),
        Arc::new(NoopEventSink),
    )
    .await
    .unwrap();

    for i in (0..55).rev() {
        app.upsert_reminder(UpsertReminderInput {
            id: None,
            source_key: None,
            title: format!("Future #{i:02}"),
            body: None,
            fire_at: iso_offset(Duration::minutes(10 + i as i64)),
            target_kind: None,
            target_id: None,
        })
        .await
        .unwrap();
    }

    let channel = Arc::new(SpyChannel::default());
    app.register_notification_channel(channel.clone()).await;

    let batches = channel.scheduled_batches.lock().unwrap().clone();
    let latest = batches
        .last()
        .expect("register_notification_channel should sync scheduled");
    assert_eq!(latest.len(), MAX_OS_SCHEDULED_REMINDERS);
    assert_eq!(latest[0].title, "Future #00");
    assert_eq!(latest[47].title, "Future #47");

    // Fire one overdue reminder, tick it, then dismiss it and verify clear_delivered runs.
    let overdue = app
        .upsert_reminder(UpsertReminderInput {
            id: None,
            source_key: None,
            title: "Due now".to_string(),
            body: None,
            fire_at: iso_offset(Duration::seconds(-5)),
            target_kind: None,
            target_id: None,
        })
        .await
        .unwrap();
    app.tick_due_reminders().await.unwrap();
    app.dismiss_reminder(&overdue.id).await.unwrap();

    let cleared = channel.cleared_batches.lock().unwrap().clone();
    assert!(cleared.iter().any(|ids| ids.contains(&overdue.id)));
}

#[tokio::test]
async fn tasks_write_widget_today_json_and_lifecycle_sync_fast_paths() {
    let tmp = TempDir::new().unwrap();
    let app = MizeApp::open(
        tmp.path(),
        Arc::new(InMemorySecretStore::new()),
        Arc::new(NoopEventSink),
    )
    .await
    .unwrap();

    let today = chrono::Local::now().format("%Y-%m-%d").to_string();
    let created = app
        .create_task(CreateTaskInput {
            title: "Ôn bài Giải tích".to_string(),
            due_date: Some(today.clone()),
            due_time: Some("09:30".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();

    let untimed = app
        .create_task(CreateTaskInput {
            title: "Đọc tài liệu".to_string(),
            due_date: Some(today.clone()),
            due_time: None,
            ..Default::default()
        })
        .await
        .unwrap();

    let snapshot_path = tmp.path().join(".mize").join("widget_today.json");
    assert!(snapshot_path.is_file());
    let raw = fs::read_to_string(&snapshot_path).unwrap();
    let val: serde_json::Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(val["todayDate"], today);
    assert_eq!(val["todayCount"], 2);
    assert_eq!(val["items"][0]["id"], created.id);
    assert_eq!(val["items"][0]["title"], "Ôn bài Giải tích");
    let untimed_item = val["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"] == untimed.id)
        .expect("untimed task present in widget items");
    assert!(untimed_item.get("dueTime").is_none());
    assert!(!raw.contains(": null") && !raw.contains(":null"));

    // Lifecycle syncs cleanly return Unconfigured state without error when offline/unconfigured.
    let bg = app
        .sync_before_background(StdDuration::from_millis(200), true)
        .await;
    assert_eq!(bg.status, mize_domain::SyncStatus::Unconfigured);
    let resumed = app.sync_on_resume(StdDuration::from_secs(30), true).await;
    assert_eq!(resumed.status, mize_domain::SyncStatus::Unconfigured);
}
