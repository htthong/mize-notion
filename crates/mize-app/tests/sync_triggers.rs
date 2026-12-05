use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use tempfile::TempDir;
use tokio::sync::Barrier;

use mize_app::{CloseSyncOutcome, InMemorySecretStore, MizeApp, NoopEventSink};
use mize_domain::{
    DomainError, GithubRepoSummary, GithubUserProfile, GithubVerifyResult, PendingFileChange,
    RemoteBranchHead, RemoteTreeEntry, RemoteTreeSnapshot, SecretStore, SettingsPatch, SyncRemote,
    SyncSettingsPatch, SyncStateStore, SyncStatus,
};
use mize_storage::SqliteIndexCache;
use mize_sync_github::{git_blob_sha1, is_synced_rel_path, META_CACHE_REBUILD_PENDING};

#[derive(Default)]
struct MockRemoteInner {
    commits: usize,
    branches: HashMap<String, RemoteBranchHead>,
    trees: HashMap<String, BTreeMap<String, String>>,
    blobs: HashMap<String, Vec<u8>>,
    pushed_log: Vec<(String, String)>,
    delay_ms: u64,
    fail_network: bool,
    conflict_on_sync: bool,
    fetch_tree_calls: usize,
    active_syncs: usize,
    max_active_syncs: usize,
}

struct ActiveSyncGuard<'a>(&'a Mutex<MockRemoteInner>);

impl Drop for ActiveSyncGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut st) = self.0.lock() {
            st.active_syncs = st.active_syncs.saturating_sub(1);
        }
    }
}

#[derive(Default)]
struct MockRemote {
    inner: Mutex<MockRemoteInner>,
}

impl MockRemote {
    fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn set_delay_ms(&self, delay_ms: u64) {
        self.inner.lock().unwrap().delay_ms = delay_ms;
    }

    fn set_fail_network(&self, fail: bool) {
        self.inner.lock().unwrap().fail_network = fail;
    }

    fn set_conflict_on_sync(&self, conflict: bool) {
        self.inner.lock().unwrap().conflict_on_sync = conflict;
    }

    fn fetch_tree_calls(&self) -> usize {
        self.inner.lock().unwrap().fetch_tree_calls
    }

    fn max_active_syncs(&self) -> usize {
        self.inner.lock().unwrap().max_active_syncs
    }

    fn pushed_log(&self) -> Vec<(String, String)> {
        self.inner.lock().unwrap().pushed_log.clone()
    }

    fn apply_conflict_mutation(st: &mut MockRemoteInner, branch: &str) {
        let Some(head) = st.branches.get(branch).cloned() else {
            return;
        };
        let mut tree = st.trees.get(&head.commit_sha).cloned().unwrap_or_default();
        let target_paths: Vec<String> = tree
            .keys()
            .filter(|p| p.starts_with("pages/") && p.ends_with("/main.md"))
            .cloned()
            .collect();
        if target_paths.is_empty() {
            return;
        }
        st.commits += 1;
        let commit_sha = format!("remote_conflict_commit_{}", st.commits);
        let tree_sha = format!("remote_conflict_tree_{}", st.commits);
        for path in target_paths {
            let content = format!(
                "---\nid: conflict\ntitle: Remote Conflict {}\n---\nremote diverging body {}\n",
                st.commits, st.commits
            )
            .into_bytes();
            let sha = git_blob_sha1(&path, &content);
            st.blobs.insert(sha.clone(), content);
            tree.insert(path, sha);
        }
        st.trees.insert(commit_sha.clone(), tree);
        st.branches.insert(
            branch.to_string(),
            RemoteBranchHead {
                commit_sha,
                tree_sha,
            },
        );
    }
}

#[async_trait]
impl SyncRemote for MockRemote {
    async fn get_current_user(&self) -> Result<GithubUserProfile, DomainError> {
        Ok(GithubUserProfile {
            login: "tester".to_string(),
            name: Some("Tester".to_string()),
            avatar_url: None,
        })
    }

    async fn create_repo(
        &self,
        name: &str,
        private: bool,
    ) -> Result<GithubRepoSummary, DomainError> {
        Ok(GithubRepoSummary {
            full_name: format!("tester/{name}"),
            private,
            default_branch: "main".to_string(),
            permissions_push: true,
        })
    }

    async fn list_user_repos(&self) -> Result<Vec<GithubRepoSummary>, DomainError> {
        Ok(vec![GithubRepoSummary {
            full_name: "user/mize-notes".to_string(),
            private: true,
            default_branch: "main".to_string(),
            permissions_push: true,
        }])
    }

    async fn verify_repo(
        &self,
        repo: &str,
        branch: &str,
    ) -> Result<GithubVerifyResult, DomainError> {
        let st = self.inner.lock().unwrap();
        let branch_exists = st.branches.contains_key(branch);
        Ok(GithubVerifyResult {
            ok: true,
            full_name: repo.to_string(),
            private: true,
            default_branch: "main".to_string(),
            branch_exists,
            is_empty: !branch_exists,
        })
    }

