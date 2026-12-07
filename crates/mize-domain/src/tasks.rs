use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use chrono::{
    DateTime, Datelike, Duration, FixedOffset, NaiveDate, NaiveTime, SecondsFormat, TimeZone, Utc,
    Weekday,
};

use crate::error::DomainError;
use crate::models::{
    CreateTaskInput, ReminderItem, ReminderStatus, TaskFilter, TaskFrontmatter, TaskItem,
    TaskRepeat, TaskStatus, UpdateTaskInput,
};
use crate::ports::{Clock, IdGenerator, TaskIndexCache, TaskStore};
use crate::reminders::canonicalize_utc_iso;
use crate::task_frontmatter::stringify_task;
use crate::text::task_file_name;

const MAX_ID_ATTEMPTS: usize = 10;

/// Projected or persisted occurrence of a task on a specific calendar date (`YYYY-MM-DD`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectedTaskOccurrence {
    pub source_task: TaskItem,
    pub occurrence_date: String,
    pub is_virtual: bool,
}

fn resolve_fixed_offset(utc_offset_minutes: Option<i32>) -> FixedOffset {
    utc_offset_minutes
        .filter(|&m| (-840..=840).contains(&m))
        .and_then(|m| FixedOffset::east_opt(m * 60))
        .unwrap_or_else(|| FixedOffset::east_opt(0).expect("utc offset 0"))
}

