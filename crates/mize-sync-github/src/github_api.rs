use std::sync::Arc;

use async_trait::async_trait;
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use reqwest::header::{ACCEPT, AUTHORIZATION, HeaderMap, HeaderValue, USER_AGENT};
use reqwest::StatusCode;
use serde::Deserialize;
use serde_json::json;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

use mize_domain::{
    DomainError, GithubRepoSummary, GithubUserProfile, GithubVerifyResult, PageVersionEntry,
    PendingFileChange, RemoteBranchHead, RemoteTreeEntry, RemoteTreeSnapshot, SyncRemote,
};

use crate::blob::{is_synced_rel_path, normalize_for_hash, DEFAULT_GITIGNORE};
use crate::engine::MAX_BLOB_CONCURRENCY;

const DEFAULT_API_BASE: &str = "https://api.github.com";

pub fn validate_repo_slug(repo: &str) -> Result<(&str, &str), DomainError> {
    let trimmed = repo.trim();
    let mut parts = trimmed.split('/');
    let Some(owner) = parts.next() else {
        return Err(DomainError::Validation("Repo phải có dạng owner/repo".into()));
    };
    let Some(name) = parts.next() else {
        return Err(DomainError::Validation("Repo phải có dạng owner/repo".into()));
    };
    if parts.next().is_some()
        || owner.is_empty()
        || name.is_empty()
        || !owner
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err(DomainError::Validation("Repo phải có dạng owner/repo hợp lệ".into()));
    }
    Ok((owner, name))
}

#[derive(Clone)]
pub struct GithubApiClient {
    client: reqwest::Client,
    token: String,
    api_base: String,
}

impl GithubApiClient {
    pub fn new(token: impl Into<String>) -> Self {
        Self::with_base_url(token, DEFAULT_API_BASE)
    }

