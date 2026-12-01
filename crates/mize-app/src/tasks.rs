use std::collections::HashSet;

use mize_domain::{
    canonicalize_utc_iso, AppEvent, CreateTaskInput, DomainError, IndexCache, ReminderTargetKind,
    TaskFilter, TaskItem, TaskStatus, UpdateTaskInput, UpsertReminderInput,
};

use crate::app::{MizeApp, WorkspaceRuntime};

const NOTES_BODY_MAX_CHARS: usize = 120;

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

/// Syncs one task's reminder in SQLite (`rt.reminders`), preserving snooze state and avoiding no-op writes.
pub(crate) async fn sync_task_reminder_in_runtime(
    rt: &WorkspaceRuntime,
    task: &TaskItem,
) -> Result<bool, DomainError> {
    let key = task_reminder_source_key(&task.id);
    if task.status == TaskStatus::Done {
        return rt.reminders.delete_by_source_key(&key).await;
    }
    let Some(raw_fire_at) = task.reminder_at.as_deref() else {
        return rt.reminders.delete_by_source_key(&key).await;
    };

    let fire_at = canonicalize_utc_iso(raw_fire_at)?;
    let existing = rt.reminders.find_by_source_key(&key).await?;
    let desired_title = task.title.trim();
    let desired_body = resolve_task_reminder_body(rt, task).await?;

    let effective_fire_at = match existing.as_ref() {
        // Preserve snoozed fire_at/state when task.reminder_at still matches original snoozed_from.
        Some(prev) if prev.snoozed_from.as_deref() == Some(fire_at.as_str()) => {
            prev.fire_at.clone()
        }
        _ => fire_at,
    };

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
    let tasks = rt.tasks.list_tasks(TaskFilter::default()).await?;
    let mut active_keys = HashSet::with_capacity(tasks.len());
    let mut any_changed = false;

    for task in &tasks {
        match sync_task_reminder_in_runtime(rt, task).await {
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
        self.emit_tasks_changed(reminder_changed);
        self.notify_workspace_mutated().await;
        Ok(item)
    }

    pub async fn update_task(
        &self,
        id: &str,
        patch: UpdateTaskInput,
    ) -> Result<TaskItem, DomainError> {
        let (item, reminder_changed) = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            let item = rt.tasks.update_task(id, patch).await?;
            let reminder_changed = sync_task_reminder_in_runtime(&rt, &item).await?;
            (item, reminder_changed)
        };
        self.emit_tasks_changed(reminder_changed);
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
        let (item, spawned, reminder_changed) = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            let (item, spawned) = rt
                .tasks
                .toggle_task_with_next_at(id, done, None, utc_offset_minutes)
                .await?;
            let mut reminder_changed = sync_task_reminder_in_runtime(&rt, &item).await?;
            if let Some(ref next_occurrence) = spawned {
                reminder_changed |= sync_task_reminder_in_runtime(&rt, next_occurrence).await?;
            }
            (item, spawned, reminder_changed)
        };
        self.emit_tasks_changed(reminder_changed);
        self.notify_workspace_mutated().await;
        Ok((item, spawned))
    }

    pub async fn reschedule_overdue_tasks(
        &self,
        today_ymd: &str,
    ) -> Result<Vec<TaskItem>, DomainError> {
        let (updated, reminders_changed) = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            let updated = rt.tasks.reschedule_overdue(today_ymd).await?;
            let mut reminders_changed = false;
            for task in &updated {
                match sync_task_reminder_in_runtime(&rt, task).await {
                    Ok(true) => reminders_changed = true,
                    Ok(false) | Err(DomainError::Validation(_)) => {}
                    Err(err) => return Err(err),
                }
            }
            (updated, reminders_changed)
        };
        if !updated.is_empty() {
            self.emit_tasks_changed(reminders_changed);
            self.notify_workspace_mutated().await;
        }
        Ok(updated)
    }

    pub async fn delete_task(&self, id: &str) -> Result<bool, DomainError> {
        let (deleted, reminder_changed) = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            let deleted = rt.tasks.delete_task(id).await?;
            let reminder_changed = if deleted {
                let key = task_reminder_source_key(id);
                rt.reminders.delete_by_source_key(&key).await?
            } else {
                false
            };
            (deleted, reminder_changed)
        };
        if deleted {
            self.emit_tasks_changed(reminder_changed);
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