fn format_utc_millis(dt: DateTime<Utc>) -> String {
    dt.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn local_date_time_to_utc(
    date: NaiveDate,
    time: NaiveTime,
    fixed_offset: FixedOffset,
) -> Option<DateTime<Utc>> {
    fixed_offset
        .from_local_datetime(&date.and_time(time))
        .single()
        .map(|local_dt| local_dt.with_timezone(&Utc))
}

fn shift_reminder_for_target_date(
    reminder_at: Option<&str>,
    old_due_date: Option<NaiveDate>,
    target_date: NaiveDate,
    now_utc: DateTime<Utc>,
    fixed_offset: FixedOffset,
) -> Option<String> {
    let raw = reminder_at?;
    let dt = DateTime::parse_from_rfc3339(raw).ok()?;
    let old_local = dt.with_timezone(&fixed_offset);
    let old_time = old_local.time();
    let target_with_lead = match old_due_date {
        Some(bd) => {
            let lead_days = (bd - old_local.date_naive()).num_days().clamp(0, 30);
            target_date - Duration::days(lead_days)
        }
        None => target_date,
    };

    let chosen = match local_date_time_to_utc(target_with_lead, old_time, fixed_offset) {
        Some(ts) if ts > now_utc => Some(ts),
        _ => local_date_time_to_utc(target_date, old_time, fixed_offset)
            .filter(|ts| *ts > now_utc),
    };
    chosen.map(format_utc_millis)
}

/// Keeps reminders already in the future untouched; shifts past reminders onto `target_date`
/// (preserving `lead_days` and local clock time with fallback to `target_date`) when still future,
/// otherwise clears to `None`.
pub fn shift_reminder_on_reschedule(
    reminder_at: Option<&str>,
    old_due_date: Option<NaiveDate>,
    target_date: NaiveDate,
    now_utc: DateTime<Utc>,
    utc_offset_minutes: Option<i32>,
) -> Option<String> {
    let raw = reminder_at?;
    let rem_utc = DateTime::parse_from_rfc3339(raw)
        .ok()?
        .with_timezone(&Utc);
    if rem_utc > now_utc {
        return Some(format_utc_millis(rem_utc));
    }
    let fixed_offset = resolve_fixed_offset(utc_offset_minutes);
    shift_reminder_for_target_date(Some(raw), old_due_date, target_date, now_utc, fixed_offset)
}

/// Computes the next strictly-future canonical UTC reminder timestamp for an open recurring task,
/// preserving `lead_days` (0..=30) and local time-of-day across `TaskRepeat`.
pub fn compute_next_recurring_reminder_utc(
    task: &TaskItem,
    now_utc: DateTime<Utc>,
    utc_offset_minutes: i32,
) -> Option<String> {
    if task.status != TaskStatus::Todo {
        return None;
    }
    let repeat = task.repeat?;
    let raw_rem = task.reminder_at.as_deref()?;
    let rem_utc = DateTime::parse_from_rfc3339(raw_rem)
        .ok()?
        .with_timezone(&Utc);

    let fixed_offset = resolve_fixed_offset(Some(utc_offset_minutes));
    let old_local = rem_utc.with_timezone(&fixed_offset);
    let old_time = old_local.time();
    let local_today = now_utc.with_timezone(&fixed_offset).date_naive();
    let floor_date = local_today - Duration::days(1);

    let parsed_due = task
        .due_date
        .as_deref()
        .and_then(|d| NaiveDate::parse_from_str(d, "%Y-%m-%d").ok());
    let base_date = parsed_due.unwrap_or_else(|| old_local.date_naive());
    let lead_days = parsed_due
        .map(|bd| (bd - old_local.date_naive()).num_days().clamp(0, 30))
        .unwrap_or(0);

    let mut occ = if base_date >= floor_date {
        base_date
    } else {
        match repeat {
            TaskRepeat::Weekly => {
                let diff_days = (floor_date - base_date).num_days();
                let weeks = diff_days / 7;
                let anchor = base_date + Duration::days(weeks * 7);
                repeat.next_due_date(anchor)
            }
            TaskRepeat::Daily | TaskRepeat::Weekdays => repeat.next_due_date(floor_date),
        }
    };

    for _ in 0..64 {
        let lead_target = occ - Duration::days(lead_days);
        if let Some(ts) = local_date_time_to_utc(lead_target, old_time, fixed_offset) {
            if ts > now_utc {
                return Some(format_utc_millis(ts));
            }
        }
        if let Some(ts) = local_date_time_to_utc(occ, old_time, fixed_offset) {
            if ts > now_utc {
                return Some(format_utc_millis(ts));
            }
        }
        let next = repeat.next_due_date(occ);
        if next <= occ {
            break;
        }
        occ = next;
    }

    None
}

/// Resolves the effective UTC `fire_at` for scheduling a task's reminder in SQLite at `now_utc`.
///
/// For open recurring tasks whose `reminder_at` is on a past calendar day or already dismissed,
/// rolls over to the next future occurrence without modifying the on-disk `.md` file, while
/// protecting active future snoozes, already-rolled-over schedules, and same-day unread alerts.
pub fn resolve_effective_task_reminder_utc(
    task: &TaskItem,
    existing: Option<&ReminderItem>,
    now_utc: DateTime<Utc>,
    utc_offset_minutes: i32,
) -> Result<Option<String>, DomainError> {
    if task.status == TaskStatus::Done {
        return Ok(None);
    }
    let Some(raw_fire_at) = task.reminder_at.as_deref() else {
        return Ok(None);
    };

    let base_fire_at = canonicalize_utc_iso(raw_fire_at)?;

    if task.repeat.is_none() {
        let effective = match existing {
            Some(prev) if prev.snoozed_from.as_deref() == Some(base_fire_at.as_str()) => {
                prev.fire_at.clone()
            }
            _ => base_fire_at,
        };
        return Ok(Some(effective));
    }

    let base_utc = DateTime::parse_from_rfc3339(&base_fire_at)
        .map(|dt| dt.with_timezone(&Utc))
        .map_err(|e| DomainError::Validation(format!("invalid RFC3339 timestamp: {e}")))?;

    if base_utc > now_utc {
        let effective = match existing {
            Some(prev) if prev.snoozed_from.as_deref() == Some(base_fire_at.as_str()) => {
                prev.fire_at.clone()
            }
            _ => base_fire_at,
        };
        return Ok(Some(effective));
    }

    let fixed_offset = resolve_fixed_offset(Some(utc_offset_minutes));
    let base_local = base_utc.with_timezone(&fixed_offset);
    let local_today = now_utc.with_timezone(&fixed_offset).date_naive();
    let next_rolled = compute_next_recurring_reminder_utc(task, now_utc, utc_offset_minutes);

    if let Some(prev) = existing {
        let prev_utc = DateTime::parse_from_rfc3339(&prev.fire_at)
            .ok()
            .map(|dt| dt.with_timezone(&Utc));

        // 1. Protect active future snooze matching the task's base timestamp or local clock time.
        if let (Some(p_utc), Some(sf)) = (prev_utc, prev.snoozed_from.as_deref()) {
            let schedule_matches = sf == base_fire_at
                || DateTime::parse_from_rfc3339(sf)
                    .ok()
                    .is_some_and(|dt| dt.with_timezone(&fixed_offset).time() == base_local.time());
            if p_utc > now_utc && schedule_matches {
                return Ok(Some(prev.fire_at.clone()));
            }
        }

        // 2. Preserve already-rolled-over future schedule (prevents same-day dismiss/rebuild revert).
        if prev.status == ReminderStatus::Scheduled && prev_utc.is_some_and(|p_utc| p_utc > now_utc)
        {
            return Ok(Some(next_rolled.unwrap_or(base_fire_at)));
        }

        // 3. Protect same-day unread (Fired / Missed) notification while the user is viewing it.
        if matches!(prev.status, ReminderStatus::Fired | ReminderStatus::Missed)
            && prev_utc.is_some_and(|p_utc| p_utc.with_timezone(&fixed_offset).date_naive() == local_today)
        {
            return Ok(Some(prev.fire_at.clone()));
        }
    }

    // 4. Roll over when reminder is from an earlier local calendar day or already dismissed.
    if base_local.date_naive() < local_today
        || existing.is_some_and(|p| p.status == ReminderStatus::Dismissed)
    {
        return Ok(Some(next_rolled.unwrap_or(base_fire_at)));
    }

    // 5. Same-day initial/pending due reminder triggers normally.
    Ok(Some(base_fire_at))
}

fn recurring_series_key(task: &TaskItem) -> Option<(String, &'static str, String)> {
    let repeat = task.repeat?;
    Some((
        task.title.trim().to_lowercase(),
        repeat.as_str(),
        task.due_time
            .as_deref()
            .unwrap_or("")
            .trim()
            .to_string(),
    ))
}

/// Projects virtual future recurring occurrences for open (`Todo`) tasks within `[from_date, to_date]`,
/// matching frontend `expandRecurringTasksInRange` 1:1.
pub fn project_virtual_occurrences_in_range(
    tasks: &[TaskItem],
    from_date: &str,
    to_date: &str,
    today_date: &str,
) -> Vec<ProjectedTaskOccurrence> {
    let Ok(from_d) = NaiveDate::parse_from_str(from_date.trim(), "%Y-%m-%d") else {
        return Vec::new();
    };
    let Ok(to_d) = NaiveDate::parse_from_str(to_date.trim(), "%Y-%m-%d") else {
        return Vec::new();
    };
    let Ok(today_d) = NaiveDate::parse_from_str(today_date.trim(), "%Y-%m-%d") else {
        return Vec::new();
    };
    if from_d > to_d {
        return Vec::new();
    }

    let mut occupied: HashMap<NaiveDate, HashSet<(String, &'static str, String)>> = HashMap::new();
    for task in tasks {
        let Some(due_str) = task.due_date.as_deref() else {
            continue;
        };
        let Ok(due) = NaiveDate::parse_from_str(due_str, "%Y-%m-%d") else {
            continue;
        };
        if due < from_d || due > to_d {
            continue;
        }
        if let Some(key) = recurring_series_key(task) {
            occupied.entry(due).or_default().insert(key);
        }
    }

    let mut sources: Vec<(NaiveDate, TaskRepeat, &TaskItem)> = tasks
        .iter()
        .filter(|t| t.status == TaskStatus::Todo)
        .filter_map(|t| {
            let repeat = t.repeat?;
            let due = t
                .due_date
                .as_deref()
                .and_then(|d| NaiveDate::parse_from_str(d, "%Y-%m-%d").ok())?;
            Some((due, repeat, t))
        })
        .collect();

    // Anchor duplicate series to the newest active source task first (`due_date DESC`).
    sources.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.2.created.cmp(&a.2.created))
            .then_with(|| a.2.id.cmp(&b.2.id))
    });

    let mut out = Vec::new();
    for (source_due, repeat, task) in sources {
        let after_source = source_due + Duration::days(1);
        let lower_bound = after_source.max(today_d).max(from_d);
        if lower_bound > to_d {
            continue;
        }

        let first_hit = match repeat {
            TaskRepeat::Daily => lower_bound,
            TaskRepeat::Weekdays => match lower_bound.weekday() {
                Weekday::Sat => lower_bound + Duration::days(2),
                Weekday::Sun => lower_bound + Duration::days(1),
                _ => lower_bound,
            },
            TaskRepeat::Weekly => {
                let diff = (lower_bound - source_due).num_days();
                let rem = diff.rem_euclid(7);
                let delta = if rem == 0 { 0 } else { 7 - rem };
                lower_bound + Duration::days(delta)
            }
        };

        let Some(series_key) = recurring_series_key(task) else {
            continue;
        };

        let mut cur = first_hit;
        while cur <= to_d {
            let date_set = occupied.entry(cur).or_default();
            if date_set.insert(series_key.clone()) {
                out.push(ProjectedTaskOccurrence {
                    source_task: task.clone(),
                    occurrence_date: cur.format("%Y-%m-%d").to_string(),
                    is_virtual: true,
                });
            }
            let next = repeat.next_due_date(cur);
            if next <= cur {
                break;
            }
            cur = next;
        }
    }

    out.sort_by(|a, b| {
        a.occurrence_date
            .cmp(&b.occurrence_date)
            .then_with(|| a.source_task.due_time.is_none().cmp(&b.source_task.due_time.is_none()))
            .then_with(|| {
                a.source_task
                    .due_time
                    .as_deref()
                    .unwrap_or("")
                    .cmp(b.source_task.due_time.as_deref().unwrap_or(""))
            })
            .then_with(|| a.source_task.created.cmp(&b.source_task.created))
            .then_with(|| a.source_task.id.cmp(&b.source_task.id))
    });

    out
}

