use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde_json::json;
use tempfile::TempDir;

use mize_domain::task_frontmatter::parse_task;
use mize_domain::{
    DomainError, GithubRepoSummary, GithubUserProfile, GithubVerifyResult, PendingFileChange,
    RemoteBranchHead, RemoteTreeEntry, RemoteTreeSnapshot, SyncConflictResolution, SyncFileRecord,
    SyncRemote, SyncStateStore, SyncStatus, TaskStatus,
};
use mize_sync_github::{
    build_sync_commit_message, git_blob_sha1, is_synced_rel_path, parse_device_poll_json,
    parse_device_poll_response, remove_file_and_prune, scan_local_workspace, RawDevicePoll,
    SyncEngine, SyncOptions, DEFAULT_GITIGNORE, MAX_NON_FAST_FORWARD_RETRIES,
    META_CACHE_REBUILD_PENDING,
};

#[derive(Default)]
struct MemStore {
    meta: Mutex<HashMap<String, String>>,
    files: Mutex<BTreeMap<String, SyncFileRecord>>,
}

#[async_trait]
impl SyncStateStore for MemStore {
    async fn get_meta(&self, key: &str) -> Result<Option<String>, DomainError> {
        Ok(self.meta.lock().unwrap().get(key).cloned())
    }
    async fn set_meta(&self, key: &str, value: &str) -> Result<(), DomainError> {
        self.meta
            .lock()
            .unwrap()
            .insert(key.to_string(), value.to_string());
        Ok(())
    }
    async fn list_files(&self) -> Result<Vec<SyncFileRecord>, DomainError> {
        Ok(self.files.lock().unwrap().values().cloned().collect())
    }
    async fn upsert_file(&self, record: &SyncFileRecord) -> Result<(), DomainError> {
        self.files
            .lock()
            .unwrap()
            .insert(record.rel_path.clone(), record.clone());
        Ok(())
    }
    async fn delete_file(&self, rel_path: &str) -> Result<(), DomainError> {
        self.files.lock().unwrap().remove(rel_path);
        Ok(())
    }
    async fn clear_all(&self) -> Result<(), DomainError> {
        self.meta.lock().unwrap().clear();
        self.files.lock().unwrap().clear();
        Ok(())
    }
}

#[derive(Default)]
struct RemoteInner {
    commits: usize,
    branches: HashMap<String, RemoteBranchHead>,
    trees: HashMap<String, BTreeMap<String, String>>,
    blobs: HashMap<String, Vec<u8>>,
    commit_parents: Vec<(Option<String>, String)>,
    non_fast_forward_remaining: usize,
    bootstrap_then_nff_once: bool,
    push_attempts: usize,
    blob_delay_ms: u64,
    blob_fetch_calls: usize,
    active_blob_fetches: usize,
    max_concurrent_blob_fetches: usize,
    fail_blob_sha: Option<String>,
    last_commit_message: Option<String>,
}

struct ActiveFetchGuard<'a>(&'a Mutex<RemoteInner>);

impl Drop for ActiveFetchGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut st) = self.0.lock() {
            st.active_blob_fetches = st.active_blob_fetches.saturating_sub(1);
        }
    }
}

#[derive(Default)]
struct FakeRemote {
    inner: Mutex<RemoteInner>,
}

impl FakeRemote {
    fn new_empty() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn set_non_fast_forward_remaining(&self, count: usize) {
        self.inner.lock().unwrap().non_fast_forward_remaining = count;
    }

    fn set_bootstrap_then_nff_once(&self, enable: bool) {
        self.inner.lock().unwrap().bootstrap_then_nff_once = enable;
    }

    fn push_attempts(&self) -> usize {
        self.inner.lock().unwrap().push_attempts
    }

    fn set_blob_delay_ms(&self, ms: u64) {
        self.inner.lock().unwrap().blob_delay_ms = ms;
    }

    fn set_fail_blob_sha(&self, sha: Option<String>) {
        self.inner.lock().unwrap().fail_blob_sha = sha;
    }

    fn max_concurrent_blob_fetches(&self) -> usize {
        self.inner.lock().unwrap().max_concurrent_blob_fetches
    }

    fn blob_fetch_calls(&self) -> usize {
        self.inner.lock().unwrap().blob_fetch_calls
    }

    fn last_commit_message(&self) -> Option<String> {
        self.inner.lock().unwrap().last_commit_message.clone()
    }

    fn seed_file(&self, branch: &str, path: &str, bytes: &[u8]) -> RemoteBranchHead {
        let mut st = self.inner.lock().unwrap();
        let parent = st.branches.get(branch).map(|h| h.commit_sha.clone());
        let mut tree = parent
            .as_ref()
            .and_then(|c| st.trees.get(c).cloned())
            .unwrap_or_default();
        let sha = git_blob_sha1(path, bytes);
        st.blobs.insert(sha.clone(), bytes.to_vec());
        tree.insert(path.to_string(), sha);
        st.commits += 1;
        let commit_sha = format!("commit_{}", st.commits);
        let tree_sha = format!("tree_{}", st.commits);
        st.trees.insert(commit_sha.clone(), tree);
        let head = RemoteBranchHead {
            commit_sha: commit_sha.clone(),
            tree_sha,
        };
        st.branches.insert(branch.to_string(), head.clone());
        st.commit_parents.push((parent, commit_sha));
        head
    }

    fn delete_remote_file(&self, branch: &str, path: &str) {
        let mut st = self.inner.lock().unwrap();
        let parent = st.branches.get(branch).map(|h| h.commit_sha.clone()).unwrap();
        let mut tree = st.trees.get(&parent).cloned().unwrap_or_default();
        tree.remove(path);
        st.commits += 1;
        let commit_sha = format!("commit_{}", st.commits);
        let tree_sha = format!("tree_{}", st.commits);
        st.trees.insert(commit_sha.clone(), tree);
        let head = RemoteBranchHead {
            commit_sha: commit_sha.clone(),
            tree_sha,
        };
        st.branches.insert(branch.to_string(), head);
        st.commit_parents.push((Some(parent), commit_sha));
    }

    fn clear_branch(&self, branch: &str) {
        self.inner.lock().unwrap().branches.remove(branch);
    }

    fn remote_file(&self, branch: &str, path: &str) -> Option<Vec<u8>> {
        let st = self.inner.lock().unwrap();
        let head = st.branches.get(branch)?;
        let tree = st.trees.get(&head.commit_sha)?;
        let sha = tree.get(path)?;
        st.blobs.get(sha).cloned()
    }

    fn all_remote_paths(&self, branch: &str) -> Vec<String> {
        let st = self.inner.lock().unwrap();
        let Some(head) = st.branches.get(branch) else {
            return Vec::new();
        };
        st.trees
            .get(&head.commit_sha)
            .map(|t| t.keys().cloned().collect())
            .unwrap_or_default()
    }
}

#[async_trait]
impl SyncRemote for FakeRemote {
    async fn get_current_user(&self) -> Result<GithubUserProfile, DomainError> {
        Ok(GithubUserProfile {
            login: "tester".into(),
            name: Some("Tester".into()),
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
            default_branch: "main".into(),
            permissions_push: true,
        })
    }

