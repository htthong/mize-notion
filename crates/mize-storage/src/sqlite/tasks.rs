use std::collections::HashMap;
use std::fs;
use std::path::Path;

use async_trait::async_trait;
use rayon::prelude::*;
use rusqlite::{params, params_from_iter, types::Value, OptionalExtension, Row};

use mize_domain::task_frontmatter::parse_task;
use mize_domain::text::{fold_vi, task_file_name};
use mize_domain::{DomainError, TaskFilter, TaskIndexCache, TaskItem, TaskRepeat, TaskStatus};

use crate::fs_tasks::list_task_files_sync;

use super::{db_err, SqliteIndexCache};

const TASK_COLUMNS: &str =
    "id, file_name, title, status, due_date, due_time, reminder_at, repeat, page_id, notes, completed_at, created_at, updated_at";

const TASK_ORDER_BY: &str = "ORDER BY CASE WHEN status = 'todo' THEN 0 ELSE 1 END ASC, \
     CASE WHEN due_date IS NULL THEN 1 ELSE 0 END ASC, due_date ASC, \
     CASE WHEN due_time IS NULL THEN 1 ELSE 0 END ASC, due_time ASC, \
     created_at ASC, id ASC";

struct RawTaskRow {
    id: String,
    file_name: String,
    title: String,
    status: String,
    due_date: Option<String>,
    due_time: Option<String>,
    reminder_at: Option<String>,
    repeat: Option<String>,
    page_id: Option<String>,
    notes: String,
    completed_at: Option<String>,
    created_at: String,
    updated_at: String,
}

impl RawTaskRow {
    fn into_task(self) -> Result<TaskItem, DomainError> {
        let status = TaskStatus::parse(&self.status).ok_or_else(|| {
            DomainError::Io(format!("invalid task status in sqlite: {}", self.status))
        })?;
        let repeat = self.repeat.as_deref().and_then(TaskRepeat::parse);
        Ok(TaskItem {
            id: self.id,
            file_name: self.file_name,
            title: self.title,
            status,
            due_date: self.due_date,
            due_time: self.due_time,
            reminder_at: self.reminder_at,
            repeat,
            page_id: self.page_id,
            notes: self.notes,
            completed_at: self.completed_at,
            created: self.created_at,
            updated: self.updated_at,
        })
    }
}

fn read_raw_task_row(row: &Row<'_>) -> rusqlite::Result<RawTaskRow> {
    Ok(RawTaskRow {
        id: row.get(0)?,
        file_name: row.get(1)?,
        title: row.get(2)?,
        status: row.get(3)?,
        due_date: row.get(4)?,
        due_time: row.get(5)?,
        reminder_at: row.get(6)?,
        repeat: row.get(7)?,
        page_id: row.get(8)?,
        notes: row.get(9)?,
        completed_at: row.get(10)?,
        created_at: row.get(11)?,
        updated_at: row.get(12)?,
    })
}

fn clean_opt(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|s| !s.is_empty())
}

fn prefer_task(candidate: &TaskItem, existing: &TaskItem) -> bool {
    let cand_canonical = candidate.file_name == task_file_name(&candidate.title, &candidate.id);
    let exist_canonical = existing.file_name == task_file_name(&existing.title, &existing.id);
    (
        cand_canonical,
        candidate.updated.as_str(),
        candidate.file_name.as_str(),
    ) > (
        exist_canonical,
        existing.updated.as_str(),
        existing.file_name.as_str(),
    )
}

pub(crate) fn scan_tasks_on_disk(root: &Path) -> Vec<TaskItem> {
    let tasks_dir = root.join("tasks");
    let Ok(files) = list_task_files_sync(&tasks_dir) else {
        return Vec::new();
    };

    let parsed: Vec<TaskItem> = files
        .into_par_iter()
        .filter_map(|file_name| {
            let raw = fs::read_to_string(tasks_dir.join(&file_name)).ok()?;
            let (fm, notes) = parse_task(&raw).ok()?;
            Some(TaskItem {
                id: fm.id,
                file_name,
                title: fm.title,
                status: fm.status,
                due_date: fm.due_date,
                due_time: fm.due_time,
                reminder_at: fm.reminder_at,
                repeat: fm.repeat,
                page_id: fm.page_id,
                notes,
                completed_at: fm.completed_at,
                created: fm.created,
                updated: fm.updated,
            })
        })
        .collect();

    let mut dedup: HashMap<String, TaskItem> = HashMap::new();
    for item in parsed {
        match dedup.get(&item.id) {
            Some(existing) if !prefer_task(&item, existing) => {}
            _ => {
                dedup.insert(item.id.clone(), item);
            }
        }
    }

    let mut out: Vec<TaskItem> = dedup.into_values().collect();
    out.sort_by(|a, b| a.created.cmp(&b.created).then_with(|| a.id.cmp(&b.id)));
    out
}