fn clean_opt(value: Option<String>) -> Option<String> {
    value
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn validate_due_date(raw: &str) -> Result<String, DomainError> {
    let trimmed = raw.trim();
    let valid_shape = trimmed.len() == 10
        && trimmed.bytes().enumerate().all(|(i, b)| match i {
            4 | 7 => b == b'-',
            _ => b.is_ascii_digit(),
        });
    if !valid_shape || NaiveDate::parse_from_str(trimmed, "%Y-%m-%d").is_err() {
        return Err(DomainError::Validation(format!(
            "dueDate must be YYYY-MM-DD: {trimmed}"
        )));
    }
    Ok(trimmed.to_string())
}

fn validate_due_time(raw: &str) -> Result<String, DomainError> {
    let trimmed = raw.trim();
    let valid_shape = trimmed.len() == 5
        && trimmed.bytes().enumerate().all(|(i, b)| match i {
            2 => b == b':',
            _ => b.is_ascii_digit(),
        });
    if !valid_shape || NaiveTime::parse_from_str(trimmed, "%H:%M").is_err() {
        return Err(DomainError::Validation(format!(
            "dueTime must be HH:MM: {trimmed}"
        )));
    }
    Ok(trimmed.to_string())
}

fn validate_opt_with<F>(raw: Option<String>, validate: F) -> Result<Option<String>, DomainError>
where
    F: FnOnce(&str) -> Result<String, DomainError>,
{
    match clean_opt(raw) {
        Some(v) => validate(&v).map(Some),
        None => Ok(None),
    }
}

fn patch_double_opt<F>(
    existing: Option<String>,
    patch: Option<Option<String>>,
    validate: F,
) -> Result<Option<String>, DomainError>
where
    F: FnOnce(&str) -> Result<String, DomainError>,
{
    match patch {
        None => Ok(existing),
        Some(None) => Ok(None),
        Some(Some(raw)) => validate_opt_with(Some(raw), validate),
    }
}

/// Pure domain service managing task CRUD, frontmatter persistence, and cache updates.
pub struct TaskService {
    store: Arc<dyn TaskStore>,
    cache: Arc<dyn TaskIndexCache>,
    clock: Arc<dyn Clock>,
    ids: Arc<dyn IdGenerator>,
}

impl TaskService {
    pub fn new(
        store: Arc<dyn TaskStore>,
        cache: Arc<dyn TaskIndexCache>,
        clock: Arc<dyn Clock>,
        ids: Arc<dyn IdGenerator>,
    ) -> Self {
        Self {
            store,
            cache,
            clock,
            ids,
        }
    }

    fn now_utc_iso(&self) -> Result<String, DomainError> {
        canonicalize_utc_iso(&self.clock.now_iso())
    }

    async fn generate_unique_id(&self) -> Result<String, DomainError> {
        for _ in 0..MAX_ID_ATTEMPTS {
            let candidate = self.ids.next_short_id();
            if self.cache.get_task(&candidate).await?.is_none() {
                return Ok(candidate);
            }
        }
        Err(DomainError::Validation(format!(
            "id collision: no unique task id after {MAX_ID_ATTEMPTS} attempts"
        )))
    }

    async fn persist_task(&self, item: &TaskItem) -> Result<(), DomainError> {
        let fm = TaskFrontmatter {
            id: item.id.clone(),
            title: item.title.clone(),
            status: item.status,
            due_date: item.due_date.clone(),
            due_time: item.due_time.clone(),
            reminder_at: item.reminder_at.clone(),
            repeat: item.repeat,
            page_id: item.page_id.clone(),
            completed_at: item.completed_at.clone(),
            created: item.created.clone(),
            updated: item.updated.clone(),
        };
        let raw = stringify_task(&fm, &item.notes);
        self.store.write_task(&item.file_name, &raw).await?;
        self.cache.upsert_task(item).await
    }

    pub async fn list_tasks(&self, filter: TaskFilter) -> Result<Vec<TaskItem>, DomainError> {
        let clean_filter = TaskFilter {
            status: filter.status,
            page_id: clean_opt(filter.page_id),
            from_date: validate_opt_with(filter.from_date, validate_due_date)?,
            to_date: validate_opt_with(filter.to_date, validate_due_date)?,
            include_undated: filter.include_undated,
        };
        self.cache.list_tasks(&clean_filter).await
    }

    pub async fn get_task(&self, id: &str) -> Result<Option<TaskItem>, DomainError> {
        let trimmed = id.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        self.cache.get_task(trimmed).await
    }

    pub async fn create_task(&self, input: CreateTaskInput) -> Result<TaskItem, DomainError> {
        let title = input.title.trim().to_string();
        if title.is_empty() {
            return Err(DomainError::Validation(
                "title must be a non-empty string".to_string(),
            ));
        }

        let due_date = validate_opt_with(input.due_date, validate_due_date)?;
        let due_time = validate_opt_with(input.due_time, validate_due_time)?;
        let reminder_at = validate_opt_with(input.reminder_at, canonicalize_utc_iso)?;
        let page_id = clean_opt(input.page_id);
        let notes = input.notes.unwrap_or_default().replace("\r\n", "\n");
        let now = self.now_utc_iso()?;
        let id = self.generate_unique_id().await?;
        let file_name = task_file_name(&title, &id);

        let item = TaskItem {
            id,
            file_name,
            title,
            status: TaskStatus::Todo,
            due_date,
            due_time,
            reminder_at,
            repeat: input.repeat,
            page_id,
            notes,
            completed_at: None,
            created: now.clone(),
            updated: now,
        };

        self.persist_task(&item).await?;
        Ok(item)
    }

    pub async fn update_task(
        &self,
        id: &str,
        patch: UpdateTaskInput,
    ) -> Result<TaskItem, DomainError> {
        let trimmed_id = id.trim();
        let existing = self
            .cache
            .get_task(trimmed_id)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("task not found: {id}")))?;

        let title = match patch.title {
            Some(raw) => {
                let clean = raw.trim().to_string();
                if clean.is_empty() {
                    return Err(DomainError::Validation(
                        "title must be a non-empty string".to_string(),
                    ));
                }
                clean
            }
            None => existing.title,
        };

        let due_date = patch_double_opt(existing.due_date, patch.due_date, validate_due_date)?;
        let due_time = patch_double_opt(existing.due_time, patch.due_time, validate_due_time)?;
        let reminder_at =
            patch_double_opt(existing.reminder_at, patch.reminder_at, canonicalize_utc_iso)?;
        let repeat = match patch.repeat {
            None => existing.repeat,
            Some(opt) => opt,
        };
        let page_id = patch_double_opt(existing.page_id, patch.page_id, |s| Ok(s.to_string()))?;
        let notes = match patch.notes {
            Some(n) => n.replace("\r\n", "\n"),
            None => existing.notes,
        };

        let now = self.now_utc_iso()?;
        let next_status = patch.status.unwrap_or(existing.status);
        let completed_at = match (existing.status, next_status) {
            (TaskStatus::Todo, TaskStatus::Done) => Some(now.clone()),
            (_, TaskStatus::Todo) => None,
            (TaskStatus::Done, TaskStatus::Done) => {
                existing.completed_at.or_else(|| Some(now.clone()))
            }
        };

        let next = TaskItem {
            id: existing.id,
            file_name: existing.file_name,
            title,
            status: next_status,
            due_date,
            due_time,
            reminder_at,
            repeat,
            page_id,
            notes,
            completed_at,
            created: existing.created,
            updated: now,
        };

        self.persist_task(&next).await?;
        Ok(next)
    }

    /// Toggles completion status and, on `Todo -> Done` for repeating tasks, spawns the next occurrence.
    pub async fn toggle_task_with_next(
        &self,
        id: &str,
        done: bool,
    ) -> Result<(TaskItem, Option<TaskItem>), DomainError> {
        self.toggle_task_with_next_at(id, done, None, None).await
    }

    /// Toggles completion status using explicit local calendar context for recurring recurrence & reminders.
    pub async fn toggle_task_with_next_at(
        &self,
        id: &str,
        done: bool,
        local_today: Option<NaiveDate>,
        utc_offset_minutes: Option<i32>,
    ) -> Result<(TaskItem, Option<TaskItem>), DomainError> {
        let prev_status = self
            .cache
            .get_task(id.trim())
            .await?
            .map(|t| t.status);
        let status = if done {
            TaskStatus::Done
        } else {
            TaskStatus::Todo
        };
        let toggled = self
            .update_task(
                id,
                UpdateTaskInput {
                    status: Some(status),
                    ..Default::default()
                },
            )
            .await?;

        let spawned = if done
            && prev_status == Some(TaskStatus::Todo)
            && toggled.repeat.is_some()
        {
            Some(
                self.spawn_next_recurring_task(&toggled, local_today, utc_offset_minutes)
                    .await?,
            )
        } else {
            None
        };

        Ok((toggled, spawned))
    }

    async fn spawn_next_recurring_task(
        &self,
        completed: &TaskItem,
        local_today: Option<NaiveDate>,
        utc_offset_minutes: Option<i32>,
    ) -> Result<TaskItem, DomainError> {
        let repeat: TaskRepeat = completed
            .repeat
            .ok_or_else(|| DomainError::Validation("missing repeat on recurring task".into()))?;
        let now_iso = self.now_utc_iso()?;
        let now_utc = DateTime::parse_from_rfc3339(&now_iso)
            .map(|dt| dt.with_timezone(&Utc))
            .unwrap_or_else(|_| Utc::now());
        let fixed_offset = resolve_fixed_offset(utc_offset_minutes);
        let today =
            local_today.unwrap_or_else(|| now_utc.with_timezone(&fixed_offset).date_naive());
        let base_date = completed
            .due_date
            .as_deref()
            .and_then(|d| NaiveDate::parse_from_str(d, "%Y-%m-%d").ok());
        let anchor = match base_date {
            Some(d) if d > today => d,
            _ => today,
        };
        let next_date = repeat.next_due_date(anchor);

        let shifted_reminder = shift_reminder_for_target_date(
            completed.reminder_at.as_deref(),
            base_date,
            next_date,
            now_utc,
            fixed_offset,
        );

        self.create_task(CreateTaskInput {
            title: completed.title.clone(),
            due_date: Some(next_date.format("%Y-%m-%d").to_string()),
            due_time: completed.due_time.clone(),
            reminder_at: shifted_reminder,
            repeat: Some(repeat),
            page_id: completed.page_id.clone(),
            notes: Some(completed.notes.clone()),
        })
        .await
    }

    pub async fn toggle_task(&self, id: &str, done: bool) -> Result<TaskItem, DomainError> {
        self.toggle_task_with_next(id, done)
            .await
            .map(|(item, _)| item)
    }

    pub async fn reschedule_overdue(&self, today_ymd: &str) -> Result<Vec<TaskItem>, DomainError> {
        self.reschedule_overdue_at(today_ymd, None).await
    }

    pub async fn reschedule_overdue_at(
        &self,
        today_ymd: &str,
        utc_offset_minutes: Option<i32>,
    ) -> Result<Vec<TaskItem>, DomainError> {
        let today = validate_due_date(today_ymd)?;
        let target_date = NaiveDate::parse_from_str(&today, "%Y-%m-%d")
            .map_err(|_| DomainError::Validation(format!("dueDate must be YYYY-MM-DD: {today}")))?;
        let now = self.now_utc_iso()?;
        let now_utc = DateTime::parse_from_rfc3339(&now)
            .map(|dt| dt.with_timezone(&Utc))
            .unwrap_or_else(|_| Utc::now());
        let open_tasks = self
            .cache
            .list_tasks(&TaskFilter {
                status: Some(TaskStatus::Todo),
                ..Default::default()
            })
            .await?;

        let mut updated_items = Vec::new();
        for mut task in open_tasks {
            if task.status != TaskStatus::Todo {
                continue;
            }
            let Some(ref due) = task.due_date else {
                continue;
            };
            if due.as_str() >= today.as_str() {
                continue;
            }

            let old_due_date = NaiveDate::parse_from_str(due, "%Y-%m-%d").ok();
            task.due_date = Some(today.clone());
            task.reminder_at = shift_reminder_on_reschedule(
                task.reminder_at.as_deref(),
                old_due_date,
                target_date,
                now_utc,
                utc_offset_minutes,
            );
            task.updated = now.clone();
            self.persist_task(&task).await?;
            updated_items.push(task);
        }

        Ok(updated_items)
    }

    pub async fn delete_task(&self, id: &str) -> Result<bool, DomainError> {
        let trimmed = id.trim();
        if trimmed.is_empty() {
            return Ok(false);
        }
        let Some(existing) = self.cache.get_task(trimmed).await? else {
            return Ok(false);
        };
        let file_deleted = self.store.delete_task(&existing.file_name).await?;
        let cache_deleted = self.cache.delete_task(trimmed).await?;
        Ok(file_deleted || cache_deleted)
    }
}
