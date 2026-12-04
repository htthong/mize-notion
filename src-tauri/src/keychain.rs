use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
#[cfg(desktop)]
use keyring::Entry;
#[cfg(target_os = "ios")]
use keyring::Entry;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use ring::rand::{SecureRandom, SystemRandom};
use zeroize::Zeroizing;

use mize_domain::{DomainError, SecretStore};

#[cfg(any(desktop, target_os = "ios"))]
const SERVICE_NAME: &str = "mize-notion";

#[cfg_attr(desktop, allow(dead_code))]
const VAULT_MAGIC: &[u8; 4] = b"MZE1";
#[cfg_attr(desktop, allow(dead_code))]
const VAULT_AAD: &[u8] = b"mize-notion-secrets-v1";
#[cfg_attr(desktop, allow(dead_code))]
const NONCE_LEN: usize = 12;
#[cfg_attr(desktop, allow(dead_code))]
const KEY_LEN: usize = 32;

pub struct KeychainSecretStore {
    fallback_path: PathBuf,
    #[cfg_attr(desktop, allow(dead_code))]
    encrypted_path: PathBuf,
    #[cfg_attr(desktop, allow(dead_code))]
    vault_key_path: PathBuf,
    #[cfg_attr(mobile, allow(dead_code))]
    prefer_file: bool,
    file_lock: Arc<Mutex<()>>,
    #[cfg(target_os = "android")]
    app_handle: Option<tauri::AppHandle>,
}

impl KeychainSecretStore {
    pub fn new(config_dir: &Path, prefer_file: bool) -> Self {
        let mize_dir = config_dir.join(".mize");
        Self {
            fallback_path: mize_dir.join("secrets.json"),
            encrypted_path: mize_dir.join("secrets.enc"),
            vault_key_path: mize_dir.join(".vault.key"),
            prefer_file,
            file_lock: Arc::new(Mutex::new(())),
            #[cfg(target_os = "android")]
            app_handle: None,
        }
    }

    pub fn new_with_app(
        config_dir: &Path,
        prefer_file: bool,
        #[cfg_attr(not(target_os = "android"), allow(unused_variables))] app_handle: Option<
            tauri::AppHandle,
        >,
    ) -> Self {
        #[cfg(target_os = "android")]
        {
            let mut store = Self::new(config_dir, prefer_file);
            store.app_handle = app_handle;
            store
        }
        #[cfg(not(target_os = "android"))]
        {
            Self::new(config_dir, prefer_file)
        }
    }

