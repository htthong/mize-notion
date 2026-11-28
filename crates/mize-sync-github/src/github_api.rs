use async_trait::async_trait;
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use reqwest::header::{ACCEPT, AUTHORIZATION, HeaderMap, HeaderValue, USER_AGENT};
use reqwest::StatusCode;
use serde::Deserialize;
use serde_json::json;

use mize_domain::{
    DomainError, GithubRepoSummary, GithubUserProfile, GithubVerifyResult, PendingFileChange,
    RemoteBranchHead, RemoteTreeEntry, RemoteTreeSnapshot, SyncRemote,
};

use crate::blob::{is_synced_rel_path, normalize_for_hash, DEFAULT_GITIGNORE};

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

    async fn send_get(&self, path: &str) -> Result<reqwest::Response, DomainError> {
        let auth = self.auth_header()?;
        self.client
            .get(self.url(path))
            .header(AUTHORIZATION, auth)
            .send()
            .await
            .map_err(|e| DomainError::Network(format!("Lỗi kết nối GitHub: {e}")))
    }

    async fn read_error_message(resp: reqwest::Response) -> (StatusCode, String) {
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

    fn map_http_error(status: StatusCode, msg: String) -> DomainError {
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

        let mut base_head = parent.cloned();
        if base_head.is_none() {
            base_head = Some(self.bootstrap_branch(owner, name, eff_branch).await?);
        }
        let base_head = base_head.expect("bootstrapped above");

        if changes.is_empty() {
            return Ok(base_head);
        }

        let mut tree_entries = Vec::with_capacity(changes.len());
        for ch in changes {
            if let Some(raw) = &ch.content {
                let normalized = normalize_for_hash(&ch.path, raw);
                let b64 = BASE64.encode(normalized.as_ref());
                let blob_resp = self
                    .client
                    .post(self.url(&format!("/repos/{owner}/{name}/git/blobs")))
                    .header(AUTHORIZATION, &auth)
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
                tree_entries.push(json!({
                    "path": ch.path,
                    "mode": "100644",
                    "type": "blob",
                    "sha": created.sha,
                }));
            } else {
                tree_entries.push(json!({
                    "path": ch.path,
                    "mode": "100644",
                    "type": "blob",
                    "sha": serde_json::Value::Null,
                }));
            }
        }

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
