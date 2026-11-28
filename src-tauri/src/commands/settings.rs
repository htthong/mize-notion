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
