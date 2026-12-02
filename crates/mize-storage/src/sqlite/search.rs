use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};

use rusqlite::{params, Connection, OptionalExtension};

use mize_domain::frontmatter::parse_main;
use mize_domain::text::{fold_vi, make_snippet, normalize_whitespace};
use mize_domain::{DomainError, FullTextHit, MatchIn, PageMeta};

use super::{db_err, lock_conn};

pub(crate) fn build_fts_query(folded_query: &str) -> Option<String> {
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

pub(crate) async fn search_full_text_impl(
    conn: &Arc<Mutex<Connection>>,
    root: &Path,
    query: &str,
    limit: usize,
) -> Result<Vec<FullTextHit>, DomainError> {
    let fq = normalize_whitespace(&fold_vi(query));
    if fq.is_empty() || limit == 0 {
        return Ok(Vec::new());
    }

    let conn = conn.clone();
    let root = root.to_path_buf();
    let raw_query = query.to_string();

    tokio::task::spawn_blocking(move || {
        let candidate_ids: Vec<String> = {
            let guard = lock_conn(&conn);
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
            let guard = lock_conn(&conn);
            let mut out = Vec::with_capacity(candidate_ids.len());
            let mut stmt = guard
                .prepare(
                    "SELECT id, title, folder, parent_id, updated_at, icon, no_sync, is_template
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
                            no_sync: row.get::<_, i64>(6)? != 0,
                            is_template: row.get::<_, i64>(7)? != 0,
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
