use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use chrono::{SecondsFormat, Utc};
use rayon::prelude::*;
use rusqlite::{params, Connection, OptionalExtension};

use mize_domain::frontmatter::parse_main;
use mize_domain::text::{
    extract_links, fold_vi, make_snippet, normalize_whitespace, strip_markdown_for_search,
    trash_name_for,
};
use mize_domain::{
    ChatMessageRecord, DomainError, FullTextHit, IndexCache, IndexView, MatchIn, PageMeta,
    RebuildStats, TrashEntry,
};

use crate::fs_pages::FsPageStore;

#[derive(Clone)]
pub struct SqliteIndexCache {
    root: PathBuf,
    conn: Arc<Mutex<Connection>>,
}

fn db_err(e: rusqlite::Error) -> DomainError {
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
            icon         TEXT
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
    .map_err(db_err)
}

fn build_fts_query(folded_query: &str) -> Option<String> {
    let tokens: Vec<String> = folded_query
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .map(|t| format!("\"{}\"*", t.replace('"', "")))
        .collect();
    if tokens.is_empty() {
        None
    } else {
        Some(tokens.join(" AND "))
    }
}

struct ScannedPage {
    meta: PageMeta,
    created_at: String,
    title_folded: String,
    body_folded: String,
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

    pub async fn load_chat_history(
        &self,
        page_id: &str,
    ) -> Result<Vec<ChatMessageRecord>, DomainError> {
        let conn = self.conn.clone();
        let pid = page_id.to_string();
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().unwrap();
            let mut stmt = guard
                .prepare(
                    "SELECT id, role, payload_json, created_at
                     FROM chat_messages
                     WHERE page_id = ?1
                     ORDER BY seq ASC",
                )
                .map_err(db_err)?;
            let rows = stmt
                .query_map(params![pid], |row| {
                    Ok(ChatMessageRecord {
                        id: row.get(0)?,
                        role: row.get(1)?,
                        payload_json: row.get(2)?,
                        created_at: row.get(3)?,
                    })
                })
                .map_err(db_err)?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(db_err)?);
            }
            Ok(out)
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    pub async fn save_chat_history(
        &self,
        page_id: &str,
        messages: Vec<ChatMessageRecord>,
    ) -> Result<(), DomainError> {
        let conn = self.conn.clone();
        let pid = page_id.to_string();
        let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
        tokio::task::spawn_blocking(move || {
            let mut guard = conn.lock().unwrap();
            let tx = guard.transaction().map_err(db_err)?;
            if messages.is_empty() {
                tx.execute("DELETE FROM chat_threads WHERE page_id = ?1", params![pid])
                    .map_err(db_err)?;
            } else {
                tx.execute(
                    "INSERT INTO chat_threads(page_id, updated_at) VALUES (?1, ?2)
                     ON CONFLICT(page_id) DO UPDATE SET updated_at = excluded.updated_at",
                    params![pid, now],
                )
                .map_err(db_err)?;
                tx.execute("DELETE FROM chat_messages WHERE page_id = ?1", params![pid])
                    .map_err(db_err)?;
                {
                    let mut stmt = tx
                        .prepare(
                            "INSERT INTO chat_messages(id, page_id, seq, role, payload_json, created_at)
                             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                        )
                        .map_err(db_err)?;
                    for (seq, m) in messages.iter().enumerate() {
                        stmt.execute(params![
                            m.id,
                            pid,
                            seq as i64,
                            m.role,
                            m.payload_json,
                            m.created_at
                        ])
                        .map_err(db_err)?;
                    }
                }
            }
            tx.commit().map_err(db_err)
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    pub async fn clear_chat_history(&self, page_id: &str) -> Result<(), DomainError> {
        self.save_chat_history(page_id, Vec::new()).await
    }
}

#[async_trait]
impl IndexCache for SqliteIndexCache {
    async fn get_view(&self) -> Result<IndexView, DomainError> {
        let conn = self.conn.clone();
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().unwrap();

            let mut links_map: HashMap<String, Vec<String>> = HashMap::new();
            {
                let mut stmt = guard
                    .prepare("SELECT source_id, target_id FROM page_links")
                    .map_err(db_err)?;
                let rows = stmt
                    .query_map([], |row| {
                        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                    })
                    .map_err(db_err)?;
                for r in rows {
                    let (src, tgt) = r.map_err(db_err)?;
                    links_map.entry(src).or_default().push(tgt);
                }
            }

            let mut pages = Vec::new();
            {
                let mut stmt = guard
                    .prepare(
                        "SELECT id, title, folder, parent_id, updated_at, icon
                         FROM pages",
                    )
                    .map_err(db_err)?;
                let rows = stmt
                    .query_map([], |row| {
                        let id: String = row.get(0)?;
                        Ok(PageMeta {
                            links_out: Vec::new(),
                            id,
                            title: row.get(1)?,
                            folder: row.get(2)?,
                            parent_id: row.get(3)?,
                            updated: row.get(4)?,
                            icon: row.get(5)?,
                        })
                    })
                    .map_err(db_err)?;
                for r in rows {
                    let mut m = r.map_err(db_err)?;
                    if let Some(links) = links_map.remove(&m.id) {
                        m.links_out = links;
                    }
                    pages.push(m);
                }
            }

            let mut trash = Vec::new();
            {
                let mut stmt = guard
                    .prepare("SELECT id, title, deleted_from, deleted_at FROM trash_cache")
                    .map_err(db_err)?;
                let rows = stmt
                    .query_map([], |row| {
                        Ok(TrashEntry {
                            id: row.get(0)?,
                            title: row.get(1)?,
                            deleted_from: row.get(2)?,
                            deleted_at: row.get(3)?,
                        })
                    })
                    .map_err(db_err)?;
                for r in rows {
                    trash.push(r.map_err(db_err)?);
                }
            }

            Ok(IndexView { pages, trash })
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn get_page_meta(&self, id: &str) -> Result<Option<PageMeta>, DomainError> {
        let conn = self.conn.clone();
        let pid = id.to_string();
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().unwrap();
            let meta: Option<PageMeta> = guard
                .query_row(
                    "SELECT id, title, folder, parent_id, updated_at, icon
                     FROM pages WHERE id = ?1",
                    params![pid],
                    |row| {
                        Ok(PageMeta {
                            id: row.get(0)?,
                            title: row.get(1)?,
                            folder: row.get(2)?,
                            parent_id: row.get(3)?,
                            updated: row.get(4)?,
                            links_out: Vec::new(),
                            icon: row.get(5)?,
                        })
                    },
                )
                .optional()
                .map_err(db_err)?;

            let Some(mut m) = meta else {
                return Ok(None);
            };
            let mut stmt = guard
                .prepare("SELECT target_id FROM page_links WHERE source_id = ?1")
                .map_err(db_err)?;
            let rows = stmt
                .query_map(params![m.id], |row| row.get::<_, String>(0))
                .map_err(db_err)?;
            for r in rows {
                m.links_out.push(r.map_err(db_err)?);
            }
            Ok(Some(m))
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn upsert_page(&self, meta: &PageMeta, body: &str) -> Result<(), DomainError> {
        let conn = self.conn.clone();
        let meta = meta.clone();
        let title_folded = fold_vi(&meta.title);
        let body_folded = fold_vi(&strip_markdown_for_search(body));

        tokio::task::spawn_blocking(move || {
            let mut guard = conn.lock().unwrap();
            let tx = guard.transaction().map_err(db_err)?;
            tx.execute(
                "INSERT INTO pages(id, title, title_folded, folder, parent_id, created_at, updated_at, icon)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(id) DO UPDATE SET
                   title = excluded.title,
                   title_folded = excluded.title_folded,
                   folder = excluded.folder,
                   parent_id = excluded.parent_id,
                   updated_at = excluded.updated_at,
                   icon = excluded.icon",
                params![
                    meta.id,
                    meta.title,
                    title_folded,
                    meta.folder,
                    meta.parent_id,
                    meta.updated,
                    meta.updated,
                    meta.icon
                ],
            )
            .map_err(db_err)?;

            tx.execute(
                "DELETE FROM page_links WHERE source_id = ?1",
                params![meta.id],
            )
            .map_err(db_err)?;
            {
                let mut seen = HashSet::new();
                let mut stmt = tx
                    .prepare("INSERT INTO page_links(source_id, target_id) VALUES (?1, ?2)")
                    .map_err(db_err)?;
                for target in &meta.links_out {
                    if seen.insert(target.as_str()) {
                        stmt.execute(params![meta.id, target]).map_err(db_err)?;
                    }
                }
            }

            tx.execute("DELETE FROM pages_fts WHERE page_id = ?1", params![meta.id])
                .map_err(db_err)?;
            tx.execute(
                "INSERT INTO pages_fts(page_id, title_folded, body_folded) VALUES (?1, ?2, ?3)",
                params![meta.id, title_folded, body_folded],
            )
            .map_err(db_err)?;

            tx.commit().map_err(db_err)
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn delete_page(&self, id: &str) -> Result<(), DomainError> {
        let conn = self.conn.clone();
        let pid = id.to_string();
        tokio::task::spawn_blocking(move || {
            let mut guard = conn.lock().unwrap();
            let tx = guard.transaction().map_err(db_err)?;
            tx.execute("DELETE FROM pages WHERE id = ?1", params![pid])
                .map_err(db_err)?;
            tx.execute("DELETE FROM pages_fts WHERE page_id = ?1", params![pid])
                .map_err(db_err)?;
            tx.commit().map_err(db_err)
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn upsert_trash(&self, entry: &TrashEntry) -> Result<(), DomainError> {
        let conn = self.conn.clone();
        let entry = entry.clone();
        let trash_folder = trash_name_for(&entry.id, &entry.deleted_at);
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().unwrap();
            guard
                .execute(
                    "INSERT INTO trash_cache(id, title, deleted_from, deleted_at, trash_folder)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(id) DO UPDATE SET
                       title = excluded.title,
                       deleted_from = excluded.deleted_from,
                       deleted_at = excluded.deleted_at,
                       trash_folder = excluded.trash_folder",
                    params![
                        entry.id,
                        entry.title,
                        entry.deleted_from,
                        entry.deleted_at,
                        trash_folder
                    ],
                )
                .map_err(db_err)?;
            Ok(())
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn delete_trash(&self, id: &str) -> Result<(), DomainError> {
        let conn = self.conn.clone();
        let tid = id.to_string();
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().unwrap();
            guard
                .execute("DELETE FROM trash_cache WHERE id = ?1", params![tid])
                .map_err(db_err)?;
            Ok(())
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn search_full_text(
        &self,
        query: &str,
        limit: usize,
    ) -> Result<Vec<FullTextHit>, DomainError> {
        let fq = normalize_whitespace(&fold_vi(query));
        if fq.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }

        let conn = self.conn.clone();
        let root = self.root.clone();
        let raw_query = query.to_string();

        tokio::task::spawn_blocking(move || {
            let candidate_ids: Vec<String> = {
                let guard = conn.lock().unwrap();
                let mut ids = Vec::new();
                let mut seen = HashSet::new();
                let cand_cap = (limit * 4).max(50) as i64;

                if let Some(fts_expr) = build_fts_query(&fq) {
                    let mut stmt = guard
                        .prepare(
                            "SELECT page_id FROM pages_fts
                             WHERE pages_fts MATCH ?1
                             ORDER BY bm25(pages_fts, 10.0, 1.0)
                             LIMIT ?2",
                        )
                        .map_err(db_err)?;
                    let rows = stmt
                        .query_map(params![fts_expr, cand_cap], |row| row.get::<_, String>(0))
                        .map_err(db_err)?;
                    for r in rows {
                        let id = r.map_err(db_err)?;
                        if seen.insert(id.clone()) {
                            ids.push(id);
                        }
                    }
                }

                // Substring fallback if FTS5 prefix tokens didn't fill the budget.
                if ids.len() < limit {
                    let like_pat = format!("%{}%", fq.replace('%', "\\%").replace('_', "\\_"));
                    let mut stmt = guard
                        .prepare(
                            "SELECT page_id FROM pages_fts
                             WHERE title_folded LIKE ?1 ESCAPE '\\'
                                OR body_folded LIKE ?1 ESCAPE '\\'
                             LIMIT ?2",
                        )
                        .map_err(db_err)?;
                    let rows = stmt
                        .query_map(params![like_pat, cand_cap], |row| row.get::<_, String>(0))
                        .map_err(db_err)?;
                    for r in rows {
                        let id = r.map_err(db_err)?;
                        if seen.insert(id.clone()) {
                            ids.push(id);
                        }
                    }
                }

                ids
            };

            if candidate_ids.is_empty() {
                return Ok(Vec::new());
            }

            let metas: Vec<PageMeta> = {
                let guard = conn.lock().unwrap();
                let mut out = Vec::with_capacity(candidate_ids.len());
                let mut stmt = guard
                    .prepare(
                        "SELECT id, title, folder, parent_id, updated_at, icon
                         FROM pages WHERE id = ?1",
                    )
                    .map_err(db_err)?;
                for id in candidate_ids {
                    if let Some(m) = stmt
                        .query_row(params![id], |row| {
                            Ok(PageMeta {
                                id: row.get(0)?,
                                title: row.get(1)?,
                                folder: row.get(2)?,
                                parent_id: row.get(3)?,
                                updated: row.get(4)?,
                                links_out: Vec::new(),
                                icon: row.get(5)?,
                            })
                        })
                        .optional()
                        .map_err(db_err)?
                    {
                        out.push(m);
                    }
                }
                out
            };

            let pages_dir = root.join("pages");
            let mut hits = Vec::new();
            for meta in metas {
                let title_matched = fold_vi(&meta.title).contains(&fq);
                let body = fs::read_to_string(pages_dir.join(&meta.folder).join("main.md"))
                    .ok()
                    .and_then(|raw| parse_main(&raw).ok())
                    .map(|(_, b)| b)
                    .unwrap_or_default();
                let (snippet, body_matched) = make_snippet(&body, &raw_query, 140);
                if !title_matched && !body_matched {
                    continue;
                }
                let match_in = match (title_matched, body_matched) {
                    (true, true) => MatchIn::Both,
                    (true, false) => MatchIn::Title,
                    (false, true) => MatchIn::Body,
                    _ => continue,
                };
                hits.push(FullTextHit {
                    id: meta.id,
                    title: meta.title,
                    icon: meta.icon,
                    parent_id: meta.parent_id,
                    updated: meta.updated,
                    match_in,
                    snippet,
                });
            }

            let rank_of = |m: MatchIn| -> u8 {
                match m {
                    MatchIn::Both => 0,
                    MatchIn::Title => 1,
                    MatchIn::Body => 2,
                }
            };
            hits.sort_by(|a, b| {
                rank_of(a.match_in)
                    .cmp(&rank_of(b.match_in))
                    .then_with(|| b.updated.cmp(&a.updated))
            });
            hits.truncate(limit);
            Ok(hits)
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn rebuild(&self) -> Result<RebuildStats, DomainError> {
        let root = self.root.clone();
        let conn = self.conn.clone();

        tokio::task::spawn_blocking(move || {
            let pages_dir = root.join("pages");
            let page_dirs: Vec<String> = fs::read_dir(&pages_dir)
                .ok()
                .into_iter()
                .flatten()
                .filter_map(|e| e.ok())
                .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
                .filter_map(|e| e.file_name().into_string().ok())
                .collect();

            let scanned_pages: Vec<ScannedPage> = page_dirs
                .into_par_iter()
                .filter_map(|folder| {
                    let raw = fs::read_to_string(pages_dir.join(&folder).join("main.md")).ok()?;
                    let (fm, body) = parse_main(&raw).ok()?;
                    if !folder.ends_with(&format!("_{}", fm.id)) {
                        return None;
                    }
                    let title_folded = fold_vi(&fm.title);
                    let body_folded = fold_vi(&strip_markdown_for_search(&body));
                    let links_out: Vec<String> = extract_links(&body)
                        .into_iter()
                        .map(|l| l.id)
                        .collect();
                    Some(ScannedPage {
                        meta: PageMeta {
                            id: fm.id,
                            title: fm.title,
                            folder,
                            parent_id: fm.parent_id,
                            updated: fm.updated,
                            links_out,
                            icon: fm.icon,
                        },
                        created_at: fm.created,
                        title_folded,
                        body_folded,
                    })
                })
                .collect();

            let fs_store = FsPageStore::new(&root);
            let trash_dirs: Vec<String> = fs::read_dir(root.join(".trash"))
                .ok()
                .into_iter()
                .flatten()
                .filter_map(|e| e.ok())
                .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
                .filter_map(|e| e.file_name().into_string().ok())
                .collect();

            let scanned_trash: Vec<(String, TrashEntry)> = trash_dirs
                .into_par_iter()
                .filter_map(|dir| {
                    let entry = fs_store.read_trash_meta_sync(&dir).ok().flatten()?;
                    Some((dir, entry))
                })
                .collect();

            let count = scanned_pages.len();
            let trash_count = scanned_trash.len();
            let rebuilt_at = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);

            let mut guard = conn.lock().unwrap();
            let tx = guard.transaction().map_err(db_err)?;
            tx.execute("DELETE FROM page_links", []).map_err(db_err)?;
            tx.execute("DELETE FROM pages_fts", []).map_err(db_err)?;
            tx.execute("DELETE FROM pages", []).map_err(db_err)?;
            tx.execute("DELETE FROM trash_cache", []).map_err(db_err)?;

            {
                let mut stmt_page = tx
                    .prepare(
                        "INSERT OR REPLACE INTO pages
                         (id, title, title_folded, folder, parent_id, created_at, updated_at, icon)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    )
                    .map_err(db_err)?;
                let mut stmt_link = tx
                    .prepare(
                        "INSERT OR IGNORE INTO page_links(source_id, target_id) VALUES (?1, ?2)",
                    )
                    .map_err(db_err)?;
                let mut stmt_fts = tx
                    .prepare(
                        "INSERT INTO pages_fts(page_id, title_folded, body_folded) VALUES (?1, ?2, ?3)",
                    )
                    .map_err(db_err)?;

                for sp in scanned_pages {
                    stmt_page
                        .execute(params![
                            sp.meta.id,
                            sp.meta.title,
                            sp.title_folded,
                            sp.meta.folder,
                            sp.meta.parent_id,
                            sp.created_at,
                            sp.meta.updated,
                            sp.meta.icon
                        ])
                        .map_err(db_err)?;
                    for target in &sp.meta.links_out {
                        stmt_link
                            .execute(params![sp.meta.id, target])
                            .map_err(db_err)?;
                    }
                    stmt_fts
                        .execute(params![sp.meta.id, sp.title_folded, sp.body_folded])
                        .map_err(db_err)?;
                }
            }

            {
                let mut stmt_trash = tx
                    .prepare(
                        "INSERT OR REPLACE INTO trash_cache
                         (id, title, deleted_from, deleted_at, trash_folder)
                         VALUES (?1, ?2, ?3, ?4, ?5)",
                    )
                    .map_err(db_err)?;
                for (folder, entry) in scanned_trash {
                    stmt_trash
                        .execute(params![
                            entry.id,
                            entry.title,
                            entry.deleted_from,
                            entry.deleted_at,
                            folder
                        ])
                        .map_err(db_err)?;
                }
            }

            tx.commit().map_err(db_err)?;

            Ok(RebuildStats {
                count,
                trash_count,
                rebuilt_at,
            })
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }
}
