use async_trait::async_trait;
use rusqlite::{params, Connection, OptionalExtension, Params, Row};

use mize_domain::{
    canonicalize_utc_iso, DomainError, NotificationStore, ReminderItem, ReminderStatus,
    ReminderTargetKind,
};

use super::{db_err, SqliteIndexCache};

const REMINDER_COLUMNS: &str =
    "id, source_key, title, body, fire_at, snoozed_from, status, popup_acked, target_kind, target_id, created_at, updated_at";

struct RawReminderRow {
    id: String,
    source_key: Option<String>,
    title: String,
    body: Option<String>,
    fire_at: String,
    snoozed_from: Option<String>,
    status: String,
    popup_acked: i64,
    target_kind: Option<String>,
    target_id: Option<String>,
    created_at: String,
    updated_at: String,
}

fn status_to_str(status: ReminderStatus) -> &'static str {
    match status {
        ReminderStatus::Scheduled => "scheduled",
        ReminderStatus::Fired => "fired",
        ReminderStatus::Missed => "missed",
        ReminderStatus::Dismissed => "dismissed",
    }
}

fn parse_status(raw: &str) -> Result<ReminderStatus, DomainError> {
    match raw {
        "scheduled" => Ok(ReminderStatus::Scheduled),
        "fired" => Ok(ReminderStatus::Fired),
        "missed" => Ok(ReminderStatus::Missed),
        "dismissed" => Ok(ReminderStatus::Dismissed),
        other => Err(DomainError::Io(format!(
            "invalid reminder status in sqlite: {other}"
        ))),
    }
}

fn target_kind_to_str(kind: Option<ReminderTargetKind>) -> Option<&'static str> {
    kind.map(|k| match k {
        ReminderTargetKind::Task => "task",
        ReminderTargetKind::Page => "page",
    })
}

fn parse_target_kind(raw: Option<String>) -> Result<Option<ReminderTargetKind>, DomainError> {
    match raw.as_deref() {
        None => Ok(None),
        Some("task") => Ok(Some(ReminderTargetKind::Task)),
        Some("page") => Ok(Some(ReminderTargetKind::Page)),
        Some(other) => Err(DomainError::Io(format!(
            "invalid reminder target_kind in sqlite: {other}"
        ))),
    }
}

fn read_raw_row(row: &Row<'_>) -> rusqlite::Result<RawReminderRow> {
    Ok(RawReminderRow {
        id: row.get(0)?,
        source_key: row.get(1)?,
        title: row.get(2)?,
        body: row.get(3)?,
        fire_at: row.get(4)?,
        snoozed_from: row.get(5)?,
        status: row.get(6)?,
        popup_acked: row.get(7)?,
        target_kind: row.get(8)?,
        target_id: row.get(9)?,
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
    })
}

impl RawReminderRow {
    fn into_reminder(self) -> Result<ReminderItem, DomainError> {
        Ok(ReminderItem {
            id: self.id,
            source_key: self.source_key,
            title: self.title,
            body: self.body,
            fire_at: self.fire_at,
            snoozed_from: self.snoozed_from,
            status: parse_status(&self.status)?,
            popup_acked: self.popup_acked != 0,
            target_kind: parse_target_kind(self.target_kind)?,
            target_id: self.target_id,
            created_at: self.created_at,
            updated_at: self.updated_at,
        })
    }
}

fn query_optional_reminder(
    conn: &Connection,
    sql: &str,
    bind: impl Params,
) -> Result<Option<ReminderItem>, DomainError> {
    let raw = conn
        .query_row(sql, bind, read_raw_row)
        .optional()
        .map_err(db_err)?;
    raw.map(RawReminderRow::into_reminder).transpose()
}

fn query_reminders(
    conn: &Connection,
    sql: &str,
    bind: impl Params,
) -> Result<Vec<ReminderItem>, DomainError> {
    let mut stmt = conn.prepare(sql).map_err(db_err)?;
    let rows = stmt.query_map(bind, read_raw_row).map_err(db_err)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(db_err)?.into_reminder()?);
    }
    Ok(out)
}

