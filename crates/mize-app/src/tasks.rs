use std::collections::HashSet;

use chrono::{DateTime, Local, SecondsFormat, Utc};
use serde::Serialize;

use mize_domain::tasks::resolve_effective_task_reminder_utc;
use mize_domain::{
    AppEvent, CreateTaskInput, DomainError, IndexCache, ReminderTargetKind, TaskFilter, TaskItem,
    TaskStatus, UpdateTaskInput, UpsertReminderInput,
};
use mize_storage::atomic_write_bytes;

use crate::app::{MizeApp, WorkspaceRuntime};

const NOTES_BODY_MAX_CHARS: usize = 120;
const WIDGET_TODAY_LIMIT: usize = 8;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WidgetTodayItem {
    id: String,
    title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    due_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    due_time: Option<String>,
    is_overdue: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WidgetTodaySnapshot {
    updated_at: String,
    today_date: String,
    overdue_count: usize,
    today_count: usize,
    items: Vec<WidgetTodayItem>,
}

/// Canonical BL-28 `source_key` linking a standalone task to its reminder row.
pub fn task_reminder_source_key(id: &str) -> String {
    format!("task:{}", id.trim())
}

fn is_standalone_task_source_key(key: &str) -> bool {
    // Standalone BL-29 tasks use `task:<id>` (never containing extra `:`), keeping legacy inline keys untouched.
    key.strip_prefix("task:")
        .is_some_and(|rest| !rest.is_empty() && !rest.contains(':'))
}

/// Resolves the reminder notification body for a task: `"Trang: <title>"` when linked to a page,
/// otherwise the first non-empty trimmed line of `task.notes` truncated to at most 120 chars.
pub(crate) async fn resolve_task_reminder_body(
    rt: &WorkspaceRuntime,
    task: &TaskItem,
) -> Result<Option<String>, DomainError> {
    if let Some(pid) = task
        .page_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(meta) = rt.cache.get_page_meta(pid).await? {
            return Ok(Some(format!("Trang: {}", meta.title)));
        }
    }

    let Some(first_line) = task
        .notes
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
    else {
        return Ok(None);
    };

    let mut chars = first_line.chars();
    let truncated: String = chars.by_ref().take(NOTES_BODY_MAX_CHARS).collect();
    if chars.next().is_some() {
        Ok(Some(format!("{truncated}…")))
    } else {
        Ok(Some(truncated))
    }
}

/// Syncs one task's reminder in SQLite (`rt.reminders`), rolling over past-day/dismissed
/// recurring reminders without mutating disk files while preserving snooze state and avoiding no-op writes.
pub(crate) async fn sync_task_reminder_in_runtime(
    rt: &WorkspaceRuntime,
    task: &TaskItem,
) -> Result<bool, DomainError> {
    let local_offset_minutes = Local::now().offset().local_minus_utc() / 60;
    sync_task_reminder_in_runtime_at(rt, task, Utc::now(), local_offset_minutes).await
}

pub(crate) async fn sync_task_reminder_in_runtime_at(
    rt: &WorkspaceRuntime,
    task: &TaskItem,
    now_utc: DateTime<Utc>,
    utc_offset_minutes: i32,
) -> Result<bool, DomainError> {
    let key = task_reminder_source_key(&task.id);
    if task.status == TaskStatus::Done {
        return rt.reminders.delete_by_source_key(&key).await;
    }
    if task.reminder_at.is_none() {
        return rt.reminders.delete_by_source_key(&key).await;
    }

    let existing = rt.reminders.find_by_source_key(&key).await?;
    let Some(effective_fire_at) =
        resolve_effective_task_reminder_utc(task, existing.as_ref(), now_utc, utc_offset_minutes)?
    else {
        return rt.reminders.delete_by_source_key(&key).await;
    };

    let desired_title = task.title.trim();
    let desired_body = resolve_task_reminder_body(rt, task).await?;

    if let Some(ref prev) = existing {
        if prev.title == desired_title
            && prev.body == desired_body
            && prev.fire_at == effective_fire_at
            && prev.target_kind == Some(ReminderTargetKind::Task)
            && prev.target_id.as_deref() == Some(task.id.as_str())
        {
            return Ok(false);
        }
    }

    rt.reminders
        .upsert(UpsertReminderInput {
            id: existing.map(|p| p.id),
            source_key: Some(key),
            title: desired_title.to_string(),
            body: desired_body,
            fire_at: effective_fire_at,
            target_kind: Some(ReminderTargetKind::Task),
            target_id: Some(task.id.clone()),
        })
        .await?;
    Ok(true)
}