    async fn fetch_tree(
        &self,
        _repo: &str,
        branch: &str,
    ) -> Result<RemoteTreeSnapshot, DomainError> {
        let (delay_ms, fail_network) = {
            let mut st = self.inner.lock().unwrap();
            st.fetch_tree_calls += 1;
            st.active_syncs += 1;
            if st.active_syncs > st.max_active_syncs {
                st.max_active_syncs = st.active_syncs;
            }
            (st.delay_ms, st.fail_network)
        };
        let _guard = ActiveSyncGuard(&self.inner);

        if delay_ms > 0 {
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
        }
        if fail_network {
            return Err(DomainError::Network(
                "Lỗi kết nối GitHub: simulated offline".to_string(),
            ));
        }

        let mut st = self.inner.lock().unwrap();
        if st.conflict_on_sync {
            st.conflict_on_sync = false;
            Self::apply_conflict_mutation(&mut st, branch);
        }

        let Some(head) = st.branches.get(branch).cloned() else {
            return Ok(RemoteTreeSnapshot::default());
        };
        let tree = st.trees.get(&head.commit_sha).cloned().unwrap_or_default();
        let entries = tree
            .into_iter()
            .filter(|(p, _)| is_synced_rel_path(p))
            .map(|(path, sha)| {
                let size = st.blobs.get(&sha).map(|b| b.len() as u64).unwrap_or(0);
                RemoteTreeEntry { path, sha, size }
            })
            .collect();

        Ok(RemoteTreeSnapshot {
            head: Some(head),
            entries,
        })
    }

    async fn fetch_blob(&self, _repo: &str, sha: &str) -> Result<Vec<u8>, DomainError> {
        let st = self.inner.lock().unwrap();
        if st.fail_network {
            return Err(DomainError::Network(
                "Lỗi kết nối GitHub: simulated offline".to_string(),
            ));
        }
        st.blobs
            .get(sha)
            .cloned()
            .ok_or_else(|| DomainError::NotFound(format!("blob not found: {sha}")))
    }

    async fn push_commit(
        &self,
        repo: &str,
        branch: &str,
        parent: Option<&RemoteBranchHead>,
        changes: &[PendingFileChange],
        _message: &str,
    ) -> Result<RemoteBranchHead, DomainError> {
        let mut st = self.inner.lock().unwrap();
        if st.fail_network {
            return Err(DomainError::Network(
                "Lỗi kết nối GitHub: simulated offline".to_string(),
            ));
        }
        let cur_head = st.branches.get(branch).cloned();
        if parent.map(|p| p.commit_sha.as_str())
            != cur_head.as_ref().map(|h| h.commit_sha.as_str())
        {
            return Err(DomainError::NonFastForward(
                "Simulated non-fast-forward".to_string(),
            ));
        }
        let mut tree = cur_head
            .as_ref()
            .and_then(|h| st.trees.get(&h.commit_sha).cloned())
            .unwrap_or_default();
        for ch in changes {
            st.pushed_log.push((repo.to_string(), ch.path.clone()));
            match &ch.content {
                Some(bytes) => {
                    let sha = git_blob_sha1(&ch.path, bytes);
                    st.blobs.insert(sha.clone(), bytes.clone());
                    tree.insert(ch.path.clone(), sha);
                }
                None => {
                    tree.remove(&ch.path);
                }
            }
        }
        st.commits += 1;
        let commit_sha = format!("commit_{}", st.commits);
        let tree_sha = format!("tree_{}", st.commits);
        st.trees.insert(commit_sha.clone(), tree);
        let next = RemoteBranchHead {
            commit_sha,
            tree_sha,
        };
        st.branches.insert(branch.to_string(), next.clone());
        Ok(next)
    }
}

#[derive(Default)]
struct CountingSecretStore {
    inner: InMemorySecretStore,
    get_calls: AtomicUsize,
}

impl CountingSecretStore {
    fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn reset_get_calls(&self) {
        self.get_calls.store(0, Ordering::SeqCst);
    }

