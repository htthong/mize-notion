use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use tempfile::TempDir;
use tokio::sync::Notify;

use mize_app::{InMemorySecretStore, MizeApp};
use mize_domain::{
    AppEvent, DomainError, EventSink, GithubRepoSummary, GithubUserProfile, GithubVerifyResult,
    PageVersionEntry, PendingFileChange, RemoteBranchHead, RemoteTreeSnapshot, SettingsPatch,
    SyncRemote, SyncSettingsPatch, SyncStatus,
};

#[derive(Default)]
struct RecordingEventSink {
    events: Mutex<Vec<AppEvent>>,
}

impl RecordingEventSink {
    fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn take_events(&self) -> Vec<AppEvent> {
        let mut guard = self.events.lock().unwrap();
        std::mem::take(&mut *guard)
    }

    fn clear(&self) {
        self.events.lock().unwrap().clear();
    }
}

impl EventSink for RecordingEventSink {
    fn emit(&self, event: AppEvent) {
        self.events.lock().unwrap().push(event);
    }
}

struct FetchPauseHook {
    entered: Arc<Notify>,
    release: Arc<Notify>,
}

#[derive(Default)]
struct MockHistoryRemoteInner {
    commits_by_path: HashMap<String, Vec<PageVersionEntry>>,
    files_by_key: HashMap<(String, String), Vec<u8>>,
    list_calls: Vec<(String, String, String, usize)>,
    fetch_calls: Vec<(String, String, String)>,
    fail_network: bool,
    pause_hook: Option<FetchPauseHook>,
}

#[derive(Default)]
struct MockHistoryRemote {
    inner: Mutex<MockHistoryRemoteInner>,
}

impl MockHistoryRemote {
    fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn set_commits(&self, rel_path: &str, commits: Vec<PageVersionEntry>) {
        self.inner
            .lock()
            .unwrap()
            .commits_by_path
            .insert(rel_path.to_string(), commits);
    }

    fn set_file_at_commit(&self, sha: &str, rel_path: &str, bytes: Vec<u8>) {
        self.inner
            .lock()
            .unwrap()
            .files_by_key
            .insert((sha.to_string(), rel_path.to_string()), bytes);
    }

    fn set_pause_hook(&self, entered: Arc<Notify>, release: Arc<Notify>) {
        self.inner.lock().unwrap().pause_hook = Some(FetchPauseHook { entered, release });
    }

    fn list_calls(&self) -> Vec<(String, String, String, usize)> {
        self.inner.lock().unwrap().list_calls.clone()
    }

    fn fetch_calls(&self) -> Vec<(String, String, String)> {
        self.inner.lock().unwrap().fetch_calls.clone()
    }
}

#[async_trait]
impl SyncRemote for MockHistoryRemote {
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
        _branch: &str,
    ) -> Result<GithubVerifyResult, DomainError> {
        Ok(GithubVerifyResult {
            ok: true,
            full_name: repo.to_string(),
            private: true,
            default_branch: "main".to_string(),
            branch_exists: true,
            is_empty: false,
        })
    }

    async fn fetch_tree(
        &self,
        _repo: &str,
        _branch: &str,
    ) -> Result<RemoteTreeSnapshot, DomainError> {
        Ok(RemoteTreeSnapshot::default())
    }

    async fn fetch_blob(&self, _repo: &str, sha: &str) -> Result<Vec<u8>, DomainError> {
        Err(DomainError::NotFound(format!("blob not found: {sha}")))
    }

    async fn push_commit(
        &self,
        _repo: &str,
        _branch: &str,
        _parent: Option<&RemoteBranchHead>,
        _changes: &[PendingFileChange],
        _message: &str,
    ) -> Result<RemoteBranchHead, DomainError> {
        Ok(RemoteBranchHead {
            commit_sha: "commit_1".to_string(),
            tree_sha: "tree_1".to_string(),
        })
    }

    async fn list_file_commits(
        &self,
        repo: &str,
        branch: &str,
        rel_path: &str,
        limit: usize,
    ) -> Result<Vec<PageVersionEntry>, DomainError> {
        let mut st = self.inner.lock().unwrap();
        st.list_calls.push((
            repo.to_string(),
            branch.to_string(),
            rel_path.to_string(),
            limit,
        ));
        if st.fail_network {
            return Err(DomainError::Network("simulated offline".to_string()));
        }
        let mut entries = st
            .commits_by_path
            .get(rel_path)
            .cloned()
            .unwrap_or_default();
        entries.truncate(limit);
        Ok(entries)
    }

    async fn fetch_file_at_commit(
        &self,
        repo: &str,
        commit_sha: &str,
        rel_path: &str,
    ) -> Result<Vec<u8>, DomainError> {
        let hook = {
            let mut st = self.inner.lock().unwrap();
            st.fetch_calls.push((
                repo.to_string(),
                commit_sha.to_string(),
                rel_path.to_string(),
            ));
            st.pause_hook.take()
        };

        if let Some(hook) = hook {
            hook.entered.notify_one();
            hook.release.notified().await;
        }

        let st = self.inner.lock().unwrap();
        if st.fail_network {
            return Err(DomainError::Network("simulated offline".to_string()));
        }
        st.files_by_key
            .get(&(commit_sha.to_string(), rel_path.to_string()))
            .cloned()
            .ok_or_else(|| {
                DomainError::NotFound(format!("version not found: {commit_sha} @ {rel_path}"))
            })
    }
}