    fn write_bytes_atomic_0600(path: &Path, bytes: &[u8], default_name: &str) -> Result<(), DomainError> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| DomainError::Io(format!("secret dir create failed: {e}")))?;
        }
        let file_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(default_name);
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
            f.write_all(bytes)
                .map_err(|e| DomainError::Io(format!("secret tmp write failed: {e}")))?;
            f.sync_all()
                .map_err(|e| DomainError::Io(format!("secret tmp sync failed: {e}")))?;
            fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600))
                .map_err(|e| DomainError::Io(format!("secret chmod failed: {e}")))?;
        }

        #[cfg(not(unix))]
        {
            fs::write(&tmp_path, bytes)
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

    #[cfg(any(desktop, test))]
    fn write_file_map(path: &Path, map: &BTreeMap<String, String>) -> Result<(), DomainError> {
        let json = serde_json::to_vec_pretty(map)
            .map_err(|e| DomainError::Io(format!("secret file serialize failed: {e}")))?;
        Self::write_bytes_atomic_0600(path, &json, "secrets.json")
    }

    #[cfg_attr(desktop, allow(dead_code))]
    fn load_or_create_vault_key(key_path: &Path) -> Result<Zeroizing<[u8; KEY_LEN]>, DomainError> {
        match fs::read(key_path).map(Zeroizing::new) {
            Ok(existing) => {
                if existing.len() == KEY_LEN {
                    let mut out = Zeroizing::new([0u8; KEY_LEN]);
                    out.copy_from_slice(&existing);
                    return Ok(out);
                }
                Err(DomainError::Io(
                    "vault key has unexpected length".to_string(),
                ))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let mut key = Zeroizing::new([0u8; KEY_LEN]);
                let rng = SystemRandom::new();
                rng.fill(key.as_mut())
                    .map_err(|_| DomainError::Io("vault RNG failed".to_string()))?;
                Self::write_bytes_atomic_0600(key_path, key.as_ref(), ".vault.key")?;
                Ok(key)
            }
            Err(e) => Err(DomainError::Io(format!("vault key read failed: {e}"))),
        }
    }

    #[cfg_attr(desktop, allow(dead_code))]
    fn read_encrypted_map(
        enc_path: &Path,
        key_path: &Path,
    ) -> Result<BTreeMap<String, String>, DomainError> {
        let raw = match fs::read(enc_path) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
            Err(e) => return Err(DomainError::Io(format!("encrypted vault read failed: {e}"))),
        };
        if raw.is_empty() {
            return Ok(BTreeMap::new());
        }
        let min_len = VAULT_MAGIC.len() + NONCE_LEN + AES_256_GCM.tag_len();
        if raw.len() < min_len || &raw[..4] != VAULT_MAGIC {
            return Err(DomainError::Io(
                "encrypted vault header invalid or corrupted".to_string(),
            ));
        }

        let key_bytes = Self::load_or_create_vault_key(key_path)?;
        let unbound = UnboundKey::new(&AES_256_GCM, key_bytes.as_ref())
            .map_err(|_| DomainError::Io("encrypted vault key rejected".to_string()))?;
        let key = LessSafeKey::new(unbound);

        let mut nonce_bytes = [0u8; NONCE_LEN];
        nonce_bytes.copy_from_slice(&raw[4..4 + NONCE_LEN]);
        let nonce = Nonce::assume_unique_for_key(nonce_bytes);
        let mut in_out = Zeroizing::new(raw[4 + NONCE_LEN..].to_vec());

        let plaintext = key
            .open_in_place(nonce, Aad::from(VAULT_AAD), in_out.as_mut())
            .map_err(|_| DomainError::Io("encrypted vault authentication failed".to_string()))?;

        serde_json::from_slice::<BTreeMap<String, String>>(plaintext)
            .map_err(|e| DomainError::Io(format!("encrypted vault json parse failed: {e}")))
    }

    #[cfg_attr(desktop, allow(dead_code))]
    fn write_encrypted_map(
        enc_path: &Path,
        key_path: &Path,
        map: &BTreeMap<String, String>,
    ) -> Result<(), DomainError> {
        let key_bytes = Self::load_or_create_vault_key(key_path)?;
        let unbound = UnboundKey::new(&AES_256_GCM, key_bytes.as_ref())
            .map_err(|_| DomainError::Io("encrypted vault key rejected".to_string()))?;
        let key = LessSafeKey::new(unbound);

        let mut nonce_bytes = [0u8; NONCE_LEN];
        let rng = SystemRandom::new();
        rng.fill(&mut nonce_bytes)
            .map_err(|_| DomainError::Io("encrypted vault nonce RNG failed".to_string()))?;
        let nonce = Nonce::assume_unique_for_key(nonce_bytes);

        let mut payload = Zeroizing::new(
            serde_json::to_vec(map)
                .map_err(|e| DomainError::Io(format!("encrypted vault serialize failed: {e}")))?,
        );
        key.seal_in_place_append_tag(nonce, Aad::from(VAULT_AAD), &mut *payload)
            .map_err(|_| DomainError::Io("encrypted vault seal failed".to_string()))?;

        let mut encoded = Vec::with_capacity(VAULT_MAGIC.len() + NONCE_LEN + payload.len());
        encoded.extend_from_slice(VAULT_MAGIC);
        encoded.extend_from_slice(&nonce_bytes);
        encoded.extend_from_slice(payload.as_ref());

        Self::write_bytes_atomic_0600(enc_path, &encoded, "secrets.enc")
    }

    #[cfg_attr(desktop, allow(dead_code))]
    pub(crate) fn encrypted_get(&self, key: &str) -> Result<Option<String>, DomainError> {
        let _guard = self
            .file_lock
            .lock()
            .map_err(|e| DomainError::Io(format!("secret lock poisoned: {e}")))?;
        self.migrate_legacy_plaintext_to_encrypted_locked()?;
        let map = Self::read_encrypted_map(&self.encrypted_path, &self.vault_key_path)?;
        Ok(map.get(key).cloned())
    }

    #[cfg_attr(desktop, allow(dead_code))]
    pub(crate) fn encrypted_set(&self, key: &str, value: &str) -> Result<(), DomainError> {
        let _guard = self
            .file_lock
            .lock()
            .map_err(|e| DomainError::Io(format!("secret lock poisoned: {e}")))?;
        self.migrate_legacy_plaintext_to_encrypted_locked()?;
        let mut map = Self::read_encrypted_map(&self.encrypted_path, &self.vault_key_path)?;
        map.insert(key.to_string(), value.to_string());
        Self::write_encrypted_map(&self.encrypted_path, &self.vault_key_path, &map)
    }

    #[cfg_attr(desktop, allow(dead_code))]
    pub(crate) fn encrypted_delete(&self, key: &str) -> Result<(), DomainError> {
        let _guard = self
            .file_lock
            .lock()
            .map_err(|e| DomainError::Io(format!("secret lock poisoned: {e}")))?;
        self.migrate_legacy_plaintext_to_encrypted_locked()?;
        let mut map = Self::read_encrypted_map(&self.encrypted_path, &self.vault_key_path)?;
        if map.remove(key).is_some() {
            Self::write_encrypted_map(&self.encrypted_path, &self.vault_key_path, &map)?;
        }
        Ok(())
    }

    #[cfg_attr(desktop, allow(dead_code))]
    fn migrate_legacy_plaintext_to_encrypted_locked(&self) -> Result<(), DomainError> {
        if !self.fallback_path.is_file() {
            return Ok(());
        }
        let legacy = Self::read_file_map(&self.fallback_path)?;
        if !legacy.is_empty() {
            let mut enc = Self::read_encrypted_map(&self.encrypted_path, &self.vault_key_path)?;
            for (k, v) in legacy {
                enc.entry(k).or_insert(v);
            }
            Self::write_encrypted_map(&self.encrypted_path, &self.vault_key_path, &enc)?;
        }
        let _ = fs::remove_file(&self.fallback_path);
        Ok(())
    }

    #[cfg(mobile)]
    pub async fn migrate_legacy_plaintext_on_startup(&self) {
        let legacy = {
            let Ok(_guard) = self.file_lock.lock() else {
                return;
            };
            if !self.fallback_path.is_file() {
                return;
            }
            match Self::read_file_map(&self.fallback_path) {
                Ok(m) => m,
                Err(_) => return,
            }
        };

        for (k, v) in &legacy {
            if self.set(k, v).await.is_err() {
                return;
            }
        }
        let Ok(_guard) = self.file_lock.lock() else {
            return;
        };
        let _ = fs::remove_file(&self.fallback_path);
    }

    #[cfg(any(desktop, test))]
    fn file_get(&self, key: &str) -> Result<Option<String>, DomainError> {
        let _guard = self
            .file_lock
            .lock()
            .map_err(|e| DomainError::Io(format!("secret lock poisoned: {e}")))?;
        let map = Self::read_file_map(&self.fallback_path)?;
        Ok(map.get(key).cloned())
    }

    #[cfg(any(desktop, test))]
    fn file_set(&self, key: &str, value: &str) -> Result<(), DomainError> {
        let _guard = self
            .file_lock
            .lock()
            .map_err(|e| DomainError::Io(format!("secret lock poisoned: {e}")))?;
        let mut map = Self::read_file_map(&self.fallback_path)?;
        map.insert(key.to_string(), value.to_string());
        Self::write_file_map(&self.fallback_path, &map)
    }

    #[cfg(any(desktop, test))]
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

    fn clone_for_blocking(&self) -> Self {
        Self {
            fallback_path: self.fallback_path.clone(),
            encrypted_path: self.encrypted_path.clone(),
            vault_key_path: self.vault_key_path.clone(),
            prefer_file: self.prefer_file,
            file_lock: self.file_lock.clone(),
            #[cfg(target_os = "android")]
            app_handle: None,
        }
    }
}

