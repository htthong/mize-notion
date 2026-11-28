use async_trait::async_trait;
use keyring::Entry;

use mize_domain::{DomainError, SecretStore};

const SERVICE_NAME: &str = "mize-notion";

pub struct KeychainSecretStore;

#[async_trait]
impl SecretStore for KeychainSecretStore {
    async fn get(&self, key: &str) -> Result<Option<String>, DomainError> {
        let key = key.to_string();
        tokio::task::spawn_blocking(move || {
            let entry = Entry::new(SERVICE_NAME, &key)
                .map_err(|e| DomainError::Io(format!("keychain init failed: {e}")))?;
            match entry.get_password() {
                Ok(pw) => Ok(Some(pw)),
                Err(keyring::Error::NoEntry) => Ok(None),
                Err(e) => Err(DomainError::Io(format!("keychain read failed: {e}"))),
            }
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn set(&self, key: &str, value: &str) -> Result<(), DomainError> {
        let key = key.to_string();
        let value = value.to_string();
        tokio::task::spawn_blocking(move || {
            let entry = Entry::new(SERVICE_NAME, &key)
                .map_err(|e| DomainError::Io(format!("keychain init failed: {e}")))?;
            entry
                .set_password(&value)
                .map_err(|e| DomainError::Io(format!("keychain write failed: {e}")))
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn delete(&self, key: &str) -> Result<(), DomainError> {
        let key = key.to_string();
        tokio::task::spawn_blocking(move || {
            let entry = Entry::new(SERVICE_NAME, &key)
                .map_err(|e| DomainError::Io(format!("keychain init failed: {e}")))?;
            match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(e) => Err(DomainError::Io(format!("keychain delete failed: {e}"))),
            }
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }
}
