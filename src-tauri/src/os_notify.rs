use std::sync::Arc;

use async_trait::async_trait;

use mize_app::MizeApp;
use mize_domain::{DomainError, NotificationChannel, ReminderItem};

const MAX_BODY_CHARS: usize = 200;

/// Normalizes multiline notification text into a single bounded display line.
pub fn sanitize_single_line(raw: &str, max_chars: usize) -> String {
    let normalized = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut chars = normalized.chars();
    let truncated: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{truncated}…")
    } else {
        truncated
    }
}

pub fn format_live_payload(item: &ReminderItem) -> (String, String) {
    let title = "Mize — Nhắc hẹn".to_string();
    let combined = match item.body.as_deref().map(str::trim).filter(|b| !b.is_empty()) {
        Some(body) => format!("{} — {}", item.title, body),
        None => item.title.clone(),
    };
    let clean_body = sanitize_single_line(&combined, MAX_BODY_CHARS);
    (
        title,
        if clean_body.is_empty() {
            "Bạn có nhắc hẹn mới".to_string()
        } else {
            clean_body
        },
    )
}

pub fn format_missed_payload(count: usize) -> Option<(String, String)> {
    if count == 0 {
        return None;
    }
    Some((
        "Mize — Nhắc hẹn quá giờ".to_string(),
        format!("Bạn có {count} nhắc hẹn chưa đọc"),
    ))
}

#[cfg(target_os = "windows")]
fn dispatch_os_notification(title: &str, body: &str) {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const PS_TOAST_SCRIPT: &str = r#"
$ErrorActionPreference = 'SilentlyContinue'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null
$t = [System.Security.SecurityElement]::Escape($env:MIZE_NOTIFY_TITLE)
$b = [System.Security.SecurityElement]::Escape($env:MIZE_NOTIFY_BODY)
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml("<toast><visual><binding template='ToastGeneric'><text>$t</text><text>$b</text></binding></visual></toast>")
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
$aumid = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($aumid).Show($toast)
"#;

    let _ = Command::new("powershell.exe")
        .creation_flags(CREATE_NO_WINDOW)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-Command",
            PS_TOAST_SCRIPT,
        ])
        .env("MIZE_NOTIFY_TITLE", title)
        .env("MIZE_NOTIFY_BODY", body)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(target_os = "macos")]
fn dispatch_os_notification(title: &str, body: &str) {
    use std::process::{Command, Stdio};

    let _ = Command::new("osascript")
        .args([
            "-e",
            "on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run",
            "--",
            title,
            body,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(all(desktop, unix, not(target_os = "macos")))]
fn dispatch_os_notification(title: &str, body: &str) {
    use std::process::{Command, Stdio};

    let _ = Command::new("notify-send")
        .args(["--app-name=Mize", "--", title, body])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

/// Phase 2 `NotificationChannel` sending OS toast notifications when `os_enabled` is true.
pub struct OsNotificationChannel {
    app: Arc<MizeApp>,
    #[cfg(mobile)]
    app_handle: tauri::AppHandle,
}

impl OsNotificationChannel {
    pub fn new(
        app: Arc<MizeApp>,
        #[cfg_attr(desktop, allow(unused_variables))] app_handle: tauri::AppHandle,
    ) -> Self {
        Self {
            app,
            #[cfg(mobile)]
            app_handle,
        }
    }

    async fn is_enabled(&self) -> bool {
        self.app
            .get_settings()
            .await
            .map(|s| s.notifications.os_enabled)
            .unwrap_or(true)
    }

    async fn deliver_payload(&self, title: String, body: String) {
        if !self.is_enabled().await {
            return;
        }
        #[cfg(desktop)]
        {
            // Detach the JoinHandle so OS toast/PowerShell/osascript spawning never stalls the reminder tick loop.
            drop(tauri::async_runtime::spawn_blocking(move || {
                dispatch_os_notification(&title, &body);
            }));
        }
        #[cfg(mobile)]
        {
            use tauri_plugin_notification::NotificationExt;
            let _ = self
                .app_handle
                .notification()
                .builder()
                .title(title)
                .body(body)
                .show();
        }
    }
}

#[async_trait]
impl NotificationChannel for OsNotificationChannel {
    async fn deliver_live(&self, item: &ReminderItem) -> Result<(), DomainError> {
        let (title, body) = format_live_payload(item);
        self.deliver_payload(title, body).await;
        Ok(())
    }

    async fn notify_missed_batch(&self, count: usize) -> Result<(), DomainError> {
        let Some((title, body)) = format_missed_payload(count) else {
            return Ok(());
        };
        self.deliver_payload(title, body).await;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use mize_domain::ReminderStatus;

    use super::*;

    fn sample_reminder(title: &str, body: Option<&str>) -> ReminderItem {
        ReminderItem {
            id: "r1".to_string(),
            source_key: None,
            title: title.to_string(),
            body: body.map(str::to_string),
            fire_at: "2026-12-01T09:00:00Z".to_string(),
            snoozed_from: None,
            status: ReminderStatus::Fired,
            popup_acked: false,
            target_kind: None,
            target_id: None,
            created_at: "2026-12-01T08:00:00Z".to_string(),
            updated_at: "2026-12-01T09:00:00Z".to_string(),
        }
    }

    #[test]
    fn os_notification_formatters_sanitize_control_chars_and_bounds() {
        let item = sample_reminder("Họp\nđầu <tuần>", Some("  Kiểm\ttra & chốt\r\n"));
        let (title, body) = format_live_payload(&item);
        assert_eq!(title, "Mize — Nhắc hẹn");
        assert_eq!(body, "Họp đầu <tuần> — Kiểm tra & chốt");

        let long_item = sample_reminder(&"a".repeat(250), None);
        let (_, long_body) = format_live_payload(&long_item);
        assert!(long_body.ends_with('…'));
        assert_eq!(long_body.chars().count(), MAX_BODY_CHARS + 1);

        assert_eq!(format_missed_payload(0), None);
        assert_eq!(
            format_missed_payload(3),
            Some((
                "Mize — Nhắc hẹn quá giờ".to_string(),
                "Bạn có 3 nhắc hẹn chưa đọc".to_string()
            ))
        );
    }
}