    fn get_calls(&self) -> usize {
        self.get_calls.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl SecretStore for CountingSecretStore {
    async fn get(&self, key: &str) -> Result<Option<String>, DomainError> {
        self.get_calls.fetch_add(1, Ordering::SeqCst);
        self.inner.get(key).await
    }

    async fn set(&self, key: &str, value: &str) -> Result<(), DomainError> {
        self.inner.set(key, value).await
    }

    async fn delete(&self, key: &str) -> Result<(), DomainError> {
        self.inner.delete(key).await
    }
}

async fn open_configured_app_with_secrets() -> (TempDir, Arc<CountingSecretStore>, MizeApp) {
    let tmp = TempDir::new().unwrap();
    let secrets = CountingSecretStore::new();
    let app = MizeApp::open(tmp.path(), secrets.clone(), Arc::new(NoopEventSink))
        .await
        .unwrap();
    app.save_settings(SettingsPatch {
        sync: Some(SyncSettingsPatch {
            enabled: Some(true),
            repo: Some("user/mize-notes".to_string()),
            branch: Some("main".to_string()),
            github_token: Some("ghp_mocktoken1234567890abcdef".to_string()),
            ..Default::default()
        }),
        ..Default::default()
    })
    .await
    .unwrap();
    (tmp, secrets, app)
}

async fn open_configured_app() -> (TempDir, MizeApp) {
    let (tmp, _secrets, app) = open_configured_app_with_secrets().await;
    (tmp, app)
}

#[tokio::test]
async fn sync_on_focus_respects_throttle_and_skips_conflict_or_blocked_secrets() {
    let (_tmp, app) = open_configured_app().await;
    let remote = MockRemote::new();

    let page = app.create_page("Focus Note", "root").await.unwrap();
    app.update_body(&page.id, "Initial body").await.unwrap();

    // First focus sync runs and returns SyncStatus::Idle.
    let first = app
        .sync_on_focus_with_remote(remote.clone(), Duration::from_secs(30))
        .await
        .unwrap();
    assert!(first.is_some());
    assert_eq!(first.unwrap().status, SyncStatus::Idle);
    assert_eq!(remote.fetch_tree_calls(), 1);

    // Immediate second call within min_interval (30s) is throttled -> Ok(None).
    let second = app
        .sync_on_focus_with_remote(remote.clone(), Duration::from_secs(30))
        .await
        .unwrap();
    assert!(second.is_none());
    assert_eq!(remote.fetch_tree_calls(), 1);

    // Trigger Conflict state, then ensure focus sync with 0s min_interval skips it.
    app.update_body(&page.id, "Local conflict edit").await.unwrap();
    remote.set_conflict_on_sync(true);
    let conflict_state = app
        .sync_now_with_remote(remote.clone(), false)
        .await
        .unwrap();
    assert_eq!(conflict_state.status, SyncStatus::Conflict);
    let calls_at_conflict = remote.fetch_tree_calls();

    let skipped_conflict = app
        .sync_on_focus_with_remote(remote.clone(), Duration::from_secs(0))
        .await
        .unwrap();
    assert!(skipped_conflict.is_none());
    assert_eq!(remote.fetch_tree_calls(), calls_at_conflict);

    // In a fresh workspace with BlockedSecrets, focus sync with 0s min_interval skips it.
    let (_tmp2, app2) = open_configured_app().await;
    let remote2 = MockRemote::new();
    let secret_page = app2.create_page("Secret Note", "root").await.unwrap();
    app2.update_body(&secret_page.id, "token: ghp_AbCdEf1234567890GhIjKl123456")
        .await
        .unwrap();
    let blocked_state = app2
        .sync_now_with_remote(remote2.clone(), false)
        .await
        .unwrap();
    assert_eq!(blocked_state.status, SyncStatus::BlockedSecrets);
    let calls_at_blocked = remote2.fetch_tree_calls();

    let skipped_blocked = app2
        .sync_on_focus_with_remote(remote2.clone(), Duration::from_secs(0))
        .await
        .unwrap();
    assert!(skipped_blocked.is_none());
    assert_eq!(remote2.fetch_tree_calls(), calls_at_blocked);
}

#[tokio::test]
async fn sync_before_close_fast_paths_when_unconfigured_offline_or_clean() {
    // 1. Unconfigured -> AllowClose (0 remote calls).
    let tmp_unconfigured = TempDir::new().unwrap();
    let unconfigured_app = MizeApp::open(
        tmp_unconfigured.path(),
        Arc::new(InMemorySecretStore::new()),
        Arc::new(NoopEventSink),
    )
    .await
    .unwrap();
    let remote_unconf = MockRemote::new();
    let outcome = unconfigured_app
        .sync_before_close_with_remote(remote_unconf.clone(), Duration::from_millis(200))
        .await;
    assert_eq!(outcome, CloseSyncOutcome::AllowClose);
    assert_eq!(remote_unconf.fetch_tree_calls(), 0);

    // 2. Synced clean (dirty_count == 0) -> AllowClose (0 additional remote calls).
    let (_tmp, app) = open_configured_app().await;
    let remote = MockRemote::new();
    let page = app.create_page("Clean Note", "root").await.unwrap();
    app.sync_now_with_remote(remote.clone(), false).await.unwrap();
    let calls_after_sync = remote.fetch_tree_calls();
    assert_eq!(
        app.sync_before_close_with_remote(remote.clone(), Duration::from_millis(200))
            .await,
        CloseSyncOutcome::AllowClose
    );
    assert_eq!(remote.fetch_tree_calls(), calls_after_sync);

    // 3. Offline state with local dirty edits -> AllowClose (0 remote calls).
    app.update_body(&page.id, "Offline edit").await.unwrap();
    remote.set_fail_network(true);
    let err = app.sync_now_with_remote(remote.clone(), false).await;
    assert!(err.is_err());
    assert_eq!(app.get_sync_state().await.status, SyncStatus::Offline);
    let calls_after_offline = remote.fetch_tree_calls();
    remote.set_fail_network(false);
    assert_eq!(
        app.sync_before_close_with_remote(remote.clone(), Duration::from_millis(200))
            .await,
        CloseSyncOutcome::AllowClose
    );
    assert_eq!(remote.fetch_tree_calls(), calls_after_offline);

    // 4a. Already Conflict -> AllowClose (0 remote calls, does not hold repeatedly).
    remote.set_conflict_on_sync(true);
    let conflict_state = app
        .sync_now_with_remote(remote.clone(), false)
        .await
        .unwrap();
    assert_eq!(conflict_state.status, SyncStatus::Conflict);
    let calls_after_conflict = remote.fetch_tree_calls();
    assert_eq!(
        app.sync_before_close_with_remote(remote.clone(), Duration::from_millis(200))
            .await,
        CloseSyncOutcome::AllowClose
    );
    assert_eq!(remote.fetch_tree_calls(), calls_after_conflict);

    // 4b. Already BlockedSecrets -> AllowClose (0 remote calls).
    let (_tmp2, app2) = open_configured_app().await;
    let remote2 = MockRemote::new();
    let secret_page = app2.create_page("Blocked Note", "root").await.unwrap();
    app2.update_body(&secret_page.id, "token: ghp_AbCdEf1234567890GhIjKl123456")
        .await
        .unwrap();
    let blocked = app2
        .sync_now_with_remote(remote2.clone(), false)
        .await
        .unwrap();
    assert_eq!(blocked.status, SyncStatus::BlockedSecrets);
    let calls_after_blocked = remote2.fetch_tree_calls();
    assert_eq!(
        app2.sync_before_close_with_remote(remote2.clone(), Duration::from_millis(200))
            .await,
        CloseSyncOutcome::AllowClose
    );
    assert_eq!(remote2.fetch_tree_calls(), calls_after_blocked);
}

#[tokio::test]
async fn sync_before_close_returns_allow_close_on_timeout_and_holds_on_new_conflict_or_secrets() {
    // 1. Dirty + MockRemote delay 500ms with timeout = 40ms -> AllowClose < 250ms & sync_in_flight reset.
    let (_tmp, app) = open_configured_app().await;
    let remote = MockRemote::new();
    let page = app.create_page("Timeout Note", "root").await.unwrap();
    remote.set_delay_ms(500);

    let start = Instant::now();
    let outcome = app
        .sync_before_close_with_remote(remote.clone(), Duration::from_millis(40))
        .await;
    let elapsed = start.elapsed();

    assert_eq!(outcome, CloseSyncOutcome::AllowClose);
    assert!(
        elapsed < Duration::from_millis(250),
        "close sync timed out too slowly: {elapsed:?}"
    );
    assert!(!app.is_sync_in_flight());
    assert_ne!(app.get_sync_state().await.status, SyncStatus::Syncing);

    // 2. Dirty + MockRemote triggers new conflict -> HoldForConflict.
    remote.set_delay_ms(0);
    app.sync_now_with_remote(remote.clone(), false).await.unwrap();
    app.update_body(&page.id, "Local edit before close")
        .await
        .unwrap();
    remote.set_conflict_on_sync(true);

    let conflict_outcome = app
        .sync_before_close_with_remote(remote.clone(), Duration::from_secs(2))
        .await;
    assert_eq!(conflict_outcome, CloseSyncOutcome::HoldForConflict);

    // 3. New page containing secret string + dirty -> HoldForSecrets.
    let (_tmp2, app2) = open_configured_app().await;
    let remote2 = MockRemote::new();
    let secret_page = app2.create_page("Secret On Close", "root").await.unwrap();
    app2.update_body(&secret_page.id, "key = ghp_AbCdEf1234567890GhIjKl123456")
        .await
        .unwrap();

    let secrets_outcome = app2
        .sync_before_close_with_remote(remote2.clone(), Duration::from_secs(2))
        .await;
    assert_eq!(secrets_outcome, CloseSyncOutcome::HoldForSecrets);
}

#[tokio::test]
async fn sync_in_flight_prevents_overlapping_sync_now_cycles() {
    let (_tmp, app) = open_configured_app().await;
    let remote = MockRemote::new();
    app.create_page("Concurrent Note", "root").await.unwrap();
    remote.set_delay_ms(60);

    let (res_a, res_b) = tokio::join!(
        app.sync_now_with_remote(remote.clone(), false),
        app.sync_now_with_remote(remote.clone(), false),
    );
    assert!(res_a.is_ok());
    assert!(res_b.is_ok());
    assert_eq!(remote.max_active_syncs(), 1);
    assert_eq!(remote.fetch_tree_calls(), 2);
    assert!(!app.is_sync_in_flight());
}

#[tokio::test]
async fn sync_on_focus_swallows_offline_error_and_sync_background_if_dirty_flushes_dirty() {
    let (_tmp, app) = open_configured_app().await;
    let remote = MockRemote::new();
    app.create_page("Background Note", "root").await.unwrap();

    // Network failure on focus sync yields Ok(Some(Offline)) without returning Err.
    remote.set_fail_network(true);
    let offline = app
        .sync_on_focus_with_remote(remote.clone(), Duration::from_secs(30))
        .await
        .unwrap();
    assert_eq!(offline.unwrap().status, SyncStatus::Offline);

    // Background dirty sync flushes dirty changes when online.
    remote.set_fail_network(false);
    let calls_before_bg = remote.fetch_tree_calls();
    app.sync_background_if_dirty_with_remote(remote.clone()).await;
    assert_eq!(remote.fetch_tree_calls(), calls_before_bg + 1);
    assert_eq!(app.get_sync_state().await.status, SyncStatus::Idle);

    // Calling again when clean performs 0 remote calls.
    app.sync_background_if_dirty_with_remote(remote.clone()).await;
    assert_eq!(remote.fetch_tree_calls(), calls_before_bg + 1);
}

#[tokio::test]
async fn focus_skips_and_close_timeout_preserves_other_in_flight_sync() {
    let (_tmp, raw_app) = open_configured_app().await;
    let app = Arc::new(raw_app);
    let remote = MockRemote::new();
    app.create_page("InFlight Note", "root").await.unwrap();
    remote.set_delay_ms(120);

    let bg_handle = tokio::spawn({
        let app = Arc::clone(&app);
        let remote = Arc::clone(&remote);
        async move { app.sync_now_with_remote(remote, false).await }
    });

    for _ in 0..100 {
        if app.is_sync_in_flight() && remote.fetch_tree_calls() >= 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(app.is_sync_in_flight());

    // Focus trigger must skip immediately when another sync is already in flight.
    let focus_res = app
        .sync_on_focus_with_remote(remote.clone(), Duration::from_secs(0))
        .await
        .unwrap();
    assert!(focus_res.is_none());
    assert_eq!(remote.fetch_tree_calls(), 1);

    // Close timeout while another sync is in flight returns AllowClose without clearing the other's flag.
    let close_res = app
        .sync_before_close_with_remote(remote.clone(), Duration::from_millis(20))
        .await;
    assert_eq!(close_res, CloseSyncOutcome::AllowClose);
    assert!(app.is_sync_in_flight());
    assert_eq!(remote.fetch_tree_calls(), 1);

    let bg_state = bg_handle.await.unwrap().unwrap();
    assert_eq!(bg_state.status, SyncStatus::Idle);
    assert!(!app.is_sync_in_flight());
}

#[tokio::test]
async fn fast_path_and_throttled_triggers_avoid_secret_store_reads() {
    // Unconfigured app: all triggers fast-path with 0 SecretStore reads.
    let tmp_unconf = TempDir::new().unwrap();
    let unconf_secrets = CountingSecretStore::new();
    let unconf_app = MizeApp::open(
        tmp_unconf.path(),
        unconf_secrets.clone(),
        Arc::new(NoopEventSink),
    )
    .await
    .unwrap();
    unconf_secrets.reset_get_calls();
    assert!(unconf_app
        .sync_on_focus(Duration::from_secs(30))
        .await
        .unwrap()
        .is_none());
    assert_eq!(
        unconf_app.sync_before_close(Duration::from_millis(200)).await,
        CloseSyncOutcome::AllowClose
    );
    unconf_app.sync_background_if_dirty().await;
    assert_eq!(unconf_secrets.get_calls(), 0);

    // Configured app: normal focus reads SecretStore exactly once; throttled/clean paths read 0 times.
    let (_tmp, secrets, app) = open_configured_app_with_secrets().await;
    let remote = MockRemote::new();
    let page = app.create_page("Secret Count Note", "root").await.unwrap();

    secrets.reset_get_calls();
    let synced = app
        .sync_on_focus_with_remote(remote.clone(), Duration::from_secs(30))
        .await
        .unwrap();
    assert!(synced.is_some());
    assert_eq!(secrets.get_calls(), 1);
    assert_eq!(remote.fetch_tree_calls(), 1);

    // Throttled sync_on_focus, clean sync_before_close, and clean sync_background_if_dirty: 0 SecretStore reads.
    secrets.reset_get_calls();
    assert!(app
        .sync_on_focus(Duration::from_secs(30))
        .await
        .unwrap()
        .is_none());
    assert_eq!(
        app.sync_before_close(Duration::from_millis(200)).await,
        CloseSyncOutcome::AllowClose
    );
    app.sync_background_if_dirty().await;
    assert_eq!(secrets.get_calls(), 0);

    // Offline state with dirty edits: sync_before_close fast-paths with 0 SecretStore reads.
    app.update_body(&page.id, "Dirty while offline").await.unwrap();
    remote.set_fail_network(true);
    assert!(app.sync_now_with_remote(remote.clone(), false).await.is_err());
    assert_eq!(app.get_sync_state().await.status, SyncStatus::Offline);
    secrets.reset_get_calls();
    assert_eq!(
        app.sync_before_close(Duration::from_millis(200)).await,
        CloseSyncOutcome::AllowClose
    );
    assert_eq!(secrets.get_calls(), 0);

    // Conflict state: sync_on_focus(0s), sync_before_close, and sync_background_if_dirty read 0 times.
    remote.set_fail_network(false);
    remote.set_conflict_on_sync(true);
    let conflict = app.sync_now_with_remote(remote.clone(), false).await.unwrap();
    assert_eq!(conflict.status, SyncStatus::Conflict);
    secrets.reset_get_calls();
    assert!(app
        .sync_on_focus(Duration::from_secs(0))
        .await
        .unwrap()
        .is_none());
    assert_eq!(
        app.sync_before_close(Duration::from_millis(200)).await,
        CloseSyncOutcome::AllowClose
    );
    app.sync_background_if_dirty().await;
    assert_eq!(secrets.get_calls(), 0);
}

#[tokio::test]
async fn sync_before_close_joins_in_flight_sync_clean_and_conflict_without_second_fetch() {
    // 1. Joining an in-flight sync that finishes clean -> AllowClose with 0 second fetch_tree calls.
    let (_tmp, secrets, raw_app) = open_configured_app_with_secrets().await;
    let app = Arc::new(raw_app);
    let remote = MockRemote::new();
    let page = app.create_page("Join Close Note", "root").await.unwrap();
    remote.set_delay_ms(60);

    let bg_clean = tokio::spawn({
        let app = Arc::clone(&app);
        let remote = Arc::clone(&remote);
        async move { app.sync_now_with_remote(remote, false).await }
    });

    for _ in 0..50 {
        if app.is_sync_in_flight() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(app.is_sync_in_flight());

    secrets.reset_get_calls();
    let outcome_clean = app
        .sync_before_close_with_remote(remote.clone(), Duration::from_secs(2))
        .await;
    assert_eq!(outcome_clean, CloseSyncOutcome::AllowClose);
    assert_eq!(remote.fetch_tree_calls(), 1);
    assert_eq!(secrets.get_calls(), 0);
    assert_eq!(bg_clean.await.unwrap().unwrap().status, SyncStatus::Idle);

    // 2. Joining an in-flight sync that finishes with Conflict -> HoldForConflict with 0 second fetch_tree calls.
    remote.set_delay_ms(0);
    app.update_body(&page.id, "Local conflict edit").await.unwrap();
    remote.set_conflict_on_sync(true);
    remote.set_delay_ms(60);

    let bg_conflict = tokio::spawn({
        let app = Arc::clone(&app);
        let remote = Arc::clone(&remote);
        async move { app.sync_now_with_remote(remote, false).await }
    });

    for _ in 0..50 {
        if app.is_sync_in_flight() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(app.is_sync_in_flight());

    secrets.reset_get_calls();
    let outcome_conflict = app
        .sync_before_close_with_remote(remote.clone(), Duration::from_secs(2))
        .await;
    assert_eq!(outcome_conflict, CloseSyncOutcome::HoldForConflict);
    assert_eq!(remote.fetch_tree_calls(), 2);
    assert_eq!(secrets.get_calls(), 0);
    assert_eq!(
        bg_conflict.await.unwrap().unwrap().status,
        SyncStatus::Conflict
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_sync_on_focus_calls_run_at_most_once_within_min_interval() {
    for _ in 0..5 {
        let (_tmp, secrets, raw_app) = open_configured_app_with_secrets().await;
        let app = Arc::new(raw_app);
        let remote = MockRemote::new();
        app.create_page("Concurrent Focus Note", "root")
            .await
            .unwrap();
        remote.set_delay_ms(25);
        secrets.reset_get_calls();

        let barrier = Arc::new(Barrier::new(2));
        let h1 = tokio::spawn({
            let app = Arc::clone(&app);
            let remote = Arc::clone(&remote);
            let barrier = Arc::clone(&barrier);
            async move {
                barrier.wait().await;
                app.sync_on_focus_with_remote(remote, Duration::from_secs(30))
                    .await
            }
        });
        let h2 = tokio::spawn({
            let app = Arc::clone(&app);
            let remote = Arc::clone(&remote);
            let barrier = Arc::clone(&barrier);
            async move {
                barrier.wait().await;
                app.sync_on_focus_with_remote(remote, Duration::from_secs(30))
                    .await
            }
        });

        let (r1, r2) = tokio::join!(h1, h2);
        let s1 = r1.unwrap().unwrap();
        let s2 = r2.unwrap().unwrap();
        let ran_count = usize::from(s1.is_some()) + usize::from(s2.is_some());
        assert_eq!(ran_count, 1);
        assert_eq!(remote.fetch_tree_calls(), 1);
        assert_eq!(remote.max_active_syncs(), 1);
        assert_eq!(secrets.get_calls(), 1);
    }
}

#[tokio::test]
async fn mobile_resume_and_background_fast_paths_avoid_secret_store_reads() {
    // Unconfigured app: sync_on_resume and sync_before_background read 0 secrets.
    let tmp_unconf = TempDir::new().unwrap();
    let unconf_secrets = CountingSecretStore::new();
    let unconf_app = MizeApp::open(
        tmp_unconf.path(),
        unconf_secrets.clone(),
        Arc::new(NoopEventSink),
    )
    .await
    .unwrap();
    unconf_secrets.reset_get_calls();
    assert_eq!(
        unconf_app
            .sync_on_resume(Duration::from_secs(30), false)
            .await
            .status,
        SyncStatus::Unconfigured
    );
    assert_eq!(
        unconf_app
            .sync_before_background(Duration::from_millis(200), false)
            .await
            .status,
        SyncStatus::Unconfigured
    );
    assert_eq!(unconf_secrets.get_calls(), 0);

    // Configured app: after one sync, throttled resume & clean background read 0 secrets.
    let (_tmp, secrets, app) = open_configured_app_with_secrets().await;
    let remote = MockRemote::new();
    app.create_page("Mobile Fast Path Note", "root")
        .await
        .unwrap();
    app.sync_now_with_remote(remote.clone(), false)
        .await
        .unwrap();
    secrets.reset_get_calls();
    assert_eq!(
        app.sync_on_resume(Duration::from_secs(30), false)
            .await
            .status,
        SyncStatus::Idle
    );
    assert_eq!(
        app.sync_before_background(Duration::from_millis(200), false)
            .await
            .status,
        SyncStatus::Idle
    );
    assert_eq!(secrets.get_calls(), 0);
}

#[tokio::test]
async fn missing_token_unconfigured_fast_paths_avoid_secret_store_reads() {
    let tmp = TempDir::new().unwrap();
    let secrets = CountingSecretStore::new();
    let app = MizeApp::open(tmp.path(), secrets.clone(), Arc::new(NoopEventSink))
        .await
        .unwrap();
    app.save_settings(SettingsPatch {
        sync: Some(SyncSettingsPatch {
            enabled: Some(true),
            repo: Some("user/mize-notes".to_string()),
            branch: Some("main".to_string()),
            ..Default::default()
        }),
        ..Default::default()
    })
    .await
    .unwrap();
    assert_eq!(app.get_sync_state().await.status, SyncStatus::Unconfigured);

    secrets.reset_get_calls();
    assert!(app
        .sync_on_focus(Duration::from_secs(30))
        .await
        .unwrap()
        .is_none());
    assert_eq!(
        app.sync_before_close(Duration::from_millis(200)).await,
        CloseSyncOutcome::AllowClose
    );
    app.sync_background_if_dirty().await;
    assert_eq!(
        app.sync_on_resume(Duration::from_secs(30), false)
            .await
            .status,
        SyncStatus::Unconfigured
    );
    assert_eq!(
        app.sync_before_background(Duration::from_millis(200), false)
            .await
            .status,
        SyncStatus::Unconfigured
    );
    assert!(app.is_auto_sync_ready().await.is_none());
    assert_eq!(secrets.get_calls(), 0);
}

#[tokio::test]
async fn set_no_sync_prunes_only_excluded_page_secret_warnings_and_skips_secret_store_on_mutations()
{
    let (_tmp, secrets, app) = open_configured_app_with_secrets().await;
    let remote = MockRemote::new();

    let page_a = app.create_page("Secret Note A", "root").await.unwrap();
    app.update_body(&page_a.id, "token: ghp_AbCdEf1234567890GhIjKl123456")
        .await
        .unwrap();
    let page_b = app.create_page("Secret Note B", "root").await.unwrap();
    app.update_body(&page_b.id, "api=sk-proj-AbCdEf1234567890XyZwVu1234")
        .await
        .unwrap();
    let page_safe = app.create_page("Safe Note", "root").await.unwrap();
    app.update_body(&page_safe.id, "hello").await.unwrap();

    let blocked = app.sync_now_with_remote(remote.clone(), false).await.unwrap();
    assert_eq!(blocked.status, SyncStatus::BlockedSecrets);
    assert!(blocked
        .secret_warnings
        .iter()
        .any(|f| f.page_id.as_deref() == Some(page_a.id.as_str())));
    assert!(blocked
        .secret_warnings
        .iter()
        .any(|f| f.page_id.as_deref() == Some(page_b.id.as_str())));

    secrets.reset_get_calls();
    app.set_no_sync(&page_a.id, true).await.unwrap();
    assert_eq!(secrets.get_calls(), 0);
    let after_a = app.get_sync_state().await;
    assert_eq!(after_a.status, SyncStatus::BlockedSecrets);
    assert!(!after_a
        .secret_warnings
        .iter()
        .any(|f| f.page_id.as_deref() == Some(page_a.id.as_str())));
    assert!(after_a
        .secret_warnings
        .iter()
        .any(|f| f.page_id.as_deref() == Some(page_b.id.as_str())));

    app.set_no_sync(&page_b.id, true).await.unwrap();
    assert_eq!(secrets.get_calls(), 0);
    let after_b = app.get_sync_state().await;
    assert!(after_b.secret_warnings.is_empty());
    assert_eq!(after_b.status, SyncStatus::Dirty);
    assert_eq!(after_b.dirty_count, 1);

    app.update_body(&page_safe.id, "updated").await.unwrap();
    assert_eq!(secrets.get_calls(), 0);
    assert_eq!(app.get_sync_state().await.status, SyncStatus::Dirty);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mid_sync_logout_and_data_dir_switch_are_never_overwritten_by_in_flight_sync() {
    // Part A: github_logout while sync_now_with_remote is in flight -> final status MUST be Unconfigured.
    let (_tmp_a, raw_app_a) = open_configured_app().await;
    let app_a = Arc::new(raw_app_a);
    let remote_a = MockRemote::new();
    app_a.create_page("Logout Race Note", "root").await.unwrap();
    remote_a.set_delay_ms(80);

    let h_a = tokio::spawn({
        let app = Arc::clone(&app_a);
        let remote = Arc::clone(&remote_a);
        async move { app.sync_now_with_remote(remote, false).await }
    });
    for _ in 0..50 {
        if app_a.is_sync_in_flight() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(app_a.is_sync_in_flight());
    app_a.github_logout().await.unwrap();
    let _ = h_a.await.unwrap();
    assert_eq!(app_a.get_sync_state().await.status, SyncStatus::Unconfigured);

    // Part B: Switching data_dir while sync_now_with_remote is in flight -> new empty workspace state is preserved.
    let (_tmp_b, raw_app_b) = open_configured_app().await;
    let app_b = Arc::new(raw_app_b);
    let remote_b = MockRemote::new();
    app_b.create_page("Dirty Old Workspace", "root").await.unwrap();
    remote_b.set_delay_ms(80);

    let h_b = tokio::spawn({
        let app = Arc::clone(&app_b);
        let remote = Arc::clone(&remote_b);
        async move { app.sync_now_with_remote(remote, false).await }
    });
    for _ in 0..50 {
        if app_b.is_sync_in_flight() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(app_b.is_sync_in_flight());

    let new_data_dir = TempDir::new().unwrap();
    app_b
        .save_settings(SettingsPatch {
            data_dir: Some(new_data_dir.path().to_string_lossy().into_owned()),
            ..Default::default()
        })
        .await
        .unwrap();
    let _ = h_b.await.unwrap();
    let final_b = app_b.get_sync_state().await;
    assert_eq!(final_b.dirty_count, 0);
    assert!(final_b.last_sync_at.is_none());
}

#[tokio::test]
async fn workspace_open_rebuilds_cache_when_cache_rebuild_pending_flag_is_set() {
    let dir = TempDir::new().unwrap();
    let secrets = Arc::new(InMemorySecretStore::new());
    let app = MizeApp::open(dir.path(), secrets.clone(), Arc::new(NoopEventSink))
        .await
        .unwrap();
    app.create_page("Existing Page", "root").await.unwrap();
    let root = app.current_root().await;
    drop(app);

    // Simulate an interrupted pull that wrote a page file to disk and set cache_rebuild_pending = "1"
    let stray_dir = root.join("pages/crash-pulled_c999");
    std::fs::create_dir_all(&stray_dir).unwrap();
    std::fs::write(
        stray_dir.join("main.md"),
        "---\nid: c999\ntitle: Pulled Before Crash\nparentId: root\ncreated: 2026-12-01T00:00:00Z\nupdated: 2026-12-01T00:00:00Z\n---\nrecovered body\n",
    )
    .unwrap();
    let cache = SqliteIndexCache::open(&root).unwrap();
    SyncStateStore::set_meta(&cache, META_CACHE_REBUILD_PENDING, "1")
        .await
        .unwrap();
    drop(cache);

    let reopened = MizeApp::open(dir.path(), secrets, Arc::new(NoopEventSink))
        .await
        .unwrap();
    let view = reopened.list_pages(None).await.unwrap();
    assert!(view.pages.iter().any(|p| p.id == "c999"));
    let cache_after = SqliteIndexCache::open(&root).unwrap();
    assert_eq!(
        SyncStateStore::get_meta(&cache_after, META_CACHE_REBUILD_PENDING)
            .await
            .unwrap()
            .as_deref(),
        Some("0")
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn queued_sync_aborts_without_touching_new_workspace_when_data_dir_and_repo_switch_under_write_lock(
) {
    let tmp = TempDir::new().unwrap();
    let vault_b_dir = TempDir::new().unwrap();
    std::fs::create_dir_all(vault_b_dir.path().join("pages/vault-b_b111")).unwrap();
    std::fs::write(
        vault_b_dir.path().join("pages/vault-b_b111/main.md"),
        "---\nid: b111\ntitle: Vault B Secret Note\nparentId: root\ncreated: 2026-12-01T00:00:00Z\nupdated: 2026-12-01T00:00:00Z\n---\nvault b content\n",
    )
    .unwrap();

    let secrets = Arc::new(InMemorySecretStore::new());
    let app = Arc::new(
        MizeApp::open(tmp.path(), secrets, Arc::new(NoopEventSink))
            .await
            .unwrap(),
    );
    app.save_settings(SettingsPatch {
        sync: Some(SyncSettingsPatch {
            enabled: Some(true),
            repo: Some("user/vault-a".to_string()),
            branch: Some("main".to_string()),
            github_token: Some("ghp_mocktoken1234567890abcdef".to_string()),
            ..Default::default()
        }),
        ..Default::default()
    })
    .await
    .unwrap();
    app.create_page("Vault A Note", "root").await.unwrap();

    let remote_a = MockRemote::new();
    remote_a.set_delay_ms(80);
    let remote_check = MockRemote::new();

    // h1 acquires sync_mutex + write_lock (holding write_lock during remote_a's delay)
    let h1 = tokio::spawn({
        let app = Arc::clone(&app);
        let remote = Arc::clone(&remote_a);
        async move { app.sync_now_with_remote(remote, false).await }
    });
    for _ in 0..50 {
        if app.is_sync_in_flight() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(app.is_sync_in_flight());

    // Queue h2 on sync_mutex while concurrently switching data_dir -> vault_b_dir and repo -> user/vault-b
    let h2 = tokio::spawn({
        let app = Arc::clone(&app);
        let remote = Arc::clone(&remote_check);
        async move { app.sync_now_with_remote(remote, false).await }
    });
    tokio::task::yield_now().await;
    app.save_settings(SettingsPatch {
        data_dir: Some(vault_b_dir.path().to_string_lossy().into_owned()),
        sync: Some(SyncSettingsPatch {
            enabled: Some(true),
            repo: Some("user/vault-b".to_string()),
            branch: Some("main".to_string()),
            ..Default::default()
        }),
        ..Default::default()
    })
    .await
    .unwrap();

    let _ = h1.await.unwrap();
    let _ = h2.await.unwrap();

    assert!(remote_a
        .pushed_log()
        .iter()
        .all(|(r, p)| r == "user/vault-a" && !p.contains("vault-b_b111")));
    assert!(remote_check
        .pushed_log()
        .iter()
        .all(|(r, p)| {
            !(r == "user/vault-a" && p.contains("vault-b_b111"))
                && !(r == "user/vault-b" && p.contains("vault-a-note"))
        }));
    assert_eq!(app.get_sync_state().await.repo.as_deref(), Some("user/vault-b"));
}

#[tokio::test]
async fn switching_repo_target_counts_local_files_as_dirty_for_triggers_and_mutations() {
    let (_tmp, app) = open_configured_app().await;
    let normal = app.create_page("Syncable Note", "root").await.unwrap();
    let excluded = app.create_page("Private Note", "root").await.unwrap();
    app.set_no_sync(&excluded.id, true).await.unwrap();

    let remote_a = MockRemote::new();
    let synced = app.sync_now_with_remote(remote_a.clone(), false).await.unwrap();
    assert_eq!(synced.status, SyncStatus::Idle);
    assert_eq!(synced.dirty_count, 0);

    // Switch target to user/repo-b with whitespace around branch name.
    app.save_settings(SettingsPatch {
        sync: Some(SyncSettingsPatch {
            enabled: Some(true),
            repo: Some("user/repo-b".to_string()),
            branch: Some(" main ".to_string()),
            ..Default::default()
        }),
        ..Default::default()
    })
    .await
    .unwrap();

    let switched = app.get_sync_state().await;
    assert_eq!(switched.status, SyncStatus::Dirty);
    assert_eq!(switched.dirty_count, 2);
    assert_eq!(switched.repo.as_deref(), Some("user/repo-b"));
    assert_eq!(switched.branch, "main");

    // Local mutation on an excluded page runs notify_workspace_mutated and MUST keep dirty_count > 0.
    app.update_body(&excluded.id, "updated private body").await.unwrap();
    let after_mut = app.get_sync_state().await;
    assert_eq!(after_mut.status, SyncStatus::Dirty);
    assert_eq!(after_mut.dirty_count, 2);

    // Background sync trigger must NOT fast-path out against repo-a's old sync_files.
    let remote_b = MockRemote::new();
    app.sync_background_if_dirty_with_remote(remote_b.clone()).await;

    let pushed = remote_b.pushed_log();
    assert!(pushed
        .iter()
        .any(|(r, p)| r == "user/repo-b" && p.contains(&normal.id)));
    assert!(!pushed.iter().any(|(_, p)| p.contains(&excluded.id)));
    assert_eq!(app.get_sync_state().await.status, SyncStatus::Idle);
}
