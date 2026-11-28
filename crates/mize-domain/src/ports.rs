use std::path::PathBuf;

use async_trait::async_trait;
use chrono::{SecondsFormat, Utc};

use crate::error::DomainError;
use crate::models::{
    AppEvent, AssetRef, CleanupResult, FullTextHit, IndexView, MediaInput, PageMeta, RebuildStats,
    TrashEntry, UnusedAssetItem,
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
