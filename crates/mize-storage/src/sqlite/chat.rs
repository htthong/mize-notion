use chrono::{SecondsFormat, Utc};
use rusqlite::params;

use mize_domain::{ChatMessageRecord, DomainError};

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
}
