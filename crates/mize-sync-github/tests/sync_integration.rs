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
    git_blob_sha1, is_synced_rel_path, parse_device_poll_json, parse_device_poll_response,
    remove_file_and_prune, scan_local_workspace, RawDevicePoll, SyncEngine, SyncOptions,
    DEFAULT_GITIGNORE,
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
}

#[derive(Default)]
struct FakeRemote {
    inner: Mutex<RemoteInner>,
}

impl FakeRemote {
    fn new_empty() -> Arc<Self> {
        Arc::new(Self::default())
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
        let st = self.inner.lock().unwrap();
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
        _message: &str,
    ) -> Result<RemoteBranchHead, DomainError> {
        let mut st = self.inner.lock().unwrap();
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
        Ok(next_head)
    }
}

fn page_md(id: &str, title: &str, body: &str) -> String {
    format!(
        "---\nid: {id}\ntitle: {title}\nparentId: root\ncreated: 2026-11-29T00:00:00Z\nupdated: 2026-11-29T00:00:00Z\n---\n{body}\n"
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
            "---\nid: {id}\ntitle: {title}\nparentId: root\ncreated: 2026-11-29T00:00:00Z\nupdated: 2026-11-29T00:00:00Z\nnoSync: true\n---\n{body}\n"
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
        "---\nid: {id}\ntitle: {title}\nstatus: todo\n{due_line}created: 2026-11-30T08:00:00Z\nupdated: 2026-11-30T08:00:00Z\n---\n{notes}"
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
