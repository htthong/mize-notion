use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::{AppHandle, Manager, State};

use crate::android_bridge::{
    authenticate_biometric, check_biometric_available, consume_pending_intents,
    AndroidPendingIntent, BiometricStatus,
};

use super::DesktopState;

const MAX_SHARED_FILE_BYTES: u64 = 25 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SharedFileEntry {
    pub path: String,
    pub name: String,
    pub mime_type: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MobileIntentEvent {
    #[serde(rename_all = "camelCase")]
    ShareText {
        text: String,
        subject: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    ShareFiles { files: Vec<SharedFileEntry> },
    #[serde(rename_all = "camelCase")]
    Shortcut { action: String },
}

pub(crate) async fn ingest_android_intents(app: &AppHandle, state: &DesktopState) {
    let incoming = consume_pending_intents(app).await;
    if incoming.is_empty() {
        return;
    }
    let mut taps = state
        .pending_notification_taps
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut others = state
        .pending_mobile_intents
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    for item in incoming {
        match item {
            AndroidPendingIntent::NotificationTap { notification_id } => {
                taps.push_back(notification_id);
            }
            other => {
                others.push_back(other);
            }
        }
    }
}

pub(crate) fn resolve_shared_file_path(shared_root: &Path, candidate: &str) -> Result<PathBuf, String> {
    let raw = candidate.trim();
    if raw.is_empty() {
        return Err("Đường dẫn tệp chia sẻ trống".to_string());
    }
    let canon_root = fs::canonicalize(shared_root)
        .map_err(|_| "Thư mục chia sẻ chưa tồn tại".to_string())?;
    let candidate_path = Path::new(raw);
    let joined = if candidate_path.is_absolute() {
        candidate_path.to_path_buf()
    } else {
        canon_root.join(candidate_path)
    };
    let canon_target = fs::canonicalize(&joined)
        .map_err(|_| "Không tìm thấy tệp được chia sẻ".to_string())?;
    if !canon_target.starts_with(&canon_root) || !canon_target.is_file() {
        return Err("Từ chối truy cập tệp ngoài vùng chia sẻ".to_string());
    }
    Ok(canon_target)
}

fn to_mobile_intent_event(
    intent: AndroidPendingIntent,
    shared_root: Option<&Path>,
) -> Option<MobileIntentEvent> {
    match intent {
        AndroidPendingIntent::NotificationTap { .. } => None,
        AndroidPendingIntent::ShareText { text, subject } => {
            if text.trim().is_empty() {
                None
            } else {
                Some(MobileIntentEvent::ShareText { text, subject })
            }
        }
        AndroidPendingIntent::ShareFiles { paths, mime_types } => {
            let mut entries = Vec::new();
            for (idx, p) in paths.into_iter().enumerate() {
                let mime = mime_types
                    .get(idx)
                    .cloned()
                    .unwrap_or_else(|| "application/octet-stream".to_string());
                let resolved = match shared_root {
                    Some(root) => match resolve_shared_file_path(root, &p) {
                        Ok(canon) => canon,
                        Err(_) => continue,
                    },
                    None => continue,
                };
                let size = fs::metadata(&resolved).map(|m| m.len()).unwrap_or(0);
                if size == 0 || size > MAX_SHARED_FILE_BYTES {
                    continue;
                }
                let name = resolved
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("shared-file")
                    .to_string();
                entries.push(SharedFileEntry {
                    path: resolved.to_string_lossy().into_owned(),
                    name,
                    mime_type: mime,
                    size,
                });
            }
            if entries.is_empty() {
                None
            } else {
                Some(MobileIntentEvent::ShareFiles { files: entries })
            }
        }
        AndroidPendingIntent::Shortcut { action } => {
            let clean = action.trim().to_string();
            if clean.is_empty() {
                None
            } else {
                Some(MobileIntentEvent::Shortcut { action: clean })
            }
        }
    }
}

#[tauri::command]
pub async fn mobile_consume_pending_intents(
    app: AppHandle,
    state: State<'_, DesktopState>,
) -> Result<Vec<MobileIntentEvent>, String> {
    ingest_android_intents(&app, &state).await;
    let drained: Vec<AndroidPendingIntent> = {
        let mut guard = state
            .pending_mobile_intents
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.drain(..).collect()
    };
    let shared_root = app.path().app_cache_dir().ok().map(|d| d.join("shared"));
    Ok(drained
        .into_iter()
        .filter_map(|item| to_mobile_intent_event(item, shared_root.as_deref()))
        .collect())
}

fn read_bounded_shared_file(shared_root: &Path, path: &str) -> Result<Vec<u8>, String> {
    let target = resolve_shared_file_path(shared_root, path)?;
    let file = fs::File::open(&target).map_err(|e| format!("Không đọc được tệp chia sẻ: {e}"))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("Lỗi đọc thông tin tệp: {e}"))?;
    if !meta.is_file() {
        return Err("Đường dẫn chia sẻ không phải tệp hợp lệ".to_string());
    }
    if meta.len() > MAX_SHARED_FILE_BYTES {
        return Err("Tệp chia sẻ vượt quá giới hạn 25 MB".to_string());
    }
    let mut bytes = Vec::with_capacity(meta.len().min(MAX_SHARED_FILE_BYTES) as usize);
    file.take(MAX_SHARED_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Không đọc được tệp chia sẻ: {e}"))?;
    if bytes.len() as u64 > MAX_SHARED_FILE_BYTES {
        return Err("Tệp chia sẻ vượt quá giới hạn 25 MB".to_string());
    }
    Ok(bytes)
}

#[tauri::command]
pub async fn mobile_read_shared_file(
    app: AppHandle,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Không đọc được thư mục cache: {e}"))?;
    let shared_root = cache_dir.join("shared");
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        read_bounded_shared_file(&shared_root, &path)
    })
    .await
    .map_err(|e| format!("Lỗi tác vụ đọc tệp chia sẻ: {e}"))??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn mobile_biometric_status(app: AppHandle) -> BiometricStatus {
    check_biometric_available(&app).await
}

#[tauri::command]
pub async fn mobile_biometric_authenticate(
    app: AppHandle,
    reason: String,
) -> Result<bool, String> {
    let subtitle = if reason.trim().is_empty() {
        "Xác thực để mở khóa Mize-Notion"
    } else {
        reason.trim()
    };
    authenticate_biometric(&app, "Mize-Notion", subtitle).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_shared_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "mize-shared-test-{label}-{}-{}",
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

    #[test]
    fn resolve_shared_file_path_allows_nested_shared_file_and_blocks_traversal() {
        let base = temp_shared_dir("scope");
        let shared = base.join("shared");
        let outside = base.join("secret.txt");
        fs::create_dir_all(&shared).unwrap();
        fs::write(shared.join("photo.jpg"), b"JPEGDATA").unwrap();
        fs::write(&outside, b"TOP_SECRET").unwrap();

        let ok = resolve_shared_file_path(&shared, "photo.jpg").expect("inside shared dir");
        assert!(ok.ends_with("photo.jpg"));

        let err = resolve_shared_file_path(&shared, "../secret.txt")
            .expect_err("path traversal outside shared/ must fail");
        assert!(err.contains("ngoài vùng") || err.contains("Không tìm thấy"));

        let data = read_bounded_shared_file(&shared, "photo.jpg").expect("valid bounded read");
        assert_eq!(data, b"JPEGDATA");

        let huge_path = shared.join("huge.bin");
        let huge = fs::File::create(&huge_path).unwrap();
        huge.set_len(MAX_SHARED_FILE_BYTES + 1).unwrap();
        drop(huge);
        let size_err = read_bounded_shared_file(&shared, "huge.bin")
            .expect_err("files exceeding 25 MB limit must be rejected");
        assert!(size_err.contains("25 MB"));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn to_mobile_intent_event_maps_share_files_and_filters_empty() {
        let base = temp_shared_dir("intent");
        let shared = base.join("shared");
        fs::create_dir_all(&shared).unwrap();
        let img = shared.join("cam.png");
        fs::write(&img, b"PNG123").unwrap();

        let mapped = to_mobile_intent_event(
            AndroidPendingIntent::ShareFiles {
                paths: vec![img.to_string_lossy().into_owned(), "/etc/passwd".into()],
                mime_types: vec!["image/png".into()],
            },
            Some(&shared),
        );
        match mapped {
            Some(MobileIntentEvent::ShareFiles { files }) => {
                assert_eq!(files.len(), 1);
                assert_eq!(files[0].name, "cam.png");
                assert_eq!(files[0].mime_type, "image/png");
                assert_eq!(files[0].size, 6);
            }
            other => panic!("unexpected mapped result: {other:?}"),
        }

        assert_eq!(
            to_mobile_intent_event(
                AndroidPendingIntent::ShareText {
                    text: "   ".into(),
                    subject: None,
                },
                Some(&shared),
            ),
            None
        );

        let _ = fs::remove_dir_all(&base);
    }
}