#[async_trait]
impl SecretStore for KeychainSecretStore {
    async fn get(&self, key: &str) -> Result<Option<String>, DomainError> {
        #[cfg(target_os = "android")]
        {
            if let Some(ref app) = self.app_handle {
                if crate::android_bridge::is_bridge_available(app) {
                    match crate::android_bridge::secret_get(app, key).await {
                        Ok(Some(val)) => return Ok(Some(val)),
                        Ok(None) => {}
                        Err(err) => {
                            return Err(DomainError::Io(format!(
                                "android Keystore secret_get failed for {key}: {err}"
                            )));
                        }
                    }
                    // Fallback check: migrate any secret stored in encrypted vault during dev runs.
                    let key_owned = key.to_string();
                    let cloned = self.clone_for_blocking();
                    if let Ok(Some(val)) =
                        tokio::task::spawn_blocking(move || cloned.encrypted_get(&key_owned))
                            .await
                            .unwrap_or(Ok(None))
                    {
                        if crate::android_bridge::secret_set(app, key, &val)
                            .await
                            .is_ok()
                        {
                            let key_del = key.to_string();
                            let cloned2 = self.clone_for_blocking();
                            let _ = tokio::task::spawn_blocking(move || {
                                cloned2.encrypted_delete(&key_del)
                            })
                            .await;
                        }
                        return Ok(Some(val));
                    }
                    return Ok(None);
                }
            }
            let key = key.to_string();
            let cloned = self.clone_for_blocking();
            return tokio::task::spawn_blocking(move || cloned.encrypted_get(&key))
                .await
                .map_err(|e| DomainError::Io(e.to_string()))?;
        }

        #[cfg(target_os = "ios")]
        {
            let key = key.to_string();
            let cloned = self.clone_for_blocking();
            return tokio::task::spawn_blocking(move || match Entry::new(SERVICE_NAME, &key) {
                Ok(entry) => match entry.get_password() {
                    Ok(pw) => Ok(Some(pw)),
                    Err(keyring::Error::NoEntry) => cloned.encrypted_get(&key),
                    Err(_) => cloned.encrypted_get(&key),
                },
                Err(_) => cloned.encrypted_get(&key),
            })
            .await
            .map_err(|e| DomainError::Io(e.to_string()))?;
        }

        #[cfg(desktop)]
        {
            let key = key.to_string();
            let store = self.clone_for_blocking();
            tokio::task::spawn_blocking(move || {
                if store.prefer_file {
                    return store.file_get(&key);
                }
                match Entry::new(SERVICE_NAME, &key) {
                    Ok(entry) => match entry.get_password() {
                        Ok(pw) => Ok(Some(pw)),
                        Err(keyring::Error::NoEntry) => store.file_get(&key),
                        Err(_) => store.file_get(&key),
                    },
                    Err(_) => store.file_get(&key),
                }
            })
            .await
            .map_err(|e| DomainError::Io(e.to_string()))?
        }
    }

