use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;

use mize_domain::reminders::{canonicalize_utc_iso, ReminderService};
use mize_domain::{
    AppEvent, AppSettings, Clock, DomainError, IdGenerator, NotificationSettings,
    NotificationStore, ReminderItem, ReminderStatus, ReminderTargetKind, UpsertReminderInput,
};

struct FakeClock {
    now: Mutex<String>,
}

impl FakeClock {
    fn new(iso: &str) -> Arc<Self> {
        Arc::new(Self {
            now: Mutex::new(iso.to_string()),
        })
    }

    fn set(&self, iso: &str) {
        *self.now.lock().unwrap() = iso.to_string();
    }
}

impl Clock for FakeClock {
    fn now_iso(&self) -> String {
        self.now.lock().unwrap().clone()
    }
}

struct SeqIds {
    next: Mutex<u64>,
}

impl SeqIds {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            next: Mutex::new(0),
        })
    }
}

impl IdGenerator for SeqIds {
    fn next_short_id(&self) -> String {
        let mut guard = self.next.lock().unwrap();
        *guard += 1;
        format!("rem{}", *guard)
    }
}

struct InMemoryNotificationStore {
    items: Mutex<HashMap<String, ReminderItem>>,
}

impl InMemoryNotificationStore {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            items: Mutex::new(HashMap::new()),
        })
    }
}

#[async_trait]
impl NotificationStore for InMemoryNotificationStore {
    async fn upsert_reminder(&self, item: &ReminderItem) -> Result<(), DomainError> {
        let mut guard = self.items.lock().unwrap();
        if let Some(ref key) = item.source_key {
            let clash = guard
                .iter()
                .find(|(id, existing)| *id != &item.id && existing.source_key.as_deref() == Some(key))
                .map(|(id, _)| id.clone());
            if let Some(old_id) = clash {
                guard.remove(&old_id);
            }
        }
        guard.insert(item.id.clone(), item.clone());
        Ok(())
    }

    async fn get_reminder(&self, id: &str) -> Result<Option<ReminderItem>, DomainError> {
        Ok(self.items.lock().unwrap().get(id).cloned())
    }

    async fn find_by_source_key(&self, key: &str) -> Result<Option<ReminderItem>, DomainError> {
        Ok(self
            .items
            .lock()
            .unwrap()
            .values()
            .find(|item| item.source_key.as_deref() == Some(key))
            .cloned())
    }

    async fn list_active(&self) -> Result<Vec<ReminderItem>, DomainError> {
        Ok(self
            .items
            .lock()
            .unwrap()
            .values()
            .filter(|item| item.status != ReminderStatus::Dismissed)
            .cloned()
            .collect())
    }

    async fn list_recent_dismissed(&self, limit: usize) -> Result<Vec<ReminderItem>, DomainError> {
        let mut items: Vec<ReminderItem> = self
            .items
            .lock()
            .unwrap()
            .values()
            .filter(|item| item.status == ReminderStatus::Dismissed)
            .cloned()
            .collect();
        items.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| b.fire_at.cmp(&a.fire_at))
                .then_with(|| a.id.cmp(&b.id))
        });
        items.truncate(limit);
        Ok(items)
    }

    async fn list_due_scheduled(&self, now_iso: &str) -> Result<Vec<ReminderItem>, DomainError> {
        let mut due: Vec<ReminderItem> = self
            .items
            .lock()
            .unwrap()
            .values()
            .filter(|item| {
                item.status == ReminderStatus::Scheduled && item.fire_at.as_str() <= now_iso
            })
            .cloned()
            .collect();
        due.sort_by(|a, b| a.fire_at.cmp(&b.fire_at).then_with(|| a.id.cmp(&b.id)));
        Ok(due)
    }

    async fn next_scheduled_fire_at(&self) -> Result<Option<String>, DomainError> {
        Ok(self
            .items
            .lock()
            .unwrap()
            .values()
            .filter(|item| item.status == ReminderStatus::Scheduled)
            .map(|item| item.fire_at.clone())
            .min())
    }

    async fn delete_reminder(&self, id: &str) -> Result<(), DomainError> {
        self.items.lock().unwrap().remove(id);
        Ok(())
    }

    async fn delete_by_source_key(&self, key: &str) -> Result<bool, DomainError> {
        let mut guard = self.items.lock().unwrap();
        let target = guard
            .iter()
            .find(|(_, item)| item.source_key.as_deref() == Some(key))
            .map(|(id, _)| id.clone());
        match target {
            Some(id) => {
                guard.remove(&id);
                Ok(true)
            }
            None => Ok(false),
        }
    }

    async fn prune_dismissed_before(&self, cutoff_iso: &str) -> Result<usize, DomainError> {
        let mut guard = self.items.lock().unwrap();
        let before = guard.len();
        guard.retain(|_, item| {
            !(item.status == ReminderStatus::Dismissed && item.updated_at.as_str() < cutoff_iso)
        });
        Ok(before - guard.len())
    }
}

