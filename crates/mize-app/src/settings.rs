use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;

use mize_domain::{
    AiSettings, AppSettings, DomainError, MobileSettings, NotificationSettings, PublicAiSettings,
    PublicSettings, PublicSyncSettings, SecretStore, SettingsPatch, SyncSettings,
};
use mize_storage::atomic_write_bytes;

use crate::secrets::{SECRET_AI_API_KEY, SECRET_GITHUB_TOKEN};

const SETTINGS_FILE: &str = "settings.json";

#[derive(Clone)]
pub struct SettingsManager {
    config_dir: PathBuf,
}

impl SettingsManager {
    pub fn new(config_dir: impl Into<PathBuf>) -> Self {
        Self {
            config_dir: config_dir.into(),
        }
    }

    pub fn config_dir(&self) -> &Path {
        &self.config_dir
    }

    pub fn settings_path(&self) -> PathBuf {
        self.config_dir.join(SETTINGS_FILE)
    }

    pub fn resolve_root(&self, settings: &AppSettings) -> PathBuf {
        let trimmed = settings.data_dir.trim();
        if trimmed.is_empty() {
            return self.config_dir.clone();
        }
        let p = Path::new(trimmed);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            self.config_dir.join(p)
        }
    }

    /// Loads settings.json leniently. If a legacy v1 file contains a plain-text
    /// `ai.apiKey`, migrates it into `secrets` and rewrites settings.json as v2.
    pub async fn load_and_migrate(&self, secrets: &dyn SecretStore) -> AppSettings {
        let path = self.settings_path();
        let Ok(raw) = fs::read_to_string(&path) else {
            return AppSettings::default();
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            return AppSettings::default();
        };

        let legacy_key = val
            .get("ai")
            .and_then(|ai| ai.get("apiKey"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        let parsed = normalize_raw(&val);

        if let Some(key) = legacy_key {
            if secrets.set(SECRET_AI_API_KEY, &key).await.is_ok() {
                let _ = self.write_settings_file(&parsed);
            }
        }
        parsed
    }

    pub fn write_settings_file(&self, settings: &AppSettings) -> Result<(), DomainError> {
        let json =
            serde_json::to_vec_pretty(settings).map_err(|e| DomainError::Io(e.to_string()))?;
        atomic_write_bytes(&self.settings_path(), &json)
    }

    pub async fn apply_patch(
        &self,
        current: &AppSettings,
        patch: SettingsPatch,
        secrets: &dyn SecretStore,
    ) -> Result<AppSettings, DomainError> {
        let mut next = current.clone();
        next.version = 2;

        if let Some(ai) = patch.ai {
            if let Some(base_url) = ai.base_url {
                next.ai.base_url = base_url.trim().to_string();
            }
            if let Some(model) = ai.model {
                let m = model.trim();
                next.ai.model = if m.is_empty() {
                    "gpt-4o-mini".to_string()
                } else {
                    m.to_string()
                };
            }
            if let Some(key) = ai.api_key {
                let trimmed = key.trim();
                if trimmed.is_empty() {
                    secrets.delete(SECRET_AI_API_KEY).await?;
                } else {
                    secrets.set(SECRET_AI_API_KEY, trimmed).await?;
                }
            }
        }

        if let Some(data_dir) = patch.data_dir {
            next.data_dir = data_dir.trim().to_string();
        }

        if let Some(sync) = patch.sync {
            if let Some(enabled) = sync.enabled {
                next.sync.enabled = enabled;
            }
            if let Some(repo) = sync.repo {
                next.sync.repo = repo.trim().to_string();
            }
            if let Some(branch) = sync.branch {
                let b = branch.trim();
                if !b.is_empty() {
                    next.sync.branch = b.to_string();
                }
            }
            if let Some(sec) = sync.auto_sync_sec {
                next.sync.auto_sync_sec = sec.max(10);
            }
            if let Some(cid) = sync.oauth_client_id {
                next.sync.oauth_client_id = cid.trim().to_string();
            }
            if let Some(wifi_only) = sync.wifi_only_media {
                next.sync.wifi_only_media = wifi_only;
            }
            if let Some(token) = sync.github_token {
                let trimmed = token.trim();
                if trimmed.is_empty() {
                    secrets.delete(SECRET_GITHUB_TOKEN).await?;
                } else {
                    secrets.set(SECRET_GITHUB_TOKEN, trimmed).await?;
                }
            }
        }

        if let Some(notifications) = patch.notifications {
            if let Some(sound_enabled) = notifications.sound_enabled {
                next.notifications.sound_enabled = sound_enabled;
            }
            if let Some(os_enabled) = notifications.os_enabled {
                next.notifications.os_enabled = os_enabled;
            }
            if let Some(minimize_to_tray) = notifications.minimize_to_tray {
                next.notifications.minimize_to_tray = minimize_to_tray;
            }
        }

        if let Some(mobile) = patch.mobile {
            if let Some(biometric_lock) = mobile.biometric_lock {
                next.mobile.biometric_lock = biometric_lock;
            }
        }

        self.write_settings_file(&next)?;
        Ok(next)
    }

    pub async fn to_public(
        &self,
        settings: &AppSettings,
        secrets: &dyn SecretStore,
    ) -> Result<PublicSettings, DomainError> {
        let ai_key_configured = secrets
            .get(SECRET_AI_API_KEY)
            .await?
            .map(|s| !s.is_empty())
            .unwrap_or(false);
        let github_token_configured = secrets
            .get(SECRET_GITHUB_TOKEN)
            .await?
            .map(|s| !s.is_empty())
            .unwrap_or(false);

        Ok(PublicSettings {
            version: 2,
            ai: PublicAiSettings {
                base_url: settings.ai.base_url.clone(),
                model: settings.ai.model.clone(),
            },
            ai_key_configured,
            data_dir: settings.data_dir.clone(),
            sync: PublicSyncSettings {
                enabled: settings.sync.enabled,
                repo: settings.sync.repo.clone(),
                branch: settings.sync.branch.clone(),
                auto_sync_sec: settings.sync.auto_sync_sec,
                oauth_client_id: settings.sync.oauth_client_id.clone(),
                wifi_only_media: settings.sync.wifi_only_media,
            },
            github_token_configured,
            notifications: settings.notifications.clone(),
            mobile: settings.mobile.clone(),
        })
    }
}

fn clean_str(v: Option<&Value>) -> Option<String> {
    v.and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn normalize_raw(val: &Value) -> AppSettings {
    let Some(obj) = val.as_object() else {
        return AppSettings::default();
    };
    let ai_obj = obj.get("ai").and_then(|v| v.as_object());
    let ai = AiSettings {
        base_url: clean_str(ai_obj.and_then(|a| a.get("baseUrl"))).unwrap_or_default(),
        model: clean_str(ai_obj.and_then(|a| a.get("model")))
            .unwrap_or_else(|| "gpt-4o-mini".to_string()),
    };

    let sync_obj = obj.get("sync").and_then(|v| v.as_object());
    let sync = SyncSettings {
        enabled: sync_obj
            .and_then(|s| s.get("enabled"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        repo: clean_str(sync_obj.and_then(|s| s.get("repo"))).unwrap_or_default(),
        branch: clean_str(sync_obj.and_then(|s| s.get("branch")))
            .unwrap_or_else(|| "main".to_string()),
        auto_sync_sec: sync_obj
            .and_then(|s| s.get("autoSyncSec"))
            .and_then(|v| v.as_u64())
            .unwrap_or(45)
            .max(10),
        oauth_client_id: clean_str(sync_obj.and_then(|s| s.get("oauthClientId")))
            .unwrap_or_default(),
        wifi_only_media: sync_obj
            .and_then(|s| s.get("wifiOnlyMedia"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
    };

    let notif_obj = obj.get("notifications").and_then(|v| v.as_object());
    let notifications = NotificationSettings {
        sound_enabled: notif_obj
            .and_then(|n| n.get("soundEnabled"))
            .and_then(|v| v.as_bool())
            .unwrap_or(true),
        os_enabled: notif_obj
            .and_then(|n| n.get("osEnabled"))
            .and_then(|v| v.as_bool())
            .unwrap_or(true),
        minimize_to_tray: notif_obj
            .and_then(|n| n.get("minimizeToTray"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
    };

    let mobile_obj = obj.get("mobile").and_then(|v| v.as_object());
    let mobile = MobileSettings {
        biometric_lock: mobile_obj
            .and_then(|m| m.get("biometricLock"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
    };

    AppSettings {
        version: 2,
        ai,
        data_dir: clean_str(obj.get("dataDir")).unwrap_or_default(),
        sync,
        notifications,
        mobile,
    }
}
