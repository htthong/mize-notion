use std::sync::Arc;

use chrono::{DateTime, Duration, FixedOffset, NaiveDate, NaiveTime, SecondsFormat, TimeZone, Utc};

use crate::error::DomainError;
use crate::models::{
    CreateTaskInput, TaskFilter, TaskFrontmatter, TaskItem, TaskRepeat, TaskStatus,
    UpdateTaskInput,
};
use crate::ports::{Clock, IdGenerator, TaskIndexCache, TaskStore};
use crate::reminders::canonicalize_utc_iso;
use crate::task_frontmatter::stringify_task;
use crate::text::task_file_name;

const MAX_ID_ATTEMPTS: usize = 10;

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
        let fixed_offset = utc_offset_minutes
            .filter(|&m| (-840..=840).contains(&m))
            .and_then(|m| FixedOffset::east_opt(m * 60))
            .unwrap_or_else(|| FixedOffset::east_opt(0).expect("utc offset 0"));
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

        let shifted_reminder = completed
            .reminder_at
            .as_deref()
            .and_then(|rem| DateTime::parse_from_rfc3339(rem).ok())
            .and_then(|dt| {
                let old_local = dt.with_timezone(&fixed_offset);
                let old_time = old_local.time();
                let target_date = match base_date {
                    Some(bd) => {
                        let lead_days = (bd - old_local.date_naive()).num_days().clamp(0, 30);
                        next_date - Duration::days(lead_days)
                    }
                    None => next_date,
                };
                let candidate = fixed_offset
                    .from_local_datetime(&target_date.and_time(old_time))
                    .single()
                    .map(|local_dt| local_dt.with_timezone(&Utc));
                let chosen = match candidate {
                    Some(ts) if ts > now_utc => Some(ts),
                    _ => fixed_offset
                        .from_local_datetime(&next_date.and_time(old_time))
                        .single()
                        .map(|local_dt| local_dt.with_timezone(&Utc))
                        .filter(|ts| *ts > now_utc),
                };
                chosen.map(|ts| ts.to_rfc3339_opts(SecondsFormat::Secs, true))
            });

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
        let today = validate_due_date(today_ymd)?;
        let now = self.now_utc_iso()?;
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

            task.due_date = Some(today.clone());
            task.reminder_at = match task.reminder_at.take() {
                Some(rem) => match canonicalize_utc_iso(&rem) {
                    Ok(canon) if canon.as_str() < now.as_str() => None,
                    Ok(canon) => Some(canon),
                    Err(_) => None,
                },
                None => None,
            };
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
