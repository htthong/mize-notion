use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::sync::RwLockReadGuard;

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

struct SyncFlightGuard {
    flag: Arc<AtomicBool>,
}

impl SyncFlightGuard {
    fn acquire(flag: &Arc<AtomicBool>) -> Option<Self> {
        if flag
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            Some(Self { flag: flag.clone() })
        } else {
            None
        }
    }
}

impl Drop for SyncFlightGuard {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::Release);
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

    let last_sync_at = mize_domain::SyncStateStore::get_meta(rt.cache.as_ref(), "last_sync_at")
        .await
        .ok()
        .flatten();
    let dirty_count = SyncEngine::count_dirty(&rt.root, rt.cache.as_ref())
        .await
        .unwrap_or(0);
    let status = if dirty_count > 0 {
        SyncStatus::Dirty
    } else {
        SyncStatus::Idle
    };

    SyncState {
        status,
        repo: Some(settings.sync.repo.trim().to_string()),
        branch: settings.sync.branch.clone(),
        dirty_count,
        last_sync_at,
        conflicts: Vec::new(),
        secret_warnings: Vec::new(),
        last_error: None,
    }
}

fn is_offline_error(err: &DomainError) -> bool {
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
    async fn resolve_github_token(&self, token_override: Option<&str>) -> Result<String, DomainError> {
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

    async fn emit_and_store_sync_state(&self, next: SyncState) -> SyncState {
        let mut guard = self.sync_state.write().await;
        self.sync_epoch.fetch_add(1, Ordering::AcqRel);
        *guard = next.clone();
        self.event_sink.emit(AppEvent::SyncStatus(next.clone()));
        if !next.conflicts.is_empty() {
            self.event_sink
                .emit(AppEvent::SyncConflict(next.conflicts.clone()));
        }
        if !next.secret_warnings.is_empty() {
            self.event_sink
                .emit(AppEvent::SyncSecretWarning(next.secret_warnings.clone()));
        }
        next
    }

    pub async fn get_sync_state(&self) -> SyncState {
        self.sync_state.read().await.clone()
    }

    pub(crate) async fn refresh_sync_state_from_settings(&self, settings: &AppSettings) {
        if self.sync_in_flight.load(Ordering::Acquire) {
            return;
        }
        let start_epoch = self.sync_epoch.load(Ordering::Acquire);
        let has_token = self
            .secrets
            .get(SECRET_GITHUB_TOKEN)
            .await
            .ok()
            .flatten()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        let rt: RwLockReadGuard<'_, WorkspaceRuntime> = self.runtime.read().await;
        let next = compute_initial_sync_state(settings, has_token, &rt).await;
        drop(rt);
        let mut guard = self.sync_state.write().await;
        if self.sync_in_flight.load(Ordering::Acquire)
            || self
                .sync_epoch
                .compare_exchange(
                    start_epoch,
                    start_epoch.wrapping_add(1),
                    Ordering::AcqRel,
                    Ordering::Acquire,
                )
                .is_err()
        {
            return;
        }
        *guard = next.clone();
        if !next.conflicts.is_empty() {
            self.event_sink
                .emit(AppEvent::SyncConflict(next.conflicts.clone()));
        }
        if !next.secret_warnings.is_empty() {
            self.event_sink
                .emit(AppEvent::SyncSecretWarning(next.secret_warnings.clone()));
        }
        self.event_sink.emit(AppEvent::SyncStatus(next));
    }

    pub(crate) async fn notify_workspace_mutated(&self) {
        let settings = self.settings.read().await.clone();
        if !settings.sync.enabled || settings.sync.repo.trim().is_empty() {
            return;
        }
        let has_token = self
            .secrets
            .get(SECRET_GITHUB_TOKEN)
            .await
            .ok()
            .flatten()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        if !has_token {
            return;
        }

        let dirty_count = {
            let rt = self.runtime.read().await;
            SyncEngine::count_dirty(&rt.root, rt.cache.as_ref())
                .await
                .unwrap_or(1)
        };

        {
            let mut st = self.sync_state.write().await;
            self.sync_epoch.fetch_add(1, Ordering::AcqRel);
            st.dirty_count = dirty_count;
            if !matches!(st.status, SyncStatus::Conflict | SyncStatus::Syncing) {
                st.secret_warnings.clear();
                st.status = if dirty_count > 0 {
                    SyncStatus::Dirty
                } else {
                    SyncStatus::Idle
                };
            }
            self.event_sink.emit(AppEvent::SyncStatus(st.clone()));
        }
        self.auto_sync_notify.notify_one();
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
        let settings = self.settings.read().await.clone();
        self.refresh_sync_state_from_settings(&settings).await;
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
        let settings = self.settings.read().await.clone();
        let repo = settings.sync.repo.trim().to_string();
        let branch = if settings.sync.branch.trim().is_empty() {
            "main".to_string()
        } else {
            settings.sync.branch.trim().to_string()
        };
        if !settings.sync.enabled || repo.is_empty() {
            return Err(DomainError::Validation(
                "Chưa bật đồng bộ hoặc chưa chọn GitHub repository".to_string(),
            ));
        }
        let token = self.resolve_github_token(None).await?;

        let Some(_flight) = SyncFlightGuard::acquire(&self.sync_in_flight) else {
            return Ok(self.get_sync_state().await);
        };
        {
            let mut last = self
                .last_sync_attempt
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            *last = Some(Instant::now());
        }

        {
            let mut st = self.sync_state.write().await;
            self.sync_epoch.fetch_add(1, Ordering::AcqRel);
            st.status = SyncStatus::Syncing;
            st.repo = Some(repo.clone());
            st.branch = branch.clone();
            st.secret_warnings.clear();
            st.last_error = None;
            self.event_sink.emit(AppEvent::SyncStatus(st.clone()));
        }

        let remote = Arc::new(GithubApiClient::new(token));
        let mut pulled_changed = false;
        let mut reminders_changed = false;
        let sync_res = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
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
            if let Ok(ref ok_out) = out {
                if !ok_out.pulled_paths.is_empty() {
                    let _ = rt.cache.rebuild().await;
                    reminders_changed = Self::reconcile_task_reminders_runtime(&rt)
                        .await
                        .unwrap_or(false);
                    pulled_changed = true;
                }
            }
            out
        };

        if pulled_changed {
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

        match sync_res {
            Ok(outcome) => Ok(self.emit_and_store_sync_state(outcome.state).await),
            Err(err) => {
                let mut prev = self.sync_state.read().await.clone();
                prev.status = if is_offline_error(&err) {
                    SyncStatus::Offline
                } else {
                    SyncStatus::Error
                };
                prev.last_error = Some(err.to_string());
                self.emit_and_store_sync_state(prev).await;
                Err(err)
            }
        }
    }

    pub async fn sync_on_resume(&self, min_interval: Duration, skip_media: bool) -> SyncState {
        let within_throttle = {
            let guard = self
                .last_sync_attempt
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            guard.is_some_and(|t| t.elapsed() < min_interval)
        };
        if within_throttle {
            return self.get_sync_state().await;
        }
        if self.is_auto_sync_ready().await.is_none() {
            return self.get_sync_state().await;
        }
        let _ = self.sync_now_with_options(false, skip_media).await;
        self.get_sync_state().await
    }

    pub async fn sync_before_background(&self, timeout: Duration, skip_media: bool) -> SyncState {
        if self.is_auto_sync_ready().await.is_none() {
            return self.get_sync_state().await;
        }
        let dirty_count = {
            let rt = self.runtime.read().await;
            SyncEngine::count_dirty_filtered(&rt.root, rt.cache.as_ref(), skip_media)
                .await
                .unwrap_or(0)
        };
        if dirty_count == 0 {
            return self.get_sync_state().await;
        }
        let app = self.clone();
        // Run sync in a spawned task so timeout drops only our wait handle and never aborts a partial pull before cache.rebuild().
        let mut handle =
            tokio::spawn(async move { app.sync_now_with_options(false, skip_media).await });
        tokio::select! {
            _ = &mut handle => {}
            _ = tokio::time::sleep(timeout) => {}
        }
        self.get_sync_state().await
    }

    pub async fn resolve_sync_conflict(
        &self,
        path: &str,
        resolution: SyncConflictResolution,
    ) -> Result<SyncState, DomainError> {
        let settings = self.settings.read().await.clone();
        let repo = settings.sync.repo.trim().to_string();
        let branch = if settings.sync.branch.trim().is_empty() {
            "main".to_string()
        } else {
            settings.sync.branch.trim().to_string()
        };
        if repo.is_empty() {
            return Err(DomainError::Validation(
                "Chưa cấu hình repository".to_string(),
            ));
        }
        let token = self.resolve_github_token(None).await?;
        let remote = Arc::new(GithubApiClient::new(token));

        let (dirty_count, reminders_changed) = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            let engine = SyncEngine::new(remote, rt.cache.clone());
            engine
                .resolve_conflict(&rt.root, &repo, &branch, path, resolution)
                .await?;
            let reminders_changed = if resolution != SyncConflictResolution::Overwrite {
                rt.cache.rebuild().await?;
                Self::reconcile_task_reminders_runtime(&rt).await?
            } else {
                false
            };
            let dirty_count = SyncEngine::count_dirty(&rt.root, rt.cache.as_ref())
                .await
                .unwrap_or(0);
            (dirty_count, reminders_changed)
        };

        if resolution != SyncConflictResolution::Overwrite {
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

        let mut next = self.sync_state.read().await.clone();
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

        Ok(self.emit_and_store_sync_state(next).await)
    }

    pub async fn get_conflict_diff(&self, path: &str) -> Result<ConflictDiffView, DomainError> {
        let settings = self.settings.read().await.clone();
        let repo = settings.sync.repo.trim().to_string();
        let branch = if settings.sync.branch.trim().is_empty() {
            "main".to_string()
        } else {
            settings.sync.branch.trim().to_string()
        };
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

    pub async fn is_auto_sync_ready(&self) -> Option<u64> {
        let s = self.settings.read().await;
        if !s.sync.enabled || s.sync.repo.trim().is_empty() {
            return None;
        }
        let sec = s.sync.auto_sync_sec.max(10);
        drop(s);
        let has_tok = self
            .secrets
            .get(SECRET_GITHUB_TOKEN)
            .await
            .ok()
            .flatten()
            .map(|t| !t.trim().is_empty())
            .unwrap_or(false);
        if !has_tok {
            return None;
        }
        let st = self.sync_state.read().await;
        if matches!(st.status, SyncStatus::Conflict | SyncStatus::BlockedSecrets) {
            return None;
        }
        Some(sec)
    }
    async fn should_skip_media_auto(&self) -> bool {
        let wifi_only = self.settings.read().await.sync.wifi_only_media;
        wifi_only && self.is_network_metered().await
    }
}

pub async fn run_auto_sync_loop(app: Arc<MizeApp>) {
    tokio::time::sleep(Duration::from_secs(2)).await;
    if app.is_auto_sync_ready().await.is_some() {
        let skip_media = app.should_skip_media_auto().await;
        let _ = app.sync_now_with_options(false, skip_media).await;
    }
    loop {
        app.auto_sync_notify.notified().await;
        let Some(sec) = app.is_auto_sync_ready().await else {
            continue;
        };
        tokio::time::sleep(Duration::from_secs(sec)).await;
        // Coalesce burst edits while sleeping.
        if let Some(_still_ready) = app.is_auto_sync_ready().await {
            let state = app.get_sync_state().await;
            if state.dirty_count > 0
                && !matches!(
                    state.status,
                    SyncStatus::Conflict | SyncStatus::BlockedSecrets
                )
            {
                let skip_media = app.should_skip_media_auto().await;
                let _ = app.sync_now_with_options(false, skip_media).await;
            }
        }
    }
}
