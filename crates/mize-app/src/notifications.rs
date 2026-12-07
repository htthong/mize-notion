use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, SecondsFormat, Utc};

use mize_domain::{
    AppEvent, DomainError, EventSink, NotificationChannel, NotificationSnapshot, NotificationStore,
    ReminderItem, ReminderStatus, TickOutcome, UpsertReminderInput,
};

use crate::app::MizeApp;

const LIVE_GRACE_SECS: i64 = 120;
const MAX_LOOP_SLEEP_SECS: u64 = 30;
const DEFAULT_TEST_TITLE: &str = "Nhắc hẹn thử nghiệm";
/// Hard cap for OS-level scheduled notifications (compatible with iOS 64-item limit & Android AlarmManager).
pub const MAX_OS_SCHEDULED_REMINDERS: usize = 48;

/// Default Phase 1 notification channel forwarding live triggers over `EventSink`.
pub struct InAppNotificationChannel {
    event_sink: Arc<dyn EventSink>,
}

impl InAppNotificationChannel {
    pub fn new(event_sink: Arc<dyn EventSink>) -> Self {
        Self { event_sink }
    }
}

#[async_trait]
impl NotificationChannel for InAppNotificationChannel {
    async fn deliver_live(&self, item: &ReminderItem) -> Result<(), DomainError> {
        self.event_sink
            .emit(AppEvent::ReminderTriggered(item.clone()));
        Ok(())
    }

    async fn notify_missed_batch(&self, _count: usize) -> Result<(), DomainError> {
        // Missed-batch UI refresh is emitted by `tick_due_reminders` via `NotificationsChanged`.
        Ok(())
    }
}

impl MizeApp {
    pub async fn register_notification_channel(&self, channel: Arc<dyn NotificationChannel>) {
        self.notification_channels.write().await.push(channel);
        self.sync_scheduled_notifications().await;
    }

    pub async fn sync_scheduled_notifications(&self) {
        let upcoming = {
            let rt = self.runtime.read().await;
            let Ok(active) = rt.cache.list_active().await else {
                return;
            };
            let mut scheduled: Vec<ReminderItem> = active
                .into_iter()
                .filter(|item| item.status == ReminderStatus::Scheduled)
                .collect();
            scheduled.sort_by(|a, b| a.fire_at.cmp(&b.fire_at).then_with(|| a.id.cmp(&b.id)));
            scheduled.truncate(MAX_OS_SCHEDULED_REMINDERS);
            scheduled
        };
        let channels = self.notification_channels.read().await.clone();
        for ch in channels {
            let _ = ch.sync_scheduled(&upcoming).await;
        }
    }

    pub(crate) async fn clear_delivered_on_channels(&self, reminder_ids: &[String]) {
        if reminder_ids.is_empty() {
            return;
        }
        let channels = self.notification_channels.read().await.clone();
        for ch in channels {
            let _ = ch.clear_delivered(reminder_ids).await;
        }
    }

    pub async fn notifications_snapshot(&self) -> Result<NotificationSnapshot, DomainError> {
        let rt = self.runtime.read().await;
        rt.reminders.snapshot().await
    }