/// Reconciles all task reminders in `rt` and prunes active reminders for deleted/cleared tasks.
pub(crate) async fn reconcile_task_reminders_runtime(
    rt: &WorkspaceRuntime,
) -> Result<bool, DomainError> {
    let local_offset_minutes = Local::now().offset().local_minus_utc() / 60;
    reconcile_task_reminders_runtime_at(rt, Utc::now(), local_offset_minutes).await
}

pub(crate) async fn reconcile_task_reminders_runtime_at(
    rt: &WorkspaceRuntime,
    now_utc: DateTime<Utc>,
    utc_offset_minutes: i32,
) -> Result<bool, DomainError> {
    let tasks = rt.tasks.list_tasks(TaskFilter::default()).await?;
    let mut active_keys = HashSet::with_capacity(tasks.len());
    let mut any_changed = false;

    for task in &tasks {
        match sync_task_reminder_in_runtime_at(rt, task, now_utc, utc_offset_minutes).await {
            Ok(changed) => {
                if task.status == TaskStatus::Todo && task.reminder_at.is_some() {
                    active_keys.insert(task_reminder_source_key(&task.id));
                }
                any_changed |= changed;
            }
            Err(DomainError::Validation(_)) => continue,
            Err(e) => return Err(e),
        }
    }

    let snap = rt.reminders.snapshot().await?;
    let mut orphan_keys = HashSet::new();
    for rem in snap.unread.into_iter().chain(snap.scheduled) {
        let Some(key) = rem.source_key else {
            continue;
        };
        if is_standalone_task_source_key(&key) && !active_keys.contains(&key) {
            orphan_keys.insert(key);
        }
    }
    for key in orphan_keys {
        if rt.reminders.delete_by_source_key(&key).await? {
            any_changed = true;
        }
    }

    Ok(any_changed)
}

impl MizeApp {
    pub(crate) fn emit_tasks_changed(&self, reminders_changed: bool) {
        self.event_sink.emit(AppEvent::TasksChanged);
        if reminders_changed {
            self.reminder_notify.notify_one();
            self.event_sink.emit(AppEvent::NotificationsChanged);
        }
    }