    pub fn with_base_url(token: impl Into<String>, api_base: impl Into<String>) -> Self {
        let mut headers = HeaderMap::new();
        headers.insert(
            ACCEPT,
            HeaderValue::from_static("application/vnd.github+json"),
        );
        headers.insert(
            "X-GitHub-Api-Version",
            HeaderValue::from_static("2022-11-28"),
        );
        headers.insert(USER_AGENT, HeaderValue::from_static("Mize-Notion/0.1"));
        let client = reqwest::Client::builder()
            .default_headers(headers)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            client,
            token: token.into().trim().to_string(),
            api_base: api_base.into().trim_end_matches('/').to_string(),
        }
    }

    fn auth_header(&self) -> Result<String, DomainError> {
        if self.token.trim().is_empty() {
            return Err(DomainError::AuthRequired(
                "Chưa cấu hình GitHub token".to_string(),
            ));
        }
        Ok(format!("Bearer {}", self.token.trim()))
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", self.api_base, path)
    }

    pub(crate) async fn send_get(&self, path: &str) -> Result<reqwest::Response, DomainError> {
        let auth = self.auth_header()?;
        self.client
            .get(self.url(path))
            .header(AUTHORIZATION, auth)
            .send()
            .await
            .map_err(|e| DomainError::Network(format!("Lỗi kết nối GitHub: {e}")))
    }

    pub(crate) async fn read_error_message(resp: reqwest::Response) -> (StatusCode, String) {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        let msg = serde_json::from_str::<GhErrBody>(&body)
            .ok()
            .and_then(|e| e.message)
            .unwrap_or_else(|| {
                if body.trim().is_empty() {
                    format!("GitHub HTTP {}", status.as_u16())
                } else {
                    format!("GitHub HTTP {}: {}", status.as_u16(), body.trim())
                }
            });
        (status, msg)
    }

    pub(crate) fn map_http_error(status: StatusCode, msg: String) -> DomainError {
        match status {
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
                DomainError::AuthRequired(format!("GitHub từ chối xác thực/quyền: {msg}"))
            }
            StatusCode::NOT_FOUND => DomainError::NotFound(msg),
            StatusCode::UNPROCESSABLE_ENTITY => DomainError::NonFastForward(msg),
            _ => DomainError::Network(msg),
        }
    }

    async fn fetch_commit_tree(&self, owner: &str, name: &str, commit_sha: &str) -> Result<String, DomainError> {
        let resp = self
            .send_get(&format!("/repos/{owner}/{name}/git/commits/{commit_sha}"))
            .await?;
        if !resp.status().is_success() {
            let (st, msg) = Self::read_error_message(resp).await;
            return Err(Self::map_http_error(st, msg));
        }
        let commit: GhCommitResp = resp
            .json()
            .await
            .map_err(|e| DomainError::Network(format!("JSON commit lỗi: {e}")))?;
        Ok(commit.tree.sha)
    }

    async fn fetch_branch_head_opt(
        &self,
        owner: &str,
        name: &str,
        branch: &str,
    ) -> Result<(Option<RemoteBranchHead>, bool), DomainError> {
        let resp = self
            .send_get(&format!("/repos/{owner}/{name}/git/ref/heads/{branch}"))
            .await?;
        let status = resp.status();
        if status == StatusCode::NOT_FOUND || status == StatusCode::CONFLICT {
            let is_empty_conflict = status == StatusCode::CONFLICT;
            return Ok((None, is_empty_conflict));
        }
        if !status.is_success() {
            let (st, msg) = Self::read_error_message(resp).await;
            return Err(Self::map_http_error(st, msg));
        }
        let r: GhRefResp = resp
            .json()
            .await
            .map_err(|e| DomainError::Network(format!("JSON ref lỗi: {e}")))?;
        let commit_sha = r.object.sha;
        let tree_sha = self.fetch_commit_tree(owner, name, &commit_sha).await?;
        Ok((
            Some(RemoteBranchHead {
                commit_sha,
                tree_sha,
            }),
            false,
        ))
    }

    async fn bootstrap_branch(
        &self,
        owner: &str,
        name: &str,
        branch: &str,
    ) -> Result<RemoteBranchHead, DomainError> {
        let auth = self.auth_header()?;
        let body = json!({
            "message": "chore(mize): initialize sync repository",
            "content": BASE64.encode(DEFAULT_GITIGNORE),
            "branch": branch,
        });
        let resp = self
            .client
            .put(self.url(&format!("/repos/{owner}/{name}/contents/.gitignore")))
            .header(AUTHORIZATION, auth)
            .json(&body)
            .send()
            .await
            .map_err(|e| DomainError::Network(format!("Lỗi khởi tạo repo GitHub: {e}")))?;

        if !resp.status().is_success() {
            let (st, msg) = Self::read_error_message(resp).await;
            return Err(Self::map_http_error(st, msg));
        }

        let created: GhContentsPutResp = resp
            .json()
            .await
            .map_err(|e| DomainError::Network(format!("JSON bootstrap lỗi: {e}")))?;
        let commit_sha = created.commit.sha;
        let tree_sha = match created.commit.tree {
            Some(t) => t.sha,
            None => self.fetch_commit_tree(owner, name, &commit_sha).await?,
        };
        Ok(RemoteBranchHead {
            commit_sha,
            tree_sha,
        })
    }
}

#[async_trait]
impl SyncRemote for GithubApiClient {
    async fn get_current_user(&self) -> Result<GithubUserProfile, DomainError> {
        let resp = self.send_get("/user").await?;
        if !resp.status().is_success() {
            let (st, msg) = Self::read_error_message(resp).await;
            return Err(Self::map_http_error(st, msg));
        }
        let user: GhUserResp = resp
            .json()
            .await
            .map_err(|e| DomainError::Network(format!("JSON user GitHub lỗi: {e}")))?;
        Ok(GithubUserProfile {
            login: user.login,
            name: user.name,
            avatar_url: user.avatar_url,
        })
    }

    async fn create_repo(
        &self,
        name: &str,
        private: bool,
    ) -> Result<GithubRepoSummary, DomainError> {
        let trimmed = name.trim();
        if trimmed.is_empty()
            || !trimmed
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        {
            return Err(DomainError::Validation(
                "Tên repo chỉ được gồm chữ, số, '-', '_' hoặc '.'".to_string(),
            ));
        }
        let auth = self.auth_header()?;
        let resp = self
            .client
            .post(self.url("/user/repos"))
            .header(AUTHORIZATION, auth)
            .json(&json!({
                "name": trimmed,
                "private": private,
                "auto_init": false,
                "description": "Mize-Notion notes vault",
            }))
            .send()
            .await
            .map_err(|e| DomainError::Network(format!("Lỗi tạo repo GitHub: {e}")))?;
        if !resp.status().is_success() {
            let (st, msg) = Self::read_error_message(resp).await;
            return Err(Self::map_http_error(st, msg));
        }
        let created: GhRepoResp = resp
            .json()
            .await
            .map_err(|e| DomainError::Network(format!("JSON create repo lỗi: {e}")))?;
        Ok(GithubRepoSummary {
            full_name: created.full_name,
            private: created.private,
            default_branch: created.default_branch,
            permissions_push: true,
        })
    }

