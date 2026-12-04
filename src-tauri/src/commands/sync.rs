use std::time::Duration;

use tauri::{AppHandle, State};

use mize_domain::{
    ConflictDiffView, DeviceFlowPollResult, DeviceFlowStart, GithubRepoSummary, GithubUserProfile,
    GithubVerifyResult, SyncConflictResolution, SyncState,
};

use super::{err_str, DesktopState};

async fn should_skip_media(app: &AppHandle, state: &DesktopState) -> bool {
    let wifi_only = state
        .app
        .get_settings()
        .await
        .map(|s| s.sync.wifi_only_media)
        .unwrap_or(false);
    if !wifi_only {
        return false;
    }
    crate::android_bridge::is_network_metered(app).await
}

#[tauri::command]
pub async fn sync_get_state(state: State<'_, DesktopState>) -> Result<SyncState, String> {
    Ok(state.app.get_sync_state().await)
}

#[tauri::command]
pub async fn sync_now(
    app: AppHandle,
    state: State<'_, DesktopState>,
    allow_secrets: Option<bool>,
    force_media: Option<bool>,
) -> Result<SyncState, String> {
    let skip_media = if force_media.unwrap_or(false) {
        false
    } else {
        should_skip_media(&app, &state).await
    };
    state
        .app
        .sync_now_with_options(allow_secrets.unwrap_or(false), skip_media)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn sync_on_resume(
    app: AppHandle,
    state: State<'_, DesktopState>,
    min_interval_sec: Option<u64>,
) -> Result<SyncState, String> {
    let skip_media = should_skip_media(&app, &state).await;
    let secs = min_interval_sec.unwrap_or(30).clamp(5, 3600);
    Ok(state
        .app
        .sync_on_resume(Duration::from_secs(secs), skip_media)
        .await)
}

#[tauri::command]
pub async fn sync_on_background(
    app: AppHandle,
    state: State<'_, DesktopState>,
    timeout_ms: Option<u64>,
) -> Result<SyncState, String> {
    let skip_media = should_skip_media(&app, &state).await;
    let ms = timeout_ms.unwrap_or(4000).clamp(500, 15_000);
    Ok(state
        .app
        .sync_before_background(Duration::from_millis(ms), skip_media)
        .await)
}

#[tauri::command]
pub async fn sync_resolve_conflict(
    state: State<'_, DesktopState>,
    path: String,
    resolution: SyncConflictResolution,
) -> Result<SyncState, String> {
    state
        .app
        .resolve_sync_conflict(&path, resolution)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn sync_get_conflict_diff(
    state: State<'_, DesktopState>,
    path: String,
) -> Result<ConflictDiffView, String> {
    state
        .app
        .get_conflict_diff(&path)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn sync_github_list_repos(
    state: State<'_, DesktopState>,
    token: Option<String>,
) -> Result<Vec<GithubRepoSummary>, String> {
    state
        .app
        .list_github_repos(token.as_deref())
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn sync_github_verify(
    state: State<'_, DesktopState>,
    repo: String,
    branch: String,
    token: Option<String>,
) -> Result<GithubVerifyResult, String> {
    state
        .app
        .verify_github_repo(&repo, &branch, token.as_deref())
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn sync_github_get_user(
    state: State<'_, DesktopState>,
) -> Result<Option<GithubUserProfile>, String> {
    state.app.github_get_user().await.map_err(err_str)
}

#[tauri::command]
pub async fn sync_github_login_token(
    state: State<'_, DesktopState>,
    token: String,
) -> Result<GithubUserProfile, String> {
    state
        .app
        .github_login_with_token(&token)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn sync_github_logout(state: State<'_, DesktopState>) -> Result<(), String> {
    state.app.github_logout().await.map_err(err_str)
}

#[tauri::command]
pub async fn sync_github_create_repo(
    state: State<'_, DesktopState>,
    name: String,
    private: bool,
) -> Result<GithubRepoSummary, String> {
    state
        .app
        .github_create_repo(&name, private)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn sync_github_device_start(
    state: State<'_, DesktopState>,
    client_id: Option<String>,
) -> Result<DeviceFlowStart, String> {
    state
        .app
        .github_device_flow_start(client_id.as_deref())
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn sync_github_device_poll(
    state: State<'_, DesktopState>,
    client_id: Option<String>,
    device_code: String,
    interval: u64,
) -> Result<DeviceFlowPollResult, String> {
    state
        .app
        .github_device_flow_poll(client_id.as_deref(), &device_code, interval)
        .await
        .map_err(err_str)
}
