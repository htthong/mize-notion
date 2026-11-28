use async_trait::async_trait;
use rusqlite::{params, OptionalExtension};

use mize_domain::{DomainError, SyncFileRecord, SyncStateStore};

use super::{db_err, SqliteIndexCache};

#[async_trait]
impl SyncStateStore for SqliteIndexCache {
    async fn get_meta(&self, key: &str) -> Result<Option<String>, DomainError> {
        let conn = self.conn.clone();
        let k = key.to_string();
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().unwrap();
            guard
                .query_row(
                    "SELECT value FROM sync_meta WHERE key = ?1",
                    params![k],
                    |row| row.get::<_, String>(0),
                )
                .optional()
                .map_err(db_err)
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn set_meta(&self, key: &str, value: &str) -> Result<(), DomainError> {
        let conn = self.conn.clone();
        let k = key.to_string();
        let v = value.to_string();
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().unwrap();
            guard
                .execute(
                    "INSERT INTO sync_meta(key, value) VALUES (?1, ?2)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![k, v],
                )
                .map_err(db_err)?;
            Ok(())
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn list_files(&self) -> Result<Vec<SyncFileRecord>, DomainError> {
        let conn = self.conn.clone();
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().unwrap();
            let mut stmt = guard
                .prepare(
                    "SELECT rel_path, base_blob_sha, local_blob_sha, last_synced_at
                     FROM sync_files
                     ORDER BY rel_path ASC",
                )
                .map_err(db_err)?;
            let rows = stmt
                .query_map([], |row| {
                    Ok(SyncFileRecord {
                        rel_path: row.get(0)?,
                        base_blob_sha: row.get(1)?,
                        local_blob_sha: row.get(2)?,
                        last_synced_at: row.get(3)?,
                    })
                })
                .map_err(db_err)?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r.map_err(db_err)?);
            }
            Ok(out)
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn upsert_file(&self, record: &SyncFileRecord) -> Result<(), DomainError> {
        let conn = self.conn.clone();
        let rec = record.clone();
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().unwrap();
            guard
                .execute(
                    "INSERT INTO sync_files(rel_path, base_blob_sha, local_blob_sha, last_synced_at)
                     VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(rel_path) DO UPDATE SET
                       base_blob_sha = excluded.base_blob_sha,
                       local_blob_sha = excluded.local_blob_sha,
                       last_synced_at = excluded.last_synced_at",
                    params![
                        rec.rel_path,
                        rec.base_blob_sha,
                        rec.local_blob_sha,
                        rec.last_synced_at
                    ],
                )
                .map_err(db_err)?;
            Ok(())
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn delete_file(&self, rel_path: &str) -> Result<(), DomainError> {
        let conn = self.conn.clone();
        let p = rel_path.to_string();
        tokio::task::spawn_blocking(move || {
            let guard = conn.lock().unwrap();
            guard
                .execute("DELETE FROM sync_files WHERE rel_path = ?1", params![p])
                .map_err(db_err)?;
            Ok(())
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn clear_all(&self) -> Result<(), DomainError> {
        let conn = self.conn.clone();
        tokio::task::spawn_blocking(move || {
            let mut guard = conn.lock().unwrap();
            let tx = guard.transaction().map_err(db_err)?;
            tx.execute("DELETE FROM sync_files", []).map_err(db_err)?;
            tx.execute("DELETE FROM sync_meta", []).map_err(db_err)?;
            tx.commit().map_err(db_err)
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }
}
