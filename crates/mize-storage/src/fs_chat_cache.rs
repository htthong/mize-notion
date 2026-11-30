use std::fs;
use std::path::{Path, PathBuf};

use async_trait::async_trait;
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use sha2::{Digest, Sha256};

use mize_domain::{
    CachedChatFileMeta, CachedDocumentPage, ChatCacheStats, ChatFileCachePort, CleanupResult,
    DomainError,
};

use crate::fs_pages::atomic_write_bytes;

pub const CHAT_CACHE_MAX_BYTES: u64 = 200 * 1024 * 1024;
pub const CHAT_CACHE_TTL_DAYS: i64 = 30;
pub const CHAT_CACHE_MAX_FILE_BYTES: usize = 25 * 1024 * 1024;

pub fn validate_chat_file_id(file_id: &str) -> bool {
    file_id.starts_with("cf_")
        && file_id.len() >= 7
        && file_id.len() <= 64
        && file_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn dir_size_bytes(path: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(path) else {
        return 0;
    };
    let mut sum = 0u64;
    for ent in entries.flatten() {
        let Ok(ft) = ent.file_type() else {
            continue;
        };
        if ft.is_file() {
            if let Ok(md) = ent.metadata() {
                sum = sum.saturating_add(md.len());
            }
        } else if ft.is_dir() {
            sum = sum.saturating_add(dir_size_bytes(&ent.path()));
        }
    }
    sum
}

fn touch_meta_access(entry_dir: &Path) -> Option<CachedChatFileMeta> {
    let meta_path = entry_dir.join("meta.json");
    let raw = fs::read_to_string(&meta_path).ok()?;
    let mut meta: CachedChatFileMeta = serde_json::from_str(&raw).ok()?;
    meta.last_accessed_at = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    if let Ok(bytes) = serde_json::to_vec_pretty(&meta) {
        let _ = atomic_write_bytes(&meta_path, &bytes);
    }
    Some(meta)
}

fn prune_lru(cache_dir: &Path, protected_file_id: &str) {
    let Ok(dirents) = fs::read_dir(cache_dir) else {
        return;
    };
    let cutoff = Utc::now() - Duration::days(CHAT_CACHE_TTL_DAYS);
    let mut kept: Vec<(DateTime<Utc>, u64, String, PathBuf)> = Vec::new();
    let mut total_bytes = 0u64;

    for ent in dirents.flatten() {
        let Ok(ft) = ent.file_type() else {
            continue;
        };
        if !ft.is_dir() {
            continue;
        }
        let Ok(name) = ent.file_name().into_string() else {
            continue;
        };
        let path = ent.path();
        let size = dir_size_bytes(&path);
        let ts = fs::read_to_string(path.join("meta.json"))
            .ok()
            .and_then(|s| serde_json::from_str::<CachedChatFileMeta>(&s).ok())
            .and_then(|m| DateTime::parse_from_rfc3339(&m.last_accessed_at).ok())
            .map(|dt| dt.with_timezone(&Utc))
            .unwrap_or(DateTime::<Utc>::UNIX_EPOCH);

        if name != protected_file_id && ts < cutoff {
            let _ = fs::remove_dir_all(&path);
            continue;
        }
        total_bytes = total_bytes.saturating_add(size);
        kept.push((ts, size, name, path));
    }

    if total_bytes <= CHAT_CACHE_MAX_BYTES {
        return;
    }

    kept.sort_by_key(|(ts, _, _, _)| *ts);
    for (_, size, name, path) in kept {
        if total_bytes <= CHAT_CACHE_MAX_BYTES {
            break;
        }
        if name == protected_file_id {
            continue;
        }
        if fs::remove_dir_all(&path).is_ok() {
            total_bytes = total_bytes.saturating_sub(size);
        }
    }
}

#[derive(Clone)]
pub struct FsChatFileCache {
    root: PathBuf,
}

impl FsChatFileCache {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn cache_dir(&self) -> PathBuf {
        self.root.join(".mize").join("cache").join("chat-files")
    }
}

#[async_trait]
impl ChatFileCachePort for FsChatFileCache {
    async fn put_file(
        &self,
        file_name: &str,
        kind: &str,
        mime: &str,
        bytes: Vec<u8>,
        pages: Vec<CachedDocumentPage>,
        total_pages: usize,
        is_scanned: bool,
    ) -> Result<CachedChatFileMeta, DomainError> {
        if bytes.len() > CHAT_CACHE_MAX_FILE_BYTES {
            return Err(DomainError::Validation(format!(
                "Tệp quá lớn (tối đa {} MB).",
                CHAT_CACHE_MAX_FILE_BYTES / (1024 * 1024)
            )));
        }

        let cache_dir = self.cache_dir();
        let file_name = file_name.to_string();
        let kind = kind.to_string();
        let mime = mime.to_string();

        tokio::task::spawn_blocking(move || {
            let digest = Sha256::digest(&bytes);
            let mut hex = String::with_capacity(64);
            for b in digest {
                use std::fmt::Write;
                let _ = write!(&mut hex, "{b:02x}");
            }
            let file_id = format!("cf_{}", &hex[..16]);

            fs::create_dir_all(&cache_dir).map_err(|e| DomainError::Io(e.to_string()))?;
            let entry_dir = cache_dir.join(&file_id);
            fs::create_dir_all(&entry_dir).map_err(|e| DomainError::Io(e.to_string()))?;

            let source_path = entry_dir.join("source.bin");
            let needs_source_write = match fs::metadata(&source_path) {
                Ok(st) => st.len() != bytes.len() as u64,
                Err(_) => true,
            };
            if needs_source_write {
                atomic_write_bytes(&source_path, &bytes)?;
            }

            let pages_json =
                serde_json::to_vec(&pages).map_err(|e| DomainError::Io(e.to_string()))?;
            atomic_write_bytes(&entry_dir.join("pages.json"), &pages_json)?;

            let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
            let existing_created = fs::read_to_string(entry_dir.join("meta.json"))
                .ok()
                .and_then(|s| serde_json::from_str::<CachedChatFileMeta>(&s).ok())
                .map(|m| m.created_at);

            let meta = CachedChatFileMeta {
                file_id: file_id.clone(),
                file_name,
                kind,
                mime,
                size_bytes: bytes.len() as u64,
                total_pages,
                is_scanned,
                created_at: existing_created.unwrap_or_else(|| now.clone()),
                last_accessed_at: now,
            };
            let meta_bytes =
                serde_json::to_vec_pretty(&meta).map_err(|e| DomainError::Io(e.to_string()))?;
            atomic_write_bytes(&entry_dir.join("meta.json"), &meta_bytes)?;

            prune_lru(&cache_dir, &file_id);
            Ok(meta)
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn get_meta(&self, file_id: &str) -> Result<Option<CachedChatFileMeta>, DomainError> {
        if !validate_chat_file_id(file_id) {
            return Ok(None);
        }
        let entry_dir = self.cache_dir().join(file_id);
        tokio::task::spawn_blocking(move || {
            if !entry_dir.is_dir() || !entry_dir.join("source.bin").is_file() {
                return Ok(None);
            }
            Ok(touch_meta_access(&entry_dir))
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn read_source_bytes(&self, file_id: &str) -> Result<Option<Vec<u8>>, DomainError> {
        if !validate_chat_file_id(file_id) {
            return Ok(None);
        }
        let entry_dir = self.cache_dir().join(file_id);
        tokio::task::spawn_blocking(move || {
            let source_path = entry_dir.join("source.bin");
            if !source_path.is_file() {
                return Ok(None);
            }
            let bytes = fs::read(&source_path).map_err(|e| DomainError::Io(e.to_string()))?;
            let _ = touch_meta_access(&entry_dir);
            Ok(Some(bytes))
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn read_pages(
        &self,
        file_id: &str,
    ) -> Result<Option<Vec<CachedDocumentPage>>, DomainError> {
        if !validate_chat_file_id(file_id) {
            return Ok(None);
        }
        let entry_dir = self.cache_dir().join(file_id);
        tokio::task::spawn_blocking(move || {
            let pages_path = entry_dir.join("pages.json");
            if !pages_path.is_file() {
                return Ok(None);
            }
            let raw = fs::read_to_string(&pages_path).map_err(|e| DomainError::Io(e.to_string()))?;
            let pages: Vec<CachedDocumentPage> =
                serde_json::from_str(&raw).map_err(|e| DomainError::Io(e.to_string()))?;
            let _ = touch_meta_access(&entry_dir);
            Ok(Some(pages))
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn stats(&self) -> Result<ChatCacheStats, DomainError> {
        let cache_dir = self.cache_dir();
        tokio::task::spawn_blocking(move || {
            let Ok(dirents) = fs::read_dir(&cache_dir) else {
                return Ok(ChatCacheStats {
                    file_count: 0,
                    total_bytes: 0,
                });
            };
            let mut file_count = 0usize;
            let mut total_bytes = 0u64;
            for ent in dirents.flatten() {
                let Ok(ft) = ent.file_type() else {
                    continue;
                };
                if !ft.is_dir() {
                    continue;
                }
                let p = ent.path();
                if p.join("meta.json").is_file() && p.join("source.bin").is_file() {
                    file_count += 1;
                }
                total_bytes = total_bytes.saturating_add(dir_size_bytes(&p));
            }
            Ok(ChatCacheStats {
                file_count,
                total_bytes,
            })
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn clear(&self) -> Result<CleanupResult, DomainError> {
        let cache_dir = self.cache_dir();
        tokio::task::spawn_blocking(move || {
            let Ok(dirents) = fs::read_dir(&cache_dir) else {
                return Ok(CleanupResult {
                    deleted_count: 0,
                    freed_bytes: 0,
                });
            };
            let mut deleted_count = 0usize;
            let mut freed_bytes = 0u64;
            for ent in dirents.flatten() {
                let path = ent.path();
                let Ok(ft) = ent.file_type() else {
                    continue;
                };
                if ft.is_dir() {
                    let sz = dir_size_bytes(&path);
                    let valid = path.join("meta.json").is_file();
                    if fs::remove_dir_all(&path).is_ok() {
                        freed_bytes = freed_bytes.saturating_add(sz);
                        if valid {
                            deleted_count += 1;
                        }
                    }
                } else if ft.is_file() {
                    let sz = ent.metadata().map(|m| m.len()).unwrap_or(0);
                    if fs::remove_file(&path).is_ok() {
                        freed_bytes = freed_bytes.saturating_add(sz);
                    }
                }
            }
            Ok(CleanupResult {
                deleted_count,
                freed_bytes,
            })
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }
}
