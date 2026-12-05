use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use mize_domain::{
    AppEvent, AppSettings, ConflictDiffView, DeviceFlowPollResult, DeviceFlowStart, DomainError,
    GithubRepoSummary, GithubUserProfile, GithubVerifyResult, IndexCache, SettingsPatch,
    SyncConflictResolution, SyncRemote, SyncSettingsPatch, SyncState, SyncStatus,
};
use mize_sync_github::{
    poll_device_token, start_device_flow, GithubApiClient, RawDevicePoll, SyncEngine, SyncOptions,
};

use crate::app::{MizeApp, WorkspaceRuntime};
use crate::secrets::SECRET_GITHUB_TOKEN;
pub use crate::sync_triggers::{run_auto_sync_loop, CloseSyncOutcome};

pub(crate) enum RemoteSource {
    Github,
    Injected(Arc<dyn SyncRemote>),
    InjectedDirect(Arc<dyn SyncRemote>),
}

impl RemoteSource {
    pub(crate) async fn resolve_or_err(
        self,
        app: &MizeApp,
    ) -> Result<Arc<dyn SyncRemote>, DomainError> {
        match self {
            Self::Github => {
                let token = app.resolve_github_token(None).await?;
                Ok(Arc::new(GithubApiClient::new(token)))
            }
            Self::Injected(remote) => {
                let _ = app.resolve_github_token(None).await?;
                Ok(remote)
            }
            Self::InjectedDirect(remote) => Ok(remote),
        }
    }
}

pub(crate) struct SyncInFlightGuard(Arc<AtomicBool>);

impl SyncInFlightGuard {
    pub(crate) fn acquire(flag: &Arc<AtomicBool>) -> Self {
        flag.store(true, Ordering::SeqCst);
        Self(Arc::clone(flag))
    }
}

impl Drop for SyncInFlightGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

async fn is_same_sync_target(
    store: &dyn mize_domain::SyncStateStore,
    target_repo: &str,
    target_branch: &str,
) -> bool {
    let stored_repo = store.get_meta("repo").await.ok().flatten();
    let stored_branch = store.get_meta("branch").await.ok().flatten();
    stored_repo.as_deref() == Some(target_repo)
        && stored_branch.as_deref() == Some(target_branch)
}

fn count_local_syncable_files(
    root: &std::path::Path,
    skip_media: bool,
) -> Result<usize, DomainError> {
    let excluded = mize_sync_github::collect_excluded_prefixes(root);
    let local_files = mize_sync_github::scan_local_workspace(root)?;
    let count = local_files
        .keys()
        .filter(|path| {
            !mize_sync_github::is_path_excluded(path, &excluded)
                && (!skip_media || !mize_sync_github::is_media_asset_rel_path(path))
        })
        .count();
    Ok(count)
}

async fn count_dirty_for_target(
    rt: &WorkspaceRuntime,
    target_repo: &str,
    target_branch: &str,
    skip_media: bool,
) -> Result<usize, DomainError> {
    if is_same_sync_target(rt.cache.as_ref(), target_repo, target_branch).await {
        SyncEngine::count_dirty_filtered(&rt.root, rt.cache.as_ref(), skip_media).await
    } else {
        count_local_syncable_files(&rt.root, skip_media)
    }
}

pub(crate) async fn compute_initial_sync_state(
    settings: &AppSettings,
    has_token: bool,
    rt: &WorkspaceRuntime,
) -> SyncState {
    if !settings.sync.enabled || settings.sync.repo.trim().is_empty() || !has_token {
        return SyncState {
            status: SyncStatus::Unconfigured,
            repo: if settings.sync.repo.trim().is_empty() {
                None
            } else {
                Some(settings.sync.repo.trim().to_string())
            },
            branch: settings.sync.branch.clone(),
            dirty_count: 0,
            last_sync_at: None,
            conflicts: Vec::new(),
            secret_warnings: Vec::new(),
            last_error: None,
        };
    }

    let (target_repo, target_branch) = resolve_repo_branch(settings);
    let same_target = is_same_sync_target(rt.cache.as_ref(), &target_repo, &target_branch).await;

    let (dirty_count, last_sync_at) = if same_target {
        let last = mize_domain::SyncStateStore::get_meta(rt.cache.as_ref(), "last_sync_at")
            .await
            .ok()
            .flatten();
        let dirty = SyncEngine::count_dirty(&rt.root, rt.cache.as_ref())
            .await
            .unwrap_or(0);
        (dirty, last)
    } else {
        let dirty = count_local_syncable_files(&rt.root, false).unwrap_or(0);
        (dirty, None)
    };
    let status = if dirty_count > 0 {
        SyncStatus::Dirty
    } else {
        SyncStatus::Idle
    };

    SyncState {
        status,
        repo: Some(target_repo),
        branch: target_branch,
        dirty_count,
        last_sync_at,
        conflicts: Vec::new(),
        secret_warnings: Vec::new(),
        last_error: None,
    }
}