fn make_service(
    now_iso: &str,
) -> (
    ReminderService,
    Arc<InMemoryNotificationStore>,
    Arc<FakeClock>,
) {
    let store = InMemoryNotificationStore::new();
    let clock = FakeClock::new(now_iso);
    let ids = SeqIds::new();
    let svc = ReminderService::new(store.clone(), clock.clone(), ids);
    (svc, store, clock)
}

#[test]
fn canonicalize_utc_iso_converts_offsets_and_rejects_invalid() {
    assert_eq!(
        canonicalize_utc_iso("2026-11-30T19:00:00+07:00").unwrap(),
        "2026-11-30T12:00:00.000Z"
    );
    assert_eq!(
        canonicalize_utc_iso("2026-11-30T12:00:00Z").unwrap(),
        "2026-11-30T12:00:00.000Z"
    );
    assert!(matches!(
        canonicalize_utc_iso(""),
        Err(DomainError::Validation(_))
    ));
    assert!(matches!(
        canonicalize_utc_iso("   "),
        Err(DomainError::Validation(_))
    ));
    assert!(matches!(
        canonicalize_utc_iso("not-a-timestamp"),
        Err(DomainError::Validation(_))
    ));
}

#[tokio::test]
async fn upsert_with_source_key_is_idempotent_and_preserves_dismissed_when_time_unchanged() {
    let (svc, _, clock) = make_service("2026-11-30T01:00:00Z");

    let created = svc
        .upsert(UpsertReminderInput {
            id: None,
            source_key: Some("task:t1".to_string()),
            title: "Nộp báo cáo".to_string(),
            body: Some("Gửi bản final".to_string()),
            fire_at: "2026-11-30T10:00:00+07:00".to_string(),
            target_kind: Some(ReminderTargetKind::Task),
            target_id: Some("t1".to_string()),
        })
        .await
        .unwrap();
    assert_eq!(created.status, ReminderStatus::Scheduled);
    assert_eq!(created.fire_at, "2026-11-30T03:00:00.000Z");
    assert!(!created.popup_acked);

    let dismissed = svc.dismiss(&created.id).await.unwrap();
    assert_eq!(dismissed.status, ReminderStatus::Dismissed);

    clock.set("2026-11-30T01:05:00Z");
    let edited_same_time = svc
        .upsert(UpsertReminderInput {
            id: None,
            source_key: Some("task:t1".to_string()),
            title: "Nộp báo cáo Q4".to_string(),
            body: Some("Gửi bản final".to_string()),
            fire_at: "2026-11-30T03:00:00Z".to_string(),
            target_kind: Some(ReminderTargetKind::Task),
            target_id: Some("t1".to_string()),
        })
        .await
        .unwrap();
    assert_eq!(edited_same_time.id, created.id);
    assert_eq!(edited_same_time.title, "Nộp báo cáo Q4");
    assert_eq!(edited_same_time.status, ReminderStatus::Dismissed);

    clock.set("2026-11-30T01:10:00Z");
    let rearmed = svc
        .upsert(UpsertReminderInput {
            id: None,
            source_key: Some("task:t1".to_string()),
            title: "Nộp báo cáo Q4".to_string(),
            body: None,
            fire_at: "2026-11-30T12:00:00+07:00".to_string(),
            target_kind: Some(ReminderTargetKind::Task),
            target_id: Some("t1".to_string()),
        })
        .await
        .unwrap();
    assert_eq!(rearmed.id, created.id);
    assert_eq!(rearmed.status, ReminderStatus::Scheduled);
    assert!(!rearmed.popup_acked);
    assert_eq!(rearmed.fire_at, "2026-11-30T05:00:00.000Z");

    let invalid = svc
        .upsert(UpsertReminderInput {
            title: "   ".to_string(),
            fire_at: "2026-11-30T12:00:00Z".to_string(),
            ..Default::default()
        })
        .await
        .unwrap_err();
    assert!(matches!(invalid, DomainError::Validation(_)));
}

