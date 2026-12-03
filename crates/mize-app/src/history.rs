use std::sync::Arc;

use mize_domain::frontmatter::parse_main;
use mize_domain::{
    AppEvent, DomainError, IndexCache, PageDetail, PageVersionDiffView, PageVersionEntry,
    SyncRemote,
};
use mize_sync_github::{
    compute_version_diff, is_synced_rel_path, read_synced_file, validate_commit_sha,
    GithubApiClient,
};

use crate::app::{MizeApp, WorkspaceRuntime};
use crate::sync::resolve_repo_branch;

async fn resolve_syncable_page_rel_path(
    rt: &WorkspaceRuntime,
    page_id: &str,
) -> Result<String, DomainError> {
    let clean_id = page_id.trim();
    if clean_id.is_empty() {
        return Err(DomainError::Validation(
            "Thiếu pageId hợp lệ".to_string(),
        ));
    }
    let Some(meta) = rt.cache.get_page_meta(clean_id).await? else {
        return Err(DomainError::NotFound(format!(
            "Không tìm thấy trang: {clean_id}"
        )));
    };
    if meta.no_sync {
        return Err(DomainError::Validation(
            "Trang này đang tắt đồng bộ GitHub (noSync)".to_string(),
        ));
    }
    let rel_path = format!("pages/{}/main.md", meta.folder);
    if !is_synced_rel_path(&rel_path) {
        return Err(DomainError::Validation(format!(
            "Đường dẫn trang không hợp lệ để đồng bộ: {rel_path}"
        )));
    }
    Ok(rel_path)
}

impl MizeApp {
    async fn resolve_history_repo_branch(&self) -> Result<(String, String), DomainError> {
        let settings = self.settings.read().await;
        let (repo, branch) = resolve_repo_branch(&settings);
        if !settings.sync.enabled || repo.is_empty() {
            return Err(DomainError::Validation(
                "Chưa bật đồng bộ hoặc chưa chọn GitHub repository".to_string(),
            ));
        }
        Ok((repo, branch))
    }

    async fn resolve_history_target_and_remote(
        &self,
    ) -> Result<(String, String, Arc<GithubApiClient>), DomainError> {
        let (repo, branch) = self.resolve_history_repo_branch().await?;
        let token = self.resolve_github_token(None).await?;
        Ok((repo, branch, Arc::new(GithubApiClient::new(token))))
    }

    pub async fn list_page_versions(
        &self,
        page_id: &str,
        limit: Option<usize>,
    ) -> Result<Vec<PageVersionEntry>, DomainError> {
        let (repo, branch, remote) = self.resolve_history_target_and_remote().await?;
        self.list_page_versions_inner(remote, &repo, &branch, page_id, limit)
            .await
    }

    pub async fn list_page_versions_with_remote(
        &self,
        remote: Arc<dyn SyncRemote>,
        page_id: &str,
        limit: Option<usize>,
    ) -> Result<Vec<PageVersionEntry>, DomainError> {
        let (repo, branch) = self.resolve_history_repo_branch().await?;
        self.list_page_versions_inner(remote, &repo, &branch, page_id, limit)
            .await
    }

    async fn list_page_versions_inner(
        &self,
        remote: Arc<dyn SyncRemote>,
        repo: &str,
        branch: &str,
        page_id: &str,
        limit: Option<usize>,
    ) -> Result<Vec<PageVersionEntry>, DomainError> {
        let rel_path = {
            let rt = self.runtime.read().await;
            resolve_syncable_page_rel_path(&rt, page_id).await?
        };
        remote
            .list_file_commits(repo, branch, &rel_path, limit.unwrap_or(30).clamp(1, 50))
            .await
    }

    pub async fn get_page_version_diff(
        &self,
        page_id: &str,
        commit_sha: &str,
    ) -> Result<PageVersionDiffView, DomainError> {
        let (repo, _branch, remote) = self.resolve_history_target_and_remote().await?;
        self.get_page_version_diff_inner(remote, &repo, page_id, commit_sha)
            .await
    }

