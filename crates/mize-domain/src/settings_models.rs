use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSettings {
    #[serde(default)]
    pub base_url: String,
    #[serde(default = "default_model")]
    pub model: String,
}

fn default_model() -> String {
    "gpt-4o-mini".to_string()
}

impl Default for AiSettings {
    fn default() -> Self {
        Self {
            base_url: String::new(),
            model: default_model(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncSettings {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub repo: String,
    #[serde(default = "default_branch")]
    pub branch: String,
    #[serde(default = "default_auto_sync_sec")]
    pub auto_sync_sec: u64,
    #[serde(default)]
    pub oauth_client_id: String,
    #[serde(default)]
    pub wifi_only_media: bool,
}

fn default_branch() -> String {
    "main".to_string()
}

fn default_auto_sync_sec() -> u64 {
    45
}

impl Default for SyncSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            repo: String::new(),
            branch: default_branch(),
            auto_sync_sec: default_auto_sync_sec(),
            oauth_client_id: String::new(),
            wifi_only_media: false,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSettings {
    #[serde(default)]
    pub biometric_lock: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSettingsPatch {
    pub biometric_lock: Option<bool>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationSettings {
    #[serde(default = "default_true")]
    pub sound_enabled: bool,
    #[serde(default = "default_true")]
    pub os_enabled: bool,
    #[serde(default)]
    pub minimize_to_tray: bool,
}

impl Default for NotificationSettings {
    fn default() -> Self {
        Self {
            sound_enabled: true,
            os_enabled: true,
            minimize_to_tray: false,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationSettingsPatch {
    pub sound_enabled: Option<bool>,
    pub os_enabled: Option<bool>,
    pub minimize_to_tray: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    #[serde(default = "default_version")]
    pub version: u8,
    #[serde(default)]
    pub ai: AiSettings,
    #[serde(default)]
    pub data_dir: String,
    #[serde(default)]
    pub sync: SyncSettings,
    #[serde(default)]
    pub notifications: NotificationSettings,
    #[serde(default)]
    pub mobile: MobileSettings,
}

fn default_version() -> u8 {
    2
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            version: 2,
            ai: AiSettings::default(),
            data_dir: String::new(),
            sync: SyncSettings::default(),
            notifications: NotificationSettings::default(),
            mobile: MobileSettings::default(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicAiSettings {
    pub base_url: String,
    pub model: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicSyncSettings {
    pub enabled: bool,
    pub repo: String,
    pub branch: String,
    pub auto_sync_sec: u64,
    pub oauth_client_id: String,
    #[serde(default)]
    pub wifi_only_media: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicSettings {
    pub version: u8,
    pub ai: PublicAiSettings,
    pub ai_key_configured: bool,
    pub data_dir: String,
    pub sync: PublicSyncSettings,
    pub github_token_configured: bool,
    #[serde(default)]
    pub notifications: NotificationSettings,
    #[serde(default)]
    pub mobile: MobileSettings,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSettingsPatch {
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    pub model: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncSettingsPatch {
    pub enabled: Option<bool>,
    pub repo: Option<String>,
    pub branch: Option<String>,
    pub auto_sync_sec: Option<u64>,
    pub oauth_client_id: Option<String>,
    pub github_token: Option<String>,
    pub wifi_only_media: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
    pub ai: Option<AiSettingsPatch>,
    pub data_dir: Option<String>,
    pub sync: Option<SyncSettingsPatch>,
    pub notifications: Option<NotificationSettingsPatch>,
    pub mobile: Option<MobileSettingsPatch>,
}