async fn open_configured_app() -> (TempDir, Arc<RecordingEventSink>, MizeApp) {
    let tmp = TempDir::new().unwrap();
    let secrets = Arc::new(InMemorySecretStore::new());
    let sink = RecordingEventSink::new();
    let app = MizeApp::open(tmp.path(), secrets, sink.clone())
        .await
        .unwrap();
    app.save_settings(SettingsPatch {
        sync: Some(SyncSettingsPatch {
            enabled: Some(true),
            repo: Some("user/mize-notes".to_string()),
            branch: Some("feature/notes".to_string()),
            github_token: Some("ghp_mocktoken1234567890abcdef".to_string()),
            ..Default::default()
        }),
        ..Default::default()
    })
    .await
    .unwrap();
    sink.clear();
    (tmp, sink, app)
}

fn sample_entry(sha: &str, msg: &str) -> PageVersionEntry {
    PageVersionEntry {
        commit_sha: sha.to_string(),
        short_sha: sha.chars().take(7).collect(),
        message: msg.to_string(),
        author_name: "Alice".to_string(),
        committed_at: "2026-01-01T10:00:00Z".to_string(),
        html_url: Some(format!("https://github.com/user/mize-notes/commit/{sha}")),
    }
}

#[tokio::test]
async fn list_page_versions_passes_exact_rel_path_branch_and_clamped_limit() {
    let (_tmp, _sink, app) = open_configured_app().await;
    let remote = MockHistoryRemote::new();

    let page = app.create_page("History Target", "root").await.unwrap();
    let expected_rel_path = format!("pages/{}/main.md", page.folder);
    remote.set_commits(
        &expected_rel_path,
        vec![
            sample_entry("a1b2c3d4e5f60001", "latest commit"),
            sample_entry("a1b2c3d4e5f60002", "initial commit"),
        ],
    );

    let default_res = app
        .list_page_versions_with_remote(remote.clone(), &page.id, None)
        .await
        .unwrap();
    assert_eq!(default_res.len(), 2);
    assert_eq!(default_res[0].commit_sha, "a1b2c3d4e5f60001");

    let _ = app
        .list_page_versions_with_remote(remote.clone(), &page.id, Some(0))
        .await
        .unwrap();
    let _ = app
        .list_page_versions_with_remote(remote.clone(), &page.id, Some(200))
        .await
        .unwrap();
    let _ = app
        .list_page_versions_with_remote(remote.clone(), &page.id, Some(12))
        .await
        .unwrap();

    assert_eq!(
        remote.list_calls(),
        vec![
            (
                "user/mize-notes".to_string(),
                "feature/notes".to_string(),
                expected_rel_path.clone(),
                30,
            ),
            (
                "user/mize-notes".to_string(),
                "feature/notes".to_string(),
                expected_rel_path.clone(),
                1,
            ),
            (
                "user/mize-notes".to_string(),
                "feature/notes".to_string(),
                expected_rel_path.clone(),
                50,
            ),
            (
                "user/mize-notes".to_string(),
                "feature/notes".to_string(),
                expected_rel_path,
                12,
            ),
        ]
    );
}