    async fn list_user_repos(&self) -> Result<Vec<GithubRepoSummary>, DomainError> {
        Ok(vec![GithubRepoSummary {
            full_name: "user/mize-notes".into(),
            private: true,
            default_branch: "main".into(),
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
            default_branch: "main".into(),
            branch_exists,
            is_empty: !branch_exists,
        })
    }

    async fn fetch_tree(
        &self,
        _repo: &str,
        branch: &str,
    ) -> Result<RemoteTreeSnapshot, DomainError> {
        let st = self.inner.lock().unwrap();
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
        let (delay_ms, should_fail) = {
            let mut st = self.inner.lock().unwrap();
            st.blob_fetch_calls += 1;
            st.active_blob_fetches += 1;
            if st.active_blob_fetches > st.max_concurrent_blob_fetches {
                st.max_concurrent_blob_fetches = st.active_blob_fetches;
            }
            let fail = st.fail_blob_sha.as_deref() == Some(sha);
            (st.blob_delay_ms, fail)
        };
        let _guard = ActiveFetchGuard(&self.inner);

        if delay_ms > 0 {
            tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
        }

        let st = self.inner.lock().unwrap();
        if should_fail {
            return Err(DomainError::Network(format!(
                "simulated blob fetch error: {sha}"
            )));
        }
        st.blobs
            .get(sha)
            .cloned()
            .ok_or_else(|| DomainError::NotFound(format!("blob not found: {sha}")))
    }

    async fn push_commit(
        &self,
        _repo: &str,
        branch: &str,
        parent: Option<&RemoteBranchHead>,
        changes: &[PendingFileChange],
        message: &str,
    ) -> Result<RemoteBranchHead, DomainError> {
        let mut st = self.inner.lock().unwrap();
        st.push_attempts += 1;
        if parent.is_none() && st.bootstrap_then_nff_once {
            st.bootstrap_then_nff_once = false;
            let mut tree = BTreeMap::new();
            let gi_sha = git_blob_sha1(".gitignore", DEFAULT_GITIGNORE);
            st.blobs.insert(gi_sha.clone(), DEFAULT_GITIGNORE.to_vec());
            tree.insert(".gitignore".to_string(), gi_sha);
            st.commits += 1;
            let commit_sha = format!("commit_{}", st.commits);
            let tree_sha = format!("tree_{}", st.commits);
            st.trees.insert(commit_sha.clone(), tree);
            let head = RemoteBranchHead {
                commit_sha: commit_sha.clone(),
                tree_sha,
            };
            st.branches.insert(branch.to_string(), head);
            st.commit_parents.push((None, commit_sha));
            return Err(DomainError::NonFastForward(
                "Simulated 422 after bootstrap".into(),
            ));
        }
        if st.non_fast_forward_remaining > 0 {
            st.non_fast_forward_remaining -= 1;
            return Err(DomainError::NonFastForward(
                "Simulated 422 non-fast-forward".into(),
            ));
        }
        let cur_head = st.branches.get(branch).cloned();
        if parent.map(|p| p.commit_sha.as_str())
            != cur_head.as_ref().map(|h| h.commit_sha.as_str())
        {
            return Err(DomainError::NonFastForward("Update is not a fast forward".into()));
        }
        let mut tree = cur_head
            .as_ref()
            .and_then(|h| st.trees.get(&h.commit_sha).cloned())
            .unwrap_or_default();
        if parent.is_none() {
            let gi_sha = git_blob_sha1(".gitignore", DEFAULT_GITIGNORE);
            st.blobs.insert(gi_sha.clone(), DEFAULT_GITIGNORE.to_vec());
            tree.insert(".gitignore".to_string(), gi_sha);
        }
        for ch in changes {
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
        let next_head = RemoteBranchHead {
            commit_sha: commit_sha.clone(),
            tree_sha,
        };
        st.branches.insert(branch.to_string(), next_head.clone());
        st.commit_parents
            .push((cur_head.map(|h| h.commit_sha), commit_sha));
        st.last_commit_message = Some(message.to_string());
        Ok(next_head)
    }
}

fn page_md(id: &str, title: &str, body: &str) -> String {
    format!(
        "---\nid: '{id}'\ntitle: {title}\nparentId: root\ncreated: 2026-11-29T00:00:00Z\nupdated: 2026-11-29T00:00:00Z\n---\n{body}\n"
    )
}

#[test]
fn git_blob_sha1_matches_git_hash_object_and_normalizes_crlf() {
    assert_eq!(
        git_blob_sha1("pages/a_1111/main.md", b""),
        "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"
    );
    let lf = b"# Title\nLine 2\n";
    let crlf = b"# Title\r\nLine 2\r\n";
    assert_eq!(
        git_blob_sha1("pages/a_1111/main.md", lf),
        git_blob_sha1("pages/a_1111/main.md", crlf)
    );
    // Binary assets keep exact bytes
    assert_ne!(
        git_blob_sha1("pages/a_1111/assets/pic.png", b"a\r\nb"),
        git_blob_sha1("pages/a_1111/assets/pic.png", b"a\nb")
    );
}

#[tokio::test]
async fn scope_excludes_secrets_cache_and_pushes_to_empty_repo() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();

    fs::create_dir_all(root.join("pages/ke-hoach_a1b2")).unwrap();
    fs::write(
        root.join("pages/ke-hoach_a1b2/main.md"),
        page_md("a1b2", "Kế hoạch", "Nội dung local"),
    )
    .unwrap();
    // Ignored secrets & cache
    fs::create_dir_all(root.join(".mize")).unwrap();
    fs::write(root.join(".mize/cache.db"), b"sqlite-bytes").unwrap();
    fs::write(root.join("settings.json"), r#"{"ai":{"apiKey":"secret"}}"#).unwrap();

    let scanned = scan_local_workspace(root).unwrap();
    assert!(scanned.contains_key("pages/ke-hoach_a1b2/main.md"));
    assert!(!scanned.contains_key(".mize/cache.db"));
    assert!(!scanned.contains_key("settings.json"));

    let remote = FakeRemote::new_empty();
    let store = Arc::new(MemStore::default());
    let engine = SyncEngine::new(remote.clone(), store.clone());

    let out = engine
        .sync_once(root, "user/notes", "main", false)
        .await
        .unwrap();
    assert_eq!(out.state.status, SyncStatus::Idle);
    assert_eq!(out.pushed_paths, vec!["pages/ke-hoach_a1b2/main.md"]);
    assert!(root.join(".gitignore").is_file());
    let remote_paths = remote.all_remote_paths("main");
    assert!(remote_paths.contains(&".gitignore".to_string()));
    assert!(remote_paths.contains(&"pages/ke-hoach_a1b2/main.md".to_string()));
    assert!(!remote_paths.contains(&"settings.json".to_string()));
    assert_eq!(SyncEngine::count_dirty(root, store.as_ref()).await.unwrap(), 0);
}

#[tokio::test]
async fn three_sha_pull_push_and_conflict_resolutions() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let remote = FakeRemote::new_empty();
    let store = Arc::new(MemStore::default());
    let engine = SyncEngine::new(remote.clone(), store.clone());

    // Seed two pages on remote
    remote.seed_file(
        "main",
        "pages/trang-1_p111/main.md",
        page_md("p111", "Trang 1", "Bản gốc 1").as_bytes(),
    );
    remote.seed_file(
        "main",
        "pages/trang-2_p222/main.md",
        page_md("p222", "Trang 2", "Bản gốc 2").as_bytes(),
    );

    // Initial pull
    let init = engine
        .sync_once(root, "user/notes", "main", false)
        .await
        .unwrap();
    assert_eq!(init.state.status, SyncStatus::Idle);
    assert_eq!(init.pulled_paths.len(), 2);

    // Non-conflicting edit on Trang 1 (remote) + clean local edit on Trang 3 (new)
    remote.seed_file(
        "main",
        "pages/trang-1_p111/main.md",
        page_md("p111", "Trang 1", "Bản remote mới").as_bytes(),
    );
    fs::create_dir_all(root.join("pages/trang-3_p333")).unwrap();
    fs::write(
        root.join("pages/trang-3_p333/main.md"),
        page_md("p333", "Trang 3", "Tạo ở local"),
    )
    .unwrap();

    // Simultaneous conflicting edit on Trang 2 (both local & remote)
    remote.seed_file(
        "main",
        "pages/trang-2_p222/main.md",
        page_md("p222", "Trang 2", "Remote sửa").as_bytes(),
    );
    fs::write(
        root.join("pages/trang-2_p222/main.md"),
        page_md("p222", "Trang 2", "Local sửa"),
    )
    .unwrap();

    let synced = engine
        .sync_once(root, "user/notes", "main", false)
        .await
        .unwrap();
    assert_eq!(synced.state.status, SyncStatus::Conflict);
    assert_eq!(synced.state.conflicts.len(), 1);
    assert_eq!(synced.state.conflicts[0].path, "pages/trang-2_p222/main.md");
    assert_eq!(synced.state.conflicts[0].title, "Trang 2");
    assert!(synced.pulled_paths.contains(&"pages/trang-1_p111/main.md".to_string()));
    assert!(synced.pushed_paths.contains(&"pages/trang-3_p333/main.md".to_string()));
    // Local conflicting file must remain untouched
    assert!(fs::read_to_string(root.join("pages/trang-2_p222/main.md"))
        .unwrap()
        .contains("Local sửa"));

    // Diff view works
    let diff = engine
        .compute_conflict_diff(root, "user/notes", "main", "pages/trang-2_p222/main.md")
        .await
        .unwrap();
    assert!(diff.stats.added > 0 && diff.stats.removed > 0);

    // Resolve with Duplicate: preserves local copy & pulls remote into original path
    engine
        .resolve_conflict(
            root,
            "user/notes",
            "main",
            "pages/trang-2_p222/main.md",
            SyncConflictResolution::Duplicate,
        )
        .await
        .unwrap();
    assert!(fs::read_to_string(root.join("pages/trang-2_p222/main.md"))
        .unwrap()
        .contains("Remote sửa"));
    let local_dirs: Vec<String> = fs::read_dir(root.join("pages"))
        .unwrap()
        .filter_map(|e| e.ok())
        .filter_map(|e| e.file_name().into_string().ok())
        .collect();
    assert!(local_dirs.iter().any(|d| d.starts_with("trang-2-ban-cuc-bo_")));

    // Now test Overwrite resolution (non-force push on top of latest HEAD)
    remote.seed_file(
        "main",
        "pages/trang-1_p111/main.md",
        page_md("p111", "Trang 1", "Remote v2").as_bytes(),
    );
    fs::write(
        root.join("pages/trang-1_p111/main.md"),
        page_md("p111", "Trang 1", "Local thắng"),
    )
    .unwrap();
    let commits_before = remote.inner.lock().unwrap().commit_parents.len();
    engine
        .resolve_conflict(
            root,
            "user/notes",
            "main",
            "pages/trang-1_p111/main.md",
            SyncConflictResolution::Overwrite,
        )
        .await
        .unwrap();
    let commits_after = remote.inner.lock().unwrap().commit_parents.len();
    assert_eq!(commits_after, commits_before + 1);
    assert!(String::from_utf8(
        remote
            .remote_file("main", "pages/trang-1_p111/main.md")
            .unwrap()
    )
    .unwrap()
    .contains("Local thắng"));

    // Test Reload resolution when remote deleted the file
    remote.delete_remote_file("main", "pages/trang-3_p333/main.md");
    fs::write(
        root.join("pages/trang-3_p333/main.md"),
        page_md("p333", "Trang 3", "Local sửa khi remote đã xóa"),
    )
    .unwrap();
    let c2 = engine
        .sync_once(root, "user/notes", "main", false)
        .await
        .unwrap();
    assert_eq!(c2.state.conflicts.len(), 1);
    engine
        .resolve_conflict(
            root,
            "user/notes",
            "main",
            "pages/trang-3_p333/main.md",
            SyncConflictResolution::Reload,
        )
        .await
        .unwrap();
    assert!(!root.join("pages/trang-3_p333/main.md").exists());
}

#[test]
fn device_flow_poll_parser_handles_all_states() {
    assert_eq!(
        parse_device_poll_json(&json!({ "error": "authorization_pending" }), 5),
        RawDevicePoll::Pending
    );
    assert_eq!(
        parse_device_poll_json(&json!({ "error": "slow_down", "interval": 10 }), 5),
        RawDevicePoll::SlowDown(10)
    );
    assert_eq!(
        parse_device_poll_json(&json!({ "error": "expired_token" }), 5),
        RawDevicePoll::Expired
    );
    assert_eq!(
        parse_device_poll_json(&json!({ "error": "access_denied" }), 5),
        RawDevicePoll::Denied
    );
    assert_eq!(
        parse_device_poll_json(&json!({ "access_token": "gho_abc123" }), 5),
        RawDevicePoll::AccessToken("gho_abc123".to_string())
    );
    assert_eq!(
        parse_device_poll_json(
            &json!({ "error": "bad_client", "error_description": "Invalid client_id" }),
            5
        ),
        RawDevicePoll::Error("Invalid client_id".to_string())
    );
    assert_eq!(
        parse_device_poll_response(400, r#"{"error":"authorization_pending"}"#, 5).unwrap(),
        RawDevicePoll::Pending
    );
    assert_eq!(
        parse_device_poll_response(400, r#"{"error":"slow_down","interval":12}"#, 5).unwrap(),
        RawDevicePoll::SlowDown(12)
    );
    assert!(parse_device_poll_response(500, "Internal Server Error", 5).is_err());
}

fn page_md_no_sync(id: &str, title: &str, body: &str, no_sync: bool) -> String {
    if no_sync {
        format!(
            "---\nid: '{id}'\ntitle: {title}\nparentId: root\ncreated: 2026-11-29T00:00:00Z\nupdated: 2026-11-29T00:00:00Z\nnoSync: true\n---\n{body}\n"
        )
    } else {
        page_md(id, title, body)
    }
}

#[tokio::test]
async fn no_sync_pages_and_assets_are_excluded_from_scan_dirty_push_and_remote_overwrite() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();

    fs::create_dir_all(root.join("pages/public_p111")).unwrap();
    fs::write(
        root.join("pages/public_p111/main.md"),
        page_md("p111", "Public Note", "Synced content"),
    )
    .unwrap();

    fs::create_dir_all(root.join("pages/private_s222/assets")).unwrap();
    fs::write(
        root.join("pages/private_s222/main.md"),
        page_md_no_sync("s222", "Private Note", "Local only content", true),
    )
    .unwrap();
    fs::write(
        root.join("pages/private_s222/assets/secret.png"),
        b"png-bytes",
    )
    .unwrap();

    let scanned = scan_local_workspace(root).unwrap();
    assert!(scanned.contains_key("pages/public_p111/main.md"));
    assert!(!scanned.contains_key("pages/private_s222/main.md"));
    assert!(!scanned.contains_key("pages/private_s222/assets/secret.png"));

    let remote = FakeRemote::new_empty();
    let store = Arc::new(MemStore::default());
    let engine = SyncEngine::new(remote.clone(), store.clone());

    assert_eq!(SyncEngine::count_dirty(root, store.as_ref()).await.unwrap(), 1);
    let out = engine
        .sync_once(root, "user/notes", "main", false)
        .await
        .unwrap();
    assert_eq!(out.state.status, SyncStatus::Idle);
    assert_eq!(out.pushed_paths, vec!["pages/public_p111/main.md"]);
    let remote_paths = remote.all_remote_paths("main");
    assert!(remote_paths.contains(&"pages/public_p111/main.md".to_string()));
    assert!(!remote_paths.contains(&"pages/private_s222/main.md".to_string()));
    assert_eq!(SyncEngine::count_dirty(root, store.as_ref()).await.unwrap(), 0);

    // Mark previously synced page as noSync: true and update both sides -> neither pushed nor overwritten
    fs::write(
        root.join("pages/public_p111/main.md"),
        page_md_no_sync("p111", "Public Note", "Now local-only secret edit", true),
    )
    .unwrap();
    remote.seed_file(
        "main",
        "pages/public_p111/main.md",
        page_md("p111", "Public Note", "Remote edit").as_bytes(),
    );
    assert_eq!(SyncEngine::count_dirty(root, store.as_ref()).await.unwrap(), 0);
    let out2 = engine
        .sync_once(root, "user/notes", "main", false)
        .await
        .unwrap();
    assert_eq!(out2.state.status, SyncStatus::Idle);
    assert!(out2.pushed_paths.is_empty());
    assert!(out2.pulled_paths.is_empty());
    assert!(fs::read_to_string(root.join("pages/public_p111/main.md"))
        .unwrap()
        .contains("Now local-only secret edit"));
}

#[tokio::test]
async fn secret_scanner_blocks_push_on_synced_pages_and_masks_values() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();

    let openai_key = format!("sk-proj-{}", "AbCdEfGh1234567890XyZwVu");
    let gh_pat = format!("ghp_{}", "1234567890abcdefghijklmnopqr");
    let google_key = format!("AIza{}", "SyDaBcDeFgHiJkLmNoPqRsTuVwXyZ123456");

    fs::create_dir_all(root.join("pages/secrets_k111")).unwrap();
    fs::write(
        root.join("pages/secrets_k111/main.md"),
        page_md(
            "k111",
            "Config keys",
            &format!(
                "Line 1 safe\nOPENAI={openai_key}\nGH={gh_pat}\nGEM={google_key}\n-----BEGIN PRIVATE KEY-----\n"
            ),
        ),
    )
    .unwrap();

    let remote = FakeRemote::new_empty();
    let store = Arc::new(MemStore::default());
    let engine = SyncEngine::new(remote.clone(), store.clone());

    let blocked = engine
        .sync_once(root, "user/notes", "main", false)
        .await
        .unwrap();
    assert_eq!(blocked.state.status, SyncStatus::BlockedSecrets);
    assert!(blocked.pushed_paths.is_empty());
    assert!(remote.all_remote_paths("main").is_empty());
    assert_eq!(blocked.state.secret_warnings.len(), 4);

    for f in &blocked.state.secret_warnings {
        assert!(!f.masked_match.contains(&openai_key));
        assert!(!f.masked_match.contains(&gh_pat));
        assert!(!f.masked_match.contains(&google_key));
        assert_eq!(f.page_id.as_deref(), Some("k111"));
        assert_eq!(f.title, "Config keys");
    }

    // Marking the page noSync: true allows remaining safe pages to sync without warnings
    fs::create_dir_all(root.join("pages/safe_s999")).unwrap();
    fs::write(
        root.join("pages/safe_s999/main.md"),
        page_md("s999", "Safe Note", "No keys here"),
    )
    .unwrap();
    fs::write(
        root.join("pages/secrets_k111/main.md"),
        page_md_no_sync(
            "k111",
            "Config keys",
            &format!("OPENAI={openai_key}"),
            true,
        ),
    )
    .unwrap();

    let ok_after_exclude = engine
        .sync_once(root, "user/notes", "main", false)
        .await
        .unwrap();
    assert_eq!(ok_after_exclude.state.status, SyncStatus::Idle);
    assert!(ok_after_exclude.state.secret_warnings.is_empty());
    assert_eq!(ok_after_exclude.pushed_paths, vec!["pages/safe_s999/main.md"]);
    assert!(!remote
        .all_remote_paths("main")
        .contains(&"pages/secrets_k111/main.md".to_string()));
}

#[tokio::test]
async fn force_allow_secrets_pushes_when_explicitly_confirmed() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();