    pub async fn upsert_reminder(
        &self,
        input: UpsertReminderInput,
    ) -> Result<ReminderItem, DomainError> {
        let item = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.reminders.upsert(input).await?
        };
        self.reminder_notify.notify_one();
        self.sync_scheduled_notifications().await;
        self.event_sink.emit(AppEvent::NotificationsChanged);
        Ok(item)
    }

    pub async fn snooze_reminder(
        &self,
        id: &str,
        new_fire_at: &str,
    ) -> Result<ReminderItem, DomainError> {
        let item = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.reminders.snooze(id, new_fire_at).await?
        };
        self.reminder_notify.notify_one();
        self.clear_delivered_on_channels(std::slice::from_ref(&item.id)).await;
        self.sync_scheduled_notifications().await;
        self.event_sink.emit(AppEvent::NotificationsChanged);
        Ok(item)
    }

    pub async fn dismiss_reminder(&self, id: &str) -> Result<ReminderItem, DomainError> {
        let item = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.reminders.dismiss(id).await?
        };
        self.reminder_notify.notify_one();
        self.clear_delivered_on_channels(std::slice::from_ref(&item.id)).await;
        self.sync_scheduled_notifications().await;
        self.event_sink.emit(AppEvent::NotificationsChanged);
        Ok(item)
    }

    pub async fn dismiss_all_notifications(&self) -> Result<usize, DomainError> {
        let (count, unread_ids) = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            let unread_ids: Vec<String> = rt
                .cache
                .list_active()
                .await?
                .into_iter()
                .filter(|item| {
                    matches!(
                        item.status,
                        ReminderStatus::Fired | ReminderStatus::Missed
                    )
                })
                .map(|item| item.id)
                .collect();
            let count = rt.reminders.dismiss_all_unread().await?;
            (count, unread_ids)
        };
        self.clear_delivered_on_channels(&unread_ids).await;
        if count > 0 {
            self.sync_scheduled_notifications().await;
            self.event_sink.emit(AppEvent::NotificationsChanged);
        }
        Ok(count)
    }

    pub async fn ack_missed_popup(&self, ids: Vec<String>) -> Result<usize, DomainError> {
        let count = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.reminders.ack_missed_popup(&ids).await?
        };
        if count > 0 {
            self.event_sink.emit(AppEvent::NotificationsChanged);
        }
        Ok(count)
    }

    pub async fn delete_reminder(&self, id: &str) -> Result<(), DomainError> {
        {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.reminders.delete(id).await?;
        }
        self.reminder_notify.notify_one();
        self.clear_delivered_on_channels(&[id.to_string()]).await;
        self.sync_scheduled_notifications().await;
        self.event_sink.emit(AppEvent::NotificationsChanged);
        Ok(())
    }

    pub async fn delete_reminder_by_source(&self, key: &str) -> Result<bool, DomainError> {
        let (deleted, existing_id) = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            let existing_id = rt.cache.find_by_source_key(key).await?.map(|item| item.id);
            let deleted = rt.reminders.delete_by_source_key(key).await?;
            (deleted, existing_id)
        };
        if deleted {
            self.reminder_notify.notify_one();
            if let Some(id) = existing_id {
                self.clear_delivered_on_channels(&[id]).await;
            }
            self.sync_scheduled_notifications().await;
            self.event_sink.emit(AppEvent::NotificationsChanged);
        }
        Ok(deleted)
    }

    pub async fn schedule_test_reminder(
        &self,
        delay_secs: i64,
        title: Option<String>,
    ) -> Result<ReminderItem, DomainError> {
        let clean_title = title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_TEST_TITLE)
            .to_string();
        let delta = chrono::TimeDelta::try_seconds(delay_secs)
            .ok_or_else(|| DomainError::Validation("delay_secs out of range".to_string()))?;
        let fire_dt = Utc::now().checked_add_signed(delta).ok_or_else(|| {
            DomainError::Validation("delay_secs timestamp overflow".to_string())
        })?;
        let fire_at = fire_dt.to_rfc3339_opts(SecondsFormat::Millis, true);
        let input = UpsertReminderInput {
            id: None,
            source_key: None,
            title: clean_title,
            body: None,
            fire_at,
            target_kind: None,
            target_id: None,
        };

        let item = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            let inserted = rt.reminders.upsert(input).await?;
            if delay_secs <= 0 {
                rt.reminders.sweep_missed_on_startup().await?;
                rt.cache
                    .get_reminder(&inserted.id)
                    .await?
                    .unwrap_or(inserted)
            } else {
                inserted
            }
        };

        if delay_secs > 0 {
            self.reminder_notify.notify_one();
        }
        self.sync_scheduled_notifications().await;
        self.event_sink.emit(AppEvent::NotificationsChanged);
        Ok(item)
    }

    pub async fn tick_due_reminders(&self) -> Result<TickOutcome, DomainError> {
        let outcome = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.reminders.tick_due(LIVE_GRACE_SECS).await?
        };

        if !outcome.live.is_empty() || !outcome.missed.is_empty() {
            let channels = self.notification_channels.read().await.clone();
            for item in &outcome.live {
                for ch in &channels {
                    let _ = ch.deliver_live(item).await;
                }
            }
            if !outcome.missed.is_empty() {
                for ch in &channels {
                    let _ = ch.notify_missed_batch(outcome.missed.len()).await;
                }
            }
            self.sync_scheduled_notifications().await;
            self.event_sink.emit(AppEvent::NotificationsChanged);
        }

        Ok(outcome)
    }
}

fn compute_loop_sleep_duration(next_fire_at: Option<&str>) -> Duration {
    let max_sleep = Duration::from_secs(MAX_LOOP_SLEEP_SECS);
    let Some(raw) = next_fire_at else {
        return max_sleep;
    };
    let Ok(dt) = DateTime::parse_from_rfc3339(raw) else {
        return max_sleep;
    };
    let delta = dt.with_timezone(&Utc) - Utc::now();
    if delta <= chrono::Duration::zero() {
        return Duration::from_millis(50);
    }
    delta.to_std().map_or(max_sleep, |d| d.min(max_sleep))
}

/// Background scheduler waking dynamically at the next scheduled reminder (capped at 30s)
/// or immediately whenever reminders or workspace root change.
pub async fn run_reminder_loop(app: Arc<MizeApp>) {
    let mut last_local_date = chrono::Local::now().date_naive();
    loop {
        let current_local_date = chrono::Local::now().date_naive();
        if current_local_date != last_local_date {
            last_local_date = current_local_date;
            let _ = app.reconcile_task_reminders().await;
        }
        let _ = app.tick_due_reminders().await;

        let next_fire_at = {
            let rt = app.runtime.read().await;
            rt.cache.next_scheduled_fire_at().await.ok().flatten()
        };
        let sleep_dur = compute_loop_sleep_duration(next_fire_at.as_deref());

        tokio::select! {
            _ = tokio::time::sleep(sleep_dur) => {}
            _ = app.reminder_notify.notified() => {}
        }
    }
}
