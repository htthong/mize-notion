use std::collections::{HashMap, HashSet};
use std::fs;

use async_trait::async_trait;
use chrono::{SecondsFormat, Utc};
use rayon::prelude::*;
use rusqlite::{params, OptionalExtension};

use mize_domain::frontmatter::parse_main;
use mize_domain::text::{extract_links, fold_vi, strip_markdown_for_search, trash_name_for};
use mize_domain::{
    DomainError, FullTextHit, IndexCache, IndexView, PageMeta, RebuildStats, TrashEntry,
};

use crate::fs_pages::FsPageStore;

use super::search::search_full_text_impl;
use super::tasks::{replace_tasks_in_tx, scan_tasks_on_disk};
use super::{db_err, SqliteIndexCache};

struct ScannedPage {
    meta: PageMeta,
    created_at: String,
    title_folded: String,
    body_folded: String,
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
                        "SELECT id, title, folder, parent_id, updated_at, icon, no_sync, is_template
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
                            no_sync: row.get::<_, i64>(6)? != 0,
                            is_template: row.get::<_, i64>(7)? != 0,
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
                    "SELECT id, title, folder, parent_id, updated_at, icon, no_sync, is_template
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
                            no_sync: row.get::<_, i64>(6)? != 0,
                            is_template: row.get::<_, i64>(7)? != 0,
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
                "INSERT INTO pages(id, title, title_folded, folder, parent_id, created_at, updated_at, icon, no_sync, is_template)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                 ON CONFLICT(id) DO UPDATE SET
                   title = excluded.title,
                   title_folded = excluded.title_folded,
                   folder = excluded.folder,
                   parent_id = excluded.parent_id,
                   updated_at = excluded.updated_at,
                   icon = excluded.icon,
                   no_sync = excluded.no_sync,
                   is_template = excluded.is_template",
                params![
                    meta.id,
                    meta.title,
                    title_folded,
                    meta.folder,
                    meta.parent_id,
                    meta.updated,
                    meta.updated,
                    meta.icon,
                    i64::from(meta.no_sync),
                    i64::from(meta.is_template)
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
        search_full_text_impl(&self.conn, &self.root, query, limit).await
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
                            no_sync: fm.no_sync,
                            is_template: fm.is_template,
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

            let scanned_tasks = scan_tasks_on_disk(&root);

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
                         (id, title, title_folded, folder, parent_id, created_at, updated_at, icon, no_sync, is_template)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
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
                            sp.meta.icon,
                            i64::from(sp.meta.no_sync),
                            i64::from(sp.meta.is_template)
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

            replace_tasks_in_tx(&tx, &scanned_tasks)?;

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