    let fake_key = format!("sk-proj-{}", "FakeConfirmKey1234567890abcd");
    fs::create_dir_all(root.join("pages/doc_d111")).unwrap();
    fs::write(
        root.join("pages/doc_d111/main.md"),
        page_md("d111", "Doc Example", &format!("Token: {fake_key}")),
    )
    .unwrap();

    let remote = FakeRemote::new_empty();
    let store = Arc::new(MemStore::default());
    let engine = SyncEngine::new(remote.clone(), store.clone());

    let blocked = engine
        .sync_once(root, "user/notes", "main", false)
        .await
        .unwrap();
    assert_eq!(blocked.state.status, SyncStatus::BlockedSecrets);

    let forced = engine
        .sync_once(root, "user/notes", "main", true)
        .await
        .unwrap();
    assert_eq!(forced.state.status, SyncStatus::Idle);
    assert!(forced.state.secret_warnings.is_empty());
    assert_eq!(forced.pushed_paths, vec!["pages/doc_d111/main.md"]);
}

fn task_md(id: &str, title: &str, due_date: Option<&str>, notes: &str) -> String {
    let due_line = due_date
        .map(|d| format!("dueDate: {d}\n"))
        .unwrap_or_default();
    format!(
        "---\nid: '{id}'\ntitle: {title}\nstatus: todo\n{due_line}created: 2026-11-30T08:00:00Z\nupdated: 2026-11-30T08:00:00Z\n---\n{notes}"
    )
}