pub(crate) fn replace_tasks_in_tx(
    tx: &rusqlite::Transaction<'_>,
    tasks: &[TaskItem],
) -> Result<(), DomainError> {
    tx.execute("DELETE FROM tasks", []).map_err(db_err)?;
    let mut stmt = tx
        .prepare(
            "INSERT OR REPLACE INTO tasks (
                id, file_name, title, title_folded, status, due_date, due_time,
                reminder_at, repeat, page_id, notes, completed_at, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
        )
        .map_err(db_err)?;
    for item in tasks {
        let title_folded = fold_vi(&item.title);
        stmt.execute(params![
            item.id,
            item.file_name,
            item.title,
            title_folded,
            item.status.as_str(),
            item.due_date,
            item.due_time,
            item.reminder_at,
            item.repeat.map(|r| r.as_str()),
            item.page_id,
            item.notes,
            item.completed_at,
            item.created,
            item.updated,
        ])
        .map_err(db_err)?;
    }
    Ok(())
}

#[async_trait]
impl TaskIndexCache for SqliteIndexCache {
    async fn list_tasks(&self, filter: &TaskFilter) -> Result<Vec<TaskItem>, DomainError> {
        let conn = self.conn.clone();
        let filter = filter.clone();
        tokio::task::spawn_blocking(move || {
            let mut clauses: Vec<String> = Vec::new();
            let mut bind: Vec<Value> = Vec::new();

            if let Some(status) = filter.status {
                bind.push(Value::from(status.as_str().to_string()));
                clauses.push(format!("status = ?{}", bind.len()));
            }
            if let Some(page_id) = clean_opt(filter.page_id.as_deref()) {
                bind.push(Value::from(page_id.to_string()));
                clauses.push(format!("page_id = ?{}", bind.len()));
            }

            let from_date = clean_opt(filter.from_date.as_deref());
            let to_date = clean_opt(filter.to_date.as_deref());
            let has_date_bounds = from_date.is_some() || to_date.is_some();
            let include_undated = filter.include_undated.unwrap_or(!has_date_bounds);

            if has_date_bounds {
                let mut bounds = Vec::new();
                if let Some(from) = from_date {
                    bind.push(Value::from(from.to_string()));
                    bounds.push(format!("due_date >= ?{}", bind.len()));
                }
                if let Some(to) = to_date {
                    bind.push(Value::from(to.to_string()));
                    bounds.push(format!("due_date <= ?{}", bind.len()));
                }
                let range_sql = bounds.join(" AND ");
                if include_undated {
                    clauses.push(format!("(due_date IS NULL OR ({range_sql}))"));
                } else {
                    clauses.push(format!("(due_date IS NOT NULL AND {range_sql})"));
                }
            } else if !include_undated {
                clauses.push("due_date IS NOT NULL".to_string());
            }

            let where_sql = if clauses.is_empty() {
                String::new()
            } else {
                format!(" WHERE {}", clauses.join(" AND "))
            };
            let sql = format!("SELECT {TASK_COLUMNS} FROM tasks{where_sql} {TASK_ORDER_BY}");

            let guard = conn.lock().unwrap();
            let mut stmt = guard.prepare(&sql).map_err(db_err)?;
            let rows = stmt
                .query_map(params_from_iter(bind), read_raw_task_row)
                .map_err(db_err)?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(db_err)?.into_task()?);
            }
            Ok(out)
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn get_task(&self, id: &str) -> Result<Option<TaskItem>, DomainError> {
        let conn = self.conn.clone();
        let tid = id.to_string();
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().unwrap();
            let sql = format!("SELECT {TASK_COLUMNS} FROM tasks WHERE id = ?1");
            let raw = guard
                .query_row(&sql, params![tid], read_raw_task_row)
                .optional()
                .map_err(db_err)?;
            raw.map(RawTaskRow::into_task).transpose()
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn upsert_task(&self, item: &TaskItem) -> Result<(), DomainError> {
        let conn = self.conn.clone();
        let item = item.clone();
        let title_folded = fold_vi(&item.title);
        tokio::task::spawn_blocking(move || {
            let mut guard = conn.lock().unwrap();
            let tx = guard.transaction().map_err(db_err)?;
            // If another id previously owned this file_name, replace it cleanly.
            tx.execute(
                "DELETE FROM tasks WHERE file_name = ?1 AND id != ?2",
                params![item.file_name, item.id],
            )
            .map_err(db_err)?;
            tx.execute(
                "INSERT INTO tasks (
                    id, file_name, title, title_folded, status, due_date, due_time,
                    reminder_at, repeat, page_id, notes, completed_at, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
                 ON CONFLICT(id) DO UPDATE SET
                    file_name = excluded.file_name,
                    title = excluded.title,
                    title_folded = excluded.title_folded,
                    status = excluded.status,
                    due_date = excluded.due_date,
                    due_time = excluded.due_time,
                    reminder_at = excluded.reminder_at,
                    repeat = excluded.repeat,
                    page_id = excluded.page_id,
                    notes = excluded.notes,
                    completed_at = excluded.completed_at,
                    created_at = excluded.created_at,
                    updated_at = excluded.updated_at",
                params![
                    item.id,
                    item.file_name,
                    item.title,
                    title_folded,
                    item.status.as_str(),
                    item.due_date,
                    item.due_time,
                    item.reminder_at,
                    item.repeat.map(|r| r.as_str()),
                    item.page_id,
                    item.notes,
                    item.completed_at,
                    item.created,
                    item.updated,
                ],
            )
            .map_err(db_err)?;
            tx.commit().map_err(db_err)
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn delete_task(&self, id: &str) -> Result<bool, DomainError> {
        let conn = self.conn.clone();
        let tid = id.to_string();
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().unwrap();
            let deleted = guard
                .execute("DELETE FROM tasks WHERE id = ?1", params![tid])
                .map_err(db_err)?;
            Ok(deleted > 0)
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn rebuild_tasks(&self) -> Result<usize, DomainError> {
        let root = self.root.clone();
        let conn = self.conn.clone();
        tokio::task::spawn_blocking(move || {
            let scanned = scan_tasks_on_disk(&root);
            let count = scanned.len();
            let mut guard = conn.lock().unwrap();
            let tx = guard.transaction().map_err(db_err)?;
            replace_tasks_in_tx(&tx, &scanned)?;
            tx.commit().map_err(db_err)?;
            Ok(count)
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use tempfile::TempDir;

    use super::*;

    #[tokio::test]
    async fn malformed_task_status_in_sqlite_returns_io_error_and_noncanonical_dedups_by_updated() {
        let tmp = TempDir::new().unwrap();
        let cache = SqliteIndexCache::open(tmp.path()).unwrap();

        {
            let guard = cache.conn.lock().unwrap();
            guard
                .execute(
                    "INSERT INTO tasks (
                        id, file_name, title, title_folded, status, due_date, due_time,
                        reminder_at, page_id, notes, completed_at, created_at, updated_at
                     ) VALUES (?1, 'bad_t1.md', 'Bad', 'bad', 'bogus', NULL, NULL, NULL, NULL, '', NULL, '2026-11-30T08:00:00Z', '2026-11-30T08:00:00Z')",
                    params!["bad_status"],
                )
                .unwrap();
        }
        let err = cache.get_task("bad_status").await.unwrap_err();
        assert!(matches!(err, DomainError::Io(_)));

        // Non-canonical duplicate IDs on disk pick latest updated deterministically and fold title.
        let tasks_dir = tmp.path().join("tasks");
        fs::create_dir_all(&tasks_dir).unwrap();
        fs::write(
            tasks_dir.join("copy-old_x1.md"),
            "---\nid: x1\ntitle: Định kỳ\nstatus: todo\ncreated: 2026-11-30T08:00:00Z\nupdated: 2026-11-30T08:00:00Z\n---\nCũ\n",
        )
        .unwrap();
        fs::write(
            tasks_dir.join("copy-new_x1.md"),
            "---\nid: x1\ntitle: Định kỳ\nstatus: todo\ncreated: 2026-11-30T08:00:00Z\nupdated: 2026-11-30T09:00:00Z\n---\nMới\n",
        )
        .unwrap();

        assert_eq!(cache.rebuild_tasks().await.unwrap(), 1);
        let item = cache.get_task("x1").await.unwrap().unwrap();
        assert_eq!(item.file_name, "copy-new_x1.md");
        assert_eq!(item.notes, "Mới\n");

        let folded: String = cache
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT title_folded FROM tasks WHERE id = 'x1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(folded, "dinh ky");
    }
}