    async fn list_user_repos(&self) -> Result<Vec<GithubRepoSummary>, DomainError> {
        let resp = self
            .send_get("/user/repos?affiliation=owner,collaborator,organization_member&sort=updated&per_page=100")
            .await?;
        if !resp.status().is_success() {
            let (st, msg) = Self::read_error_message(resp).await;
            return Err(Self::map_http_error(st, msg));
        }
        let repos: Vec<GhRepoResp> = resp
            .json()
            .await
            .map_err(|e| DomainError::Network(format!("JSON danh sách repo lỗi: {e}")))?;
        Ok(repos
            .into_iter()
            .map(|r| GithubRepoSummary {
                full_name: r.full_name,
                private: r.private,
                default_branch: r.default_branch,
                permissions_push: r.permissions.map(|p| p.push).unwrap_or(true),
            })
            .collect())
    }

    async fn verify_repo(
        &self,
        repo: &str,
        branch: &str,
    ) -> Result<GithubVerifyResult, DomainError> {
        let (owner, name) = validate_repo_slug(repo)?;
        let resp = self.send_get(&format!("/repos/{owner}/{name}")).await?;
        if !resp.status().is_success() {
            let (st, msg) = Self::read_error_message(resp).await;
            return Err(Self::map_http_error(st, msg));
        }
        let info: GhRepoResp = resp
            .json()
            .await
            .map_err(|e| DomainError::Network(format!("JSON repo lỗi: {e}")))?;
        let eff_branch = if branch.trim().is_empty() {
            info.default_branch.as_str()
        } else {
            branch.trim()
        };
        let (head_opt, is_empty_conflict) =
            self.fetch_branch_head_opt(owner, name, eff_branch).await?;
        let branch_exists = head_opt.is_some();
        let is_empty = is_empty_conflict || (!branch_exists && info.size.unwrap_or(0) == 0);
        Ok(GithubVerifyResult {
            ok: true,
            full_name: info.full_name,
            private: info.private,
            default_branch: info.default_branch,
            branch_exists,
            is_empty,
        })
    }

    async fn fetch_tree(
        &self,
        repo: &str,
        branch: &str,
    ) -> Result<RemoteTreeSnapshot, DomainError> {
        let (owner, name) = validate_repo_slug(repo)?;
        let eff_branch = branch.trim();
        let (Some(head), _) = self.fetch_branch_head_opt(owner, name, eff_branch).await? else {
            return Ok(RemoteTreeSnapshot::default());
        };
        let resp = self
            .send_get(&format!(
                "/repos/{owner}/{name}/git/trees/{}?recursive=1",
                head.tree_sha
            ))
            .await?;
        if !resp.status().is_success() {
            let (st, msg) = Self::read_error_message(resp).await;
            return Err(Self::map_http_error(st, msg));
        }
        let tree: GhTreeResp = resp
            .json()
            .await
            .map_err(|e| DomainError::Network(format!("JSON tree lỗi: {e}")))?;
        let entries = tree
            .tree
            .into_iter()
            .filter(|e| e.kind == "blob" && is_synced_rel_path(&e.path))
            .map(|e| RemoteTreeEntry {
                path: e.path,
                sha: e.sha,
                size: e.size.unwrap_or(0),
            })
            .collect();
        Ok(RemoteTreeSnapshot {
            head: Some(head),
            entries,
        })
    }