#[test]
fn tasks_sync_scope_scan_and_prune_preserve_tasks_root() {
    assert!(is_synced_rel_path("tasks/mua-sua_t111.md"));
    assert!(!is_synced_rel_path("tasks"));
    assert!(!is_synced_rel_path("tasks/"));
    assert!(!is_synced_rel_path("tasks/.hidden.md"));
    assert!(!is_synced_rel_path("tasks/.tmp-abc.md"));
    assert!(!is_synced_rel_path("tasks/mua-sua_t111.md.tmp-123"));
    assert!(!is_synced_rel_path("tasks/.DS_Store"));
    assert!(!is_synced_rel_path("tasks/../secret.md"));
    assert!(!is_synced_rel_path("tasks/sub/foo.md"));
    assert!(!is_synced_rel_path("tasks/notes.txt"));
    assert!(!is_synced_rel_path("tasks/secret.env"));
    assert!(!is_synced_rel_path("tasks/bad..name.md"));
    assert!(!is_synced_rel_path(" tasks/a_1.md "));
    assert!(!is_synced_rel_path("tasks/bad:name.md"));

    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    fs::create_dir_all(root.join("tasks/sub")).unwrap();
    fs::write(
        root.join("tasks/mua-sua_t111.md"),
        task_md("t111", "Mua sữa", Some("2026-12-01"), "2 hộp\n"),
    )
    .unwrap();
    fs::write(root.join("tasks/.hidden.md"), "ignored").unwrap();
    fs::write(root.join("tasks/mua-sua_t111.md.tmp-99"), "ignored").unwrap();
    fs::write(root.join("tasks/sub/foo.md"), "ignored").unwrap();
    fs::write(root.join("tasks/notes.txt"), "ignored").unwrap();
    fs::write(root.join("tasks/secret.env"), "OPENAI=123").unwrap();
    fs::write(root.join("tasks/bad..name.md"), "ignored").unwrap();

    let scanned = scan_local_workspace(root).unwrap();
    assert!(scanned.contains_key("tasks/mua-sua_t111.md"));
    assert!(!scanned.contains_key("tasks/.hidden.md"));
    assert!(!scanned.contains_key("tasks/mua-sua_t111.md.tmp-99"));
    assert!(!scanned.contains_key("tasks/sub/foo.md"));
    assert!(!scanned.contains_key("tasks/notes.txt"));
    assert!(!scanned.contains_key("tasks/secret.env"));
    assert!(!scanned.contains_key("tasks/bad..name.md"));

    remove_file_and_prune(root, "tasks/mua-sua_t111.md").unwrap();
    assert!(!root.join("tasks/mua-sua_t111.md").exists());
    assert!(root.join("tasks").is_dir());
}