#[tokio::test]
async fn history_operations_reject_no_sync_unknown_page_and_unconfigured_sync() {
    let (_tmp, _sink, app) = open_configured_app().await;
    let remote = MockHistoryRemote::new();

    let no_sync_page = app.create_page("Private Page", "root").await.unwrap();
    app.set_no_sync(&no_sync_page.id, true).await.unwrap();

    // 1. no_sync = true -> DomainError::Validation across all 3 operations.
    assert!(matches!(
        app.list_page_versions_with_remote(remote.clone(), &no_sync_page.id, None)
            .await,
        Err(DomainError::Validation(_))
    ));
    assert!(matches!(
        app.get_page_version_diff_with_remote(remote.clone(), &no_sync_page.id, "a1b2c3d4")
            .await,
        Err(DomainError::Validation(_))
    ));
    assert!(matches!(
        app.restore_page_version_with_remote(remote.clone(), &no_sync_page.id, "a1b2c3d4")
            .await,
        Err(DomainError::Validation(_))
    ));

    // 2. Unknown page ID -> DomainError::NotFound across all 3 operations.
    assert!(matches!(
        app.list_page_versions_with_remote(remote.clone(), "missing_id", None)
            .await,
        Err(DomainError::NotFound(_))
    ));
    assert!(matches!(
        app.get_page_version_diff_with_remote(remote.clone(), "missing_id", "a1b2c3d4")
            .await,
        Err(DomainError::NotFound(_))
    ));
    assert!(matches!(
        app.restore_page_version_with_remote(remote.clone(), "missing_id", "a1b2c3d4")
            .await,
        Err(DomainError::NotFound(_))
    ));

    // 3. Empty page ID and invalid SHA -> DomainError::Validation.
    assert!(matches!(
        app.list_page_versions_with_remote(remote.clone(), "   ", None)
            .await,
        Err(DomainError::Validation(_))
    ));
    assert!(matches!(
        app.get_page_version_diff_with_remote(remote.clone(), &no_sync_page.id, "bad_sha!")
            .await,
        Err(DomainError::Validation(_))
    ));
    assert!(matches!(
        app.restore_page_version_with_remote(remote.clone(), &no_sync_page.id, "bad")
            .await,
        Err(DomainError::Validation(_))
    ));

    // 4. Unconfigured sync -> DomainError::Validation across all 3 operations.
    let tmp_unconf = TempDir::new().unwrap();
    let unconf_app = MizeApp::open(
        tmp_unconf.path(),
        Arc::new(InMemorySecretStore::new()),
        RecordingEventSink::new(),
    )
    .await
    .unwrap();
    let unconf_page = unconf_app.create_page("Unconfigured", "root").await.unwrap();

    assert!(matches!(
        unconf_app
            .list_page_versions_with_remote(remote.clone(), &unconf_page.id, None)
            .await,
        Err(DomainError::Validation(_))
    ));
    assert!(matches!(
        unconf_app
            .get_page_version_diff_with_remote(remote.clone(), &unconf_page.id, "a1b2c3d4")
            .await,
        Err(DomainError::Validation(_))
    ));
    assert!(matches!(
        unconf_app
            .restore_page_version_with_remote(remote.clone(), &unconf_page.id, "a1b2c3d4")
            .await,
        Err(DomainError::Validation(_))
    ));

    assert!(remote.list_calls().is_empty());
    assert!(remote.fetch_calls().is_empty());

    // 5. Missing on-disk main.md for diff -> DomainError::NotFound (without remote call).
    let (tmp_missing, _sink_m, missing_app) = open_configured_app().await;
    let ghost = missing_app.create_page("Ghost On Disk", "root").await.unwrap();
    std::fs::remove_file(
        tmp_missing
            .path()
            .join("pages")
            .join(&ghost.folder)
            .join("main.md"),
    )
    .unwrap();
    assert!(matches!(
        missing_app
            .get_page_version_diff_with_remote(remote.clone(), &ghost.id, "a1b2c3d4")
            .await,
        Err(DomainError::NotFound(_))
    ));
    assert!(remote.fetch_calls().is_empty());

    // 6. Public methods require GitHub token when sync is enabled without token.
    let tmp_notok = TempDir::new().unwrap();
    let notok_app = MizeApp::open(
        tmp_notok.path(),
        Arc::new(InMemorySecretStore::new()),
        RecordingEventSink::new(),
    )
    .await
    .unwrap();
    notok_app
        .save_settings(SettingsPatch {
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
    let notok_page = notok_app.create_page("No Token", "root").await.unwrap();
    assert!(matches!(
        notok_app.list_page_versions(&notok_page.id, None).await,
        Err(DomainError::AuthRequired(_))
    ));
    assert!(matches!(
        notok_app
            .get_page_version_diff(&notok_page.id, "a1b2c3d4")
            .await,
        Err(DomainError::AuthRequired(_))
    ));
    assert!(matches!(
        notok_app
            .restore_page_version(&notok_page.id, "a1b2c3d4")
            .await,
        Err(DomainError::AuthRequired(_))
    ));
}

#[tokio::test]
async fn get_page_version_diff_compares_disk_main_md_against_remote_commit() {
    let (_tmp, _sink, app) = open_configured_app().await;
    let remote = MockHistoryRemote::new();

    let page = app.create_page("Current Title", "root").await.unwrap();
    app.update_body(&page.id, "line 1\nline 2 current\n")
        .await
        .unwrap();

    let rel_path = format!("pages/{}/main.md", page.folder);
    let historical_md = format!(
        "---\nid: '{}'\ntitle: Old Title\nparentId: root\ncreated: 2026-01-01T00:00:00Z\nupdated: 2026-01-01T00:00:00Z\n---\nline 1\nline 2 old\nline 3 added\n",
        page.id
    );
    remote.set_file_at_commit("deadbeef1234", &rel_path, historical_md.into_bytes());

    let diff_view = app
        .get_page_version_diff_with_remote(remote.clone(), &page.id, " deadbeef1234 ")
        .await
        .unwrap();

    assert_eq!(diff_view.commit_sha, "deadbeef1234");
    assert_eq!(diff_view.path, rel_path);
    assert_eq!(diff_view.current_title, "Current Title");
    assert_eq!(diff_view.current_body, "line 1\nline 2 current\n");
    assert_eq!(diff_view.version_title, "Old Title");
    assert_eq!(diff_view.version_body, "line 1\nline 2 old\nline 3 added\n");
    assert_eq!(diff_view.stats.added, 2);
    assert_eq!(diff_view.stats.removed, 1);
    assert!(!diff_view.diff.is_empty());
    assert_eq!(
        remote.fetch_calls(),
        vec![(
            "user/mize-notes".to_string(),
            "deadbeef1234".to_string(),
            rel_path,
        )]
    );
}

#[tokio::test]
async fn restore_page_version_restores_title_and_body_preserving_folder_sets_dirty_and_emits_event() {
    let (tmp, sink, app) = open_configured_app().await;
    let remote = MockHistoryRemote::new();

    let page = app.create_page("Original Folder Title", "root").await.unwrap();
    let original_folder = page.folder.clone();
    app.rename_page(&page.id, "Current Changed Title", false)
        .await
        .unwrap();
    app.update_body(&page.id, "Current body\n").await.unwrap();

    // Sync once so SyncStatus becomes Idle before restore.
    let synced = app.sync_now_with_remote(remote.clone(), false).await.unwrap();
    assert_eq!(synced.status, SyncStatus::Idle);
    sink.clear();

    let rel_path = format!("pages/{original_folder}/main.md");
    let historical_md = format!(
        "---\nid: '{}'\ntitle: Historical Restored Title\nparentId: root\ncreated: 2026-01-01T00:00:00Z\nupdated: 2026-01-01T00:00:00Z\n---\nRestored line 1\nRestored line 2\n",
        page.id
    );
    remote.set_file_at_commit("cafe0001", &rel_path, historical_md.into_bytes());

    let detail = app
        .restore_page_version_with_remote(remote.clone(), &page.id, "cafe0001")
        .await
        .unwrap();

    assert_eq!(detail.meta.title, "Historical Restored Title");
    assert_eq!(detail.body, "Restored line 1\nRestored line 2\n");

    // Folder path MUST stay unchanged even though title changed.
    let view = app.list_pages(None).await.unwrap();
    let meta = view.pages.iter().find(|p| p.id == page.id).unwrap();
    assert_eq!(meta.folder, original_folder);
    assert_eq!(meta.title, "Historical Restored Title");
    assert!(tmp
        .path()
        .join("pages")
        .join(&original_folder)
        .join("main.md")
        .is_file());

    // Sync state MUST become Dirty and PagesChanged { reason: "history-restore" } emitted.
    let sync_state = app.get_sync_state().await;
    assert_eq!(sync_state.status, SyncStatus::Dirty);
    assert!(sync_state.dirty_count >= 1);

    let events = sink.take_events();
    assert!(events.iter().any(|ev| {
        matches!(
            ev,
            AppEvent::PagesChanged { reason, touched_ids }
                if reason == "history-restore" && touched_ids == &vec![page.id.clone()]
        )
    }));
}

#[tokio::test]
async fn restore_page_version_handles_plain_markdown_and_rejects_non_utf8() {
    let (_tmp, _sink, app) = open_configured_app().await;
    let remote = MockHistoryRemote::new();

    let page = app.create_page("Preserved Title", "root").await.unwrap();
    app.update_body(&page.id, "Before restore\n").await.unwrap();
    let rel_path = format!("pages/{}/main.md", page.folder);

    // 1. Historical commit without frontmatter preserves current title and restores body.
    remote.set_file_at_commit(
        "a0000001",
        &rel_path,
        b"# Plain Markdown\nNo frontmatter here\n".to_vec(),
    );
    let detail = app
        .restore_page_version_with_remote(remote.clone(), &page.id, "a0000001")
        .await
        .unwrap();
    assert_eq!(detail.meta.title, "Preserved Title");
    assert_eq!(detail.body, "# Plain Markdown\nNo frontmatter here\n");

    // 2. Non-UTF8 payload is rejected cleanly without mutating the page.
    remote.set_file_at_commit("b0000002", &rel_path, vec![0xff, 0xfe, 0x00, 0x80]);
    let err = app
        .restore_page_version_with_remote(remote, &page.id, "b0000002")
        .await
        .unwrap_err();
    assert!(matches!(err, DomainError::Validation(_)));

    let after = app.get_page(&page.id).await.unwrap().unwrap();
    assert_eq!(after.meta.title, "Preserved Title");
    assert_eq!(after.body, "# Plain Markdown\nNo frontmatter here\n");
}

#[tokio::test]
async fn restore_page_version_does_not_hold_write_lock_during_remote_fetch() {
    let (_tmp, _sink, raw_app) = open_configured_app().await;
    let app = Arc::new(raw_app);
    let remote = MockHistoryRemote::new();

    let page = app.create_page("Lock Ordering Page", "root").await.unwrap();
    let rel_path = format!("pages/{}/main.md", page.folder);
    let historical_md = format!(
        "---\nid: '{}'\ntitle: Restored After Concurrent Write\nparentId: root\ncreated: 2026-01-01T00:00:00Z\nupdated: 2026-01-01T00:00:00Z\n---\nRestored concurrently\n",
        page.id
    );
    remote.set_file_at_commit("abc12345", &rel_path, historical_md.into_bytes());

    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    remote.set_pause_hook(entered.clone(), release.clone());

    let restore_handle = tokio::spawn({
        let app = Arc::clone(&app);
        let remote = Arc::clone(&remote);
        let page_id = page.id.clone();
        async move {
            app.restore_page_version_with_remote(remote, &page_id, "abc12345")
                .await
        }
    });

    tokio::time::timeout(Duration::from_secs(2), entered.notified())
        .await
        .expect("restore task should enter fetch_file_at_commit");

    // While restore is suspended in remote network I/O, write_lock MUST NOT be held.
    let concurrent = tokio::time::timeout(
        Duration::from_secs(1),
        app.create_page("Concurrent Page", "root"),
    )
    .await
    .expect("create_page must not block on write_lock while restore fetches from remote")
    .unwrap();
    assert_eq!(concurrent.title, "Concurrent Page");

    release.notify_one();
    let restored = restore_handle.await.unwrap().unwrap();
    assert_eq!(restored.meta.title, "Restored After Concurrent Write");
    assert_eq!(restored.body, "Restored concurrently\n");
}

#[tokio::test]
async fn restore_page_version_revalidates_after_fetch_before_overwriting() {
    // Case A: Page marked no_sync = true while fetch is in flight -> aborts with Validation.
    {
        let (_tmp, _sink, raw_app) = open_configured_app().await;
        let app = Arc::new(raw_app);
        let remote = MockHistoryRemote::new();

        let page = app.create_page("Revalidate NoSync", "root").await.unwrap();
        app.update_body(&page.id, "Keep this body").await.unwrap();
        let rel_path = format!("pages/{}/main.md", page.folder);
        let historical_md = format!(
            "---\nid: '{}'\ntitle: Should Not Apply\nparentId: root\ncreated: 2026-01-01T00:00:00Z\nupdated: 2026-01-01T00:00:00Z\n---\nStale overwrite\n",
            page.id
        );
        remote.set_file_at_commit("11223344", &rel_path, historical_md.into_bytes());

        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        remote.set_pause_hook(entered.clone(), release.clone());

        let restore_handle = tokio::spawn({
            let app = Arc::clone(&app);
            let remote = Arc::clone(&remote);
            let page_id = page.id.clone();
            async move {
                app.restore_page_version_with_remote(remote, &page_id, "11223344")
                    .await
            }
        });

        tokio::time::timeout(Duration::from_secs(2), entered.notified())
            .await
            .unwrap();
        app.set_no_sync(&page.id, true).await.unwrap();
        release.notify_one();

        let res = restore_handle.await.unwrap();
        assert!(matches!(res, Err(DomainError::Validation(_))));
        let current = app.get_page(&page.id).await.unwrap().unwrap();
        assert_eq!(current.meta.title, "Revalidate NoSync");
        assert_eq!(current.body, "Keep this body");
    }

    // Case B: Page deleted (moved to trash) while fetch is in flight -> aborts with NotFound.
    {
        let (_tmp, _sink, raw_app) = open_configured_app().await;
        let app = Arc::new(raw_app);
        let remote = MockHistoryRemote::new();

        let page = app.create_page("Revalidate Delete", "root").await.unwrap();
        let rel_path = format!("pages/{}/main.md", page.folder);
        let historical_md = format!(
            "---\nid: '{}'\ntitle: Should Not Recreate\nparentId: root\ncreated: 2026-01-01T00:00:00Z\nupdated: 2026-01-01T00:00:00Z\n---\nGhost body\n",
            page.id
        );
        remote.set_file_at_commit("55667788", &rel_path, historical_md.into_bytes());

        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        remote.set_pause_hook(entered.clone(), release.clone());

        let restore_handle = tokio::spawn({
            let app = Arc::clone(&app);
            let remote = Arc::clone(&remote);
            let page_id = page.id.clone();
            async move {
                app.restore_page_version_with_remote(remote, &page_id, "55667788")
                    .await
            }
        });

        tokio::time::timeout(Duration::from_secs(2), entered.notified())
            .await
            .unwrap();
        app.move_to_trash(&page.id).await.unwrap();
        release.notify_one();

        let res = restore_handle.await.unwrap();
        assert!(matches!(res, Err(DomainError::NotFound(_))));
        assert!(app.get_page(&page.id).await.unwrap().is_none());
    }

    // Case C: Page folder renamed while fetch is in flight -> aborts with Validation without overwriting.
    {
        let (_tmp, _sink, raw_app) = open_configured_app().await;
        let app = Arc::new(raw_app);
        let remote = MockHistoryRemote::new();

        let page = app.create_page("Folder Before", "root").await.unwrap();
        app.update_body(&page.id, "Body after move").await.unwrap();
        let rel_path = format!("pages/{}/main.md", page.folder);
        let historical_md = format!(
            "---\nid: '{}'\ntitle: Old Folder Title\nparentId: root\ncreated: 2026-01-01T00:00:00Z\nupdated: 2026-01-01T00:00:00Z\n---\nStale body\n",
            page.id
        );
        remote.set_file_at_commit("99aabbcc", &rel_path, historical_md.into_bytes());

        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        remote.set_pause_hook(entered.clone(), release.clone());

        let restore_handle = tokio::spawn({
            let app = Arc::clone(&app);
            let remote = Arc::clone(&remote);
            let page_id = page.id.clone();
            async move {
                app.restore_page_version_with_remote(remote, &page_id, "99aabbcc")
                    .await
            }
        });

        tokio::time::timeout(Duration::from_secs(2), entered.notified())
            .await
            .unwrap();
        app.rename_page(&page.id, "Folder After", true)
            .await
            .unwrap();
        release.notify_one();

        let res = restore_handle.await.unwrap();
        assert!(matches!(res, Err(DomainError::Validation(_))));
        let current = app.get_page(&page.id).await.unwrap().unwrap();
        assert_eq!(current.meta.title, "Folder After");
        assert_eq!(current.body, "Body after move");
    }
}