    async fn fetch_blob(&self, repo: &str, sha: &str) -> Result<Vec<u8>, DomainError> {
        let (owner, name) = validate_repo_slug(repo)?;
        let resp = self
            .send_get(&format!("/repos/{owner}/{name}/git/blobs/{sha}"))
            .await?;
        if !resp.status().is_success() {
            let (st, msg) = Self::read_error_message(resp).await;
            return Err(Self::map_http_error(st, msg));
        }
        let blob: GhBlobResp = resp
            .json()
            .await
            .map_err(|e| DomainError::Network(format!("JSON blob lỗi: {e}")))?;
        if blob.encoding.eq_ignore_ascii_case("base64") {
            let cleaned: String = blob
                .content
                .chars()
                .filter(|c| !c.is_ascii_whitespace())
                .collect();
            BASE64
                .decode(cleaned)
                .map_err(|e| DomainError::Io(format!("Giải mã blob base64 thất bại: {e}")))
        } else {
            Ok(blob.content.into_bytes())
        }
    }

    async fn push_commit(
        &self,
        repo: &str,
        branch: &str,
        parent: Option<&RemoteBranchHead>,
        changes: &[PendingFileChange],
        message: &str,
    ) -> Result<RemoteBranchHead, DomainError> {
        let (owner, name) = validate_repo_slug(repo)?;
        let eff_branch = branch.trim();
        let auth = self.auth_header()?;

        let base_head = match parent {
            Some(head) => head.clone(),
            None => self.bootstrap_branch(owner, name, eff_branch).await?,
        };

        if changes.is_empty() {
            return Ok(base_head);
        }

        let mut tree_entries: Vec<Option<serde_json::Value>> = vec![None; changes.len()];
        let semaphore = Arc::new(Semaphore::new(MAX_BLOB_CONCURRENCY));
        let mut join_set = JoinSet::new();
        let blob_url = Arc::new(self.url(&format!("/repos/{owner}/{name}/git/blobs")));
        let auth_header = Arc::new(auth.clone());

        for (idx, ch) in changes.iter().enumerate() {
            if let Some(raw) = &ch.content {
                let normalized = normalize_for_hash(&ch.path, raw);
                let b64 = BASE64.encode(normalized.as_ref());
                let path = ch.path.clone();
                let client = self.client.clone();
                let semaphore = Arc::clone(&semaphore);
                let blob_url = Arc::clone(&blob_url);
                let auth_header = Arc::clone(&auth_header);

                join_set.spawn(async move {
                    let _permit = semaphore
                        .acquire_owned()
                        .await
                        .map_err(|_| DomainError::Io("Semaphore upload blob đã đóng".to_string()))?;
                    let blob_resp = client
                        .post(blob_url.as_str())
                        .header(AUTHORIZATION, auth_header.as_str())
                        .json(&json!({
                            "content": b64,
                            "encoding": "base64",
                        }))
                        .send()
                        .await
                        .map_err(|e| DomainError::Network(format!("Lỗi upload blob GitHub: {e}")))?;
                    if !blob_resp.status().is_success() {
                        let (st, msg) = Self::read_error_message(blob_resp).await;
                        return Err(Self::map_http_error(st, msg));
                    }
                    let created: GhShaResp = blob_resp
                        .json()
                        .await
                        .map_err(|e| DomainError::Network(format!("JSON create blob lỗi: {e}")))?;
                    Ok::<_, DomainError>((idx, path, created.sha))
                });
            } else {
                tree_entries[idx] = Some(json!({
                    "path": ch.path,
                    "mode": "100644",
                    "type": "blob",
                    "sha": serde_json::Value::Null,
                }));
            }
        }

        while let Some(joined) = join_set.join_next().await {
            match joined {
                Ok(Ok((idx, path, sha))) => {
                    tree_entries[idx] = Some(json!({
                        "path": path,
                        "mode": "100644",
                        "type": "blob",
                        "sha": sha,
                    }));
                }
                Ok(Err(err)) => {
                    join_set.abort_all();
                    return Err(err);
                }
                Err(join_err) => {
                    join_set.abort_all();
                    return Err(DomainError::Network(format!(
                        "Tác vụ upload blob bị hủy: {join_err}"
                    )));
                }
            }
        }

        let tree_entries: Vec<serde_json::Value> = tree_entries.into_iter().flatten().collect();

        let tree_resp = self
            .client
            .post(self.url(&format!("/repos/{owner}/{name}/git/trees")))
            .header(AUTHORIZATION, &auth)
            .json(&json!({
                "base_tree": base_head.tree_sha,
                "tree": tree_entries,
            }))
            .send()
            .await
            .map_err(|e| DomainError::Network(format!("Lỗi tạo Git tree: {e}")))?;
        if !tree_resp.status().is_success() {
            let (st, msg) = Self::read_error_message(tree_resp).await;
            return Err(Self::map_http_error(st, msg));
        }
        let new_tree: GhShaResp = tree_resp
            .json()
            .await
            .map_err(|e| DomainError::Network(format!("JSON tree create lỗi: {e}")))?;

        let commit_resp = self
            .client
            .post(self.url(&format!("/repos/{owner}/{name}/git/commits")))
            .header(AUTHORIZATION, &auth)
            .json(&json!({
                "message": message,
                "tree": new_tree.sha,
                "parents": [base_head.commit_sha],
            }))
            .send()
            .await
            .map_err(|e| DomainError::Network(format!("Lỗi tạo Git commit: {e}")))?;
        if !commit_resp.status().is_success() {
            let (st, msg) = Self::read_error_message(commit_resp).await;
            return Err(Self::map_http_error(st, msg));
        }
        let new_commit: GhShaResp = commit_resp
            .json()
            .await
            .map_err(|e| DomainError::Network(format!("JSON commit create lỗi: {e}")))?;

        let ref_resp = self
            .client
            .patch(self.url(&format!("/repos/{owner}/{name}/git/refs/heads/{eff_branch}")))
            .header(AUTHORIZATION, &auth)
            .json(&json!({
                "sha": new_commit.sha,
                "force": false,
            }))
            .send()
            .await
            .map_err(|e| DomainError::Network(format!("Lỗi cập nhật branch ref: {e}")))?;
        if !ref_resp.status().is_success() {
            let (st, msg) = Self::read_error_message(ref_resp).await;
            if st == StatusCode::CONFLICT || st == StatusCode::UNPROCESSABLE_ENTITY {
                return Err(DomainError::NonFastForward(msg));
            }
            return Err(Self::map_http_error(st, msg));
        }

        Ok(RemoteBranchHead {
            commit_sha: new_commit.sha,
            tree_sha: new_tree.sha,
        })
    }

