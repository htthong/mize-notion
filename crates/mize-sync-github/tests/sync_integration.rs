use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde_json::json;
use tempfile::TempDir;

use mize_domain::{
    DomainError, GithubRepoSummary, GithubUserProfile, GithubVerifyResult, PendingFileChange,
    RemoteBranchHead, RemoteTreeEntry, RemoteTreeSnapshot, SyncConflictResolution, SyncFileRecord,
    SyncRemote, SyncStateStore, SyncStatus,
};
use mize_sync_github::{
    git_blob_sha1, is_synced_rel_path, parse_device_poll_json, scan_local_workspace, RawDevicePoll,
    SyncEngine, DEFAULT_GITIGNORE,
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

    let out = engine.sync_once(root, "user/notes", "main").await.unwrap();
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
    let init = engine.sync_once(root, "user/notes", "main").await.unwrap();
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

    let synced = engine.sync_once(root, "user/notes", "main").await.unwrap();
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
    let c2 = engine.sync_once(root, "user/notes", "main").await.unwrap();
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
}