#[tokio::test]
async fn tasks_push_pull_and_duplicate_conflict_resolution() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let remote = FakeRemote::new_empty();
    let store = Arc::new(MemStore::default());
    let engine = SyncEngine::new(remote.clone(), store.clone());

    // Seed remote task with empty notes (tests remote_preview fallback) and local task to push.
    remote.seed_file(
        "main",
        "tasks/remote-task_r111.md",
        task_md("r111", "Họp đầu tuần", Some("2026-12-02"), "").as_bytes(),
    );
    fs::create_dir_all(root.join("tasks")).unwrap();
    fs::write(
        root.join("tasks/local-task_l222.md"),
        task_md("l222", "Nộp báo cáo", Some("2026-12-03"), "Bản nháp\n"),
    )
    .unwrap();

    let init = engine
        .sync_once(root, "user/notes", "main", false)
        .await
        .unwrap();
    assert_eq!(init.state.status, SyncStatus::Idle);
    assert!(init.pulled_paths.contains(&"tasks/remote-task_r111.md".to_string()));
    assert!(init.pushed_paths.contains(&"tasks/local-task_l222.md".to_string()));
    assert!(root.join("tasks/remote-task_r111.md").is_file());
    assert!(remote
        .remote_file("main", "tasks/local-task_l222.md")
        .is_some());

    // Diverge remote-task_r111.md on both local and remote -> conflict!
    remote.seed_file(
        "main",
        "tasks/remote-task_r111.md",
        task_md("r111", "Họp đầu tuần", Some("2026-12-04"), "").as_bytes(),
    );
    fs::write(
        root.join("tasks/remote-task_r111.md"),
        task_md("r111", "Họp đầu tuần", Some("2026-12-02"), "Ghi chú cục bộ\n"),
    )
    .unwrap();

    let conflicted = engine
        .sync_once(root, "user/notes", "main", false)
        .await
        .unwrap();
    assert_eq!(conflicted.state.status, SyncStatus::Conflict);
    assert_eq!(conflicted.state.conflicts.len(), 1);
    let c = &conflicted.state.conflicts[0];
    assert_eq!(c.path, "tasks/remote-task_r111.md");
    assert_eq!(c.title, "Họp đầu tuần");
    assert_eq!(c.page_id, None);
    let preview = c.remote_preview.as_deref().unwrap();
    assert!(!preview.contains("---"));
    assert!(preview.contains("Họp đầu tuần"));

    let diff = engine
        .compute_conflict_diff(root, "user/notes", "main", "tasks/remote-task_r111.md")
        .await
        .unwrap();
    assert_eq!(diff.title, "Họp đầu tuần");
    assert!(diff.stats.added > 0 && diff.stats.removed > 0);

    // Resolve with Duplicate: creates tasks/* (bản cục bộ)_<newId>.md with new id and pulls remote.
    engine
        .resolve_conflict(
            root,
            "user/notes",
            "main",
            "tasks/remote-task_r111.md",
            SyncConflictResolution::Duplicate,
        )
        .await
        .unwrap();

    let pulled_remote = fs::read_to_string(root.join("tasks/remote-task_r111.md")).unwrap();
    assert!(pulled_remote.contains("2026-12-04"));

    let dup_files: Vec<String> = fs::read_dir(root.join("tasks"))
        .unwrap()
        .filter_map(|e| e.ok())
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|name| name.starts_with("hop-dau-tuan-ban-cuc-bo_") && name.ends_with(".md"))
        .collect();
    assert_eq!(dup_files.len(), 1);

    let dup_raw = fs::read_to_string(root.join("tasks").join(&dup_files[0])).unwrap();
    let (dup_fm, dup_notes) = parse_task(&dup_raw).unwrap();
    assert_ne!(dup_fm.id, "r111");
    assert_eq!(dup_fm.title, "Họp đầu tuần (bản cục bộ)");
    assert_eq!(dup_fm.status, TaskStatus::Todo);
    assert_eq!(dup_fm.due_date.as_deref(), Some("2026-12-02"));
    assert_eq!(dup_notes, "Ghi chú cục bộ\n");

    // Also verify remote_preview uses notes when present, and unparseable task uses conflict stamp fallback.
    remote.seed_file(
        "main",
        "tasks/local-task_l222.md",
        task_md("l222", "Nộp báo cáo", Some("2026-12-03"), "Ghi chú từ GitHub\n").as_bytes(),
    );
    fs::write(
        root.join("tasks/local-task_l222.md"),
        "not-yaml-frontmatter-local-edit",
    )
    .unwrap();
    let c2 = engine
        .sync_once(root, "user/notes", "main", false)
        .await
        .unwrap();
    assert_eq!(c2.state.status, SyncStatus::Conflict);
    assert_eq!(
        c2.state.conflicts[0].remote_preview.as_deref(),
        Some("Ghi chú từ GitHub")
    );
    assert_eq!(c2.state.conflicts[0].page_id, None);
    engine
        .resolve_conflict(
            root,
            "user/notes",
            "main",
            "tasks/local-task_l222.md",
            SyncConflictResolution::Duplicate,
        )
        .await
        .unwrap();
    let fallback_exists = fs::read_dir(root.join("tasks"))
        .unwrap()
        .filter_map(|e| e.ok())
        .filter_map(|e| e.file_name().into_string().ok())
        .any(|n| n.starts_with("local-task_l222.conflict-") && n.ends_with(".md"));
    assert!(fallback_exists);
}

#[tokio::test]
async fn skip_media_syncs_markdown_only_then_resumes_on_wifi() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    let remote = Arc::new(FakeRemote::default());
    let store = Arc::new(MemStore::default());
    let engine = SyncEngine::new(remote.clone(), store.clone());

    remote.seed_file("main", "pages/inbox_p1/main.md", b"# Remote Note\n");
    remote.seed_file(
        "main",
        "pages/inbox_p1/assets/remote-img.webp",
        b"REMOTE_WEBP_BYTES",
    );

    fs::create_dir_all(root.join("pages/local_p2/assets")).unwrap();
    fs::write(root.join("pages/local_p2/main.md"), b"# Local Note\n").unwrap();
    fs::write(
        root.join("pages/local_p2/assets/local-cam.jpg"),
        b"LOCAL_JPG_BYTES",
    )
    .unwrap();

    // Metered 4G mode: skip_media = true -> pulls remote markdown & pushes local markdown, leaves media deferred.
    let metered = engine
        .sync_once_with_options(
            root,
            "user/notes",
            "main",
            SyncOptions {
                allow_secrets: false,
                skip_media: true,
            },
        )
        .await
        .unwrap();

    assert_eq!(metered.state.status, SyncStatus::Dirty);
    assert_eq!(metered.state.dirty_count, 1);
    assert!(metered
        .pulled_paths
        .contains(&"pages/inbox_p1/main.md".to_string()));
    assert!(metered
        .pushed_paths
        .contains(&"pages/local_p2/main.md".to_string()));
    assert!(root.join("pages/inbox_p1/main.md").is_file());
    assert!(!root.join("pages/inbox_p1/assets/remote-img.webp").exists());
    assert!(remote.remote_file("main", "pages/local_p2/main.md").is_some());
    assert!(remote
        .remote_file("main", "pages/local_p2/assets/local-cam.jpg")
        .is_none());

    // Wi-Fi mode: skip_media = false -> both deferred media files sync cleanly.
    let wifi = engine
        .sync_once_with_options(
            root,
            "user/notes",
            "main",
            SyncOptions {
                allow_secrets: false,
                skip_media: false,
            },
        )
        .await
        .unwrap();

    assert_eq!(wifi.state.status, SyncStatus::Idle);
    assert_eq!(wifi.state.dirty_count, 0);
    assert!(root.join("pages/inbox_p1/assets/remote-img.webp").is_file());
    assert_eq!(
        remote
            .remote_file("main", "pages/local_p2/assets/local-cam.jpg")
            .as_deref(),
        Some(b"LOCAL_JPG_BYTES".as_slice())
    );
}