    async fn list_file_commits(
        &self,
        repo: &str,
        branch: &str,
        rel_path: &str,
        limit: usize,
    ) -> Result<Vec<PageVersionEntry>, DomainError> {
        self.list_file_commits_remote(repo, branch, rel_path, limit)
            .await
    }

    async fn fetch_file_at_commit(
        &self,
        repo: &str,
        commit_sha: &str,
        rel_path: &str,
    ) -> Result<Vec<u8>, DomainError> {
        self.fetch_file_at_commit_remote(repo, commit_sha, rel_path)
            .await
    }
}

#[derive(Deserialize)]
struct GhErrBody {
    message: Option<String>,
}

#[derive(Deserialize)]
struct GhUserResp {
    login: String,
    name: Option<String>,
    avatar_url: Option<String>,
}

#[derive(Deserialize)]
struct GhPermissions {
    #[serde(default)]
    push: bool,
}

#[derive(Deserialize)]
struct GhRepoResp {
    full_name: String,
    private: bool,
    default_branch: String,
    size: Option<u64>,
    permissions: Option<GhPermissions>,
}

#[derive(Deserialize)]
struct GhRefObj {
    sha: String,
}

#[derive(Deserialize)]
struct GhRefResp {
    object: GhRefObj,
}

#[derive(Deserialize)]
struct GhShaResp {
    sha: String,
}

#[derive(Deserialize)]
struct GhCommitResp {
    tree: GhShaResp,
}

#[derive(Deserialize)]
struct GhContentsCommit {
    sha: String,
    tree: Option<GhShaResp>,
}

#[derive(Deserialize)]
struct GhContentsPutResp {
    commit: GhContentsCommit,
}

#[derive(Deserialize)]
struct GhTreeNode {
    path: String,
    #[serde(rename = "type")]
    kind: String,
    sha: String,
    size: Option<u64>,
}

#[derive(Deserialize)]
struct GhTreeResp {
    tree: Vec<GhTreeNode>,
}

#[derive(Deserialize)]
struct GhBlobResp {
    content: String,
    encoding: String,
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Mutex;
    use std::time::Duration;

