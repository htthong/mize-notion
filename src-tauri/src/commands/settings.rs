use serde::Serialize;
use tauri::State;

use mize_domain::{BrowseResponse, PublicSettings, SettingsPatch};

use super::{err_str, DesktopState};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MkdirOut {
    pub path: String,
}

#[tauri::command]
pub async fn settings_get(state: State<'_, DesktopState>) -> Result<PublicSettings, String> {
    state.app.get_settings().await.map_err(err_str)
}

#[tauri::command]
pub async fn settings_update(
    state: State<'_, DesktopState>,
    patch: SettingsPatch,
) -> Result<PublicSettings, String> {
    let root_before = state.app.current_root().await;
    let out = state.app.save_settings(patch).await.map_err(err_str)?;
    let root_after = state.app.current_root().await;
    if root_after != root_before {
        state.restart_watcher(&root_after);
    }
    Ok(out)
}

#[tauri::command]
pub async fn fs_browse(
    state: State<'_, DesktopState>,
    path: String,
) -> Result<BrowseResponse, String> {
    state.app.browse_dir(&path).await.map_err(err_str)
}

#[tauri::command]
pub async fn fs_mkdir(
    state: State<'_, DesktopState>,
    path: String,
    name: String,
) -> Result<MkdirOut, String> {
    let created = state.app.make_dir(&path, &name).await.map_err(err_str)?;
    Ok(MkdirOut { path: created })
}

#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("https://github.com/")
        || trimmed.chars().any(|c| {
            c.is_whitespace() || c.is_control() || matches!(c, '"' | '\'' | '<' | '>' | '`' | '$')
        })
    {
        return Err("Chỉ cho phép mở URL hợp lệ thuộc https://github.com/".to_string());
    }

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer.exe")
            .arg(trimmed)
            .spawn()
            .map_err(err_str)?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(trimmed)
            .spawn()
            .map_err(err_str)?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(trimmed)
            .spawn()
            .map_err(err_str)?;
    }

    Ok(())
}
