use serde::{Deserialize, Serialize};
use tauri::{
    plugin::{Builder, TauriPlugin},
    AppHandle, Manager, Runtime,
};

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReminderAlarmArg {
    pub id: i32,
    pub fire_at_millis: i64,
    pub title: String,
    pub body: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BiometricStatus {
    #[serde(default)]
    pub available: bool,
    #[serde(default)]
    pub enrolled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum AndroidPendingIntent {
    #[serde(rename_all = "camelCase")]
    NotificationTap { notification_id: i32 },
    #[serde(rename_all = "camelCase")]
    ShareText {
        text: String,
        subject: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    ShareFiles {
        paths: Vec<String>,
        mime_types: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    Shortcut { action: String },
}

pub struct AndroidBridge<R: Runtime> {
    #[cfg(target_os = "android")]
    handle: Option<tauri::plugin::PluginHandle<R>>,
    #[cfg(not(target_os = "android"))]
    _marker: std::marker::PhantomData<fn() -> R>,
}

impl<R: Runtime> AndroidBridge<R> {
    #[cfg(target_os = "android")]
    fn clone_handle(&self) -> Option<tauri::plugin::PluginHandle<R>> {
        self.handle.clone()
    }

    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    pub fn is_available(&self) -> bool {
        #[cfg(target_os = "android")]
        {
            self.handle.is_some()
        }
        #[cfg(not(target_os = "android"))]
        {
            false
        }
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("mize-android")
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            {
                let handle = match api.register_android_plugin("com.mize.notion", "MizeAndroidPlugin") {
                    Ok(h) => Some(h),
                    Err(err) => {
                        eprintln!("MizeAndroidPlugin unavailable (falling back to Rust): {err}");
                        None
                    }
                };
                app.manage(AndroidBridge::<R> { handle });
            }
            #[cfg(not(target_os = "android"))]
            {
                let _ = api;
                app.manage(AndroidBridge::<R> {
                    _marker: std::marker::PhantomData,
                });
            }
            Ok(())
        })
        .build()
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub fn is_bridge_available<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.try_state::<AndroidBridge<R>>()
        .is_some_and(|bridge| bridge.is_available())
}

#[cfg(target_os = "android")]
mod imp {
    use serde::{Deserialize, Serialize};
    use tauri::{plugin::PluginHandle, AppHandle, Manager, Runtime};

    use super::{AndroidBridge, AndroidPendingIntent, BiometricStatus, ReminderAlarmArg};

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct JsonPayloadArg {
        payload_json: String,
    }

    #[derive(Serialize)]
    struct KeyArgs<'a> {
        key: &'a str,
    }

    #[derive(Serialize)]
    struct SetKeyArgs<'a> {
        key: &'a str,
        value: &'a str,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct ThemeArgs {
        is_dark: bool,
    }

    #[derive(Serialize)]
    struct BiometricPromptArgs<'a> {
        title: &'a str,
        subtitle: &'a str,
    }

    #[derive(Deserialize)]
    struct SecretValueRes {
        value: Option<String>,
    }

    #[derive(Deserialize)]
    struct MeteredRes {
        #[serde(default)]
        metered: bool,
    }

    #[derive(Deserialize)]
    struct IntentsRes {
        #[serde(default)]
        intents: Vec<AndroidPendingIntent>,
    }

    #[derive(Deserialize)]
    struct BiometricAuthRes {
        #[serde(default)]
        authenticated: bool,
    }

    fn handle_for<R: Runtime>(app: &AppHandle<R>) -> Option<PluginHandle<R>> {
        app.try_state::<AndroidBridge<R>>()
            .and_then(|bridge| bridge.clone_handle())
    }

    pub async fn secret_get<R: Runtime>(
        app: &AppHandle<R>,
        key: &str,
    ) -> Result<Option<String>, String> {
        let Some(handle) = handle_for(app) else {
            return Err("MizeAndroidPlugin unavailable".to_string());
        };
        let res = handle
            .run_mobile_plugin_async::<SecretValueRes>("secretGet", KeyArgs { key })
            .await
            .map_err(|e| e.to_string())?;
        Ok(res.value)
    }

    pub async fn secret_set<R: Runtime>(
        app: &AppHandle<R>,
        key: &str,
        value: &str,
    ) -> Result<(), String> {
        let Some(handle) = handle_for(app) else {
            return Err("MizeAndroidPlugin unavailable".to_string());
        };
        let _ = handle
            .run_mobile_plugin_async::<serde_json::Value>("secretSet", SetKeyArgs { key, value })
            .await
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub async fn secret_delete<R: Runtime>(app: &AppHandle<R>, key: &str) -> Result<(), String> {
        let Some(handle) = handle_for(app) else {
            return Err("MizeAndroidPlugin unavailable".to_string());
        };
        let _ = handle
            .run_mobile_plugin_async::<serde_json::Value>("secretDelete", KeyArgs { key })
            .await
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn set_system_bar_theme<R: Runtime>(app: &AppHandle<R>, is_dark: bool) {
        let Some(handle) = handle_for(app) else {
            return;
        };
        tauri::async_runtime::spawn(async move {
            let _ = handle
                .run_mobile_plugin_async::<serde_json::Value>(
                    "setSystemBarTheme",
                    ThemeArgs { is_dark },
                )
                .await;
        });
    }

    pub async fn is_network_metered<R: Runtime>(app: &AppHandle<R>) -> bool {
        let Some(handle) = handle_for(app) else {
            return false;
        };
        handle
            .run_mobile_plugin_async::<MeteredRes>("isNetworkMetered", ())
            .await
            .map(|r| r.metered)
            .unwrap_or(false)
    }

    pub async fn open_notification_settings<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
        let Some(handle) = handle_for(app) else {
            return Err("MizeAndroidPlugin unavailable".to_string());
        };
        let _ = handle
            .run_mobile_plugin_async::<serde_json::Value>("openNotificationSettings", ())
            .await
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub async fn consume_pending_intents<R: Runtime>(
        app: &AppHandle<R>,
    ) -> Vec<AndroidPendingIntent> {
        let Some(handle) = handle_for(app) else {
            return Vec::new();
        };
        handle
            .run_mobile_plugin_async::<IntentsRes>("consumePendingIntents", ())
            .await
            .map(|r| r.intents)
            .unwrap_or_default()
    }

    pub async fn check_biometric_available<R: Runtime>(app: &AppHandle<R>) -> BiometricStatus {
        let Some(handle) = handle_for(app) else {
            return BiometricStatus::default();
        };
        handle
            .run_mobile_plugin_async::<BiometricStatus>("checkBiometricAvailable", ())
            .await
            .unwrap_or_default()
    }

    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    pub async fn claim_pending_alarm<R: Runtime>(app: &AppHandle<R>, id: i32) -> bool {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct AlarmIdArg {
            id: i32,
        }
        #[derive(Deserialize)]
        struct ClaimAlarmRes {
            #[serde(default)]
            claimed: bool,
        }
        let Some(handle) = handle_for(app) else {
            return true;
        };
        handle
            .run_mobile_plugin_async::<ClaimAlarmRes>("claimPendingAlarm", AlarmIdArg { id })
            .await
            .map(|r| r.claimed)
            .unwrap_or(true)
    }

    pub async fn authenticate_biometric<R: Runtime>(
        app: &AppHandle<R>,
        title: &str,
        subtitle: &str,
    ) -> Result<bool, String> {
        let Some(handle) = handle_for(app) else {
            return Err("Sinh trắc học không khả dụng trên thiết bị này".to_string());
        };
        let res = handle
            .run_mobile_plugin_async::<BiometricAuthRes>(
                "authenticateBiometric",
                BiometricPromptArgs { title, subtitle },
            )
            .await
            .map_err(|e| e.to_string())?;
        Ok(res.authenticated)
    }

    pub async fn sync_scheduled_alarms<R: Runtime>(
        app: &AppHandle<R>,
        alarms: &[ReminderAlarmArg],
        force_reschedule: bool,
    ) -> Result<(), String> {
        let Some(handle) = handle_for(app) else {
            return Err("MizeAndroidPlugin unavailable".to_string());
        };
        let payload_json = serde_json::json!({
            "alarms": alarms,
            "forceReschedule": force_reschedule,
        })
        .to_string();
        let _ = handle
            .run_mobile_plugin_async::<serde_json::Value>(
                "syncScheduledAlarms",
                JsonPayloadArg { payload_json },
            )
            .await
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub async fn clear_active_notifications<R: Runtime>(
        app: &AppHandle<R>,
        ids: &[i32],
    ) -> Result<(), String> {
        let Some(handle) = handle_for(app) else {
            return Err("MizeAndroidPlugin unavailable".to_string());
        };
        let payload_json = serde_json::json!({ "ids": ids }).to_string();
        let _ = handle
            .run_mobile_plugin_async::<serde_json::Value>(
                "clearActiveNotifications",
                JsonPayloadArg { payload_json },
            )
            .await
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn refresh_today_widget<R: Runtime>(app: &AppHandle<R>) {
        let Some(handle) = handle_for(app) else {
            return;
        };
        tauri::async_runtime::spawn(async move {
            let _ = handle
                .run_mobile_plugin_async::<serde_json::Value>("refreshTodayWidget", ())
                .await;
        });
    }
}

#[cfg(not(target_os = "android"))]
#[allow(dead_code)]
mod imp {
    use tauri::{AppHandle, Runtime};

    use super::{AndroidPendingIntent, BiometricStatus, ReminderAlarmArg};

    #[allow(dead_code)]
    pub async fn secret_get<R: Runtime>(
        _app: &AppHandle<R>,
        _key: &str,
    ) -> Result<Option<String>, String> {
        Err("MizeAndroidPlugin only available on Android".to_string())
    }

    #[allow(dead_code)]
    pub async fn secret_set<R: Runtime>(
        _app: &AppHandle<R>,
        _key: &str,
        _value: &str,
    ) -> Result<(), String> {
        Err("MizeAndroidPlugin only available on Android".to_string())
    }

    #[allow(dead_code)]
    pub async fn secret_delete<R: Runtime>(_app: &AppHandle<R>, _key: &str) -> Result<(), String> {
        Err("MizeAndroidPlugin only available on Android".to_string())
    }

    pub fn set_system_bar_theme<R: Runtime>(_app: &AppHandle<R>, _is_dark: bool) {}

    pub async fn is_network_metered<R: Runtime>(_app: &AppHandle<R>) -> bool {
        false
    }

    pub async fn open_notification_settings<R: Runtime>(_app: &AppHandle<R>) -> Result<(), String> {
        Err("Chỉ hỗ trợ mở cài đặt thông báo hệ thống trên Android".to_string())
    }

    pub async fn consume_pending_intents<R: Runtime>(
        _app: &AppHandle<R>,
    ) -> Vec<AndroidPendingIntent> {
        Vec::new()
    }

    pub async fn check_biometric_available<R: Runtime>(_app: &AppHandle<R>) -> BiometricStatus {
        BiometricStatus::default()
    }

    pub async fn claim_pending_alarm<R: Runtime>(_app: &AppHandle<R>, _id: i32) -> bool {
        true
    }

    pub async fn authenticate_biometric<R: Runtime>(
        _app: &AppHandle<R>,
        _title: &str,
        _subtitle: &str,
    ) -> Result<bool, String> {
        Err("Chỉ hỗ trợ xác thực sinh trắc học trên Android".to_string())
    }

    pub async fn sync_scheduled_alarms<R: Runtime>(
        _app: &AppHandle<R>,
        _alarms: &[ReminderAlarmArg],
        _force_reschedule: bool,
    ) -> Result<(), String> {
        Ok(())
    }

    pub async fn clear_active_notifications<R: Runtime>(
        _app: &AppHandle<R>,
        _ids: &[i32],
    ) -> Result<(), String> {
        Ok(())
    }

    pub fn refresh_today_widget<R: Runtime>(_app: &AppHandle<R>) {}
}

#[cfg_attr(not(target_os = "android"), allow(unused_imports))]
pub use imp::{
    authenticate_biometric, check_biometric_available, claim_pending_alarm,
    clear_active_notifications, consume_pending_intents, is_network_metered,
    open_notification_settings, refresh_today_widget, secret_delete, secret_get, secret_set,
    set_system_bar_theme, sync_scheduled_alarms,
};
