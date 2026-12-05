use std::path::PathBuf;

use async_trait::async_trait;
use chrono::{SecondsFormat, Utc};

use crate::error::DomainError;
use crate::models::{
    AppEvent, AssetRef, BuiltinTemplate, CachedChatFileMeta, CachedDocumentPage, ChatCacheStats,
    CleanupResult, CreateFromTemplateInput, CreateTaskInput, DocumentRenderRequest, FullTextHit,
    GithubRepoSummary, GithubUserProfile, GithubVerifyResult, IndexView, MediaInput, PageAssetData,
    PageAssetInfo, PageDetail, PageMeta, PageVersionEntry, PendingFileChange, RebuildStats,
    ReminderItem, RemoteBranchHead, RemoteTreeSnapshot, RenderedDocumentImage, SyncFileRecord,
    TaskFilter, TaskItem, TrashEntry, UnusedAssetItem, UpdateTaskInput,
};
use crate::text::new_short_id;

#[async_trait]
pub trait PageStore: Send + Sync {
    async fn read_page(&self, folder: &str) -> Result<Option<String>, DomainError>;
    async fn write_page(&self, folder: &str, raw: &str) -> Result<(), DomainError>;
    async fn list_folders(&self) -> Result<Vec<String>, DomainError>;
    async fn rename_folder(&self, from: &str, to: &str) -> Result<(), DomainError>;
    async fn move_to_trash(&self, folder: &str, trash_name: &str) -> Result<(), DomainError>;
    async fn restore_from_trash(&self, trash_name: &str, folder: &str) -> Result<(), DomainError>;
    async fn remove_trash(&self, trash_name: &str) -> Result<(), DomainError>;
    async fn read_trash(&self, trash_name: &str) -> Result<Option<String>, DomainError>;
    async fn list_trash(&self) -> Result<Vec<String>, DomainError>;
    async fn copy_assets(&self, _from_folder: &str, _to_folder: &str) -> Result<(), DomainError> {
        Ok(())
    }
}

#[async_trait]
pub trait TrashStore: Send + Sync {
    async fn list(&self) -> Result<Vec<TrashEntry>, DomainError>;
    async fn write_meta(&self, trash_name: &str, entry: &TrashEntry) -> Result<(), DomainError>;
    async fn read_meta(&self, trash_name: &str) -> Result<Option<TrashEntry>, DomainError>;
}

#[async_trait]
pub trait IndexCache: Send + Sync {
    async fn get_view(&self) -> Result<IndexView, DomainError>;
    async fn get_page_meta(&self, id: &str) -> Result<Option<PageMeta>, DomainError>;
    async fn upsert_page(&self, meta: &PageMeta, body: &str) -> Result<(), DomainError>;
    async fn delete_page(&self, id: &str) -> Result<(), DomainError>;
    async fn upsert_trash(&self, entry: &TrashEntry) -> Result<(), DomainError>;
    async fn delete_trash(&self, id: &str) -> Result<(), DomainError>;
    async fn search_full_text(
        &self,
        query: &str,
        limit: usize,
    ) -> Result<Vec<FullTextHit>, DomainError>;
    async fn rebuild(&self) -> Result<RebuildStats, DomainError>;
}

#[async_trait]
pub trait MediaStore: Send + Sync {
    async fn save(&self, page_id: &str, file: MediaInput) -> Result<String, DomainError>;
    async fn resolve_asset_path(
        &self,
        page_id: &str,
        rel_segs: &[String],
    ) -> Result<Option<PathBuf>, DomainError>;
    async fn list_assets(&self, page_id: &str) -> Result<Vec<PageAssetInfo>, DomainError>;
    async fn read_asset(
        &self,
        page_id: &str,
        asset_name: &str,
    ) -> Result<Option<PageAssetData>, DomainError>;
}

#[async_trait]
pub trait MediaMaintenance: Send + Sync {
    async fn scan_unused(&self) -> Result<Vec<UnusedAssetItem>, DomainError>;
    async fn delete_unused(&self, items: Vec<AssetRef>) -> Result<CleanupResult, DomainError>;
}

#[async_trait]
pub trait SecretStore: Send + Sync {
    async fn get(&self, key: &str) -> Result<Option<String>, DomainError>;
    async fn set(&self, key: &str, value: &str) -> Result<(), DomainError>;
    async fn delete(&self, key: &str) -> Result<(), DomainError>;
}

pub trait EventSink: Send + Sync {
    fn emit(&self, event: AppEvent);
}

pub trait Clock: Send + Sync {
    fn now_iso(&self) -> String;
}

pub trait IdGenerator: Send + Sync {
    fn next_short_id(&self) -> String;
}

pub struct SystemClock;

impl Clock for SystemClock {
    fn now_iso(&self) -> String {
        Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
    }
}

pub struct RandomIdGenerator;

impl IdGenerator for RandomIdGenerator {
    fn next_short_id(&self) -> String {
        new_short_id()
    }
}

