#[cfg(mobile)]
use std::collections::HashMap;
#[cfg(mobile)]
use std::sync::atomic::Ordering;
use std::sync::Arc;

use async_trait::async_trait;
#[cfg(any(mobile, test))]
use time::{OffsetDateTime, UtcOffset};

use mize_app::MizeApp;
use mize_domain::{DomainError, NotificationChannel, ReminderItem};

const MAX_BODY_CHARS: usize = 200;
#[cfg(mobile)]
const MAX_MOBILE_SCHEDULED: usize = mize_app::MAX_OS_SCHEDULED_REMINDERS;
#[cfg(target_os = "android")]
pub const ANDROID_REMINDER_CHANNEL_ID: &str = "mize_reminders";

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

/// Maps an arbitrary reminder string ID to a deterministic positive 32-bit Android/iOS notification ID.
pub fn reminder_notification_id(reminder_id: &str) -> i32 {
    let mut hash: u32 = 0x811c_9dc5;
    for byte in reminder_id.as_bytes() {
        hash ^= u32::from(*byte);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    let positive = (hash & 0x7fff_ffff) as i32;
    if positive == 0 {
        1
    } else {
        positive
    }
}

/// Parses an RFC3339 timestamp into UTC with `nanosecond == 0` (ceiling up to the next whole second),
/// working around `tauri-plugin-notification` 2.8.x parsing `.nnnnnnnnnZ` with millisecond `SimpleDateFormat`.
#[cfg(any(all(mobile, not(target_os = "android")), test))]
pub fn parse_schedule_utc_whole_second(
    iso: &str,
    now_unix_secs: i64,
) -> Option<OffsetDateTime> {
    let parsed = OffsetDateTime::parse(
        iso.trim(),
        &time::format_description::well_known::Rfc3339,
    )
    .ok()?;
    let utc = parsed.to_offset(UtcOffset::UTC);
    let nanos = utc.nanosecond();
    let floored = utc.replace_nanosecond(0).ok()?;
    let ceiled = if nanos > 0 {
        floored.checked_add(time::Duration::seconds(1))?
    } else {
        floored
    };
    if ceiled.unix_timestamp() <= now_unix_secs {
        return None;
    }
    Some(ceiled)
}

/// Parses an RFC3339 timestamp into UTC epoch milliseconds without subsecond rounding for Android AlarmManager.
#[cfg(any(target_os = "android", test))]
pub fn parse_schedule_utc_millis(iso: &str, now_unix_millis: i64) -> Option<i64> {
    let parsed = OffsetDateTime::parse(
        iso.trim(),
        &time::format_description::well_known::Rfc3339,
    )
    .ok()?;
    let utc = parsed.to_offset(UtcOffset::UTC);
    let ms = i64::try_from(utc.unix_timestamp_nanos() / 1_000_000).ok()?;
    if ms <= now_unix_millis {
        return None;
    }
    Some(ms)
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

#[cfg(mobile)]
pub fn init_mobile_notifications(app_handle: &tauri::AppHandle) {
    use tauri::{Emitter, Manager};
    use tauri_plugin_notification::NotificationExt;

    #[cfg(target_os = "android")]
    {
        use tauri_plugin_notification::{Channel, Importance, Visibility};
        let channel = Channel::builder(ANDROID_REMINDER_CHANNEL_ID, "Nhắc hẹn Mize")
            .description("Nhắc hẹn công việc và ghi chú từ Mize")
            .importance(Importance::High)
            .visibility(Visibility::Private)
            .build();
        let _ = app_handle.notification().create_channel(channel);
    }

    let handle_c = app_handle.clone();
    let _ = app_handle.notification().on_action(move |performed| {
        if performed.action_id() == "tap" {
            if let Some(st) = handle_c.try_state::<crate::commands::DesktopState>() {
                st.pending_open_ai_notifications
                    .store(true, Ordering::SeqCst);
            }
            let _ = handle_c.emit("tray:open-ai-notifications", ());
        }
    });
}

#[cfg(any(mobile, test))]
pub(crate) fn content_digest(title: &str, body: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in title.as_bytes().iter().chain([0u8].iter()).chain(body.as_bytes().iter()) {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

#[cfg(mobile)]
type ScheduledReminderEntry = (i32, i64, u64);
#[cfg(mobile)]
type ScheduledStateMap = std::sync::Mutex<HashMap<String, ScheduledReminderEntry>>;

/// Phase 2 `NotificationChannel` sending OS toast notifications and syncing scheduled alarms on mobile.
pub struct OsNotificationChannel {
    app: Arc<MizeApp>,
    #[cfg(mobile)]
    app_handle: tauri::AppHandle,
    #[cfg(mobile)]
    sync_lock: tokio::sync::Mutex<()>,
    #[cfg(mobile)]
    scheduled_state: Arc<ScheduledStateMap>,
    #[cfg(target_os = "android")]
    android_synced_once: std::sync::atomic::AtomicBool,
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
            #[cfg(mobile)]
            sync_lock: tokio::sync::Mutex::new(()),
            #[cfg(mobile)]
            scheduled_state: Arc::new(std::sync::Mutex::new(HashMap::new())),
            #[cfg(target_os = "android")]
            android_synced_once: std::sync::atomic::AtomicBool::new(false),
        }
    }

    async fn is_enabled(&self) -> bool {
        self.app
            .get_settings()
            .await
            .map(|s| s.notifications.os_enabled)
            .unwrap_or(true)
    }

    async fn deliver_payload(&self, reminder_id: Option<&str>, title: String, body: String) {
        if !self.is_enabled().await {
            return;
        }
        #[cfg(desktop)]
        {
            let _ = reminder_id;
            // Detach the JoinHandle so OS toast/PowerShell/osascript spawning never stalls the reminder tick loop.
            drop(tauri::async_runtime::spawn_blocking(move || {
                dispatch_os_notification(&title, &body);
            }));
        }
        #[cfg(mobile)]
        {
            use tauri_plugin_notification::NotificationExt;

            if let Some(rid) = reminder_id {
                let scheduled_entry = self
                    .scheduled_state
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .get(rid)
                    .copied();
                #[cfg(target_os = "android")]
                let already_scheduled = if let Some((nid, _, _)) = scheduled_entry {
                    !crate::android_bridge::claim_pending_alarm(&self.app_handle, nid).await
                } else {
                    false
                };
                #[cfg(not(target_os = "android"))]
                let already_scheduled = scheduled_entry.is_some_and(|(_, prev_ts, _)| {
                    OffsetDateTime::now_utc().unix_timestamp() >= prev_ts
                });
                if already_scheduled {
                    // Android MizeReminderReceiver / iOS UNUserNotificationCenter already fired this reminder ID.
                    return;
                }
            }

            let app_c = self.app_handle.clone();
            let nid = reminder_id.map(reminder_notification_id);
            let _ = tauri::async_runtime::spawn_blocking(move || {
                let mut builder = app_c.notification().builder();
                if let Some(id) = nid {
                    builder = builder.id(id);
                }
                #[cfg(target_os = "android")]
                {
                    builder = builder
                        .channel_id(ANDROID_REMINDER_CHANNEL_ID)
                        .icon("ic_stat_mize");
                }
                if let Err(err) = builder.title(title).body(body).auto_cancel().show() {
                    eprintln!("mobile notification show failed: {err}");
                }
            })
            .await;
        }
    }
}

#[async_trait]
impl NotificationChannel for OsNotificationChannel {
    async fn deliver_live(&self, item: &ReminderItem) -> Result<(), DomainError> {
        let (title, body) = format_live_payload(item);
        self.deliver_payload(Some(&item.id), title, body).await;
        Ok(())
    }

    async fn notify_missed_batch(&self, count: usize) -> Result<(), DomainError> {
        #[cfg(target_os = "android")]
        if self.android_synced_once.load(Ordering::SeqCst) {
            // MizeReminderReceiver already delivered individual OS notifications for synced alarms;
            // the in-app missed popup handles catch-up on resume without a duplicate summary toast.
            return Ok(());
        }
        let Some((title, body)) = format_missed_payload(count) else {
            return Ok(());
        };
        self.deliver_payload(None, title, body).await;
        Ok(())
    }

    #[cfg(mobile)]
    async fn sync_scheduled(&self, upcoming: &[ReminderItem]) -> Result<(), DomainError> {
        let _op_guard = self.sync_lock.lock().await;
        let enabled = self.is_enabled().await;

        #[cfg(target_os = "android")]
        {
            let now_ms = (OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64;
            let mut desired: HashMap<String, (i32, i64, String, String)> = HashMap::new();
            if enabled {
                for item in upcoming.iter().take(MAX_MOBILE_SCHEDULED) {
                    let Some(fire_at_ms) = parse_schedule_utc_millis(&item.fire_at, now_ms) else {
                        continue;
                    };
                    let (title, body) = format_live_payload(item);
                    let nid = reminder_notification_id(&item.id);
                    desired.insert(item.id.clone(), (nid, fire_at_ms, title, body));
                }
            }

            let prev_map = self
                .scheduled_state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();

            let full_state: HashMap<String, ScheduledReminderEntry> = desired
                .iter()
                .map(|(rid, (nid, fire_at_ms, title, body))| {
                    (rid.clone(), (*nid, *fire_at_ms, content_digest(title, body)))
                })
                .collect();
            let was_synced = self.android_synced_once.load(Ordering::SeqCst);
            if was_synced && full_state == prev_map {
                return Ok(());
            }
            let all_alarms: Vec<crate::android_bridge::ReminderAlarmArg> = desired
                .into_values()
                .map(|(nid, fire_at_ms, title, body)| crate::android_bridge::ReminderAlarmArg {
                    id: nid,
                    fire_at_millis: fire_at_ms,
                    title,
                    body,
                })
                .collect();
            match crate::android_bridge::sync_scheduled_alarms(
                &self.app_handle,
                &all_alarms,
                !was_synced,
            )
            .await
            {
                Ok(()) => {
                    self.android_synced_once.store(true, Ordering::SeqCst);
                    *self
                        .scheduled_state
                        .lock()
                        .unwrap_or_else(|e| e.into_inner()) = full_state;
                }
                Err(err) => {
                    eprintln!("android reminder alarm sync failed: {err}");
                }
            }
            return Ok(());
        }

        #[cfg(not(target_os = "android"))]
        {
            use tauri_plugin_notification::{NotificationExt, Schedule};

            let now_secs = OffsetDateTime::now_utc().unix_timestamp();
            let mut desired: HashMap<String, (i32, OffsetDateTime, String, String)> =
                HashMap::new();
            if enabled {
                for item in upcoming.iter().take(MAX_MOBILE_SCHEDULED) {
                    let Some(dt) = parse_schedule_utc_whole_second(&item.fire_at, now_secs) else {
                        continue;
                    };
                    let (title, body) = format_live_payload(item);
                    let nid = reminder_notification_id(&item.id);
                    desired.insert(item.id.clone(), (nid, dt, title, body));
                }
            }

            let prev_map = self
                .scheduled_state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();

            let mut to_cancel: Vec<i32> = Vec::new();
            for (prev_rid, (prev_nid, prev_ts, prev_digest)) in &prev_map {
                let needs_cancel = match desired.get(prev_rid) {
                    None => true,
                    Some((_, dt, title, body)) => {
                        dt.unix_timestamp() != *prev_ts || content_digest(title, body) != *prev_digest
                    }
                };
                // Cancel only future alarms; never wipe visible shade notifications that have already fired.
                if needs_cancel && *prev_ts > now_secs {
                    to_cancel.push(*prev_nid);
                }
            }

            let mut next_state: HashMap<String, ScheduledReminderEntry> = HashMap::new();
            let mut to_schedule: Vec<(String, i32, OffsetDateTime, String, String, u64)> =
                Vec::new();
            for (rid, (nid, dt, title, body)) in desired {
                let ts = dt.unix_timestamp();
                let digest = content_digest(&title, &body);
                if prev_map
                    .get(&rid)
                    .is_some_and(|(p_id, p_ts, p_digest)| {
                        *p_id == nid && *p_ts == ts && *p_digest == digest
                    })
                {
                    next_state.insert(rid, (nid, ts, digest));
                } else {
                    to_schedule.push((rid, nid, dt, title, body, digest));
                }
            }

            let app_c = self.app_handle.clone();
            let scheduled_ok = tauri::async_runtime::spawn_blocking(move || {
                if !to_cancel.is_empty() {
                    let _ = app_c.notification().cancel(to_cancel);
                }
                let mut ok_list = Vec::with_capacity(to_schedule.len());
                for (rid, nid, dt, title, body, digest) in to_schedule {
                    let builder = app_c
                        .notification()
                        .builder()
                        .id(nid)
                        .title(title)
                        .body(body)
                        .auto_cancel()
                        .schedule(Schedule::At {
                            date: dt,
                            repeating: false,
                            allow_while_idle: true,
                        });
                    if builder.show().is_ok() {
                        ok_list.push((rid, nid, dt.unix_timestamp(), digest));
                    }
                }
                ok_list
            })
            .await
            .map_err(|e| DomainError::Io(format!("mobile notification sync join failed: {e}")))?;

            for (rid, nid, ts, digest) in scheduled_ok {
                next_state.insert(rid, (nid, ts, digest));
            }
            *self
                .scheduled_state
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = next_state;

            Ok(())
        }
    }

    #[cfg(mobile)]
    async fn clear_delivered(&self, reminder_ids: &[String]) -> Result<(), DomainError> {
        #[cfg(not(target_os = "android"))]
        use tauri_plugin_notification::NotificationExt;

        if reminder_ids.is_empty() {
            return Ok(());
        }
        // Keep `scheduled_state` intact here so the caller's follow-up `sync_scheduled()` sees `prev_map` diff and cancels AlarmManager / iOS requests.
        let ids: Vec<i32> = reminder_ids
            .iter()
            .map(|rid| reminder_notification_id(rid))
            .collect();

        #[cfg(target_os = "android")]
        if let Err(err) =
            crate::android_bridge::clear_active_notifications(&self.app_handle, &ids).await
        {
            eprintln!("android clear active notifications failed: {err}");
        }
        #[cfg(not(target_os = "android"))]
        {
            let app_c = self.app_handle.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                let _ = app_c.notification().remove_active(ids);
            })
            .await;
        }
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

    #[test]
    fn reminder_notification_id_is_deterministic_positive_i32() {
        let id1 = reminder_notification_id("rem_abc123");
        let id2 = reminder_notification_id("rem_abc123");
        let id3 = reminder_notification_id("rem_def456");
        assert!(id1 > 0);
        assert_eq!(id1, id2);
        assert_ne!(id1, id3);
        assert!(reminder_notification_id("") > 0);
    }

    #[test]
    fn parse_schedule_utc_whole_second_ceils_nanos_and_skips_past() {
        let now = 1_764_579_600_i64; // 2025-12-01T09:00:00Z

        // Subseconds ceil up so nanosecond == 0 and avoids SimpleDateFormat +4.77 day overflow.
        let ceiled = parse_schedule_utc_whole_second("2025-12-01T09:00:05.412Z", now)
            .expect("future timestamp with subseconds");
        assert_eq!(ceiled.nanosecond(), 0);
        assert_eq!(ceiled.offset(), UtcOffset::UTC);
        assert_eq!(ceiled.unix_timestamp(), now + 6);

        // Local +07:00 offset converts cleanly to UTC.
        let tz = parse_schedule_utc_whole_second("2025-12-01T16:05:00+07:00", now)
            .expect("timezone offset timestamp");
        assert_eq!(tz.nanosecond(), 0);
        assert_eq!(tz.unix_timestamp(), now + 300);

        // Past or exact now is skipped.
        assert_eq!(
            parse_schedule_utc_whole_second("2025-12-01T09:00:00.000Z", now),
            None
        );
        assert_eq!(
            parse_schedule_utc_whole_second("2025-12-01T08:59:59Z", now),
            None
        );
        assert_eq!(parse_schedule_utc_whole_second("invalid", now), None);
    }

    #[test]
    fn parse_schedule_utc_millis_preserves_subseconds_and_skips_past() {
        let now_ms = 1_764_579_600_000_i64; // 2025-12-01T09:00:00.000Z

        assert_eq!(
            parse_schedule_utc_millis("2025-12-01T09:00:05.412Z", now_ms),
            Some(now_ms + 5_412)
        );
        assert_eq!(
            parse_schedule_utc_millis("2025-12-01T16:05:00.250+07:00", now_ms),
            Some(now_ms + 300_250)
        );
        assert_eq!(
            parse_schedule_utc_millis("2025-12-01T09:00:00.000Z", now_ms),
            None
        );
        assert_eq!(
            parse_schedule_utc_millis("2025-12-01T08:59:59.999Z", now_ms),
            None
        );
        assert_eq!(parse_schedule_utc_millis("invalid", now_ms), None);
    }

    #[test]
    fn content_digest_detects_title_or_body_edits() {
        let base = content_digest("Họp nhóm", "10:00");
        assert_ne!(base, content_digest("Họp nhóm SÁNG", "10:00"));
        assert_ne!(base, content_digest("Họp nhóm", "10:30"));
        assert_eq!(base, content_digest("Họp nhóm", "10:00"));
    }
}
