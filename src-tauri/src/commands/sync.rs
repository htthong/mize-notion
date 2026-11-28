use tauri::State;

use mize_domain::{
    ConflictDiffView, GithubRepoSummary, GithubVerifyResult, SyncConflictResolution, SyncState,
};

use super::{err_str, DesktopState};

#[tauri::command]
pub async fn sync_get_state(state: State<'_, DesktopState>) -> Result<SyncState, String> {
    Ok(state.app.get_sync_state().await)
}

#[tauri::command]
pub async fn sync_now(state: State<'_, DesktopState>) -> Result<SyncState, String> {
    state.app.sync_now().await.map_err(err_str)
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
