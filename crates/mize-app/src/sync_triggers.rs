use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use mize_domain::{AppEvent, DomainError, IndexCache, SyncRemote, SyncState, SyncStatus};

use crate::app::MizeApp;
use crate::secrets::SECRET_GITHUB_TOKEN;
use crate::sync::{is_offline_error, RemoteSource};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseSyncOutcome {
    AllowClose,
    HoldForConflict,
    HoldForSecrets,
}

fn close_outcome_from_state(state: &SyncState) -> CloseSyncOutcome {
    match state.status {
        SyncStatus::BlockedSecrets => CloseSyncOutcome::HoldForSecrets,
        SyncStatus::Conflict => CloseSyncOutcome::HoldForConflict,
        SyncStatus::Offline | SyncStatus::Error | SyncStatus::Unconfigured => {
            CloseSyncOutcome::AllowClose
        }
        _ if !state.conflicts.is_empty() => CloseSyncOutcome::HoldForConflict,
        _ if !state.secret_warnings.is_empty() => CloseSyncOutcome::HoldForSecrets,
        _ => CloseSyncOutcome::AllowClose,
    }
}

impl MizeApp {
    pub async fn sync_on_resume(&self, min_interval: Duration, skip_media: bool) -> SyncState {
        if !self.can_attempt_focus_sync(min_interval).await {
            return self.get_sync_state().await;
        }

        let sync_lock = self.sync_mutex.lock().await;
        if !self.can_attempt_focus_sync(min_interval).await {
            return self.get_sync_state().await;
        }

        let _ = self
            .run_sync_cycle_locked(&sync_lock, RemoteSource::Github, false, skip_media)
            .await;
        self.get_sync_state().await
    }

    pub async fn sync_on_resume_auto(&self, min_interval: Duration) -> SyncState {
        if !self.can_attempt_focus_sync(min_interval).await {
            return self.get_sync_state().await;
        }

        let sync_lock = self.sync_mutex.lock().await;
        if !self.can_attempt_focus_sync(min_interval).await {
            return self.get_sync_state().await;
        }

        let skip_media = self.should_skip_media_auto().await;
        let _ = self
            .run_sync_cycle_locked(&sync_lock, RemoteSource::Github, false, skip_media)
            .await;
        self.get_sync_state().await
    }

    pub async fn sync_before_background(&self, timeout: Duration, skip_media: bool) -> SyncState {
        if !self.can_attempt_background_sync_filtered(skip_media).await {
            return self.get_sync_state().await;
        }
        let app = self.clone();
        // Run sync in a spawned task so timeout drops only our wait handle and never aborts a partial pull before cache.rebuild().
        let mut handle = tokio::spawn(async move {
            let sync_lock = app.sync_mutex.lock().await;
            if !app.can_attempt_background_sync_filtered(skip_media).await {
                return;
            }
            let _ = app
                .run_sync_cycle_locked(&sync_lock, RemoteSource::Github, false, skip_media)
                .await;
        });
        tokio::select! {
            _ = &mut handle => {}
            _ = tokio::time::sleep(timeout) => {}
        }
        self.get_sync_state().await
    }

    pub async fn sync_before_background_auto(&self, timeout: Duration) -> SyncState {
        if !self.has_background_sync_preconditions().await {
            return self.get_sync_state().await;
        }
        let skip_media = self.should_skip_media_auto().await;
        if self.current_dirty_count_filtered(skip_media).await == 0 {
            return self.get_sync_state().await;
        }
        let app = self.clone();
        // Run sync in a spawned task so timeout drops only our wait handle and never aborts a partial pull before cache.rebuild().
        let mut handle = tokio::spawn(async move {
            let sync_lock = app.sync_mutex.lock().await;
            if !app.has_background_sync_preconditions().await {
                return;
            }
            let skip_media = app.should_skip_media_auto().await;
            if app.current_dirty_count_filtered(skip_media).await == 0 {
                return;
            }
            let _ = app
                .run_sync_cycle_locked(&sync_lock, RemoteSource::Github, false, skip_media)
                .await;
        });
        tokio::select! {
            _ = &mut handle => {}
            _ = tokio::time::sleep(timeout) => {}
        }
        self.get_sync_state().await
    }

    async fn can_attempt_focus_sync(&self, min_interval: Duration) -> bool {
        if self.sync_settings_target().await.is_none() {
            return false;
        }
        if self.sync_in_flight.load(Ordering::SeqCst) {
            return false;
        }
        {
            let st = self.sync_state.read().await;
            if matches!(
                st.status,
                SyncStatus::Unconfigured
                    | SyncStatus::Syncing
                    | SyncStatus::Conflict
                    | SyncStatus::BlockedSecrets
            ) {
                return false;
            }
        }
        !self.within_focus_throttle(min_interval)
    }