#[tokio::test]
async fn sync_once_retries_non_fast_forward_up_to_two_times_and_fails_on_third() {
    assert_eq!(MAX_NON_FAST_FORWARD_RETRIES, 2);

    // Case A: non_fast_forward_remaining = 2 -> attempt 1 (422), attempt 2 (422), attempt 3 (Ok) => Idle, push_attempts == 3.
    let tmp_a = TempDir::new().unwrap();
    let root_a = tmp_a.path();
    fs::create_dir_all(root_a.join("pages/retry-a_r111")).unwrap();
    fs::write(
        root_a.join("pages/retry-a_r111/main.md"),
        page_md("r111", "Retry Success", "Content A"),
    )
    .unwrap();

    let remote_a = FakeRemote::new_empty();
    remote_a.set_non_fast_forward_remaining(2);
    let store_a = Arc::new(MemStore::default());
    let engine_a = SyncEngine::new(remote_a.clone(), store_a);

    let out_a = engine_a
        .sync_once(root_a, "user/notes", "main", false)
        .await
        .unwrap();
    assert_eq!(out_a.state.status, SyncStatus::Idle);
    assert_eq!(remote_a.push_attempts(), 3);
    assert_eq!(
        remote_a.last_commit_message().as_deref(),
        Some("sync: update 1 page (Retry Success)")
    );

    // Case B: non_fast_forward_remaining = 3 -> attempt 1..3 đều NonFastForward => Err(DomainError::NonFastForward(_)), push_attempts == 3.
    let tmp_b = TempDir::new().unwrap();
    let root_b = tmp_b.path();
    fs::create_dir_all(root_b.join("pages/retry-b_r222")).unwrap();
    fs::write(
        root_b.join("pages/retry-b_r222/main.md"),
        page_md("r222", "Retry Fail", "Content B"),
    )
    .unwrap();

    let remote_b = FakeRemote::new_empty();
    remote_b.set_non_fast_forward_remaining(3);
    let store_b = Arc::new(MemStore::default());
    let engine_b = SyncEngine::new(remote_b.clone(), store_b);

    let err_b = engine_b
        .sync_once(root_b, "user/notes", "main", false)
        .await
        .unwrap_err();
    assert!(matches!(err_b, DomainError::NonFastForward(_)));
    assert_eq!(remote_b.push_attempts(), 3);
}

#[tokio::test]
async fn sync_once_pulls_remote_blobs_concurrently_with_bounded_limit() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let remote = FakeRemote::new_empty();
    remote.set_blob_delay_ms(25);

    for i in 1..=12 {
        let id = format!("p{i:03}");
        let path = format!("pages/trang-{i}_{id}/main.md");
        remote.seed_file(
            "main",
            &path,
            page_md(&id, &format!("Trang {i}"), &format!("Nội dung {i}")).as_bytes(),
        );
    }

    let store = Arc::new(MemStore::default());
    let engine = SyncEngine::new(remote.clone(), store.clone());

    let out = engine
        .sync_once(root, "user/notes", "main", false)
        .await
        .unwrap();
    assert_eq!(out.state.status, SyncStatus::Idle);
    assert_eq!(out.pulled_paths.len(), 12);

    let max_concurrent = remote.max_concurrent_blob_fetches();
    assert!(
        (2..=6).contains(&max_concurrent),
        "expected concurrent blob fetches between 2 and 6, got {max_concurrent}"
    );
    for i in 1..=12 {
        assert!(root.join(format!("pages/trang-{i}_p{i:03}/main.md")).is_file());
    }
}

#[tokio::test]
async fn sync_once_parallel_pull_error_does_not_partially_write_disk() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let remote = FakeRemote::new_empty();
    remote.set_blob_delay_ms(15);

    let mut fail_sha = None;
    for i in 1..=4 {
        let id = format!("f{i:03}");
        let path = format!("pages/page-{i}_{id}/main.md");
        let content = page_md(&id, &format!("Page {i}"), &format!("Body {i}"));
        let sha = git_blob_sha1(&path, content.as_bytes());
        remote.seed_file("main", &path, content.as_bytes());
        if i == 3 {
            fail_sha = Some(sha);
        }
    }
    remote.set_fail_blob_sha(fail_sha);

    let store = Arc::new(MemStore::default());
    let engine = SyncEngine::new(remote.clone(), store.clone());

    let res = engine.sync_once(root, "user/notes", "main", false).await;
    assert!(res.is_err());
    assert!(!root.join("pages").exists());
    assert!(store.list_files().await.unwrap().is_empty());
}

#[test]
fn build_sync_commit_message_summarizes_pages_tasks_and_truncates() {
    // 2 trang (main.md): "sync: update 2 pages (Kế hoạch Q4, Tuyển dụng)"
    let two_pages = vec![
        PendingFileChange {
            path: "pages/ke-hoach-q4_p111/main.md".into(),
            content: Some(page_md("p111", "Kế hoạch Q4", "Body 1").into_bytes()),
        },
        PendingFileChange {
            path: "pages/tuyen-dung_p222/main.md".into(),
            content: Some(page_md("p222", "Tuyển dụng", "Body 2").into_bytes()),
        },
    ];
    assert_eq!(
        build_sync_commit_message(&two_pages),
        "sync: update 2 pages (Kế hoạch Q4, Tuyển dụng)"
    );

    // 5 trang: "sync: update 5 pages (Trang 1, Trang 2, Trang 3, +2 more)"
    let five_pages: Vec<PendingFileChange> = (1..=5)
        .map(|i| PendingFileChange {
            path: format!("pages/trang-{i}_p{i:03}/main.md"),
            content: Some(page_md(&format!("p{i:03}"), &format!("Trang {i}"), "Body").into_bytes()),
        })
        .collect();
    assert_eq!(
        build_sync_commit_message(&five_pages),
        "sync: update 5 pages (Trang 1, Trang 2, Trang 3, +2 more)"
    );

    // 1 task + 1 trang xóa (content: None): "sync: update 1 page, 1 task"
    let task_and_deleted_page = vec![
        PendingFileChange {
            path: "tasks/nop-bao-cao_t111.md".into(),
            content: Some(task_md("t111", "Nộp báo cáo", None, "").into_bytes()),
        },
        PendingFileChange {
            path: "pages/trang-cu_p999/main.md".into(),
            content: None,
        },
    ];
    assert_eq!(
        build_sync_commit_message(&task_and_deleted_page),
        "sync: update 1 page, 1 task"
    );

    // Chỉ có asset/gitignore: "sync: update 2 files"
    let only_assets = vec![
        PendingFileChange {
            path: "pages/trang-1_p111/assets/pic.png".into(),
            content: Some(b"png".to_vec()),
        },
        PendingFileChange {
            path: ".gitignore".into(),
            content: Some(DEFAULT_GITIGNORE.to_vec()),
        },
    ];
    assert_eq!(
        build_sync_commit_message(&only_assets),
        "sync: update 2 files"
    );

    // Fallback slug when frontmatter cannot be parsed + <= 120 char limit on long Vietnamese titles
    let fallback_slug = vec![PendingFileChange {
        path: "pages/ghi-chu-nhanh_a1b2/main.md".into(),
        content: Some(b"plain text without frontmatter".to_vec()),
    }];
    assert_eq!(
        build_sync_commit_message(&fallback_slug),
        "sync: update 1 page (ghi-chu-nhanh_a1b2)"
    );

    let long_titles: Vec<PendingFileChange> = (1..=3)
        .map(|i| PendingFileChange {
            path: format!("pages/long-{i}_p{i:03}/main.md"),
            content: Some(
                page_md(
                    &format!("p{i:03}"),
                    &format!("Tiêu đề rất dài tiếng Việt số {i} để kiểm tra cắt ngắn dưới 120 ký tự"),
                    "Body",
                )
                .into_bytes(),
            ),
        })
        .collect();
    let long_msg = build_sync_commit_message(&long_titles);
    assert!(long_msg.chars().count() <= 120);
    assert!(long_msg.starts_with("sync: update 3 pages ("));
}