pub(crate) fn resolve_repo_branch(settings: &AppSettings) -> (String, String) {
    let repo = settings.sync.repo.trim().to_string();
    let branch = if settings.sync.branch.trim().is_empty() {
        "main".to_string()
    } else {
        settings.sync.branch.trim().to_string()
    };
    (repo, branch)
}

pub(crate) fn is_offline_error(err: &DomainError) -> bool {
    match err {
        DomainError::Network(msg) => {
            let lower = msg.to_ascii_lowercase();
            lower.contains("connect")
                || lower.contains("dns")
                || lower.contains("timed out")
                || lower.contains("error sending request")
                || lower.contains("kết nối")
        }
        _ => false,
    }
}

impl MizeApp {
    pub(crate) async fn resolve_github_token(
        &self,
        token_override: Option<&str>,
    ) -> Result<String, DomainError> {
        if let Some(tok) = token_override.map(str::trim).filter(|s| !s.is_empty()) {
            return Ok(tok.to_string());
        }
        let stored = self
            .secrets
            .get(SECRET_GITHUB_TOKEN)
            .await?
            .unwrap_or_default();
        if stored.trim().is_empty() {
            return Err(DomainError::AuthRequired(
                "Chưa cấu hình GitHub token — thêm trong Cài đặt (⚙)".to_string(),
            ));
        }
        Ok(stored)
    }

    fn commit_sync_state_locked(&self, guard: &mut SyncState, next: SyncState) {
        self.sync_state_epoch.fetch_add(1, Ordering::SeqCst);
        *guard = next.clone();
        self.event_sink.emit(AppEvent::SyncStatus(next.clone()));
        if next.status == SyncStatus::Conflict && !next.conflicts.is_empty() {
            self.event_sink
                .emit(AppEvent::SyncConflict(next.conflicts.clone()));
        }
        if next.status == SyncStatus::BlockedSecrets && !next.secret_warnings.is_empty() {
            self.event_sink
                .emit(AppEvent::SyncSecretWarning(next.secret_warnings));
        }
    }

    pub async fn get_sync_state(&self) -> SyncState {
        self.sync_state.read().await.clone()
    }

    pub fn is_sync_in_flight(&self) -> bool {
        self.sync_in_flight.load(Ordering::SeqCst)
    }

    pub(crate) async fn sync_settings_target(&self) -> Option<(String, String)> {
        let settings = self.settings.read().await;
        let (repo, branch) = resolve_repo_branch(&settings);
        if !settings.sync.enabled || repo.is_empty() {
            return None;
        }
        Some((repo, branch))
    }

