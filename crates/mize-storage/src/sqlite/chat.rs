use std::collections::HashSet;

use chrono::{SecondsFormat, Utc};
use rusqlite::{params, OptionalExtension};

use mize_domain::{ChatMessageRecord, ChatSessionSummary, DomainError};

use super::{db_err, SqliteIndexCache};

impl SqliteIndexCache {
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

    pub async fn list_chat_sessions(
        &self,
        context_key: Option<&str>,
    ) -> Result<Vec<ChatSessionSummary>, DomainError> {
        let conn = self.conn.clone();
        let ctx = context_key.map(str::to_string);
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().unwrap();
            let mut out = Vec::new();
            if let Some(key) = ctx {
                let mut stmt = guard
                    .prepare(
                        "SELECT id, context_key, title, message_count, created_at, updated_at
                         FROM chat_sessions
                         WHERE context_key = ?1
                         ORDER BY updated_at DESC
                         LIMIT 200",
                    )
                    .map_err(db_err)?;
                let rows = stmt
                    .query_map(params![key], |row| {
                        Ok(ChatSessionSummary {
                            id: row.get(0)?,
                            context_key: row.get(1)?,
                            title: row.get(2)?,
                            message_count: row.get::<_, i64>(3)?.max(0) as usize,
                            created_at: row.get(4)?,
                            updated_at: row.get(5)?,
                        })
                    })
                    .map_err(db_err)?;
                for row in rows {
                    out.push(row.map_err(db_err)?);
                }
            } else {
                let mut stmt = guard
                    .prepare(
                        "SELECT id, context_key, title, message_count, created_at, updated_at
                         FROM chat_sessions
                         ORDER BY updated_at DESC
                         LIMIT 200",
                    )
                    .map_err(db_err)?;
                let rows = stmt
                    .query_map([], |row| {
                        Ok(ChatSessionSummary {
                            id: row.get(0)?,
                            context_key: row.get(1)?,
                            title: row.get(2)?,
                            message_count: row.get::<_, i64>(3)?.max(0) as usize,
                            created_at: row.get(4)?,
                            updated_at: row.get(5)?,
                        })
                    })
                    .map_err(db_err)?;
                for row in rows {
                    out.push(row.map_err(db_err)?);
                }
            }
            Ok(out)
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    pub async fn load_chat_session(
        &self,
        session_id: &str,
    ) -> Result<Vec<ChatMessageRecord>, DomainError> {
        let conn = self.conn.clone();
        let sid = session_id.to_string();
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().unwrap();
            let mut stmt = guard
                .prepare(
                    "SELECT id, role, payload_json, created_at
                     FROM chat_session_messages
                     WHERE session_id = ?1
                     ORDER BY seq ASC",
                )
                .map_err(db_err)?;
            let rows = stmt
                .query_map(params![sid], |row| {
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

    pub async fn save_chat_session(
        &self,
        session_id: &str,
        context_key: &str,
        title: &str,
        messages: Vec<ChatMessageRecord>,
    ) -> Result<Option<ChatSessionSummary>, DomainError> {
        let conn = self.conn.clone();
        let sid = session_id.to_string();
        let ctx = context_key.to_string();
        let clean_title = if title.trim().is_empty() {
            "Cuộc trò chuyện mới".to_string()
        } else {
            title.trim().to_string()
        };
        let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
        tokio::task::spawn_blocking(move || {
            let mut guard = conn.lock().unwrap();
            let tx = guard.transaction().map_err(db_err)?;
            if messages.is_empty() {
                tx.execute("DELETE FROM chat_sessions WHERE id = ?1", params![sid])
                    .map_err(db_err)?;
                tx.commit().map_err(db_err)?;
                return Ok(None);
            }

            let existing_created: Option<String> = tx
                .query_row(
                    "SELECT created_at FROM chat_sessions WHERE id = ?1",
                    params![sid],
                    |row| row.get(0),
                )
                .optional()
                .map_err(db_err)?;
            let created_at = existing_created.unwrap_or_else(|| now.clone());

            let mut seen_ids: HashSet<String> = HashSet::with_capacity(messages.len());
            let mut deduped_messages: Vec<(String, &ChatMessageRecord)> =
                Vec::with_capacity(messages.len());
            for (seq, m) in messages.iter().enumerate() {
                let raw_id = m.id.trim();
                let base = if raw_id.is_empty() {
                    format!("msg-{seq}")
                } else {
                    raw_id.to_string()
                };
                let mut unique_id = base.clone();
                let mut suffix = 1usize;
                while !seen_ids.insert(unique_id.clone()) {
                    suffix += 1;
                    unique_id = format!("{base}__{suffix}");
                }
                deduped_messages.push((unique_id, m));
            }
            let message_count = deduped_messages.len();

            tx.execute(
                "INSERT INTO chat_sessions(id, context_key, title, message_count, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(id) DO UPDATE SET
                     context_key = excluded.context_key,
                     title = excluded.title,
                     message_count = excluded.message_count,
                     updated_at = excluded.updated_at",
                params![sid, ctx, clean_title, message_count as i64, created_at, now],
            )
            .map_err(db_err)?;

            tx.execute(
                "DELETE FROM chat_session_messages WHERE session_id = ?1",
                params![sid],
            )
            .map_err(db_err)?;

            {
                let mut stmt = tx
                    .prepare(
                        "INSERT INTO chat_session_messages(session_id, id, seq, role, payload_json, created_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    )
                    .map_err(db_err)?;
                for (seq, (msg_id, m)) in deduped_messages.iter().enumerate() {
                    stmt.execute(params![
                        sid,
                        msg_id,
                        seq as i64,
                        m.role,
                        m.payload_json,
                        m.created_at
                    ])
                    .map_err(db_err)?;
                }
            }

            tx.commit().map_err(db_err)?;
            Ok(Some(ChatSessionSummary {
                id: sid,
                context_key: ctx,
                title: clean_title,
                message_count,
                created_at,
                updated_at: now,
            }))
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    pub async fn delete_chat_session(&self, session_id: &str) -> Result<(), DomainError> {
        let conn = self.conn.clone();
        let sid = session_id.to_string();
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().unwrap();
            guard
                .execute("DELETE FROM chat_sessions WHERE id = ?1", params![sid])
                .map_err(db_err)?;
            Ok(())
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }
}