    async fn set(&self, key: &str, value: &str) -> Result<(), DomainError> {
        #[cfg(target_os = "android")]
        {
            if let Some(ref app) = self.app_handle {
                if crate::android_bridge::is_bridge_available(app) {
                    crate::android_bridge::secret_set(app, key, value)
                        .await
                        .map_err(|err| {
                            DomainError::Io(format!(
                                "android Keystore secret_set failed for {key}: {err}"
                            ))
                        })?;
                    let key_del = key.to_string();
                    let cloned = self.clone_for_blocking();
                    let _ =
                        tokio::task::spawn_blocking(move || cloned.encrypted_delete(&key_del))
                            .await;
                    return Ok(());
                }
            }
            let key = key.to_string();
            let value = value.to_string();
            let cloned = self.clone_for_blocking();
            return tokio::task::spawn_blocking(move || cloned.encrypted_set(&key, &value))
                .await
                .map_err(|e| DomainError::Io(e.to_string()))?;
        }

        #[cfg(target_os = "ios")]
        {
            let key = key.to_string();
            let value = value.to_string();
            let cloned = self.clone_for_blocking();
            return tokio::task::spawn_blocking(move || match Entry::new(SERVICE_NAME, &key) {
                Ok(entry) => match entry.set_password(&value) {
                    Ok(()) => {
                        let _ = cloned.encrypted_delete(&key);
                        Ok(())
                    }
                    Err(_) => cloned.encrypted_set(&key, &value),
                },
                Err(_) => cloned.encrypted_set(&key, &value),
            })
            .await
            .map_err(|e| DomainError::Io(e.to_string()))?;
        }

        #[cfg(desktop)]
        {
            let key = key.to_string();
            let value = value.to_string();
            let store = self.clone_for_blocking();
            tokio::task::spawn_blocking(move || {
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
            })
            .await
            .map_err(|e| DomainError::Io(e.to_string()))?
        }
    }

