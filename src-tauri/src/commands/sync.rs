#[cfg(any(desktop, test))]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(any(desktop, test))]
use std::sync::Mutex;
use std::time::Duration;

#[cfg(desktop)]
use tauri::Manager;
use tauri::{AppHandle, State};

use mize_domain::{
    ConflictDiffView, DeviceFlowPollResult, DeviceFlowStart, GithubRepoSummary, GithubUserProfile,
    GithubVerifyResult, PageDetail, PageVersionDiffView, PageVersionEntry, SyncConflictResolution,
    SyncState,
};

#[cfg(any(desktop, test))]
use super::ClosePhase;
use super::{err_str, DesktopState};

#[tauri::command]
pub async fn sync_get_state(state: State<'_, DesktopState>) -> Result<SyncState, String> {
    Ok(state.app.get_sync_state().await)
}

#[tauri::command]
pub async fn sync_now(
    state: State<'_, DesktopState>,
    allow_secrets: Option<bool>,
    force_media: Option<bool>,
) -> Result<SyncState, String> {
    let skip_media = if force_media.unwrap_or(false) {
        false
    } else {
        state.app.should_skip_media_auto().await
    };
    state
        .app
        .sync_now_with_options(allow_secrets.unwrap_or(false), skip_media)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn sync_on_resume(
    state: State<'_, DesktopState>,
    min_interval_sec: Option<u64>,
) -> Result<SyncState, String> {
    let secs = min_interval_sec.unwrap_or(30).clamp(5, 3600);
    Ok(state
        .app
        .sync_on_resume_auto(Duration::from_secs(secs))
        .await)
}

#[tauri::command]
pub async fn sync_on_background(
    state: State<'_, DesktopState>,
    timeout_ms: Option<u64>,
) -> Result<SyncState, String> {
    let ms = timeout_ms.unwrap_or(4000).clamp(500, 15_000);
    Ok(state
        .app
        .sync_before_background_auto(Duration::from_millis(ms))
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

#[tauri::command]
pub async fn sync_on_focus(state: State<'_, DesktopState>) -> Result<Option<SyncState>, String> {
    state
        .app
        .sync_on_focus(Duration::from_secs(30))
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn sync_list_page_versions(
    state: State<'_, DesktopState>,
    page_id: String,
    limit: Option<usize>,
) -> Result<Vec<PageVersionEntry>, String> {
    state
        .app
        .list_page_versions(&page_id, limit)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn sync_get_page_version_diff(
    state: State<'_, DesktopState>,
    page_id: String,
    commit_sha: String,
) -> Result<PageVersionDiffView, String> {
    state
        .app
        .get_page_version_diff(&page_id, &commit_sha)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn sync_restore_page_version(
    state: State<'_, DesktopState>,
    page_id: String,
    commit_sha: String,
) -> Result<PageDetail, String> {
    state
        .app
        .restore_page_version(&page_id, &commit_sha)
        .await
        .map_err(err_str)
}

#[cfg(any(desktop, test))]
pub(crate) fn reset_close_hold_if_needed(close_phase: &Mutex<ClosePhase>, quitting: &AtomicBool) {
    let mut phase = close_phase.lock().unwrap_or_else(|e| e.into_inner());
    if *phase == ClosePhase::HoldOnce {
        *phase = ClosePhase::Idle;
        quitting.store(false, Ordering::SeqCst);
    }
}

#[tauri::command]
pub fn app_force_close(
    #[cfg_attr(mobile, allow(unused_variables))] app: AppHandle,
    #[cfg_attr(mobile, allow(unused_variables))] state: State<'_, DesktopState>,
) {
    #[cfg(desktop)]
    {
        state.quitting.store(true, Ordering::SeqCst);
        state.reopen_after_close.store(false, Ordering::SeqCst);
        state.closing_main_window.store(false, Ordering::SeqCst);
        *state
            .close_phase
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = ClosePhase::ForceClose;
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.destroy();
        }
        app.exit(0);
    }
}

#[tauri::command]
pub fn app_reset_close_hold(
    #[cfg_attr(mobile, allow(unused_variables))] state: State<'_, DesktopState>,
) {
    #[cfg(desktop)]
    reset_close_hold_if_needed(&state.close_phase, &state.quitting);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reset_close_hold_only_resets_hold_once_and_clears_quitting() {
        let phase = Mutex::new(ClosePhase::HoldOnce);
        let quitting = AtomicBool::new(true);
        reset_close_hold_if_needed(&phase, &quitting);
        assert_eq!(*phase.lock().unwrap(), ClosePhase::Idle);
        assert!(!quitting.load(Ordering::SeqCst));

        // Must not clobber ForceClose or Closing states.
        let force_phase = Mutex::new(ClosePhase::ForceClose);
        let force_quitting = AtomicBool::new(true);
        reset_close_hold_if_needed(&force_phase, &force_quitting);
        assert_eq!(*force_phase.lock().unwrap(), ClosePhase::ForceClose);
        assert!(force_quitting.load(Ordering::SeqCst));

        let closing_phase = Mutex::new(ClosePhase::Closing);
        let closing_quitting = AtomicBool::new(true);
        reset_close_hold_if_needed(&closing_phase, &closing_quitting);
        assert_eq!(*closing_phase.lock().unwrap(), ClosePhase::Closing);
        assert!(closing_quitting.load(Ordering::SeqCst));
    }
}