#[async_trait]
pub trait AiWorkspacePort: Send + Sync {
    async fn list_pages(&self, q: Option<&str>) -> Result<IndexView, DomainError>;
    async fn get_page(&self, id: &str) -> Result<Option<PageDetail>, DomainError>;
    async fn create_page(&self, title: &str, parent_id: &str) -> Result<PageMeta, DomainError>;
    async fn update_body(&self, id: &str, body: &str) -> Result<PageMeta, DomainError>;
    async fn rename_page(
        &self,
        id: &str,
        new_title: &str,
        rename_folder: bool,
    ) -> Result<PageMeta, DomainError>;
    async fn reparent(&self, id: &str, new_parent_id: &str) -> Result<PageMeta, DomainError>;
    async fn unlink_child(&self, parent_id: &str, child_id: &str) -> Result<(), DomainError>;
    async fn move_to_trash(&self, id: &str) -> Result<TrashEntry, DomainError>;
    async fn restore_page(&self, id: &str) -> Result<PageMeta, DomainError>;
    fn list_builtin_templates(&self) -> Vec<BuiltinTemplate> {
        crate::templates::builtin_templates()
    }
    async fn create_page_from_template(
        &self,
        input: CreateFromTemplateInput,
    ) -> Result<PageMeta, DomainError>;
    async fn save_page_as_template(&self, page_id: &str) -> Result<PageMeta, DomainError>;
    async fn search_content(
        &self,
        query: &str,
        limit: usize,
    ) -> Result<Vec<FullTextHit>, DomainError>;
    async fn list_page_assets(&self, page_id: &str) -> Result<Vec<PageAssetInfo>, DomainError>;
    async fn read_page_asset(
        &self,
        page_id: &str,
        asset_name: &str,
    ) -> Result<Option<PageAssetData>, DomainError>;
    async fn save_page_media(&self, page_id: &str, file: MediaInput) -> Result<String, DomainError>;
    async fn get_cached_file_meta(
        &self,
        file_id: &str,
    ) -> Result<Option<CachedChatFileMeta>, DomainError>;
    async fn read_cached_file_pages(
        &self,
        file_id: &str,
    ) -> Result<Option<Vec<CachedDocumentPage>>, DomainError>;
    async fn read_cached_file_bytes(&self, file_id: &str) -> Result<Option<Vec<u8>>, DomainError>;
    async fn render_document_page(
        &self,
        req: DocumentRenderRequest,
    ) -> Result<RenderedDocumentImage, DomainError>;
    async fn list_tasks(&self, filter: TaskFilter) -> Result<Vec<TaskItem>, DomainError>;
    async fn get_task(&self, id: &str) -> Result<Option<TaskItem>, DomainError>;
    async fn create_task(&self, input: CreateTaskInput) -> Result<TaskItem, DomainError>;
    async fn update_task(&self, id: &str, patch: UpdateTaskInput) -> Result<TaskItem, DomainError>;
    async fn toggle_task(&self, id: &str, done: bool) -> Result<TaskItem, DomainError>;
    async fn toggle_task_with_next(
        &self,
        id: &str,
        done: bool,
        _utc_offset_minutes: Option<i32>,
    ) -> Result<(TaskItem, Option<TaskItem>), DomainError> {
        self.toggle_task(id, done).await.map(|t| (t, None))
    }
    async fn delete_task(&self, id: &str) -> Result<bool, DomainError>;
}

#[async_trait]
pub trait ChatFileCachePort: Send + Sync {
    #[allow(clippy::too_many_arguments)]
    async fn put_file(
        &self,
        file_name: &str,
        kind: &str,
        mime: &str,
        bytes: Vec<u8>,
        pages: Vec<CachedDocumentPage>,
        total_pages: usize,
        is_scanned: bool,
    ) -> Result<CachedChatFileMeta, DomainError>;
    async fn get_meta(&self, file_id: &str) -> Result<Option<CachedChatFileMeta>, DomainError>;
    async fn read_source_bytes(&self, file_id: &str) -> Result<Option<Vec<u8>>, DomainError>;
    async fn read_pages(&self, file_id: &str)
        -> Result<Option<Vec<CachedDocumentPage>>, DomainError>;
    async fn stats(&self) -> Result<ChatCacheStats, DomainError>;
    async fn clear(&self) -> Result<CleanupResult, DomainError>;
}

#[async_trait]
pub trait DocumentRenderPort: Send + Sync {
    async fn render_pdf_page(
        &self,
        req: DocumentRenderRequest,
    ) -> Result<RenderedDocumentImage, DomainError>;
}

#[async_trait]
pub trait SyncStateStore: Send + Sync {
    async fn get_meta(&self, key: &str) -> Result<Option<String>, DomainError>;
    async fn set_meta(&self, key: &str, value: &str) -> Result<(), DomainError>;
    async fn list_files(&self) -> Result<Vec<SyncFileRecord>, DomainError>;
    async fn upsert_file(&self, record: &SyncFileRecord) -> Result<(), DomainError>;
    async fn delete_file(&self, rel_path: &str) -> Result<(), DomainError>;
    async fn clear_all(&self) -> Result<(), DomainError>;
}