    pub async fn refresh_widget_today_snapshot(&self) -> Result<(), DomainError> {
        let today_date = Local::now().format("%Y-%m-%d").to_string();
        let (root, mut due_tasks) = {
            let rt = self.runtime.read().await;
            let todos = rt
                .tasks
                .list_tasks(TaskFilter {
                    status: Some(TaskStatus::Todo),
                    ..Default::default()
                })
                .await?;
            let due_tasks: Vec<TaskItem> = todos
                .into_iter()
                .filter(|t| {
                    t.due_date
                        .as_deref()
                        .is_some_and(|d| d <= today_date.as_str())
                })
                .collect();
            (rt.root.clone(), due_tasks)
        };

        let mut overdue_count = 0usize;
        let mut today_count = 0usize;
        for task in &due_tasks {
            if let Some(d) = task.due_date.as_deref() {
                if d < today_date.as_str() {
                    overdue_count += 1;
                } else if d == today_date.as_str() {
                    today_count += 1;
                }
            }
        }

        due_tasks.sort_by(|a, b| {
            a.due_date
                .as_deref()
                .unwrap_or("9999-99-99")
                .cmp(b.due_date.as_deref().unwrap_or("9999-99-99"))
                .then_with(|| {
                    a.due_time
                        .as_deref()
                        .unwrap_or("99:99")
                        .cmp(b.due_time.as_deref().unwrap_or("99:99"))
                })
                .then_with(|| a.title.cmp(&b.title))
                .then_with(|| a.id.cmp(&b.id))
        });

        let items = due_tasks
            .into_iter()
            .take(WIDGET_TODAY_LIMIT)
            .map(|t| {
                let is_overdue = t
                    .due_date
                    .as_deref()
                    .is_some_and(|d| d < today_date.as_str());
                WidgetTodayItem {
                    id: t.id,
                    title: t.title,
                    due_date: t.due_date,
                    due_time: t.due_time,
                    is_overdue,
                }
            })
            .collect();

        let snapshot = WidgetTodaySnapshot {
            updated_at: Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true),
            today_date,
            overdue_count,
            today_count,
            items,
        };
        let bytes =
            serde_json::to_vec_pretty(&snapshot).map_err(|e| DomainError::Io(e.to_string()))?;
        atomic_write_bytes(&root.join(".mize").join("widget_today.json"), &bytes)
    }

    pub(crate) async fn reconcile_task_reminders_runtime(
        rt: &WorkspaceRuntime,
    ) -> Result<bool, DomainError> {
        reconcile_task_reminders_runtime(rt).await
    }

    pub async fn list_tasks(&self, filter: TaskFilter) -> Result<Vec<TaskItem>, DomainError> {
        let rt = self.runtime.read().await;
        rt.tasks.list_tasks(filter).await
    }

    pub async fn get_task(&self, id: &str) -> Result<Option<TaskItem>, DomainError> {
        let rt = self.runtime.read().await;
        rt.tasks.get_task(id).await
    }

    pub async fn create_task(&self, input: CreateTaskInput) -> Result<TaskItem, DomainError> {
        let (item, reminder_changed) = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            let item = rt.tasks.create_task(input).await?;
            let reminder_changed = sync_task_reminder_in_runtime(&rt, &item).await?;
            (item, reminder_changed)
        };
        let _ = self.refresh_widget_today_snapshot().await;
        self.emit_tasks_changed(reminder_changed);
        if reminder_changed {
            self.sync_scheduled_notifications().await;
        }
        self.notify_workspace_mutated().await;
        Ok(item)
    }

    pub async fn update_task(
        &self,
        id: &str,
        patch: UpdateTaskInput,
    ) -> Result<TaskItem, DomainError> {
        let (item, reminder_changed, cleared_id) = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            let key = task_reminder_source_key(id);
            let prev_id = rt.reminders.find_by_source_key(&key).await?.map(|r| r.id);
            let item = rt.tasks.update_task(id, patch).await?;
            let reminder_changed = sync_task_reminder_in_runtime(&rt, &item).await?;
            let still_exists = if reminder_changed {
                rt.reminders.find_by_source_key(&key).await?.is_some()
            } else {
                true
            };
            let cleared_id = if reminder_changed && !still_exists {
                prev_id
            } else {
                None
            };
            (item, reminder_changed, cleared_id)
        };
        if let Some(rem_id) = cleared_id {
            self.clear_delivered_on_channels(&[rem_id]).await;
        }
        let _ = self.refresh_widget_today_snapshot().await;
        self.emit_tasks_changed(reminder_changed);
        if reminder_changed {
            self.sync_scheduled_notifications().await;
        }
        self.notify_workspace_mutated().await;
        Ok(item)
    }

    pub async fn toggle_task(&self, id: &str, done: bool) -> Result<TaskItem, DomainError> {
        let local_offset_minutes = chrono::Local::now().offset().local_minus_utc() / 60;
        self.toggle_task_with_next_offset(id, done, Some(local_offset_minutes))
            .await
            .map(|(item, _)| item)
    }

    pub async fn toggle_task_with_next_offset(
        &self,
        id: &str,
        done: bool,
        utc_offset_minutes: Option<i32>,
    ) -> Result<(TaskItem, Option<TaskItem>), DomainError> {
        let (item, spawned, reminder_changed, cleared_id) = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            let key = task_reminder_source_key(id);
            let prev_id = if done {
                rt.reminders.find_by_source_key(&key).await?.map(|r| r.id)
            } else {
                None
            };
            let (item, spawned) = rt
                .tasks
                .toggle_task_with_next_at(id, done, None, utc_offset_minutes)
                .await?;
            let mut reminder_changed = sync_task_reminder_in_runtime(&rt, &item).await?;
            if let Some(ref next_occurrence) = spawned {
                reminder_changed |= sync_task_reminder_in_runtime(&rt, next_occurrence).await?;
            }
            let cleared_id = if done && reminder_changed { prev_id } else { None };
            (item, spawned, reminder_changed, cleared_id)
        };
        if let Some(rem_id) = cleared_id {
            self.clear_delivered_on_channels(&[rem_id]).await;
        }
        let _ = self.refresh_widget_today_snapshot().await;
        self.emit_tasks_changed(reminder_changed);
        if reminder_changed {
            self.sync_scheduled_notifications().await;
        }
        self.notify_workspace_mutated().await;
        Ok((item, spawned))
    }

    pub async fn reconcile_task_reminders(&self) -> Result<bool, DomainError> {
        let local_offset_minutes = Local::now().offset().local_minus_utc() / 60;
        self.reconcile_task_reminders_at(Utc::now(), local_offset_minutes)
            .await
    }

    pub async fn reconcile_task_reminders_at(
        &self,
        now_utc: DateTime<Utc>,
        utc_offset_minutes: i32,
    ) -> Result<bool, DomainError> {
        let changed = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            reconcile_task_reminders_runtime_at(&rt, now_utc, utc_offset_minutes).await?
        };
        let _ = self.refresh_widget_today_snapshot().await;
        if changed {
            self.reminder_notify.notify_one();
            self.sync_scheduled_notifications().await;
            self.event_sink.emit(AppEvent::NotificationsChanged);
        }
        Ok(changed)
    }

    pub async fn reschedule_overdue_tasks(
        &self,
        today_ymd: &str,
    ) -> Result<Vec<TaskItem>, DomainError> {
        let local_offset_minutes = Local::now().offset().local_minus_utc() / 60;
        let (updated, reminders_changed, cleared_ids) = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            let updated = rt
                .tasks
                .reschedule_overdue_at(today_ymd, Some(local_offset_minutes))
                .await?;
            let mut reminders_changed = false;
            let mut cleared_ids = Vec::new();
            for task in &updated {
                let key = task_reminder_source_key(&task.id);
                let prev_id = rt.reminders.find_by_source_key(&key).await?.map(|r| r.id);
                match sync_task_reminder_in_runtime(&rt, task).await {
                    Ok(true) => {
                        reminders_changed = true;
                        if let Some(pid) = prev_id {
                            if rt.reminders.find_by_source_key(&key).await?.is_none() {
                                cleared_ids.push(pid);
                            }
                        }
                    }
                    Ok(false) | Err(DomainError::Validation(_)) => {}
                    Err(err) => return Err(err),
                }
            }
            (updated, reminders_changed, cleared_ids)
        };
        if !cleared_ids.is_empty() {
            self.clear_delivered_on_channels(&cleared_ids).await;
        }
        if !updated.is_empty() {
            let _ = self.refresh_widget_today_snapshot().await;
            self.emit_tasks_changed(reminders_changed);
            if reminders_changed {
                self.sync_scheduled_notifications().await;
            }
            self.notify_workspace_mutated().await;
        }
        Ok(updated)
    }

    pub async fn delete_task(&self, id: &str) -> Result<bool, DomainError> {
        let (deleted, reminder_changed, cleared_id) = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            let key = task_reminder_source_key(id);
            let prev_id = rt.reminders.find_by_source_key(&key).await?.map(|r| r.id);
            let deleted = rt.tasks.delete_task(id).await?;
            let reminder_changed = if deleted {
                rt.reminders.delete_by_source_key(&key).await?
            } else {
                false
            };
            let cleared_id = if reminder_changed { prev_id } else { None };
            (deleted, reminder_changed, cleared_id)
        };
        if let Some(rem_id) = cleared_id {
            self.clear_delivered_on_channels(&[rem_id]).await;
        }
        if deleted {
            let _ = self.refresh_widget_today_snapshot().await;
            self.emit_tasks_changed(reminder_changed);
            if reminder_changed {
                self.sync_scheduled_notifications().await;
            }
            self.notify_workspace_mutated().await;
        }
        Ok(deleted)
    }
}

#[cfg(test)]
mod tests {
    use super::{is_standalone_task_source_key, task_reminder_source_key};

    #[test]
    fn source_key_formats_and_distinguishes_standalone_tasks() {
        assert_eq!(task_reminder_source_key("ab12"), "task:ab12");
        assert_eq!(task_reminder_source_key(" ab12 "), "task:ab12");

        assert!(is_standalone_task_source_key("task:ab12"));
        assert!(!is_standalone_task_source_key("task:"));
        assert!(!is_standalone_task_source_key("task:page1:line1"));
        assert!(!is_standalone_task_source_key("page:ab12"));
    }
}