#[tokio::test]
async fn startup_sweep_moves_overdue_to_missed_and_prunes_old_dismissed() {
    let (svc, store, clock) = make_service("2026-10-26T10:00:00Z");

    let old_dismissed = svc
        .upsert(UpsertReminderInput {
            title: "Nhắc cũ 35 ngày".to_string(),
            fire_at: "2026-10-26T09:00:00Z".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    svc.dismiss(&old_dismissed.id).await.unwrap();

    clock.set("2026-11-15T10:00:00Z");
    let recent_dismissed = svc
        .upsert(UpsertReminderInput {
            title: "Nhắc cũ 15 ngày".to_string(),
            fire_at: "2026-11-15T09:00:00Z".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    svc.dismiss(&recent_dismissed.id).await.unwrap();

    clock.set("2026-11-30T07:00:00Z");
    let item1 = svc
        .upsert(UpsertReminderInput {
            title: "Quá giờ sáng".to_string(),
            fire_at: "2026-11-30T08:00:00Z".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    let item2 = svc
        .upsert(UpsertReminderInput {
            title: "Chiều mới nhắc".to_string(),
            fire_at: "2026-11-30T14:00:00Z".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();

    clock.set("2026-11-30T10:00:00Z");
    let swept = svc.sweep_missed_on_startup().await.unwrap();
    assert_eq!(swept.len(), 1);
    assert_eq!(swept[0].id, item1.id);
    assert_eq!(swept[0].status, ReminderStatus::Missed);
    assert!(!swept[0].popup_acked);

    let item2_after = store.get_reminder(&item2.id).await.unwrap().unwrap();
    assert_eq!(item2_after.status, ReminderStatus::Scheduled);

    assert!(store.get_reminder(&old_dismissed.id).await.unwrap().is_none());
    assert!(store
        .get_reminder(&recent_dismissed.id)
        .await
        .unwrap()
        .is_some());
}

#[tokio::test]
async fn tick_due_splits_live_toast_and_sleep_lag_missed() {
    let (svc, store, clock) = make_service("2026-11-30T09:00:00Z");

    let item_a = svc
        .upsert(UpsertReminderInput {
            title: "Live toast".to_string(),
            fire_at: "2026-11-30T10:04:10Z".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    let item_b = svc
        .upsert(UpsertReminderInput {
            title: "Sleep lag missed".to_string(),
            fire_at: "2026-11-30T09:40:00Z".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    let item_future = svc
        .upsert(UpsertReminderInput {
            title: "Future".to_string(),
            fire_at: "2026-11-30T10:15:00Z".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();

    clock.set("2026-11-30T10:05:00Z");
    let outcome = svc.tick_due(120).await.unwrap();

    assert_eq!(outcome.live.len(), 1);
    assert_eq!(outcome.live[0].id, item_a.id);
    assert_eq!(outcome.live[0].status, ReminderStatus::Fired);
    assert!(outcome.live[0].popup_acked);

    assert_eq!(outcome.missed.len(), 1);
    assert_eq!(outcome.missed[0].id, item_b.id);
    assert_eq!(outcome.missed[0].status, ReminderStatus::Missed);
    assert!(!outcome.missed[0].popup_acked);

    let snap = svc.snapshot().await.unwrap();
    assert_eq!(snap.missed_popup.len(), 1);
    assert_eq!(snap.missed_popup[0].id, item_b.id);
    assert_eq!(
        store.get_reminder(&item_future.id).await.unwrap().unwrap().status,
        ReminderStatus::Scheduled
    );
}

#[tokio::test]
async fn ack_missed_popup_clears_popup_but_keeps_item_in_unread_bell() {
    let (svc, _, clock) = make_service("2026-11-30T08:00:00Z");

    let item = svc
        .upsert(UpsertReminderInput {
            title: "Nhắc họp".to_string(),
            fire_at: "2026-11-30T08:30:00Z".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();

    clock.set("2026-11-30T10:00:00Z");
    svc.sweep_missed_on_startup().await.unwrap();

    let before = svc.snapshot().await.unwrap();
    assert_eq!(before.unread.len(), 1);
    assert_eq!(before.missed_popup.len(), 1);

    let acked_count = svc
        .ack_missed_popup(std::slice::from_ref(&item.id))
        .await
        .unwrap();
    assert_eq!(acked_count, 1);

    let after = svc.snapshot().await.unwrap();
    assert!(after.missed_popup.is_empty());
    assert_eq!(after.unread.len(), 1);
    assert_eq!(after.unread[0].id, item.id);
    assert_eq!(after.unread[0].status, ReminderStatus::Missed);
    assert!(after.unread[0].popup_acked);

    assert_eq!(
        svc.ack_missed_popup(std::slice::from_ref(&item.id))
            .await
            .unwrap(),
        0
    );
}

#[tokio::test]
async fn snooze_rejects_past_time_and_resets_popup_acked() {
    let (svc, _, clock) = make_service("2026-11-30T08:00:00Z");

    let item = svc
        .upsert(UpsertReminderInput {
            title: "Kiểm tra build".to_string(),
            fire_at: "2026-11-30T08:30:00Z".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();

    clock.set("2026-11-30T10:00:00Z");
    svc.sweep_missed_on_startup().await.unwrap();
    svc.ack_missed_popup(std::slice::from_ref(&item.id))
        .await
        .unwrap();

    let past_err = svc
        .snooze(&item.id, "2026-11-30T09:59:00Z")
        .await
        .unwrap_err();
    assert!(matches!(past_err, DomainError::Validation(_)));

    let snoozed = svc
        .snooze(&item.id, "2026-11-30T17:15:00+07:00")
        .await
        .unwrap();
    assert_eq!(snoozed.status, ReminderStatus::Scheduled);
    assert!(!snoozed.popup_acked);
    assert_eq!(
        snoozed.snoozed_from.as_deref(),
        Some("2026-11-30T08:30:00.000Z")
    );
    assert_eq!(snoozed.fire_at, "2026-11-30T10:15:00.000Z");

    clock.set("2026-11-30T10:16:00Z");
    let snoozed_twice = svc
        .snooze(&item.id, "2026-11-30T18:00:00+07:00")
        .await
        .unwrap();
    assert_eq!(snoozed_twice.status, ReminderStatus::Scheduled);
    assert!(!snoozed_twice.popup_acked);
    assert_eq!(
        snoozed_twice.snoozed_from.as_deref(),
        Some("2026-11-30T08:30:00.000Z")
    );
    assert_eq!(snoozed_twice.fire_at, "2026-11-30T11:00:00.000Z");
}

#[tokio::test]
async fn dismiss_all_unread_marks_only_fired_and_missed_leaves_scheduled() {
    let (svc, _, clock) = make_service("2026-11-30T09:00:00Z");

    let fired_item = svc
        .upsert(UpsertReminderInput {
            title: "Fired".to_string(),
            fire_at: "2026-11-30T10:04:30Z".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    let missed_item = svc
        .upsert(UpsertReminderInput {
            title: "Missed".to_string(),
            fire_at: "2026-11-30T09:30:00Z".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    let scheduled_item = svc
        .upsert(UpsertReminderInput {
            title: "Scheduled".to_string(),
            fire_at: "2026-11-30T12:00:00Z".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();

    clock.set("2026-11-30T10:05:00Z");
    let outcome = svc.tick_due(120).await.unwrap();
    assert_eq!(outcome.live.len(), 1);
    assert_eq!(outcome.live[0].id, fired_item.id);
    assert_eq!(outcome.missed.len(), 1);
    assert_eq!(outcome.missed[0].id, missed_item.id);

    let count = svc.dismiss_all_unread().await.unwrap();
    assert_eq!(count, 2);

    let snap = svc.snapshot().await.unwrap();
    assert!(snap.unread.is_empty());
    assert!(snap.missed_popup.is_empty());
    assert_eq!(snap.scheduled.len(), 1);
    assert_eq!(snap.scheduled[0].id, scheduled_item.id);
    assert_eq!(snap.history.len(), 2);
    assert!(snap.history.iter().all(|r| r.status == ReminderStatus::Dismissed));

    // Snoozing a dismissed item moves it back from history to scheduled
    svc.snooze(&fired_item.id, "2026-11-30T11:00:00Z").await.unwrap();
    let after_snooze = svc.snapshot().await.unwrap();
    assert_eq!(
        after_snooze.history.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
        vec![missed_item.id.as_str()]
    );
    assert_eq!(after_snooze.scheduled.len(), 2);

    // Deleting a history item removes it completely
    svc.delete(&missed_item.id).await.unwrap();
    assert!(svc.snapshot().await.unwrap().history.is_empty());
}

#[test]
fn notification_settings_and_events_serde_contract() {
    let settings: AppSettings = serde_json::from_str("{}").unwrap();
    assert!(settings.notifications.sound_enabled);
    assert_eq!(
        NotificationSettings::default(),
        NotificationSettings {
            sound_enabled: true,
            os_enabled: true,
            minimize_to_tray: false,
        }
    );

    let raw_notif: NotificationSettings = serde_json::from_str("{}").unwrap();
    assert!(raw_notif.sound_enabled);
    assert!(raw_notif.os_enabled);
    assert!(!raw_notif.minimize_to_tray);

    let ev = serde_json::to_value(AppEvent::NotificationsChanged).unwrap();
    assert_eq!(ev["event"], "notifications:changed");

    let item = ReminderItem {
        id: "r1".to_string(),
        source_key: None,
        title: "Ping".to_string(),
        body: None,
        fire_at: "2026-11-30T10:00:00.000Z".to_string(),
        snoozed_from: None,
        status: ReminderStatus::Fired,
        popup_acked: true,
        target_kind: Some(ReminderTargetKind::Page),
        target_id: Some("p1".to_string()),
        created_at: "2026-11-30T09:00:00.000Z".to_string(),
        updated_at: "2026-11-30T10:00:00.000Z".to_string(),
    };
    let ev2 = serde_json::to_value(AppEvent::ReminderTriggered(item)).unwrap();
    assert_eq!(ev2["event"], "notifications:triggered");
    assert_eq!(ev2["payload"]["id"], "r1");
    assert_eq!(ev2["payload"]["targetKind"], "page");
}

#[tokio::test]
async fn snapshot_ordering_and_delete_operations() {
    let (svc, _, clock) = make_service("2026-11-30T09:00:00Z");

    let u1 = svc
        .upsert(UpsertReminderInput {
            source_key: Some("task:u1".to_string()),
            title: "Older unread".to_string(),
            fire_at: "2026-11-30T09:10:00Z".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    let u2 = svc
        .upsert(UpsertReminderInput {
            source_key: Some("task:u2".to_string()),
            title: "Newer unread".to_string(),
            fire_at: "2026-11-30T10:04:30Z".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    let s_late = svc
        .upsert(UpsertReminderInput {
            title: "Later scheduled".to_string(),
            fire_at: "2026-11-30T16:00:00Z".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    let s_early = svc
        .upsert(UpsertReminderInput {
            title: "Earlier scheduled".to_string(),
            fire_at: "2026-11-30T11:00:00Z".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();

    clock.set("2026-11-30T10:05:00Z");
    svc.tick_due(120).await.unwrap();

    let snap = svc.snapshot().await.unwrap();
    assert_eq!(
        snap.unread.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
        vec![u2.id.as_str(), u1.id.as_str()]
    );
    assert_eq!(
        snap.scheduled
            .iter()
            .map(|r| r.id.as_str())
            .collect::<Vec<_>>(),
        vec![s_early.id.as_str(), s_late.id.as_str()]
    );

    assert!(svc.delete_by_source_key("task:u1").await.unwrap());
    assert!(!svc.delete_by_source_key("task:u1").await.unwrap());
    svc.delete(&s_early.id).await.unwrap();

    let snap2 = svc.snapshot().await.unwrap();
    assert_eq!(snap2.unread.len(), 1);
    assert_eq!(snap2.scheduled.len(), 1);
    assert!(matches!(
        svc.dismiss("missing").await,
        Err(DomainError::NotFound(_))
    ));
    assert!(matches!(
        svc.snooze("missing", "2026-11-30T12:00:00Z").await,
        Err(DomainError::NotFound(_))
    ));
}