    pub async fn sync_on_focus(
        &self,
        min_interval: Duration,
    ) -> Result<Option<SyncState>, DomainError> {
        self.sync_on_focus_inner(RemoteSource::Github, min_interval)
            .await
    }

    pub async fn sync_on_focus_with_remote(
        &self,
        remote: Arc<dyn SyncRemote>,
        min_interval: Duration,
    ) -> Result<Option<SyncState>, DomainError> {
        self.sync_on_focus_inner(RemoteSource::Injected(remote), min_interval)
            .await
    }

    async fn sync_on_focus_inner(
        &self,
        remote_source: RemoteSource,
        min_interval: Duration,
    ) -> Result<Option<SyncState>, DomainError> {
        if !self.can_attempt_focus_sync(min_interval).await {
            return Ok(None);
        }

        let sync_lock = self.sync_mutex.lock().await;
        // Re-check under sync_mutex so concurrent focus calls do not run back-to-back.
        if !self.can_attempt_focus_sync(min_interval).await {
            return Ok(None);
        }

        let skip_media = self.should_skip_media_auto().await;
        match self
            .run_sync_cycle_locked(&sync_lock, remote_source, false, skip_media)
            .await
        {
            Ok(state) => Ok(Some(state)),
            Err(DomainError::AuthRequired(_)) => Ok(None),
            Err(err) if is_offline_error(&err) => Ok(Some(self.get_sync_state().await)),
            Err(err) => Err(err),
        }
    }

    pub async fn sync_before_close(&self, timeout: Duration) -> CloseSyncOutcome {
        self.sync_before_close_inner(RemoteSource::Github, timeout)
            .await
    }

    pub async fn sync_before_close_with_remote(
        &self,
        remote: Arc<dyn SyncRemote>,
        timeout: Duration,
    ) -> CloseSyncOutcome {
        self.sync_before_close_inner(RemoteSource::Injected(remote), timeout)
            .await
    }

