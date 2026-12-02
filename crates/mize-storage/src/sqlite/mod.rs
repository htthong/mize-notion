mod chat;
mod pages;
mod reminders;
mod search;
mod sync_state;
mod tasks;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use rusqlite::Connection;

use mize_domain::DomainError;

#[derive(Clone)]
pub struct SqliteIndexCache {
    pub(crate) root: PathBuf,
    pub(crate) conn: Arc<Mutex<Connection>>,
}

pub(crate) fn db_err(e: rusqlite::Error) -> DomainError {
    DomainError::Io(format!("sqlite error: {e}"))
}

pub(crate) fn lock_conn(conn: &Mutex<Connection>) -> MutexGuard<'_, Connection> {
    conn.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn init_schema(conn: &Connection) -> Result<(), DomainError> {
    conn.execute_batch(
        r#"
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;

        CREATE TABLE IF NOT EXISTS pages (
            id           TEXT PRIMARY KEY,
            title        TEXT NOT NULL,
            title_folded TEXT NOT NULL,
            folder       TEXT NOT NULL UNIQUE,
            parent_id    TEXT NOT NULL,
            created_at   TEXT NOT NULL,
            updated_at   TEXT NOT NULL,
            icon         TEXT,
            no_sync      INTEGER NOT NULL DEFAULT 0,
            is_template  INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_pages_parent ON pages(parent_id);
        CREATE INDEX IF NOT EXISTS idx_pages_updated ON pages(updated_at DESC);

        CREATE TABLE IF NOT EXISTS page_links (
            source_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
            target_id TEXT NOT NULL,
            PRIMARY KEY (source_id, target_id)
        );
        CREATE INDEX IF NOT EXISTS idx_page_links_target ON page_links(target_id);

        CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
            page_id UNINDEXED,
            title_folded,
            body_folded,
            tokenize = 'unicode61 remove_diacritics 0'
        );

        CREATE TABLE IF NOT EXISTS trash_cache (
            id           TEXT PRIMARY KEY,
            title        TEXT NOT NULL,
            deleted_from TEXT NOT NULL,
            deleted_at   TEXT NOT NULL,
            trash_folder TEXT NOT NULL UNIQUE
        );

        CREATE TABLE IF NOT EXISTS sync_meta (
            key   TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sync_files (
            rel_path       TEXT PRIMARY KEY,
            base_blob_sha  TEXT,
            local_blob_sha TEXT,
            last_synced_at TEXT
        );

        CREATE TABLE IF NOT EXISTS chat_threads (
            page_id    TEXT PRIMARY KEY,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS chat_messages (
            id           TEXT PRIMARY KEY,
            page_id      TEXT NOT NULL REFERENCES chat_threads(page_id) ON DELETE CASCADE,
            seq          INTEGER NOT NULL,
            role         TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            created_at   TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_chat_messages_page_seq ON chat_messages(page_id, seq);

        CREATE TABLE IF NOT EXISTS chat_sessions (
            id            TEXT PRIMARY KEY,
            context_key   TEXT NOT NULL,
            title         TEXT NOT NULL,
            message_count INTEGER NOT NULL DEFAULT 0,
            created_at    TEXT NOT NULL,
            updated_at    TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_chat_sessions_context_updated
            ON chat_sessions(context_key, updated_at DESC);

        CREATE TABLE IF NOT EXISTS chat_session_messages (
            session_id   TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
            id           TEXT NOT NULL,
            seq          INTEGER NOT NULL,
            role         TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            created_at   TEXT NOT NULL,
            PRIMARY KEY (session_id, id)
        );
        CREATE INDEX IF NOT EXISTS idx_chat_session_messages_seq
            ON chat_session_messages(session_id, seq);

        CREATE TABLE IF NOT EXISTS reminders (
            id           TEXT PRIMARY KEY,
            source_key   TEXT UNIQUE,
            title        TEXT NOT NULL,
            body         TEXT,
            fire_at      TEXT NOT NULL,
            snoozed_from TEXT,
            status       TEXT NOT NULL,
            popup_acked  INTEGER NOT NULL DEFAULT 0,
            target_kind  TEXT,
            target_id    TEXT,
            created_at   TEXT NOT NULL,
            updated_at   TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_reminders_status_fire
            ON reminders(status, fire_at);

        CREATE TABLE IF NOT EXISTS tasks (
            id           TEXT PRIMARY KEY,
            file_name    TEXT NOT NULL UNIQUE,
            title        TEXT NOT NULL,
            title_folded TEXT NOT NULL,
            status       TEXT NOT NULL,
            due_date     TEXT,
            due_time     TEXT,
            reminder_at  TEXT,
            repeat       TEXT,
            page_id      TEXT,
            notes        TEXT NOT NULL DEFAULT '',
            completed_at TEXT,
            created_at   TEXT NOT NULL,
            updated_at   TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_tasks_status_due ON tasks(status, due_date, due_time);
        CREATE INDEX IF NOT EXISTS idx_tasks_page_id ON tasks(page_id);
        "#,
    )
    .map_err(db_err)?;

    ensure_pages_no_sync_column(conn)?;
    ensure_pages_is_template_column(conn)?;
    ensure_tasks_repeat_column(conn)?;
    migrate_legacy_chat_threads(conn)?;
    Ok(())
}

fn derive_title_from_payload(payload_json: &str) -> Option<String> {
    let val: serde_json::Value = serde_json::from_str(payload_json).ok()?;
    let raw = val
        .get("content")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            val.get("parts")
                .and_then(|p| p.as_array())
                .and_then(|arr| {
                    arr.iter().find_map(|item| {
                        item.get("text")
                            .and_then(|t| t.as_str())
                            .map(str::to_string)
                            .filter(|s| !s.trim().is_empty())
                    })
                })
        })?;
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    let mut chars = collapsed.chars();
    let truncated: String = chars.by_ref().take(60).collect();
    if chars.next().is_some() {
        Some(format!("{truncated}…"))
    } else {
        Some(truncated)
    }
}

fn migrate_legacy_chat_threads(conn: &Connection) -> Result<(), DomainError> {
    let mut stmt = conn
        .prepare(
            "SELECT t.page_id, t.updated_at
             FROM chat_threads t
             WHERE EXISTS (SELECT 1 FROM chat_messages m WHERE m.page_id = t.page_id)
               AND NOT EXISTS (SELECT 1 FROM chat_sessions s WHERE s.context_key = t.page_id)",
        )
        .map_err(db_err)?;
    let threads: Vec<(String, String)> = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(db_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db_err)?;
    drop(stmt);

    for (page_id, updated_at) in threads {
        let session_id = format!("legacy-{page_id}");
        let mut msg_stmt = conn
            .prepare(
                "SELECT id, seq, role, payload_json, created_at
                 FROM chat_messages
                 WHERE page_id = ?1
                 ORDER BY seq ASC",
            )
            .map_err(db_err)?;
        let msgs: Vec<(String, i64, String, String, String)> = msg_stmt
            .query_map(rusqlite::params![page_id], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            })
            .map_err(db_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(db_err)?;
        drop(msg_stmt);

        if msgs.is_empty() {
            continue;
        }
        let title = msgs
            .iter()
            .filter(|(_, _, role, _, _)| role == "user")
            .find_map(|(_, _, _, payload, _)| derive_title_from_payload(payload))
            .unwrap_or_else(|| "Hội thoại trước đó".to_string());
        let created_at = msgs
            .first()
            .map(|(_, _, _, _, ts)| ts.clone())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| updated_at.clone());
        let count = msgs.len() as i64;

        conn.execute(
            "INSERT OR IGNORE INTO chat_sessions(id, context_key, title, message_count, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![session_id, page_id, title, count, created_at, updated_at],
        )
        .map_err(db_err)?;

        let mut ins = conn
            .prepare(
                "INSERT OR IGNORE INTO chat_session_messages(session_id, id, seq, role, payload_json, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )
            .map_err(db_err)?;
        for (mid, seq, role, payload_json, msg_created_at) in msgs {
            ins.execute(rusqlite::params![
                session_id,
                mid,
                seq,
                role,
                payload_json,
                msg_created_at
            ])
            .map_err(db_err)?;
        }
    }
    Ok(())
}

fn ensure_pages_no_sync_column(conn: &Connection) -> Result<(), DomainError> {
    ensure_column_exists(conn, "pages", "no_sync", "INTEGER NOT NULL DEFAULT 0")
}

fn ensure_pages_is_template_column(conn: &Connection) -> Result<(), DomainError> {
    ensure_column_exists(conn, "pages", "is_template", "INTEGER NOT NULL DEFAULT 0")
}

fn ensure_tasks_repeat_column(conn: &Connection) -> Result<(), DomainError> {
    ensure_column_exists(conn, "tasks", "repeat", "TEXT")
}

fn ensure_column_exists(
    conn: &Connection,
    table: &str,
    column: &str,
    column_def: &str,
) -> Result<(), DomainError> {
    let pragma_sql = format!("PRAGMA table_info({table})");
    let mut stmt = conn.prepare(&pragma_sql).map_err(db_err)?;
    let cols = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(db_err)?;
    let mut exists = false;
    for col in cols {
        if col.map_err(db_err)? == column {
            exists = true;
            break;
        }
    }
    if !exists {
        let alter_sql = format!("ALTER TABLE {table} ADD COLUMN {column} {column_def}");
        conn.execute(&alter_sql, []).map_err(db_err)?;
    }
    Ok(())
}

impl SqliteIndexCache {
    pub fn open(root: impl Into<PathBuf>) -> Result<Self, DomainError> {
        let root = root.into();
        let mize_dir = root.join(".mize");
        fs::create_dir_all(&mize_dir).map_err(|e| DomainError::Io(e.to_string()))?;
        let db_path = mize_dir.join("cache.db");
        let conn = Connection::open(&db_path).map_err(db_err)?;
        init_schema(&conn)?;
        Ok(Self {
            root,
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    pub fn db_path(&self) -> PathBuf {
        self.root.join(".mize").join("cache.db")
    }

    pub fn db_exists(root: &Path) -> bool {
        root.join(".mize").join("cache.db").is_file()
    }
}