    async fn delete(&self, key: &str) -> Result<(), DomainError> {
        #[cfg(target_os = "android")]
        {
            if let Some(ref app) = self.app_handle {
                if crate::android_bridge::is_bridge_available(app) {
                    crate::android_bridge::secret_delete(app, key)
                        .await
                        .map_err(|err| {
                            DomainError::Io(format!(
                                "android Keystore secret_delete failed for {key}: {err}"
                            ))
                        })?;
                }
            }
            let key = key.to_string();
            let cloned = self.clone_for_blocking();
            return tokio::task::spawn_blocking(move || cloned.encrypted_delete(&key))
                .await
                .map_err(|e| DomainError::Io(e.to_string()))?;
        }

        #[cfg(target_os = "ios")]
        {
            let key = key.to_string();
            let cloned = self.clone_for_blocking();
            return tokio::task::spawn_blocking(move || match Entry::new(SERVICE_NAME, &key) {
                Ok(entry) => match entry.delete_credential() {
                    Ok(()) | Err(keyring::Error::NoEntry) => cloned.encrypted_delete(&key),
                    Err(_) => cloned.encrypted_delete(&key),
                },
                Err(_) => cloned.encrypted_delete(&key),
            })
            .await
            .map_err(|e| DomainError::Io(e.to_string()))?;
        }

        #[cfg(desktop)]
        {
            let key = key.to_string();
            let store = self.clone_for_blocking();
            tokio::task::spawn_blocking(move || {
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
            })
            .await
            .map_err(|e| DomainError::Io(e.to_string()))?
        }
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

    #[test]
    fn encrypted_vault_encrypts_with_fresh_nonce_detects_tamper_and_migrates_plaintext() {
        let dir = temp_test_dir("encrypted-vault");
        let mize_dir = dir.join(".mize");
        fs::create_dir_all(&mize_dir).unwrap();
        fs::write(
            mize_dir.join("secrets.json"),
            r#"{"github_token":"ghp_migrated_xyz"}"#,
        )
        .unwrap();

        let store = KeychainSecretStore::new(&dir, false);
        assert_eq!(
            store.encrypted_get("github_token").unwrap().as_deref(),
            Some("ghp_migrated_xyz")
        );
        // Plaintext legacy file is unlinked after migration.
        assert!(!mize_dir.join("secrets.json").exists());
        assert!(mize_dir.join("secrets.enc").is_file());
        assert!(mize_dir.join(".vault.key").is_file());

        // Ciphertext must not leak plaintext bytes and must use fresh random nonces.
        store.encrypted_set("ai_api_key", "sk-secret-999").unwrap();
        let bytes1 = fs::read(mize_dir.join("secrets.enc")).unwrap();
        assert!(bytes1.starts_with(VAULT_MAGIC));
        assert!(!String::from_utf8_lossy(&bytes1).contains("sk-secret-999"));
        assert!(!String::from_utf8_lossy(&bytes1).contains("ghp_migrated_xyz"));

        store.encrypted_set("ai_api_key", "sk-secret-999").unwrap();
        let bytes2 = fs::read(mize_dir.join("secrets.enc")).unwrap();
        assert_ne!(&bytes1[4..16], &bytes2[4..16]);

        store.encrypted_delete("ai_api_key").unwrap();
        assert_eq!(store.encrypted_get("ai_api_key").unwrap(), None);
        assert_eq!(
            store.encrypted_get("github_token").unwrap().as_deref(),
            Some("ghp_migrated_xyz")
        );

        // Tampering ciphertext invalidates GCM auth tag.
        let mut tampered = fs::read(mize_dir.join("secrets.enc")).unwrap();
        let last = tampered.len() - 1;
        tampered[last] ^= 0xff;
        fs::write(mize_dir.join("secrets.enc"), tampered).unwrap();
        assert!(store.encrypted_get("github_token").is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}