    async fn sync_before_close_inner(
        &self,
        remote_source: RemoteSource,
        timeout: Duration,
    ) -> CloseSyncOutcome {
        if self.sync_settings_target().await.is_none() {
            return CloseSyncOutcome::AllowClose;
        }

        let current_status = self.sync_state.read().await.status;
        if matches!(
            current_status,
            SyncStatus::Unconfigured
                | SyncStatus::Offline
                | SyncStatus::Error
                | SyncStatus::Conflict
                | SyncStatus::BlockedSecrets
        ) {
            return CloseSyncOutcome::AllowClose;
        }

        let in_flight = self.sync_in_flight.load(Ordering::SeqCst);
        if !in_flight && current_status != SyncStatus::Syncing {
            let skip_media = self.should_skip_media_auto().await;
            if self.current_dirty_count_filtered(skip_media).await == 0 {
                return CloseSyncOutcome::AllowClose;
            }
        }

        let flush_fut = async {
            let sync_lock = self.sync_mutex.lock().await;
            if self.sync_settings_target().await.is_none() {
                return CloseSyncOutcome::AllowClose;
            }
            let state = self.sync_state.read().await.clone();
            if matches!(
                state.status,
                SyncStatus::Unconfigured | SyncStatus::Offline | SyncStatus::Error
            ) {
                return CloseSyncOutcome::AllowClose;
            }
            let pre = close_outcome_from_state(&state);
            if pre != CloseSyncOutcome::AllowClose {
                return pre;
            }
            let skip_media = self.should_skip_media_auto().await;
            if self.current_dirty_count_filtered(skip_media).await == 0 {
                return CloseSyncOutcome::AllowClose;
            }
            match self
                .run_sync_cycle_locked(&sync_lock, remote_source, false, skip_media)
                .await
            {
                Ok(next) => close_outcome_from_state(&next),
                Err(_) => CloseSyncOutcome::AllowClose,
            }
        };

        match tokio::time::timeout(timeout, flush_fut).await {
            Ok(outcome) => outcome,
            Err(_) => {
                // If timeout dropped our own in-flight future, finish any pending pull rebuild & restore state.
                if !self.sync_in_flight.load(Ordering::SeqCst) {
                    let rebuilt = {
                        let _guard = self.write_lock.lock().await;
                        let rt = self.runtime.read().await;
                        let pending = mize_domain::SyncStateStore::get_meta(
                            rt.cache.as_ref(),
                            mize_sync_github::META_CACHE_REBUILD_PENDING,
                        )
                        .await
                        .ok()
                        .flatten()
                        .as_deref()
                            == Some("1");
                        if pending && rt.cache.rebuild().await.is_ok() {
                            let rem = Self::reconcile_task_reminders_runtime(&rt)
                                .await
                                .unwrap_or(false);
                            let _ = mize_domain::SyncStateStore::set_meta(
                                rt.cache.as_ref(),
                                mize_sync_github::META_CACHE_REBUILD_PENDING,
                                "0",
                            )
                            .await;
                            Some((rt.root.clone(), rem))
                        } else {
                            None
                        }
                    };
                    if let Some((root, reminders_changed)) = rebuilt {
                        if self.current_root().await == root {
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
                    }

                    if self.sync_refresh_pending.swap(false, Ordering::SeqCst) {
                        self.refresh_sync_state_from_current_settings().await;
                    } else {
                        let dirty_count = self.current_dirty_count().await;
                        let mut st = self.sync_state.write().await;
                        if !self.sync_in_flight.load(Ordering::SeqCst)
                            && st.status == SyncStatus::Syncing
                        {
                            st.dirty_count = dirty_count;
                            st.status = if dirty_count > 0 {
                                SyncStatus::Dirty
                            } else {
                                SyncStatus::Idle
                            };
                            self.event_sink.emit(AppEvent::SyncStatus(st.clone()));
                        }
                    }
                }
                CloseSyncOutcome::AllowClose
            }
        }
    }

    async fn has_background_sync_preconditions(&self) -> bool {
        if self.sync_settings_target().await.is_none() || self.sync_in_flight.load(Ordering::SeqCst)
        {
            return false;
        }
        let status = self.sync_state.read().await.status;
        !matches!(
            status,
            SyncStatus::Unconfigured
                | SyncStatus::Conflict
                | SyncStatus::BlockedSecrets
                | SyncStatus::Syncing
        )
    }

    async fn can_attempt_background_sync_filtered(&self, skip_media: bool) -> bool {
        self.has_background_sync_preconditions().await
            && self.current_dirty_count_filtered(skip_media).await > 0
    }

    pub async fn sync_background_if_dirty(&self) {
        self.sync_background_if_dirty_inner(RemoteSource::Github)
            .await;
    }

    pub async fn sync_background_if_dirty_with_remote(&self, remote: Arc<dyn SyncRemote>) {
        self.sync_background_if_dirty_inner(RemoteSource::Injected(remote))
            .await;
    }

    async fn sync_background_if_dirty_inner(&self, remote_source: RemoteSource) {
        if !self.has_background_sync_preconditions().await {
            return;
        }
        let skip_media = self.should_skip_media_auto().await;
        if self.current_dirty_count_filtered(skip_media).await == 0 {
            return;
        }
        let sync_lock = self.sync_mutex.lock().await;
        if !self.has_background_sync_preconditions().await {
            return;
        }
        let skip_media = self.should_skip_media_auto().await;
        if self.current_dirty_count_filtered(skip_media).await == 0 {
            return;
        }
        let _ = self
            .run_sync_cycle_locked(&sync_lock, remote_source, false, skip_media)
            .await;
    }

    pub async fn is_auto_sync_ready(&self) -> Option<u64> {
        let s = self.settings.read().await;
        if !s.sync.enabled || s.sync.repo.trim().is_empty() {
            return None;
        }
        let sec = s.sync.auto_sync_sec.max(10);
        drop(s);
        if self.sync_in_flight.load(Ordering::SeqCst) {
            return None;
        }
        let status = self.sync_state.read().await.status;
        if matches!(
            status,
            SyncStatus::Unconfigured
                | SyncStatus::Syncing
                | SyncStatus::Conflict
                | SyncStatus::BlockedSecrets
        ) {
            return None;
        }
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
        Some(sec)
    }

    pub async fn should_skip_media_auto(&self) -> bool {
        let wifi_only = self.settings.read().await.sync.wifi_only_media;
        wifi_only && self.is_network_metered().await
    }
}

pub async fn run_auto_sync_loop(app: Arc<MizeApp>) {
    tokio::time::sleep(Duration::from_secs(2)).await;
    let _ = app.sync_on_focus(Duration::from_secs(30)).await;
    loop {
        app.auto_sync_notify.notified().await;
        let sec = {
            let s = app.settings.read().await;
            if !s.sync.enabled || s.sync.repo.trim().is_empty() {
                continue;
            }
            s.sync.auto_sync_sec.max(10)
        };
        tokio::time::sleep(Duration::from_secs(sec)).await;
        // Coalesce burst edits while sleeping.
        app.sync_background_if_dirty().await;
    }
}