#[tokio::test]
async fn non_fast_forward_retry_preserves_pulled_paths() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    let remote = FakeRemote::new_empty();
    let store = Arc::new(MemStore::default());
    let engine = SyncEngine::new(remote.clone(), store.clone());

    remote.seed_file(
        "main",
        "pages/remote-note_r111/main.md",
        page_md("r111", "Remote Note", "From remote").as_bytes(),
    );
    fs::create_dir_all(root.join("pages/local-note_l111")).unwrap();
    fs::write(
        root.join("pages/local-note_l111/main.md"),
        page_md("l111", "Local Note", "From local"),
    )
    .unwrap();

    remote.set_non_fast_forward_remaining(1);
    let out = engine
        .sync_once(root, "user/notes", "main", false)
        .await
        .unwrap();

    assert_eq!(out.state.status, SyncStatus::Idle);
    assert_eq!(remote.push_attempts(), 2);
    assert!(out
        .pulled_paths
        .contains(&"pages/remote-note_r111/main.md".to_string()));
    assert!(out
        .pushed_paths
        .contains(&"pages/local-note_l111/main.md".to_string()));
    assert!(root.join("pages/remote-note_r111/main.md").is_file());
}

#[tokio::test]
async fn skip_media_reconciles_identical_and_deleted_media_without_phantom_dirty() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    let remote = FakeRemote::new_empty();
    let store = Arc::new(MemStore::default());
    let engine = SyncEngine::new(remote.clone(), store.clone());

    // Identical media present on both remote and local, with no base_sha yet (fresh store)
    let img_bytes = b"SAME_PNG_BYTES";
    let img_path = "pages/shared_p111/assets/pic.png";
    remote.seed_file("main", img_path, img_bytes);
    fs::create_dir_all(root.join("pages/shared_p111/assets")).unwrap();
    fs::write(root.join("pages/shared_p111/main.md"), b"# Shared\n").unwrap();
    remote.seed_file("main", "pages/shared_p111/main.md", b"# Shared\n");
    fs::write(root.join(img_path), img_bytes).unwrap();

    // Both-deleted media: stale base_sha in store, absent on disk & remote
    store
        .upsert_file(&SyncFileRecord {
            rel_path: "pages/shared_p111/assets/gone.png".to_string(),
            base_blob_sha: Some("deadbeef".to_string()),
            local_blob_sha: Some("deadbeef".to_string()),
            last_synced_at: None,
        })
        .await
        .unwrap();

    let out = engine
        .sync_once_with_options(
            root,
            "user/notes",
            "main",
            SyncOptions {
                allow_secrets: false,
                skip_media: true,
            },
        )
        .await
        .unwrap();

    assert_eq!(out.state.status, SyncStatus::Idle);
    assert_eq!(out.state.dirty_count, 0);
    let stored_paths: Vec<String> = store
        .list_files()
        .await
        .unwrap()
        .into_iter()
        .map(|f| f.rel_path)
        .collect();
    assert!(stored_paths.contains(&img_path.to_string()));
    assert!(!stored_paths.contains(&"pages/shared_p111/assets/gone.png".to_string()));
}

#[tokio::test]
async fn initial_empty_remote_with_existing_default_gitignore_bootstraps_and_clears_dirty() {
    // Case A: Only local default .gitignore exists -> bootstrap remote & upsert .gitignore in store.
    let dir_a = TempDir::new().unwrap();
    let root_a = dir_a.path();
    fs::write(root_a.join(".gitignore"), DEFAULT_GITIGNORE).unwrap();

    let remote_a = FakeRemote::new_empty();
    let store_a = Arc::new(MemStore::default());
    let engine_a = SyncEngine::new(remote_a.clone(), store_a.clone());

    let out_a = engine_a
        .sync_once(root_a, "user/notes", "main", false)
        .await
        .unwrap();
    assert_eq!(out_a.state.status, SyncStatus::Idle);
    assert_eq!(out_a.state.dirty_count, 0);
    assert!(out_a.pushed_paths.is_empty());
    assert_eq!(
        remote_a.remote_file("main", ".gitignore").as_deref(),
        Some(DEFAULT_GITIGNORE)
    );
    assert_eq!(SyncEngine::count_dirty(root_a, store_a.as_ref()).await.unwrap(), 0);
    assert!(store_a
        .list_files()
        .await
        .unwrap()
        .iter()
        .any(|f| f.rel_path == ".gitignore"));

    // Case B: Local default .gitignore + page -> both bootstrapped & clean.
    let dir_b = TempDir::new().unwrap();
    let root_b = dir_b.path();
    fs::write(root_b.join(".gitignore"), DEFAULT_GITIGNORE).unwrap();
    fs::create_dir_all(root_b.join("pages/note_p111")).unwrap();
    fs::write(
        root_b.join("pages/note_p111/main.md"),
        page_md("p111", "Ghi chú đầu", "Nội dung"),
    )
    .unwrap();

    let remote_b = FakeRemote::new_empty();
    let store_b = Arc::new(MemStore::default());
    let engine_b = SyncEngine::new(remote_b.clone(), store_b.clone());

    let out_b = engine_b
        .sync_once(root_b, "user/notes", "main", false)
        .await
        .unwrap();
    assert_eq!(out_b.state.status, SyncStatus::Idle);
    assert_eq!(out_b.state.dirty_count, 0);
    assert_eq!(out_b.pushed_paths, vec!["pages/note_p111/main.md"]);
    assert!(remote_b.remote_file("main", ".gitignore").is_some());
    assert!(remote_b
        .remote_file("main", "pages/note_p111/main.md")
        .is_some());
    assert_eq!(SyncEngine::count_dirty(root_b, store_b.as_ref()).await.unwrap(), 0);
}

#[tokio::test]
async fn blocked_secrets_returns_empty_conflicts_without_fetching_remote_blobs() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    let remote = FakeRemote::new_empty();
    let store = Arc::new(MemStore::default());
    let engine = SyncEngine::new(remote.clone(), store.clone());

    // Initial baseline sync for diverged page
    remote.seed_file(
        "main",
        "pages/div_d111/main.md",
        page_md("d111", "Diverged Note", "Base body").as_bytes(),
    );
    let init = engine.sync_once(root, "user/notes", "main", false).await.unwrap();
    assert_eq!(init.state.status, SyncStatus::Idle);

    // Diverge on both sides + add a remote-only page + add a local page containing a secret
    remote.seed_file(
        "main",
        "pages/div_d111/main.md",
        page_md("d111", "Diverged Note", "Remote edit").as_bytes(),
    );
    remote.seed_file(
        "main",
        "pages/rem_r333/main.md",
        page_md("r333", "Remote Only", "Remote body").as_bytes(),
    );
    fs::write(
        root.join("pages/div_d111/main.md"),
        page_md("d111", "Diverged Note", "Local edit"),
    )
    .unwrap();
    let fake_key = format!("sk-proj-{}", "SecretCheck1234567890abcd");
    fs::create_dir_all(root.join("pages/key_k222")).unwrap();
    fs::write(
        root.join("pages/key_k222/main.md"),
        page_md("k222", "Key Note", &format!("API_KEY={fake_key}")),
    )
    .unwrap();

    let fetches_before = remote.blob_fetch_calls();
    let blocked = engine.sync_once(root, "user/notes", "main", false).await.unwrap();

    assert_eq!(blocked.state.status, SyncStatus::BlockedSecrets);
    assert!(blocked.state.conflicts.is_empty());
    assert!(!blocked.state.secret_warnings.is_empty());
    assert_eq!(blocked.state.dirty_count, 2);
    assert!(blocked.pulled_paths.is_empty());
    assert!(blocked.pushed_paths.is_empty());
    assert_eq!(remote.blob_fetch_calls(), fetches_before);
}

