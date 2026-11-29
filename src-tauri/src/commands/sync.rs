use tauri::State;

use mize_domain::{
    ConflictDiffView, DeviceFlowPollResult, DeviceFlowStart, GithubRepoSummary, GithubUserProfile,
    GithubVerifyResult, SyncConflictResolution, SyncState,
};

use super::{err_str, DesktopState};

#[tauri::command]
pub async fn sync_get_state(state: State<'_, DesktopState>) -> Result<SyncState, String> {
    Ok(state.app.get_sync_state().await)
}

#[tauri::command]
pub async fn sync_now(
    state: State<'_, DesktopState>,
    allow_secrets: Option<bool>,
) -> Result<SyncState, String> {
    state
        .app
        .sync_now(allow_secrets.unwrap_or(false))
        .await
        .map_err(err_str)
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