    pub async fn get_page_version_diff_with_remote(
        &self,
        remote: Arc<dyn SyncRemote>,
        page_id: &str,
        commit_sha: &str,
    ) -> Result<PageVersionDiffView, DomainError> {
        let (repo, _branch) = self.resolve_history_repo_branch().await?;
        self.get_page_version_diff_inner(remote, &repo, page_id, commit_sha)
            .await
    }

    async fn get_page_version_diff_inner(
        &self,
        remote: Arc<dyn SyncRemote>,
        repo: &str,
        page_id: &str,
        commit_sha: &str,
    ) -> Result<PageVersionDiffView, DomainError> {
        let sha = validate_commit_sha(commit_sha)?;
        let (rel_path, current_raw) = {
            let rt = self.runtime.read().await;
            let rel_path = resolve_syncable_page_rel_path(&rt, page_id).await?;
            let current_raw = read_synced_file(&rt.root, &rel_path)?.ok_or_else(|| {
                DomainError::NotFound(format!("Không tìm thấy file trang trên đĩa: {rel_path}"))
            })?;
            (rel_path, current_raw)
        };
        let version_raw = remote.fetch_file_at_commit(repo, sha, &rel_path).await?;
        compute_version_diff(sha, &rel_path, &current_raw, &version_raw)
    }

    pub async fn restore_page_version(
        &self,
        page_id: &str,
        commit_sha: &str,
    ) -> Result<PageDetail, DomainError> {
        let (repo, _branch, remote) = self.resolve_history_target_and_remote().await?;
        self.restore_page_version_inner(remote, &repo, page_id, commit_sha)
            .await
    }

    pub async fn restore_page_version_with_remote(
        &self,
        remote: Arc<dyn SyncRemote>,
        page_id: &str,
        commit_sha: &str,
    ) -> Result<PageDetail, DomainError> {
        let (repo, _branch) = self.resolve_history_repo_branch().await?;
        self.restore_page_version_inner(remote, &repo, page_id, commit_sha)
            .await
    }

    async fn restore_page_version_inner(
        &self,
        remote: Arc<dyn SyncRemote>,
        repo: &str,
        page_id: &str,
        commit_sha: &str,
    ) -> Result<PageDetail, DomainError> {
        let clean_id = page_id.trim();
        let sha = validate_commit_sha(commit_sha)?;
        let expected_rel_path = {
            let rt = self.runtime.read().await;
            resolve_syncable_page_rel_path(&rt, clean_id).await?
        };

        // Never hold self.write_lock or self.runtime across remote HTTP calls.
        let version_raw = remote
            .fetch_file_at_commit(repo, sha, &expected_rel_path)
            .await?;
        let version_text = String::from_utf8(version_raw).map_err(|_| {
            DomainError::Validation(
                "Nội dung phiên bản không phải văn bản UTF-8 hợp lệ".to_string(),
            )
        })?;
        let (restored_title, restored_body) = match parse_main(&version_text) {
            Ok((fm, body)) => (Some(fm.title), body),
            Err(_) => (None, version_text),
        };

        let detail = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            let post_fetch_rel_path = resolve_syncable_page_rel_path(&rt, clean_id).await?;
            if post_fetch_rel_path != expected_rel_path {
                return Err(DomainError::Validation(
                    "Trang đã đổi thư mục trong lúc khôi phục; hãy thử lại".to_string(),
                ));
            }
            let updated_meta = rt.pages.update_body(clean_id, &restored_body).await?;
            if let Some(ref next_title) = restored_title {
                let trimmed = next_title.trim();
                if !trimmed.is_empty() && trimmed != updated_meta.title.trim() {
                    rt.pages.rename_page(clean_id, trimmed, false).await?;
                }
            }
            rt.pages.get_page(clean_id).await?.ok_or_else(|| {
                DomainError::NotFound(format!("Không tìm thấy trang sau khi khôi phục: {clean_id}"))
            })?
        };

        self.event_sink.emit(AppEvent::PagesChanged {
            reason: "history-restore".to_string(),
            touched_ids: vec![clean_id.to_string()],
        });
        self.notify_workspace_mutated().await;
        Ok(detail)
    }
}
