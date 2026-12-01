use std::collections::HashSet;
use std::sync::Arc;

use chrono::{DateTime, Duration, SecondsFormat, Utc};

use crate::error::DomainError;
use crate::models::{
    NotificationSnapshot, ReminderItem, ReminderStatus, TickOutcome, UpsertReminderInput,
};
use crate::ports::{Clock, IdGenerator, NotificationStore};

const MAX_ID_ATTEMPTS: usize = 10;
const DISMISSED_RETENTION_DAYS: i64 = 30;
const RECENT_HISTORY_LIMIT: usize = 20;

fn format_utc(dt: DateTime<Utc>) -> String {
    dt.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn parse_utc(raw: &str) -> Result<DateTime<Utc>, DomainError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(DomainError::Validation(
            "timestamp must be a non-empty RFC3339 string".to_string(),
        ));
    }
    let parsed = DateTime::parse_from_rfc3339(trimmed)
        .map_err(|e| DomainError::Validation(format!("invalid RFC3339 timestamp: {e}")))?;
    Ok(parsed.with_timezone(&Utc))
}

fn clean_opt(value: Option<String>) -> Option<String> {
    value
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// Normalizes any valid RFC3339 timestamp (with arbitrary offset) to canonical UTC `...Z` (millis).
pub fn canonicalize_utc_iso(raw: &str) -> Result<String, DomainError> {
    parse_utc(raw).map(format_utc)
}

/// Pure domain service managing reminder scheduling, missed-sweep, live-vs-missed ticks, and ack state.
pub struct ReminderService {
    store: Arc<dyn NotificationStore>,
    clock: Arc<dyn Clock>,
    ids: Arc<dyn IdGenerator>,
}

impl ReminderService {
    pub fn new(
        store: Arc<dyn NotificationStore>,
        clock: Arc<dyn Clock>,
        ids: Arc<dyn IdGenerator>,
    ) -> Self {
        Self { store, clock, ids }
    }

    fn now_utc(&self) -> Result<DateTime<Utc>, DomainError> {
        parse_utc(&self.clock.now_iso())
    }

    async fn generate_unique_id(&self) -> Result<String, DomainError> {
        for _ in 0..=MAX_ID_ATTEMPTS {
            let candidate = self.ids.next_short_id();
            if self.store.get_reminder(&candidate).await?.is_none() {
                return Ok(candidate);
            }
        }
        Err(DomainError::Validation(
            "could not allocate unique reminder id".to_string(),
        ))
    }

    pub async fn upsert(&self, input: UpsertReminderInput) -> Result<ReminderItem, DomainError> {
        let title = input.title.trim().to_string();
        if title.is_empty() {
            return Err(DomainError::Validation(
                "title must be a non-empty string".to_string(),
            ));
        }
        let fire_at = canonicalize_utc_iso(&input.fire_at)?;
        let req_id = clean_opt(input.id);
        let source_key = clean_opt(input.source_key);
        let body = clean_opt(input.body);
        let target_id = clean_opt(input.target_id);
        let now_iso = format_utc(self.now_utc()?);

        let mut existing = match source_key.as_deref() {
            Some(key) => self.store.find_by_source_key(key).await?,
            None => None,
        };
        if existing.is_none() {
            if let Some(ref id) = req_id {
                existing = self.store.get_reminder(id).await?;
            }
        }

        let item = match existing {
            Some(prev) => {
                let time_changed = prev.fire_at != fire_at;
                ReminderItem {
                    id: prev.id,
                    source_key: source_key.or(prev.source_key),
                    title,
                    body,
                    fire_at,
                    snoozed_from: if time_changed { None } else { prev.snoozed_from },
                    status: if time_changed {
                        ReminderStatus::Scheduled
                    } else {
                        prev.status
                    },
                    popup_acked: if time_changed { false } else { prev.popup_acked },
                    target_kind: input.target_kind,
                    target_id,
                    created_at: prev.created_at,
                    updated_at: now_iso,
                }
            }
            None => {
                let id = match req_id {
                    Some(id) => id,
                    None => self.generate_unique_id().await?,
                };
                ReminderItem {
                    id,
                    source_key,
                    title,
                    body,
                    fire_at,
                    snoozed_from: None,
                    status: ReminderStatus::Scheduled,
                    popup_acked: false,
                    target_kind: input.target_kind,
                    target_id,
                    created_at: now_iso.clone(),
                    updated_at: now_iso,
                }
            }
        };

        self.store.upsert_reminder(&item).await?;
        Ok(item)
    }

    pub async fn snapshot(&self) -> Result<NotificationSnapshot, DomainError> {
        let active = self.store.list_active().await?;
        let mut unread = Vec::new();
        let mut missed_popup = Vec::new();
        let mut scheduled = Vec::new();

        for item in active {
            match item.status {
                ReminderStatus::Fired => unread.push(item),
                ReminderStatus::Missed => {
                    if !item.popup_acked {
                        missed_popup.push(item.clone());
                    }
                    unread.push(item);
                }
                ReminderStatus::Scheduled => scheduled.push(item),
                ReminderStatus::Dismissed => {}
            }
        }

        let desc_order = |a: &ReminderItem, b: &ReminderItem| {
            b.fire_at
                .cmp(&a.fire_at)
                .then_with(|| b.updated_at.cmp(&a.updated_at))
                .then_with(|| a.id.cmp(&b.id))
        };
        unread.sort_by(desc_order);
        missed_popup.sort_by(desc_order);
        scheduled.sort_by(|a, b| a.fire_at.cmp(&b.fire_at).then_with(|| a.id.cmp(&b.id)));

        let mut history = self
            .store
            .list_recent_dismissed(RECENT_HISTORY_LIMIT)
            .await?;
        history.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| b.fire_at.cmp(&a.fire_at))
                .then_with(|| a.id.cmp(&b.id))
        });
        history.truncate(RECENT_HISTORY_LIMIT);

        Ok(NotificationSnapshot {
            unread,
            missed_popup,
            scheduled,
            history,
        })
    }

    pub async fn sweep_missed_on_startup(&self) -> Result<Vec<ReminderItem>, DomainError> {
        let now_dt = self.now_utc()?;
        let now_iso = format_utc(now_dt);
        let cutoff_iso = format_utc(now_dt - Duration::days(DISMISSED_RETENTION_DAYS));

        self.store.prune_dismissed_before(&cutoff_iso).await?;

        let due = self.store.list_due_scheduled(&now_iso).await?;
        let mut moved = Vec::new();
        for mut item in due {
            if item.status != ReminderStatus::Scheduled {
                continue;
            }
            item.status = ReminderStatus::Missed;
            item.popup_acked = false;
            item.updated_at = now_iso.clone();
            self.store.upsert_reminder(&item).await?;
            moved.push(item);
        }
        moved.sort_by(|a, b| a.fire_at.cmp(&b.fire_at).then_with(|| a.id.cmp(&b.id)));
        Ok(moved)
    }

    pub async fn tick_due(&self, live_grace_secs: i64) -> Result<TickOutcome, DomainError> {
        let now_dt = self.now_utc()?;
        let now_iso = format_utc(now_dt);
        let grace = Duration::seconds(live_grace_secs);
        let due = self.store.list_due_scheduled(&now_iso).await?;

        let mut live = Vec::new();
        let mut missed = Vec::new();
        for mut item in due {
            if item.status != ReminderStatus::Scheduled {
                continue;
            }
            let fire_dt = parse_utc(&item.fire_at)?;
            let is_live = now_dt - fire_dt <= grace;
            item.updated_at = now_iso.clone();
            if is_live {
                item.status = ReminderStatus::Fired;
                item.popup_acked = true;
                self.store.upsert_reminder(&item).await?;
                live.push(item);
            } else {
                item.status = ReminderStatus::Missed;
                item.popup_acked = false;
                self.store.upsert_reminder(&item).await?;
                missed.push(item);
            }
        }

        let asc_order = |a: &ReminderItem, b: &ReminderItem| {
            a.fire_at.cmp(&b.fire_at).then_with(|| a.id.cmp(&b.id))
        };
        live.sort_by(asc_order);
        missed.sort_by(asc_order);
        Ok(TickOutcome { live, missed })
    }

    pub async fn snooze(&self, id: &str, new_fire_at: &str) -> Result<ReminderItem, DomainError> {
        let new_dt = parse_utc(new_fire_at)?;
        let now_dt = self.now_utc()?;
        if new_dt <= now_dt {
            return Err(DomainError::Validation(
                "snooze time must be in the future".to_string(),
            ));
        }

        let mut item = self
            .store
            .get_reminder(id)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("reminder not found: {id}")))?;

        if item.snoozed_from.is_none() {
            item.snoozed_from = Some(item.fire_at.clone());
        }
        item.fire_at = format_utc(new_dt);
        item.status = ReminderStatus::Scheduled;
        item.popup_acked = false;
        item.updated_at = format_utc(now_dt);
        self.store.upsert_reminder(&item).await?;
        Ok(item)
    }

    pub async fn dismiss(&self, id: &str) -> Result<ReminderItem, DomainError> {
        let mut item = self
            .store
            .get_reminder(id)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("reminder not found: {id}")))?;
        item.status = ReminderStatus::Dismissed;
        item.popup_acked = true;
        item.updated_at = format_utc(self.now_utc()?);
        self.store.upsert_reminder(&item).await?;
        Ok(item)
    }

    pub async fn dismiss_all_unread(&self) -> Result<usize, DomainError> {
        let active = self.store.list_active().await?;
        let now_iso = format_utc(self.now_utc()?);
        let mut count = 0;

        for mut item in active {
            if matches!(item.status, ReminderStatus::Fired | ReminderStatus::Missed) {
                item.status = ReminderStatus::Dismissed;
                item.popup_acked = true;
                item.updated_at = now_iso.clone();
                self.store.upsert_reminder(&item).await?;
                count += 1;
            }
        }
        Ok(count)
    }

    pub async fn ack_missed_popup(&self, ids: &[String]) -> Result<usize, DomainError> {
        let now_iso = format_utc(self.now_utc()?);
        let mut seen = HashSet::with_capacity(ids.len());
        let mut count = 0;

        for id in ids {
            if !seen.insert(id.as_str()) {
                continue;
            }
            if let Some(mut item) = self.store.get_reminder(id).await? {
                if item.status == ReminderStatus::Missed && !item.popup_acked {
                    item.popup_acked = true;
                    item.updated_at = now_iso.clone();
                    self.store.upsert_reminder(&item).await?;
                    count += 1;
                }
            }
        }
        Ok(count)
    }

    pub async fn delete(&self, id: &str) -> Result<(), DomainError> {
        self.store.delete_reminder(id).await
    }

    pub async fn find_by_source_key(&self, key: &str) -> Result<Option<ReminderItem>, DomainError> {
        let trimmed = key.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        self.store.find_by_source_key(trimmed).await
    }

    pub async fn delete_by_source_key(&self, key: &str) -> Result<bool, DomainError> {
        let trimmed = key.trim();
        if trimmed.is_empty() {
            return Ok(false);
        }
        self.store.delete_by_source_key(trimmed).await
    }
}