    use super::*;

    struct MockServerState {
        blob_delay_ms: u64,
        fail_on_blob_call: Option<usize>,
        blob_calls: AtomicUsize,
        active_blobs: AtomicUsize,
        max_concurrent_blobs: AtomicUsize,
        tree_calls: AtomicUsize,
        last_tree_entries: Mutex<Vec<serde_json::Value>>,
        last_ref_patch: Mutex<Option<serde_json::Value>>,
    }

    struct ActiveBlobGuard<'a>(&'a AtomicUsize);

    impl Drop for ActiveBlobGuard<'_> {
        fn drop(&mut self) {
            self.0.fetch_sub(1, Ordering::SeqCst);
        }
    }

    struct MockServer {
        addr: String,
        stop: Arc<AtomicBool>,
        state: Arc<MockServerState>,
        handle: Option<std::thread::JoinHandle<()>>,
    }

    impl Drop for MockServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    fn read_http_request(stream: &mut TcpStream) -> Option<(String, String, Vec<u8>)> {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 1024];
        let header_end = loop {
            let n = stream.read(&mut chunk).ok()?;
            if n == 0 {
                return None;
            }
            buf.extend_from_slice(&chunk[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
        };
        let header_str = String::from_utf8_lossy(&buf[..header_end]).to_string();
        let mut lines = header_str.split("\r\n");
        let req_line = lines.next()?;
        let mut parts = req_line.split_whitespace();
        let method = parts.next()?.to_string();
        let path = parts.next()?.to_string();
        let mut content_len = 0usize;
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                if k.trim().eq_ignore_ascii_case("content-length") {
                    content_len = v.trim().parse().unwrap_or(0);
                }
            }
        }
        while buf.len() < header_end + content_len {
            let n = stream.read(&mut chunk).ok()?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
        }
        let body = buf[header_end..header_end + content_len].to_vec();
        Some((method, path, body))
    }

    fn write_http_response(stream: &mut TcpStream, status: u16, reason: &str, body: &str) {
        let resp = format!(
            "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = stream.write_all(resp.as_bytes());
        let _ = stream.flush();
    }

    fn start_mock_server(blob_delay_ms: u64, fail_on_blob_call: Option<usize>) -> MockServer {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let addr = format!("http://{}", listener.local_addr().unwrap());
        let stop = Arc::new(AtomicBool::new(false));
        let state = Arc::new(MockServerState {
            blob_delay_ms,
            fail_on_blob_call,
            blob_calls: AtomicUsize::new(0),
            active_blobs: AtomicUsize::new(0),
            max_concurrent_blobs: AtomicUsize::new(0),
            tree_calls: AtomicUsize::new(0),
            last_tree_entries: Mutex::new(Vec::new()),
            last_ref_patch: Mutex::new(None),
        });

        let stop_bg = Arc::clone(&stop);
        let state_bg = Arc::clone(&state);
        let handle = std::thread::spawn(move || {
            let mut workers = Vec::new();
            while !stop_bg.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let st = Arc::clone(&state_bg);
                        workers.push(std::thread::spawn(move || {
                            let _ = stream.set_nonblocking(false);
                            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                            let Some((method, path, body)) = read_http_request(&mut stream) else {
                                return;
                            };
                            match (method.as_str(), path.as_str()) {
                                ("POST", "/repos/u/r/git/blobs") => {
                                    let idx = st.blob_calls.fetch_add(1, Ordering::SeqCst) + 1;
                                    let cur = st.active_blobs.fetch_add(1, Ordering::SeqCst) + 1;
                                    st.max_concurrent_blobs.fetch_max(cur, Ordering::SeqCst);
                                    let _guard = ActiveBlobGuard(&st.active_blobs);
                                    if st.blob_delay_ms > 0 {
                                        std::thread::sleep(Duration::from_millis(st.blob_delay_ms));
                                    }
                                    if st.fail_on_blob_call == Some(idx) {
                                        write_http_response(
                                            &mut stream,
                                            500,
                                            "Internal Server Error",
                                            r#"{"message":"simulated upload failure"}"#,
                                        );
                                    } else {
                                        let payload = format!(r#"{{"sha":"blob_{idx}"}}"#);
                                        write_http_response(&mut stream, 201, "Created", &payload);
                                    }
                                }
                                ("POST", "/repos/u/r/git/trees") => {
                                    st.tree_calls.fetch_add(1, Ordering::SeqCst);
                                    if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&body) {
                                        if let Some(arr) = val.get("tree").and_then(|v| v.as_array()) {
                                            *st.last_tree_entries.lock().unwrap() = arr.clone();
                                        }
                                    }
                                    write_http_response(
                                        &mut stream,
                                        201,
                                        "Created",
                                        r#"{"sha":"tree_new"}"#,
                                    );
                                }
                                ("POST", "/repos/u/r/git/commits") => {
                                    write_http_response(
                                        &mut stream,
                                        201,
                                        "Created",
                                        r#"{"sha":"commit_new"}"#,
                                    );
                                }
                                ("PATCH", "/repos/u/r/git/refs/heads/main") => {
                                    if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&body) {
                                        *st.last_ref_patch.lock().unwrap() = Some(val);
                                    }
                                    write_http_response(
                                        &mut stream,
                                        200,
                                        "OK",
                                        r#"{"object":{"sha":"commit_new"}}"#,
                                    );
                                }
                                _ => {
                                    write_http_response(
                                        &mut stream,
                                        404,
                                        "Not Found",
                                        r#"{"message":"unexpected route"}"#,
                                    );
                                }
                            }
                        }));
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
            for w in workers {
                let _ = w.join();
            }
        });

        MockServer {
            addr,
            stop,
            state,
            handle: Some(handle),
        }
    }

    #[tokio::test]
    async fn push_commit_uploads_blobs_in_bounded_parallel_and_preserves_order() {
        let server = start_mock_server(25, None);
        let client = GithubApiClient::with_base_url("ghp_testtoken", &server.addr);
        let parent = RemoteBranchHead {
            commit_sha: "commit_0".into(),
            tree_sha: "tree_0".into(),
        };

        let mut changes: Vec<PendingFileChange> = (1..=12)
            .map(|i| PendingFileChange {
                path: format!("pages/p{i:02}_id{i}/main.md"),
                content: Some(format!("content {i}").into_bytes()),
            })
            .collect();
        changes.push(PendingFileChange {
            path: "pages/deleted_del/main.md".into(),
            content: None,
        });

        let head = client
            .push_commit("u/r", "main", Some(&parent), &changes, "sync: update 13 pages")
            .await
            .unwrap();
        assert_eq!(head.commit_sha, "commit_new");
        assert_eq!(head.tree_sha, "tree_new");

        let max_c = server.state.max_concurrent_blobs.load(Ordering::SeqCst);
        assert!(
            (2..=MAX_BLOB_CONCURRENCY).contains(&max_c),
            "expected 2..={MAX_BLOB_CONCURRENCY} concurrent uploads, got {max_c}"
        );

        let entries = server.state.last_tree_entries.lock().unwrap();
        assert_eq!(entries.len(), 13);
        assert_eq!(entries[0]["path"], "pages/p01_id1/main.md");
        assert_eq!(entries[11]["path"], "pages/p12_id12/main.md");
        assert_eq!(entries[12]["path"], "pages/deleted_del/main.md");
        assert!(entries[12]["sha"].is_null());

        let patch = server.state.last_ref_patch.lock().unwrap().clone().unwrap();
        assert_eq!(patch["force"], false);
    }

    #[tokio::test]
    async fn push_commit_aborts_early_when_parallel_blob_upload_fails() {
        let server = start_mock_server(20, Some(2));
        let client = GithubApiClient::with_base_url("ghp_testtoken", &server.addr);
        let parent = RemoteBranchHead {
            commit_sha: "commit_0".into(),
            tree_sha: "tree_0".into(),
        };

        let changes: Vec<PendingFileChange> = (1..=10)
            .map(|i| PendingFileChange {
                path: format!("pages/p{i:02}_id{i}/main.md"),
                content: Some(format!("content {i}").into_bytes()),
            })
            .collect();

        let err = client
            .push_commit("u/r", "main", Some(&parent), &changes, "sync: update 10 pages")
            .await
            .unwrap_err();
        assert!(matches!(err, DomainError::Network(_)));
        assert_eq!(server.state.tree_calls.load(Ordering::SeqCst), 0);
    }
}
