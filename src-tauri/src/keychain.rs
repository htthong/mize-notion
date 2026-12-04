use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
#[cfg(desktop)]
use keyring::Entry;

use mize_domain::{DomainError, SecretStore};

#[cfg(desktop)]
const SERVICE_NAME: &str = "mize-notion";

pub struct KeychainSecretStore {
    fallback_path: PathBuf,
    #[cfg_attr(mobile, allow(dead_code))]
    prefer_file: bool,
    file_lock: Arc<Mutex<()>>,
}

impl KeychainSecretStore {
    pub fn new(config_dir: &Path, prefer_file: bool) -> Self {
        Self {
            fallback_path: config_dir.join(".mize").join("secrets.json"),
            prefer_file,
            file_lock: Arc::new(Mutex::new(())),
        }
    }

    fn read_file_map(path: &Path) -> Result<BTreeMap<String, String>, DomainError> {
        let raw = match fs::read_to_string(path) {
            Ok(s) => s,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
            Err(e) => return Err(DomainError::Io(format!("secret file read failed: {e}"))),
        };
        if raw.trim().is_empty() {
            return Ok(BTreeMap::new());
        }
        serde_json::from_str::<BTreeMap<String, String>>(&raw)
            .map_err(|e| DomainError::Io(format!("secret file parse failed: {e}")))
    }

    fn write_file_map(path: &Path, map: &BTreeMap<String, String>) -> Result<(), DomainError> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| DomainError::Io(format!("secret dir create failed: {e}")))?;
        }
        let json = serde_json::to_vec_pretty(map)
            .map_err(|e| DomainError::Io(format!("secret file serialize failed: {e}")))?;
        let file_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("secrets.json");
        let tmp_path = path.with_file_name(format!("{file_name}.tmp.{}", std::process::id()));

        #[cfg(unix)]
        {
            use std::io::Write;
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            let mut f = fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(&tmp_path)
                .map_err(|e| DomainError::Io(format!("secret tmp open failed: {e}")))?;
            f.write_all(&json)
                .map_err(|e| DomainError::Io(format!("secret tmp write failed: {e}")))?;
            f.sync_all()
                .map_err(|e| DomainError::Io(format!("secret tmp sync failed: {e}")))?;
            fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600))
                .map_err(|e| DomainError::Io(format!("secret chmod failed: {e}")))?;
        }

        #[cfg(not(unix))]
        {
            fs::write(&tmp_path, &json)
                .map_err(|e| DomainError::Io(format!("secret tmp write failed: {e}")))?;
        }

        fs::rename(&tmp_path, path)
            .map_err(|e| DomainError::Io(format!("secret rename failed: {e}")))?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o600))
                .map_err(|e| DomainError::Io(format!("secret final chmod failed: {e}")))?;
        }

        Ok(())
    }

    fn file_get(&self, key: &str) -> Result<Option<String>, DomainError> {
        let _guard = self
            .file_lock
            .lock()
            .map_err(|e| DomainError::Io(format!("secret lock poisoned: {e}")))?;
        let map = Self::read_file_map(&self.fallback_path)?;
        Ok(map.get(key).cloned())
    }

    fn file_set(&self, key: &str, value: &str) -> Result<(), DomainError> {
        let _guard = self
            .file_lock
            .lock()
            .map_err(|e| DomainError::Io(format!("secret lock poisoned: {e}")))?;
        let mut map = Self::read_file_map(&self.fallback_path)?;
        map.insert(key.to_string(), value.to_string());
        Self::write_file_map(&self.fallback_path, &map)
    }

    fn file_delete(&self, key: &str) -> Result<(), DomainError> {
        let _guard = self
            .file_lock
            .lock()
            .map_err(|e| DomainError::Io(format!("secret lock poisoned: {e}")))?;
        let mut map = Self::read_file_map(&self.fallback_path)?;
        if map.remove(key).is_some() {
            Self::write_file_map(&self.fallback_path, &map)?;
        }
        Ok(())
    }
}

