mod chat;
mod pages;
mod search;
mod sync_state;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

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
            no_sync      INTEGER NOT NULL DEFAULT 0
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
        "#,
    )
    .map_err(db_err)?;

    ensure_pages_no_sync_column(conn)?;
    Ok(())
}

fn ensure_pages_no_sync_column(conn: &Connection) -> Result<(), DomainError> {
    let mut stmt = conn.prepare("PRAGMA table_info(pages)").map_err(db_err)?;
    let cols = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(db_err)?;
    let mut has_no_sync = false;
    for col in cols {
        if col.map_err(db_err)? == "no_sync" {
            has_no_sync = true;
            break;
        }
    }
    if !has_no_sync {
        conn.execute(
            "ALTER TABLE pages ADD COLUMN no_sync INTEGER NOT NULL DEFAULT 0",
            [],
        )
        .map_err(db_err)?;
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