    pub(crate) async fn github_token_if_configured(&self) -> Result<Option<String>, DomainError> {
        Ok(self
            .secrets
            .get(SECRET_GITHUB_TOKEN)
            .await?
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()))
    }

    pub(crate) async fn current_dirty_count(&self) -> usize {
        self.current_dirty_count_filtered(false).await
    }

    pub(crate) async fn current_dirty_count_filtered(&self, skip_media: bool) -> usize {
        let Some((repo, branch)) = self.sync_settings_target().await else {
            return 0;
        };
        let rt = self.runtime.read().await;
        count_dirty_for_target(&rt, &repo, &branch, skip_media)
            .await
            .unwrap_or(0)
    }

    pub(crate) fn within_focus_throttle(&self, min_interval: Duration) -> bool {
        if min_interval.is_zero() {
            return false;
        }
        let last_finished = *self
            .last_sync_finished_at
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        last_finished.is_some_and(|finished_at| finished_at.elapsed() < min_interval)
    }

    pub(crate) async fn refresh_sync_state_from_current_settings(&self) {
        loop {
            if self.sync_in_flight.load(Ordering::SeqCst) {
                self.sync_refresh_pending.store(true, Ordering::SeqCst);
                if self.sync_in_flight.load(Ordering::SeqCst) {
                    return;
                }
            }
            self.sync_refresh_pending.store(false, Ordering::SeqCst);
            let start_gen = self.sync_config_gen.load(Ordering::SeqCst);
            let start_epoch = self.sync_state_epoch.load(Ordering::SeqCst);
            let settings = self.settings.read().await.clone();
            let has_token = self
                .github_token_if_configured()
                .await
                .ok()
                .flatten()
                .is_some();
            let rt = self.runtime.read().await;
            let next = compute_initial_sync_state(&settings, has_token, &rt).await;
            drop(rt);
            let mut guard = self.sync_state.write().await;
            if self.sync_in_flight.load(Ordering::SeqCst) {
                self.sync_refresh_pending.store(true, Ordering::SeqCst);
                drop(guard);
                if self.sync_in_flight.load(Ordering::SeqCst) {
                    return;
                }
                continue;
            }
            if self.sync_config_gen.load(Ordering::SeqCst) != start_gen {
                drop(guard);
                continue;
            }
            if self.sync_state_epoch.load(Ordering::SeqCst) != start_epoch {
                return;
            }
            *guard = next.clone();
            self.event_sink.emit(AppEvent::SyncStatus(next));
            return;
        }
    }

    async fn reconcile_after_in_flight_drop(&self, start_cfg_gen: u64) -> bool {
        if self.sync_refresh_pending.swap(false, Ordering::SeqCst)
            || self.sync_config_gen.load(Ordering::SeqCst) != start_cfg_gen
        {
            self.refresh_sync_state_from_current_settings().await;
            true
        } else {
            false
        }
    }

    pub(crate) async fn notify_workspace_mutated(&self) {
        self.notify_workspace_mutated_inner(None).await;
    }

    pub(crate) async fn notify_page_no_sync_changed(&self, page_id: &str, no_sync: bool) {
        self.notify_workspace_mutated_inner(no_sync.then_some(page_id))
            .await;
    }

    async fn notify_workspace_mutated_inner(&self, excluded_page_id: Option<&str>) {
        if self.sync_settings_target().await.is_none() {
            return;
        }
        if self.sync_state.read().await.status == SyncStatus::Unconfigured {
            return;
        }

        let mut should_notify = false;
        for _ in 0..2 {
            let start_cfg_gen = self.sync_config_gen.load(Ordering::SeqCst);
            let start_epoch = self.sync_state_epoch.load(Ordering::SeqCst);
            let Some((repo, branch)) = self.sync_settings_target().await else {
                return;
            };
            let dirty_count = {
                let rt = self.runtime.read().await;
                count_dirty_for_target(&rt, &repo, &branch, false)
                    .await
                    .unwrap_or(1)
            };

            let mut st = self.sync_state.write().await;
            if self.sync_config_gen.load(Ordering::SeqCst) != start_cfg_gen
                || st.status == SyncStatus::Unconfigured
            {
                return;
            }
            if self.sync_state_epoch.load(Ordering::SeqCst) != start_epoch {
                drop(st);
                continue;
            }
            st.dirty_count = dirty_count;
            if st.status == SyncStatus::Conflict {
                if let Some(pid) = excluded_page_id {
                    st.conflicts.retain(|c| c.page_id.as_deref() != Some(pid));
                    if st.conflicts.is_empty() {
                        st.status = if !st.secret_warnings.is_empty() {
                            SyncStatus::BlockedSecrets
                        } else if dirty_count > 0 {
                            SyncStatus::Dirty
                        } else {
                            SyncStatus::Idle
                        };
                    }
                }
            } else if st.status != SyncStatus::Syncing {
                if st.status == SyncStatus::BlockedSecrets {
                    if let Some(pid) = excluded_page_id {
                        st.secret_warnings
                            .retain(|f| f.page_id.as_deref() != Some(pid));
                        if st.secret_warnings.is_empty() {
                            st.status = if !st.conflicts.is_empty() {
                                SyncStatus::Conflict
                            } else if dirty_count > 0 {
                                SyncStatus::Dirty
                            } else {
                                SyncStatus::Idle
                            };
                        }
                    } else {
                        st.secret_warnings.clear();
                        st.status = if !st.conflicts.is_empty() {
                            SyncStatus::Conflict
                        } else if dirty_count > 0 {
                            SyncStatus::Dirty
                        } else {
                            SyncStatus::Idle
                        };
                    }
                } else {
                    st.secret_warnings.clear();
                    st.status = if !st.conflicts.is_empty() {
                        SyncStatus::Conflict
                    } else if dirty_count > 0 {
                        SyncStatus::Dirty
                    } else {
                        SyncStatus::Idle
                    };
                }
            }
            self.event_sink.emit(AppEvent::SyncStatus(st.clone()));
            should_notify = !matches!(
                st.status,
                SyncStatus::BlockedSecrets | SyncStatus::Conflict | SyncStatus::Unconfigured
            );
            break;
        }
        if should_notify {
            self.auto_sync_notify.notify_one();
        }
    }

    pub async fn list_github_repos(
        &self,
        token_override: Option<&str>,
    ) -> Result<Vec<GithubRepoSummary>, DomainError> {
        let token = self.resolve_github_token(token_override).await?;
        let client = GithubApiClient::new(token);
        client.list_user_repos().await
    }

    pub async fn verify_github_repo(
        &self,
        repo: &str,
        branch: &str,
        token_override: Option<&str>,
    ) -> Result<GithubVerifyResult, DomainError> {
        let token = self.resolve_github_token(token_override).await?;
        let client = GithubApiClient::new(token);
        client.verify_repo(repo, branch).await
    }

    pub async fn github_get_user(&self) -> Result<Option<GithubUserProfile>, DomainError> {
        let Some(token) = self
            .secrets
            .get(SECRET_GITHUB_TOKEN)
            .await?
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
        else {
            return Ok(None);
        };
        let client = GithubApiClient::new(token);
        let user = client.get_current_user().await?;
        Ok(Some(user))
    }

    pub async fn github_login_with_token(
        &self,
        token: &str,
    ) -> Result<GithubUserProfile, DomainError> {
        let trimmed = token.trim();
        if trimmed.is_empty() {
            return Err(DomainError::Validation(
                "Vui lòng nhập GitHub token".to_string(),
            ));
        }
        let client = GithubApiClient::new(trimmed);
        let user = client.get_current_user().await?;
        self.secrets.set(SECRET_GITHUB_TOKEN, trimmed).await?;
        self.sync_config_gen.fetch_add(1, Ordering::SeqCst);
        self.refresh_sync_state_from_current_settings().await;
        Ok(user)
    }

    pub async fn github_logout(&self) -> Result<(), DomainError> {
        self.save_settings(SettingsPatch {
            sync: Some(SyncSettingsPatch {
                enabled: Some(false),
                github_token: Some(String::new()),
                ..Default::default()
            }),
            ..Default::default()
        })
        .await?;
        Ok(())
    }

    pub async fn github_create_repo(
        &self,
        name: &str,
        private: bool,
    ) -> Result<GithubRepoSummary, DomainError> {
        let token = self.resolve_github_token(None).await?;
        let client = GithubApiClient::new(token);
        client.create_repo(name, private).await
    }

    async fn resolve_oauth_client_id(
        &self,
        override_id: Option<&str>,
    ) -> Result<String, DomainError> {
        if let Some(cid) = override_id.map(str::trim).filter(|s| !s.is_empty()) {
            let cur = self.settings.read().await.sync.oauth_client_id.clone();
            if cur != cid {
                let _ = self
                    .save_settings(SettingsPatch {
                        sync: Some(SyncSettingsPatch {
                            oauth_client_id: Some(cid.to_string()),
                            ..Default::default()
                        }),
                        ..Default::default()
                    })
                    .await;
            }
            return Ok(cid.to_string());
        }
        let stored = self.settings.read().await.sync.oauth_client_id.clone();
        if !stored.trim().is_empty() {
            return Ok(stored.trim().to_string());
        }
        if let Some(built_in) = option_env!("MIZE_GITHUB_CLIENT_ID")
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Ok(built_in.to_string());
        }
        Err(DomainError::Validation(
            "Chưa có GitHub OAuth Client ID — nhập Client ID để dùng đăng nhập trình duyệt hoặc dùng Đăng nhập nhanh bằng Token bên dưới.".to_string(),
        ))
    }

    pub async fn github_device_flow_start(
        &self,
        client_id_override: Option<&str>,
    ) -> Result<DeviceFlowStart, DomainError> {
        let cid = self.resolve_oauth_client_id(client_id_override).await?;
        start_device_flow(&cid).await
    }

    pub async fn github_device_flow_poll(
        &self,
        client_id_override: Option<&str>,
        device_code: &str,
        interval: u64,
    ) -> Result<DeviceFlowPollResult, DomainError> {
        let cid = self.resolve_oauth_client_id(client_id_override).await?;
        match poll_device_token(&cid, device_code, interval).await? {
            RawDevicePoll::Pending => Ok(DeviceFlowPollResult::Pending),
            RawDevicePoll::SlowDown(next) => Ok(DeviceFlowPollResult::SlowDown { interval: next }),
            RawDevicePoll::Expired => Ok(DeviceFlowPollResult::Expired),
            RawDevicePoll::Denied => Ok(DeviceFlowPollResult::Denied),
            RawDevicePoll::Error(message) => Ok(DeviceFlowPollResult::Error { message }),
            RawDevicePoll::AccessToken(tok) => {
                let user = self.github_login_with_token(&tok).await?;
                Ok(DeviceFlowPollResult::Authorized { user })
            }
        }
    }

    pub async fn sync_now(&self, allow_secrets: bool) -> Result<SyncState, DomainError> {
        self.sync_now_with_options(allow_secrets, false).await
    }

    pub async fn sync_now_with_options(
        &self,
        allow_secrets: bool,
        skip_media: bool,
    ) -> Result<SyncState, DomainError> {
        let sync_lock = self.sync_mutex.lock().await;
        self.run_sync_cycle_locked(&sync_lock, RemoteSource::Github, allow_secrets, skip_media)
            .await
    }

    pub async fn sync_now_with_remote(
        &self,
        remote: Arc<dyn SyncRemote>,
        allow_secrets: bool,
    ) -> Result<SyncState, DomainError> {
        let sync_lock = self.sync_mutex.lock().await;
        self.run_sync_cycle_locked(
            &sync_lock,
            RemoteSource::InjectedDirect(remote),
            allow_secrets,
            false,
        )
        .await
    }

    pub(crate) async fn run_sync_cycle_locked(
        &self,
        _sync_lock: &tokio::sync::MutexGuard<'_, ()>,
        remote_source: RemoteSource,
        allow_secrets: bool,
        skip_media: bool,
    ) -> Result<SyncState, DomainError> {
        let in_flight = SyncInFlightGuard::acquire(&self.sync_in_flight);
        let start_cfg_gen = self.sync_config_gen.load(Ordering::SeqCst);

        let Some((repo, branch)) = self.sync_settings_target().await else {
            drop(in_flight);
            self.reconcile_after_in_flight_drop(start_cfg_gen).await;
            return Err(DomainError::Validation(
                "Chưa bật đồng bộ hoặc chưa chọn GitHub repository".to_string(),
            ));
        };

        let remote = match remote_source.resolve_or_err(self).await {
            Ok(r) => r,
            Err(err) => {
                drop(in_flight);
                self.reconcile_after_in_flight_drop(start_cfg_gen).await;
                return Err(err);
            }
        };

        {
            let mut st = self.sync_state.write().await;
            if self.sync_config_gen.load(Ordering::SeqCst) != start_cfg_gen {
                drop(st);
                drop(in_flight);
                self.reconcile_after_in_flight_drop(start_cfg_gen).await;
                return Ok(self.get_sync_state().await);
            }
            st.status = SyncStatus::Syncing;
            st.repo = Some(repo.clone());
            st.branch = branch.clone();
            st.secret_warnings.clear();
            st.last_error = None;
            self.event_sink.emit(AppEvent::SyncStatus(st.clone()));
        }

        let mut pulled_changed = false;
        let mut reminders_changed = false;
        let (aborted, synced_root, sync_res) = {
            let _guard = self.write_lock.lock().await;
            if self.sync_config_gen.load(Ordering::SeqCst) != start_cfg_gen {
                (
                    true,
                    PathBuf::new(),
                    Err(DomainError::Validation("Cấu hình đồng bộ đã thay đổi".into())),
                )
            } else {
                let rt = self.runtime.read().await;
                let synced_root = rt.root.clone();
                let engine = SyncEngine::new(remote, rt.cache.clone());
                let out = engine
                    .sync_once_with_options(
                        &rt.root,
                        &repo,
                        &branch,
                        SyncOptions {
                            allow_secrets,
                            skip_media,
                        },
                    )
                    .await;
                let rebuild_pending = mize_domain::SyncStateStore::get_meta(
                    rt.cache.as_ref(),
                    mize_sync_github::META_CACHE_REBUILD_PENDING,
                )
                .await
                .ok()
                .flatten()
                .as_deref()
                    == Some("1");
                if rebuild_pending
                    || matches!(out, Ok(ref ok_out) if !ok_out.pulled_paths.is_empty())
                    || matches!(out, Err(DomainError::Io(_)))
                {
                    if rt.cache.rebuild().await.is_ok() {
                        reminders_changed = Self::reconcile_task_reminders_runtime(&rt)
                            .await
                            .unwrap_or(false);
                        let _ = mize_domain::SyncStateStore::set_meta(
                            rt.cache.as_ref(),
                            mize_sync_github::META_CACHE_REBUILD_PENDING,
                            "0",
                        )
                        .await;
                    }
                    pulled_changed = true;
                }
                (false, synced_root, out)
            }
        };

        if aborted {
            drop(in_flight);
            let reconciled = self.reconcile_after_in_flight_drop(start_cfg_gen).await;
            if !reconciled {
                self.refresh_sync_state_from_current_settings().await;
            }
            return Ok(self.get_sync_state().await);
        }

        if pulled_changed && self.current_root().await == synced_root {
            self.event_sink.emit(AppEvent::PagesChanged {
                reason: "sync".to_string(),
                touched_ids: Vec::new(),
            });
            let _ = self.refresh_widget_today_snapshot().await;
            self.emit_tasks_changed(reminders_changed);
            if reminders_changed {
                self.sync_scheduled_notifications().await;
            }
        }

        let commit_stale = {
            let mut guard = self.sync_state.write().await;
            let unchanged = self.sync_config_gen.load(Ordering::SeqCst) == start_cfg_gen;
            if unchanged {
                *self
                    .last_sync_finished_at
                    .lock()
                    .unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
                match &sync_res {
                    Ok(outcome) => self.commit_sync_state_locked(&mut guard, outcome.state.clone()),
                    Err(err) => {
                        let mut prev = guard.clone();
                        prev.status = if is_offline_error(err) {
                            SyncStatus::Offline
                        } else {
                            SyncStatus::Error
                        };
                        prev.last_error = Some(err.to_string());
                        self.commit_sync_state_locked(&mut guard, prev);
                    }
                }
            }
            !unchanged
        };

        drop(in_flight);
        let reconciled = self.reconcile_after_in_flight_drop(start_cfg_gen).await;
        if commit_stale && !reconciled {
            self.refresh_sync_state_from_current_settings().await;
        }

        match sync_res {
            Ok(_) => Ok(self.get_sync_state().await),
            Err(err) => Err(err),
        }
    }

    pub async fn resolve_sync_conflict(
        &self,
        path: &str,
        resolution: SyncConflictResolution,
    ) -> Result<SyncState, DomainError> {
        let _sync_lock = self.sync_mutex.lock().await;
        let in_flight = SyncInFlightGuard::acquire(&self.sync_in_flight);
        let start_cfg_gen = self.sync_config_gen.load(Ordering::SeqCst);

        let op_res: Result<Option<(usize, bool, PathBuf)>, DomainError> = async {
            let Some((repo, branch)) = self.sync_settings_target().await else {
                return Err(DomainError::Validation(
                    "Chưa bật đồng bộ hoặc chưa chọn GitHub repository".to_string(),
                ));
            };
            let token = self.resolve_github_token(None).await?;
            let remote = Arc::new(GithubApiClient::new(token));
            let _guard = self.write_lock.lock().await;
            if self.sync_config_gen.load(Ordering::SeqCst) != start_cfg_gen {
                return Ok(None);
            }
            let rt = self.runtime.read().await;
            let synced_root = rt.root.clone();
            let engine = SyncEngine::new(remote, rt.cache.clone());
            let resolve_res = engine
                .resolve_conflict(&rt.root, &repo, &branch, path, resolution)
                .await;
            if let Err(err) = resolve_res {
                let rebuild_pending = mize_domain::SyncStateStore::get_meta(
                    rt.cache.as_ref(),
                    mize_sync_github::META_CACHE_REBUILD_PENDING,
                )
                .await
                .ok()
                .flatten()
                .as_deref()
                    == Some("1");
                if rebuild_pending && rt.cache.rebuild().await.is_ok() {
                    let _ = Self::reconcile_task_reminders_runtime(&rt).await;
                    let _ = mize_domain::SyncStateStore::set_meta(
                        rt.cache.as_ref(),
                        mize_sync_github::META_CACHE_REBUILD_PENDING,
                        "0",
                    )
                    .await;
                }
                return Err(err);
            }
            let reminders_changed = if resolution != SyncConflictResolution::Overwrite {
                rt.cache.rebuild().await?;
                let _ = mize_domain::SyncStateStore::set_meta(
                    rt.cache.as_ref(),
                    mize_sync_github::META_CACHE_REBUILD_PENDING,
                    "0",
                )
                .await;
                Self::reconcile_task_reminders_runtime(&rt).await?
            } else {
                false
            };
            let dirty_count = count_dirty_for_target(&rt, &repo, &branch, false)
                .await
                .unwrap_or(0);
            Ok(Some((dirty_count, reminders_changed, synced_root)))
        }
        .await;

        let mut needs_refresh = false;
        if let Ok(Some((dirty_count, reminders_changed, ref synced_root))) = op_res {
            if resolution != SyncConflictResolution::Overwrite
                && self.current_root().await == *synced_root
            {
                self.event_sink.emit(AppEvent::PagesChanged {
                    reason: "sync".to_string(),
                    touched_ids: Vec::new(),
                });
                let _ = self.refresh_widget_today_snapshot().await;
                self.emit_tasks_changed(reminders_changed);
                if reminders_changed {
                    self.sync_scheduled_notifications().await;
                }
            }

            let mut st = self.sync_state.write().await;
            if self.sync_config_gen.load(Ordering::SeqCst) == start_cfg_gen {
                let mut next = st.clone();
                next.conflicts.retain(|c| c.path != path);
                next.dirty_count = dirty_count;
                next.last_error = None;
                next.status = if !next.conflicts.is_empty() {
                    SyncStatus::Conflict
                } else if !next.secret_warnings.is_empty() {
                    SyncStatus::BlockedSecrets
                } else if dirty_count > 0 {
                    SyncStatus::Dirty
                } else {
                    SyncStatus::Idle
                };
                self.commit_sync_state_locked(&mut st, next);
            } else {
                needs_refresh = true;
            }
        } else if matches!(op_res, Ok(None)) {
            needs_refresh = true;
        }

        drop(in_flight);
        let reconciled = self.reconcile_after_in_flight_drop(start_cfg_gen).await;
        if needs_refresh && !reconciled {
            self.refresh_sync_state_from_current_settings().await;
        }

        match op_res {
            Ok(_) => Ok(self.get_sync_state().await),
            Err(err) => Err(err),
        }
    }

    pub async fn get_conflict_diff(&self, path: &str) -> Result<ConflictDiffView, DomainError> {
        let settings = self.settings.read().await.clone();
        let (repo, branch) = resolve_repo_branch(&settings);
        if repo.is_empty() {
            return Err(DomainError::Validation(
                "Chưa cấu hình repository".to_string(),
            ));
        }
        let token = self.resolve_github_token(None).await?;
        let remote = Arc::new(GithubApiClient::new(token));
        let rt = self.runtime.read().await;
        let engine = SyncEngine::new(remote, rt.cache.clone());
        engine
            .compute_conflict_diff(&rt.root, &repo, &branch, path)
            .await
    }
}