#[async_trait]
impl SecretStore for KeychainSecretStore {
    async fn get(&self, key: &str) -> Result<Option<String>, DomainError> {
        let key = key.to_string();
        let prefer_file = self.prefer_file;
        let fallback_path = self.fallback_path.clone();
        let file_lock = self.file_lock.clone();
        tokio::task::spawn_blocking(move || {
            let store = KeychainSecretStore {
                fallback_path,
                prefer_file,
                file_lock,
            };
            #[cfg(mobile)]
            {
                // Phase 0 Spike: sandboxed app_data_dir secrets file (0o600); Phase 1 upgrades to Android Keystore / iOS Keychain.
                return store.file_get(&key);
            }
            #[cfg(desktop)]
            {
                if store.prefer_file {
                    return store.file_get(&key);
                }
                match Entry::new(SERVICE_NAME, &key) {
                    Ok(entry) => match entry.get_password() {
                        Ok(pw) => Ok(Some(pw)),
                        Err(keyring::Error::NoEntry) => match store.file_get(&key) {
                            Ok(Some(v)) => Ok(Some(v)),
                            Ok(None) => Ok(None),
                            Err(e) => Err(e),
                        },
                        Err(_) => store.file_get(&key),
                    },
                    Err(_) => store.file_get(&key),
                }
            }
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn set(&self, key: &str, value: &str) -> Result<(), DomainError> {
        let key = key.to_string();
        let value = value.to_string();
        let prefer_file = self.prefer_file;
        let fallback_path = self.fallback_path.clone();
        let file_lock = self.file_lock.clone();
        tokio::task::spawn_blocking(move || {
            let store = KeychainSecretStore {
                fallback_path,
                prefer_file,
                file_lock,
            };
            #[cfg(mobile)]
            {
                return store.file_set(&key, &value);
            }
            #[cfg(desktop)]
            {
                if store.prefer_file {
                    return store.file_set(&key, &value);
                }
                match Entry::new(SERVICE_NAME, &key) {
                    Ok(entry) => match entry.set_password(&value) {
                        Ok(()) => Ok(()),
                        Err(_) => store.file_set(&key, &value),
                    },
                    Err(_) => store.file_set(&key, &value),
                }
            }
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn delete(&self, key: &str) -> Result<(), DomainError> {
        let key = key.to_string();
        let prefer_file = self.prefer_file;
        let fallback_path = self.fallback_path.clone();
        let file_lock = self.file_lock.clone();
        tokio::task::spawn_blocking(move || {
            let store = KeychainSecretStore {
                fallback_path,
                prefer_file,
                file_lock,
            };
            #[cfg(mobile)]
            {
                return store.file_delete(&key);
            }
            #[cfg(desktop)]
            {
                if store.prefer_file {
                    return store.file_delete(&key);
                }
                match Entry::new(SERVICE_NAME, &key) {
                    Ok(entry) => match entry.delete_credential() {
                        Ok(()) | Err(keyring::Error::NoEntry) => store.file_delete(&key),
                        Err(_) => store.file_delete(&key),
                    },
                    Err(_) => store.file_delete(&key),
                }
            }
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_test_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "mize-keychain-test-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn file_backed_secret_store_round_trip() {
        let dir = temp_test_dir("roundtrip");
        let store = KeychainSecretStore::new(&dir, true);

        assert_eq!(store.get("github_token").await.unwrap(), None);

        store.set("github_token", "ghp_secret_123").await.unwrap();
        assert_eq!(
            store.get("github_token").await.unwrap().as_deref(),
            Some("ghp_secret_123")
        );

        let secrets_file = dir.join(".mize").join("secrets.json");
        assert!(secrets_file.is_file());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&secrets_file).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        store.delete("github_token").await.unwrap();
        assert_eq!(store.get("github_token").await.unwrap(), None);

        let _ = fs::remove_dir_all(&dir);
    }
}