#[tokio::test]
async fn initial_empty_remote_with_stale_base_shas_preserves_and_reuploads_local_files() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    fs::write(root.join(".gitignore"), DEFAULT_GITIGNORE).unwrap();
    fs::create_dir_all(root.join("pages/keep_k111")).unwrap();
    fs::write(
        root.join("pages/keep_k111/main.md"),
        page_md("k111", "Keep Note", "Important local notes"),
    )
    .unwrap();

    let remote = FakeRemote::new_empty();
    let store = Arc::new(MemStore::default());
    let engine = SyncEngine::new(remote.clone(), store.clone());

    let first = engine.sync_once(root, "user/notes", "main", false).await.unwrap();
    assert_eq!(first.state.status, SyncStatus::Idle);

    // Simulate extra stale store record + deleted/recreated empty remote branch under the same repo & branch.
    store
        .upsert_file(&SyncFileRecord {
            rel_path: "pages/ghost_g999/main.md".to_string(),
            base_blob_sha: Some("deadbeef".to_string()),
            local_blob_sha: Some("deadbeef".to_string()),
            last_synced_at: None,
        })
        .await
        .unwrap();
    remote.clear_branch("main");

    let second = engine.sync_once(root, "user/notes", "main", false).await.unwrap();
    assert_eq!(second.state.status, SyncStatus::Idle);
    assert_eq!(second.state.dirty_count, 0);
    assert!(root.join("pages/keep_k111/main.md").is_file());
    assert!(root.join(".gitignore").is_file());
    assert!(remote.remote_file("main", "pages/keep_k111/main.md").is_some());
    assert!(remote.remote_file("main", ".gitignore").is_some());
    assert!(!store
        .list_files()
        .await
        .unwrap()
        .iter()
        .any(|f| f.rel_path == "pages/ghost_g999/main.md"));
    assert_eq!(SyncEngine::count_dirty(root, store.as_ref()).await.unwrap(), 0);
}

#[tokio::test]
async fn initial_empty_remote_push_failure_after_bootstrap_does_not_wipe_local_files() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    fs::write(root.join(".gitignore"), DEFAULT_GITIGNORE).unwrap();
    fs::create_dir_all(root.join("pages/keep_k111")).unwrap();
    fs::write(
        root.join("pages/keep_k111/main.md"),
        page_md("k111", "Keep Note", "Critical user data"),
    )
    .unwrap();

    let remote = FakeRemote::new_empty();
    let store = Arc::new(MemStore::default());
    let engine = SyncEngine::new(remote.clone(), store.clone());

    let first = engine.sync_once(root, "user/notes", "main", false).await.unwrap();
    assert_eq!(first.state.status, SyncStatus::Idle);

    // Same repo/branch wiped remotely; bootstrap_branch creates .gitignore then fails 422 before commit completes.
    remote.clear_branch("main");
    remote.set_bootstrap_then_nff_once(true);

    let second = engine.sync_once(root, "user/notes", "main", false).await.unwrap();
    assert_eq!(second.state.status, SyncStatus::Idle);
    assert!(remote.push_attempts() >= 3);
    assert!(root.join("pages/keep_k111/main.md").is_file());
    assert!(root.join(".gitignore").is_file());
    assert!(remote.remote_file("main", "pages/keep_k111/main.md").is_some());
    assert_eq!(SyncEngine::count_dirty(root, store.as_ref()).await.unwrap(), 0);
}

#[tokio::test]
async fn resolve_conflict_duplicate_fetch_failure_leaves_disk_and_pending_flag_clean() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    fs::write(root.join(".gitignore"), DEFAULT_GITIGNORE).unwrap();
    fs::create_dir_all(root.join("pages/trang-1_p111")).unwrap();
    fs::write(
        root.join("pages/trang-1_p111/main.md"),
        page_md("p111", "Trang 1", "Base body"),
    )
    .unwrap();

    let remote = FakeRemote::new_empty();
    let store = Arc::new(MemStore::default());
    let engine = SyncEngine::new(remote.clone(), store.clone());
    engine.sync_once(root, "user/notes", "main", false).await.unwrap();

    let remote_bytes = page_md("p111", "Trang 1", "Remote diverging body").into_bytes();
    let remote_sha = git_blob_sha1("pages/trang-1_p111/main.md", &remote_bytes);
    remote.seed_file("main", "pages/trang-1_p111/main.md", &remote_bytes);
    fs::write(
        root.join("pages/trang-1_p111/main.md"),
        page_md("p111", "Trang 1", "Local draft must survive"),
    )
    .unwrap();

    remote.set_fail_blob_sha(Some(remote_sha));
    let err = engine
        .resolve_conflict(
            root,
            "user/notes",
            "main",
            "pages/trang-1_p111/main.md",
            SyncConflictResolution::Duplicate,
        )
        .await
        .unwrap_err();
    assert!(matches!(err, DomainError::Network(_)));

    assert!(fs::read_to_string(root.join("pages/trang-1_p111/main.md"))
        .unwrap()
        .contains("Local draft must survive"));
    let dirs: Vec<String> = fs::read_dir(root.join("pages"))
        .unwrap()
        .filter_map(|e| e.ok())
        .filter_map(|e| e.file_name().into_string().ok())
        .collect();
    assert_eq!(dirs, vec!["trang-1_p111".to_string()]);
    assert_eq!(store.get_meta(META_CACHE_REBUILD_PENDING).await.unwrap(), None);
}

#[tokio::test]
async fn resolve_conflict_reload_and_duplicate_set_rebuild_pending_and_repo_switch_preserves_it() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    fs::write(root.join(".gitignore"), DEFAULT_GITIGNORE).unwrap();
    fs::create_dir_all(root.join("pages/trang-1_p111")).unwrap();
    fs::write(
        root.join("pages/trang-1_p111/main.md"),
        page_md("p111", "Trang 1", "Base body"),
    )
    .unwrap();

    let remote = FakeRemote::new_empty();
    let store = Arc::new(MemStore::default());
    let engine = SyncEngine::new(remote.clone(), store.clone());
    engine.sync_once(root, "user/notes", "main", false).await.unwrap();

    // 1. Reload sets META_CACHE_REBUILD_PENDING = "1".
    remote.seed_file(
        "main",
        "pages/trang-1_p111/main.md",
        page_md("p111", "Trang 1", "Remote v2").as_bytes(),
    );
    engine
        .resolve_conflict(
            root,
            "user/notes",
            "main",
            "pages/trang-1_p111/main.md",
            SyncConflictResolution::Reload,
        )
        .await
        .unwrap();
    assert_eq!(
        store.get_meta(META_CACHE_REBUILD_PENDING).await.unwrap().as_deref(),
        Some("1")
    );

    // 2. Duplicate also sets META_CACHE_REBUILD_PENDING = "1".
    store.set_meta(META_CACHE_REBUILD_PENDING, "0").await.unwrap();
    remote.seed_file(
        "main",
        "pages/trang-1_p111/main.md",
        page_md("p111", "Trang 1", "Remote v3").as_bytes(),
    );
    fs::write(
        root.join("pages/trang-1_p111/main.md"),
        page_md("p111", "Trang 1", "Local edit"),
    )
    .unwrap();
    engine
        .resolve_conflict(
            root,
            "user/notes",
            "main",
            "pages/trang-1_p111/main.md",
            SyncConflictResolution::Duplicate,
        )
        .await
        .unwrap();
    assert_eq!(
        store.get_meta(META_CACHE_REBUILD_PENDING).await.unwrap().as_deref(),
        Some("1")
    );

    // 3. Switching repo/branch clears sync state but preserves META_CACHE_REBUILD_PENDING = "1".
    engine
        .sync_once(root, "user/other-repo", "main", false)
        .await
        .unwrap();
    assert_eq!(
        store.get_meta(META_CACHE_REBUILD_PENDING).await.unwrap().as_deref(),
        Some("1")
    );
}