#[async_trait]
impl NotificationStore for SqliteIndexCache {
    async fn upsert_reminder(&self, item: &ReminderItem) -> Result<(), DomainError> {
        let conn = self.conn.clone();
        let item = item.clone();
        tokio::task::spawn_blocking(move || {
            let mut guard = conn.lock().unwrap();
            let tx = guard.transaction().map_err(db_err)?;
            // If a different id previously claimed this source_key, replace it cleanly.
            if let Some(ref key) = item.source_key {
                tx.execute(
                    "DELETE FROM reminders WHERE source_key = ?1 AND id != ?2",
                    params![key, item.id],
                )
                .map_err(db_err)?;
            }
            tx.execute(
                "INSERT INTO reminders (
                    id, source_key, title, body, fire_at, snoozed_from,
                    status, popup_acked, target_kind, target_id, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                 ON CONFLICT(id) DO UPDATE SET
                    source_key = excluded.source_key,
                    title = excluded.title,
                    body = excluded.body,
                    fire_at = excluded.fire_at,
                    snoozed_from = excluded.snoozed_from,
                    status = excluded.status,
                    popup_acked = excluded.popup_acked,
                    target_kind = excluded.target_kind,
                    target_id = excluded.target_id,
                    created_at = excluded.created_at,
                    updated_at = excluded.updated_at",
                params![
                    item.id,
                    item.source_key,
                    item.title,
                    item.body,
                    item.fire_at,
                    item.snoozed_from,
                    status_to_str(item.status),
                    i64::from(item.popup_acked),
                    target_kind_to_str(item.target_kind),
                    item.target_id,
                    item.created_at,
                    item.updated_at,
                ],
            )
            .map_err(db_err)?;
            tx.commit().map_err(db_err)
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn get_reminder(&self, id: &str) -> Result<Option<ReminderItem>, DomainError> {
        let conn = self.conn.clone();
        let rid = id.to_string();
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().unwrap();
            let sql = format!("SELECT {REMINDER_COLUMNS} FROM reminders WHERE id = ?1");
            query_optional_reminder(&guard, &sql, params![rid])
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn find_by_source_key(&self, key: &str) -> Result<Option<ReminderItem>, DomainError> {
        let conn = self.conn.clone();
        let sk = key.to_string();
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().unwrap();
            let sql = format!("SELECT {REMINDER_COLUMNS} FROM reminders WHERE source_key = ?1");
            query_optional_reminder(&guard, &sql, params![sk])
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn list_active(&self) -> Result<Vec<ReminderItem>, DomainError> {
        let conn = self.conn.clone();
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().unwrap();
            let sql = format!(
                "SELECT {REMINDER_COLUMNS} FROM reminders WHERE status != 'dismissed' ORDER BY fire_at ASC, id ASC"
            );
            query_reminders(&guard, &sql, [])
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn list_recent_dismissed(&self, limit: usize) -> Result<Vec<ReminderItem>, DomainError> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let conn = self.conn.clone();
        let cap = limit.min(i64::MAX as usize) as i64;
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().unwrap();
            let sql = format!(
                "SELECT {REMINDER_COLUMNS} FROM reminders
                 WHERE status = 'dismissed'
                 ORDER BY updated_at DESC, fire_at DESC, id ASC
                 LIMIT ?1"
            );
            query_reminders(&guard, &sql, params![cap])
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn list_due_scheduled(&self, now_iso: &str) -> Result<Vec<ReminderItem>, DomainError> {
        let conn = self.conn.clone();
        let cutoff = canonicalize_utc_iso(now_iso)?;
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().unwrap();
            let sql = format!(
                "SELECT {REMINDER_COLUMNS} FROM reminders
                 WHERE status = 'scheduled' AND fire_at <= ?1
                 ORDER BY fire_at ASC, id ASC"
            );
            query_reminders(&guard, &sql, params![cutoff])
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn next_scheduled_fire_at(&self) -> Result<Option<String>, DomainError> {
        let conn = self.conn.clone();
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().unwrap();
            guard
                .query_row(
                    "SELECT fire_at FROM reminders WHERE status = 'scheduled' ORDER BY fire_at ASC LIMIT 1",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .optional()
                .map_err(db_err)
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn delete_reminder(&self, id: &str) -> Result<(), DomainError> {
        let conn = self.conn.clone();
        let rid = id.to_string();
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().unwrap();
            guard
                .execute("DELETE FROM reminders WHERE id = ?1", params![rid])
                .map_err(db_err)?;
            Ok(())
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn delete_by_source_key(&self, key: &str) -> Result<bool, DomainError> {
        let conn = self.conn.clone();
        let sk = key.to_string();
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().unwrap();
            let deleted = guard
                .execute("DELETE FROM reminders WHERE source_key = ?1", params![sk])
                .map_err(db_err)?;
            Ok(deleted > 0)
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn prune_dismissed_before(&self, cutoff_iso: &str) -> Result<usize, DomainError> {
        let conn = self.conn.clone();
        let cutoff = canonicalize_utc_iso(cutoff_iso)?;
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().unwrap();
            let deleted = guard
                .execute(
                    "DELETE FROM reminders WHERE status = 'dismissed' AND updated_at < ?1",
                    params![cutoff],
                )
                .map_err(db_err)?;
            Ok(deleted)
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;

    use super::*;

    #[tokio::test]
    async fn malformed_status_or_target_kind_returns_io_error_instead_of_panicking() {
        let tmp = TempDir::new().unwrap();
        let cache = SqliteIndexCache::open(tmp.path()).unwrap();

        {
            let guard = cache.conn.lock().unwrap();
            guard
                .execute(
                    "INSERT INTO reminders (
                        id, source_key, title, body, fire_at, snoozed_from,
                        status, popup_acked, target_kind, target_id, created_at, updated_at
                     ) VALUES (?1, NULL, 'Bad status', NULL, '2026-11-30T10:00:00.000Z', NULL, 'bogus', 0, NULL, NULL, '2026-11-30T09:00:00.000Z', '2026-11-30T09:00:00.000Z')",
                    params!["bad_status"],
                )
                .unwrap();
            guard
                .execute(
                    "INSERT INTO reminders (
                        id, source_key, title, body, fire_at, snoozed_from,
                        status, popup_acked, target_kind, target_id, created_at, updated_at
                     ) VALUES (?1, NULL, 'Bad target', NULL, '2026-11-30T10:00:00.000Z', NULL, 'scheduled', 0, 'unknown_kind', NULL, '2026-11-30T09:00:00.000Z', '2026-11-30T09:00:00.000Z')",
                    params!["bad_target"],
                )
                .unwrap();
        }

        let err_status = cache.get_reminder("bad_status").await.unwrap_err();
        assert!(matches!(err_status, DomainError::Io(_)));

        let err_target = cache.get_reminder("bad_target").await.unwrap_err();
        assert!(matches!(err_target, DomainError::Io(_)));
    }
}