#[async_trait]
pub trait SyncRemote: Send + Sync {
    async fn get_current_user(&self) -> Result<GithubUserProfile, DomainError>;
    async fn create_repo(
        &self,
        name: &str,
        private: bool,
    ) -> Result<GithubRepoSummary, DomainError>;
    async fn list_user_repos(&self) -> Result<Vec<GithubRepoSummary>, DomainError>;
    async fn verify_repo(&self, repo: &str, branch: &str)
        -> Result<GithubVerifyResult, DomainError>;
    async fn fetch_tree(&self, repo: &str, branch: &str)
        -> Result<RemoteTreeSnapshot, DomainError>;
    async fn fetch_blob(&self, repo: &str, sha: &str) -> Result<Vec<u8>, DomainError>;
    async fn push_commit(
        &self,
        repo: &str,
        branch: &str,
        parent: Option<&RemoteBranchHead>,
        changes: &[PendingFileChange],
        message: &str,
    ) -> Result<RemoteBranchHead, DomainError>;
    async fn list_file_commits(
        &self,
        _repo: &str,
        _branch: &str,
        _rel_path: &str,
        _limit: usize,
    ) -> Result<Vec<PageVersionEntry>, DomainError> {
        Err(DomainError::Validation(
            "Remote không hỗ trợ lịch sử commit".to_string(),
        ))
    }
    async fn fetch_file_at_commit(
        &self,
        _repo: &str,
        _commit_sha: &str,
        _rel_path: &str,
    ) -> Result<Vec<u8>, DomainError> {
        Err(DomainError::Validation(
            "Remote không hỗ trợ tải nội dung tại commit".to_string(),
        ))
    }
}

#[async_trait]
pub trait NotificationStore: Send + Sync {
    async fn upsert_reminder(&self, item: &ReminderItem) -> Result<(), DomainError>;
    async fn get_reminder(&self, id: &str) -> Result<Option<ReminderItem>, DomainError>;
    async fn find_by_source_key(&self, key: &str) -> Result<Option<ReminderItem>, DomainError>;
    async fn list_active(&self) -> Result<Vec<ReminderItem>, DomainError>;
    async fn list_recent_dismissed(&self, _limit: usize) -> Result<Vec<ReminderItem>, DomainError> {
        Ok(Vec::new())
    }
    async fn list_due_scheduled(&self, now_iso: &str) -> Result<Vec<ReminderItem>, DomainError>;
    async fn next_scheduled_fire_at(&self) -> Result<Option<String>, DomainError>;
    async fn delete_reminder(&self, id: &str) -> Result<(), DomainError>;
    async fn delete_by_source_key(&self, key: &str) -> Result<bool, DomainError>;
    async fn prune_dismissed_before(&self, cutoff_iso: &str) -> Result<usize, DomainError>;
}

#[async_trait]
pub trait NotificationChannel: Send + Sync {
    async fn deliver_live(&self, item: &ReminderItem) -> Result<(), DomainError>;
    async fn notify_missed_batch(&self, count: usize) -> Result<(), DomainError>;
    /// Reconciles upcoming OS-level scheduled notifications (e.g. Android AlarmManager / iOS UNUserNotificationCenter).
    async fn sync_scheduled(&self, _upcoming: &[ReminderItem]) -> Result<(), DomainError> {
        Ok(())
    }
    /// Removes delivered notifications from the OS shade when dismissed or deleted in-app.
    async fn clear_delivered(&self, _reminder_ids: &[String]) -> Result<(), DomainError> {
        Ok(())
    }
}

#[async_trait]
pub trait TaskStore: Send + Sync {
    async fn read_task(&self, file_name: &str) -> Result<Option<String>, DomainError>;
    async fn write_task(&self, file_name: &str, raw: &str) -> Result<(), DomainError>;
    async fn delete_task(&self, file_name: &str) -> Result<bool, DomainError>;
    async fn list_task_files(&self) -> Result<Vec<String>, DomainError>;
}

#[async_trait]
pub trait TaskIndexCache: Send + Sync {
    async fn list_tasks(&self, filter: &TaskFilter) -> Result<Vec<TaskItem>, DomainError>;
    async fn get_task(&self, id: &str) -> Result<Option<TaskItem>, DomainError>;
    async fn upsert_task(&self, item: &TaskItem) -> Result<(), DomainError>;
    async fn delete_task(&self, id: &str) -> Result<bool, DomainError>;
    async fn rebuild_tasks(&self) -> Result<usize, DomainError>;
}

#[async_trait]
pub trait NetworkMeteredPort: Send + Sync {
    async fn is_metered(&self) -> bool;
}
