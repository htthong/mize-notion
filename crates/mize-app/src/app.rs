use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Instant;

use tokio::sync::{watch, Mutex, Notify, RwLock};

use mize_domain::text::fold_vi;
use mize_domain::{
    AppEvent, AppSettings, ApplyTemplateInput, AssetRef, BrowseResponse, BuiltinTemplate,
    CachedChatFileMeta, CachedDocumentPage, ChatCacheStats, ChatFileCachePort, ChatMessageRecord,
    ChatSessionSummary, CleanupResult, CreateFromTemplateInput, DocumentRenderPort,
    DocumentRenderRequest, DomainError, EventSink, FullTextHit, IndexCache, IndexView, MediaInput,
    MediaMaintenance, MediaStore, NetworkMeteredPort, NotificationChannel, PageAssetData, PageAssetInfo, PageDetail,
    PageMeta, PageService, PageStore, PublicSettings, RandomIdGenerator, RebuildStats,
    ReminderService, RenderedDocumentImage, SecretStore, SettingsPatch, SyncState, SystemClock,
    TaskFilter, TaskIndexCache, TaskService, TaskStore, TrashEntry, UnusedAssetItem,
};
use mize_storage::{
    browse_dir, make_dir, FsChatFileCache, FsMediaStore, FsPageStore, FsTaskStore,
    SqliteIndexCache,
};

use crate::notifications::InAppNotificationChannel;
use crate::secrets::SECRET_GITHUB_TOKEN;
use crate::settings::SettingsManager;
use crate::sync::compute_initial_sync_state;

pub(crate) struct WorkspaceRuntime {
    pub(crate) root: PathBuf,
    pub(crate) cache: Arc<SqliteIndexCache>,
    pub(crate) pages: PageService,
    #[allow(dead_code)]
    pub(crate) fs_tasks: Arc<FsTaskStore>,
    pub(crate) tasks: TaskService,
    pub(crate) media: FsMediaStore,
    pub(crate) chat_cache: FsChatFileCache,
    pub(crate) reminders: ReminderService,
}

impl WorkspaceRuntime {
    async fn open(root: PathBuf) -> Result<Self, DomainError> {
        let fs_pages = Arc::new(FsPageStore::new(&root));
        let fs_tasks = Arc::new(FsTaskStore::new(&root));
        let cache = Arc::new(SqliteIndexCache::open(&root)?);

        // Seamless upgrade from v2 or incomplete pull recovery: rebuild SQLite cache when needed.
        let view = cache.get_view().await?;
        let rebuild_pending = mize_domain::SyncStateStore::get_meta(
            cache.as_ref(),
            mize_sync_github::META_CACHE_REBUILD_PENDING,
        )
        .await
        .ok()
        .flatten()
        .as_deref()
            == Some("1");
        let needs_page_rebuild = rebuild_pending
            || (view.pages.is_empty()
                && view.trash.is_empty()
                && (!fs_pages.list_folders().await?.is_empty()
                    || !fs_pages.list_trash().await?.is_empty()));
        if needs_page_rebuild {
            cache.rebuild().await?;
            if rebuild_pending {
                let _ = mize_domain::SyncStateStore::set_meta(
                    cache.as_ref(),
                    mize_sync_github::META_CACHE_REBUILD_PENDING,
                    "0",
                )
                .await;
            }
        }

        if TaskIndexCache::list_tasks(cache.as_ref(), &TaskFilter::default())
            .await?
            .is_empty()
            && !fs_tasks.list_task_files().await?.is_empty()
        {
            TaskIndexCache::rebuild_tasks(cache.as_ref()).await?;
        }

        let clock: Arc<dyn mize_domain::Clock> = Arc::new(SystemClock);
        let ids: Arc<dyn mize_domain::IdGenerator> = Arc::new(RandomIdGenerator);
        let pages = PageService::new(
            fs_pages.clone(),
            fs_pages.clone(),
            cache.clone(),
            clock.clone(),
            ids.clone(),
        );
        let tasks = TaskService::new(
            fs_tasks.clone(),
            cache.clone(),
            clock.clone(),
            ids.clone(),
        );
        let media = FsMediaStore::new(&root, cache.clone(), true);
        let chat_cache = FsChatFileCache::new(&root);
        let reminders = ReminderService::new(cache.clone(), clock, ids);

        Ok(Self {
            root,
            cache,
            pages,
            fs_tasks,
            tasks,
            media,
            chat_cache,
            reminders,
        })
    }
}

struct NoopDocumentRenderer;

#[async_trait::async_trait]
impl DocumentRenderPort for NoopDocumentRenderer {
    async fn render_pdf_page(
        &self,
        _req: DocumentRenderRequest,
    ) -> Result<RenderedDocumentImage, DomainError> {
        Err(DomainError::Validation(
            "Trình render trang PDF chỉ khả dụng trong giao diện desktop.".to_string(),
        ))
    }
}

struct DefaultUnmeteredNetwork;

#[async_trait::async_trait]
impl NetworkMeteredPort for DefaultUnmeteredNetwork {
    async fn is_metered(&self) -> bool {
        false
    }
}

#[derive(Clone)]
pub struct MizeApp {
    pub(crate) settings_mgr: SettingsManager,
    pub(crate) settings: Arc<RwLock<AppSettings>>,
    pub(crate) secrets: Arc<dyn SecretStore>,
    pub(crate) event_sink: Arc<dyn EventSink>,
    pub(crate) write_lock: Arc<Mutex<()>>,
    pub(crate) runtime: Arc<RwLock<WorkspaceRuntime>>,
    pub(crate) active_chats: Arc<StdMutex<HashMap<String, watch::Sender<bool>>>>,
    pub(crate) sync_state: Arc<RwLock<SyncState>>,
    pub(crate) sync_in_flight: Arc<AtomicBool>,
    pub(crate) sync_mutex: Arc<Mutex<()>>,
    pub(crate) last_sync_finished_at: Arc<StdMutex<Option<Instant>>>,
    pub(crate) auto_sync_notify: Arc<Notify>,
    pub(crate) reminder_notify: Arc<Notify>,
    pub(crate) notification_channels: Arc<RwLock<Vec<Arc<dyn NotificationChannel>>>>,
    pub(crate) network_port: Arc<RwLock<Arc<dyn NetworkMeteredPort>>>,
    pub(crate) doc_renderer: Arc<dyn DocumentRenderPort>,
    pub(crate) sync_config_gen: Arc<std::sync::atomic::AtomicU64>,
    pub(crate) sync_refresh_pending: Arc<AtomicBool>,
    pub(crate) sync_state_epoch: Arc<std::sync::atomic::AtomicU64>,
}

impl MizeApp {
    pub async fn open(
        config_dir: impl Into<PathBuf>,
        secrets: Arc<dyn SecretStore>,
        event_sink: Arc<dyn EventSink>,
    ) -> Result<Self, DomainError> {
        Self::open_with_renderer(config_dir, secrets, event_sink, Arc::new(NoopDocumentRenderer))
            .await
    }

    pub async fn open_with_renderer(
        config_dir: impl Into<PathBuf>,
        secrets: Arc<dyn SecretStore>,
        event_sink: Arc<dyn EventSink>,
        doc_renderer: Arc<dyn DocumentRenderPort>,
    ) -> Result<Self, DomainError> {
        let settings_mgr = SettingsManager::new(config_dir);
        let initial_settings = settings_mgr.load_and_migrate(secrets.as_ref()).await;
        let root = settings_mgr.resolve_root(&initial_settings);
        let rt = WorkspaceRuntime::open(root).await?;
        Self::reconcile_task_reminders_runtime(&rt).await?;
        rt.reminders.sweep_missed_on_startup().await?;
        let has_gh_token = secrets
            .get(SECRET_GITHUB_TOKEN)
            .await
            .ok()
            .flatten()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        let initial_sync = compute_initial_sync_state(&initial_settings, has_gh_token, &rt).await;
        let notification_channels: Vec<Arc<dyn NotificationChannel>> =
            vec![Arc::new(InAppNotificationChannel::new(event_sink.clone()))];

        let app = Self {
            settings_mgr,
            settings: Arc::new(RwLock::new(initial_settings)),
            secrets,
            event_sink,
            write_lock: Arc::new(Mutex::new(())),
            runtime: Arc::new(RwLock::new(rt)),
            active_chats: Arc::new(StdMutex::new(HashMap::new())),
            sync_state: Arc::new(RwLock::new(initial_sync)),
            sync_in_flight: Arc::new(AtomicBool::new(false)),
            sync_mutex: Arc::new(Mutex::new(())),
            last_sync_finished_at: Arc::new(StdMutex::new(None)),
            auto_sync_notify: Arc::new(Notify::new()),
            reminder_notify: Arc::new(Notify::new()),
            notification_channels: Arc::new(RwLock::new(notification_channels)),
            network_port: Arc::new(RwLock::new(Arc::new(DefaultUnmeteredNetwork))),
            doc_renderer,
            sync_config_gen: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            sync_refresh_pending: Arc::new(AtomicBool::new(false)),
            sync_state_epoch: Arc::new(std::sync::atomic::AtomicU64::new(0)),
        };
        let _ = app.refresh_widget_today_snapshot().await;
        Ok(app)
    }

    pub async fn register_network_port(&self, port: Arc<dyn NetworkMeteredPort>) {
        *self.network_port.write().await = port;
    }

    pub async fn is_network_metered(&self) -> bool {
        let port = self.network_port.read().await.clone();
        port.is_metered().await
    }

    pub async fn current_root(&self) -> PathBuf {
        self.runtime.read().await.root.clone()
    }

    pub async fn list_pages(&self, q: Option<&str>) -> Result<IndexView, DomainError> {
        let rt = self.runtime.read().await;
        let mut view = rt.cache.get_view().await?;
        if let Some(query) = q.map(str::trim).filter(|s| !s.is_empty()) {
            let fq = fold_vi(query);
            view.pages.retain(|p| fold_vi(&p.title).contains(&fq));
            view.pages.truncate(50);
        }
        Ok(view)
    }

    pub async fn get_page(&self, id: &str) -> Result<Option<PageDetail>, DomainError> {
        let rt = self.runtime.read().await;
        rt.pages.get_page(id).await
    }

    pub async fn create_page(&self, title: &str, parent_id: &str) -> Result<PageMeta, DomainError> {
        let res = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.pages.create_page(title, parent_id).await?
        };
        self.notify_workspace_mutated().await;
        Ok(res)
    }

    pub async fn update_body(&self, id: &str, body: &str) -> Result<PageMeta, DomainError> {
        let res = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.pages.update_body(id, body).await?
        };
        self.notify_workspace_mutated().await;
        Ok(res)
    }

    pub async fn rename_page(
        &self,
        id: &str,
        new_title: &str,
        rename_folder: bool,
    ) -> Result<PageMeta, DomainError> {
        let res = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.pages.rename_page(id, new_title, rename_folder).await?
        };
        self.notify_workspace_mutated().await;
        Ok(res)
    }

    pub async fn unlink_child(&self, parent_id: &str, child_id: &str) -> Result<(), DomainError> {
        {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.pages.unlink_child(parent_id, child_id).await?;
        }
        self.notify_workspace_mutated().await;
        Ok(())
    }

    pub async fn reparent(&self, id: &str, new_parent_id: &str) -> Result<PageMeta, DomainError> {
        let res = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.pages.reparent(id, new_parent_id).await?
        };
        self.notify_workspace_mutated().await;
        Ok(res)
    }

    pub async fn set_icon(&self, id: &str, icon: Option<String>) -> Result<PageMeta, DomainError> {
        let res = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.pages.set_icon(id, icon).await?
        };
        self.notify_workspace_mutated().await;
        Ok(res)
    }

    pub async fn set_no_sync(&self, id: &str, no_sync: bool) -> Result<PageMeta, DomainError> {
        let res = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.pages.set_no_sync(id, no_sync).await?
        };
        self.notify_page_no_sync_changed(id, no_sync).await;
        Ok(res)
    }

    pub fn list_builtin_templates(&self) -> Vec<BuiltinTemplate> {
        mize_domain::templates::builtin_templates()
    }

    pub async fn set_is_template(
        &self,
        id: &str,
        is_template: bool,
    ) -> Result<PageMeta, DomainError> {
        let res = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.pages.set_is_template(id, is_template).await?
        };
        self.notify_workspace_mutated().await;
        Ok(res)
    }

    pub async fn create_page_from_template(
        &self,
        input: CreateFromTemplateInput,
    ) -> Result<PageMeta, DomainError> {
        let fallback_date = chrono::Local::now().date_naive();
        let res = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.pages.create_from_template(&input, fallback_date).await?
        };
        self.notify_workspace_mutated().await;
        Ok(res)
    }

    pub async fn apply_template_to_page(
        &self,
        input: ApplyTemplateInput,
    ) -> Result<PageDetail, DomainError> {
        let fallback_date = chrono::Local::now().date_naive();
        let res = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.pages.apply_template_to_page(&input, fallback_date).await?
        };
        self.notify_workspace_mutated().await;
        Ok(res)
    }

    pub async fn clone_builtin_template(&self, template_id: &str) -> Result<PageMeta, DomainError> {
        let res = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.pages.clone_builtin_template(template_id).await?
        };
        self.notify_workspace_mutated().await;
        Ok(res)
    }

    pub async fn save_page_as_template(&self, page_id: &str) -> Result<PageMeta, DomainError> {
        let res = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.pages.save_page_as_template(page_id).await?
        };
        self.notify_workspace_mutated().await;
        Ok(res)
    }

    pub async fn move_to_trash(&self, id: &str) -> Result<TrashEntry, DomainError> {
        let res = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.pages.move_to_trash(id).await?
        };
        self.notify_workspace_mutated().await;
        Ok(res)
    }

    pub async fn restore_page(&self, id: &str) -> Result<PageMeta, DomainError> {
        let res = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.pages.restore_page(id).await?
        };
        self.notify_workspace_mutated().await;
        Ok(res)
    }

    pub async fn delete_permanently(&self, id: &str) -> Result<String, DomainError> {
        let res = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.pages.delete_permanently(id).await?
        };
        self.notify_workspace_mutated().await;
        Ok(res)
    }

    pub async fn empty_trash(&self) -> Result<(), DomainError> {
        {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.pages.empty_trash().await?;
        }
        self.notify_workspace_mutated().await;
        Ok(())
    }

    pub async fn rebuild_index(&self) -> Result<RebuildStats, DomainError> {
        let (stats, reminders_changed) = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            let stats = rt.cache.rebuild().await?;
            let reminders_changed = Self::reconcile_task_reminders_runtime(&rt).await?;
            (stats, reminders_changed)
        };
        self.event_sink.emit(AppEvent::PagesChanged {
            reason: "rebuild".to_string(),
            touched_ids: Vec::new(),
        });
        let _ = self.refresh_widget_today_snapshot().await;
        self.emit_tasks_changed(reminders_changed);
        if reminders_changed {
            self.sync_scheduled_notifications().await;
        }
        Ok(stats)
    }

    pub async fn search_content(
        &self,
        query: &str,
        limit: usize,
    ) -> Result<Vec<FullTextHit>, DomainError> {
        let rt = self.runtime.read().await;
        rt.cache.search_full_text(query, limit).await
    }

    pub async fn save_media(&self, page_id: &str, file: MediaInput) -> Result<String, DomainError> {
        let res = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.media.save(page_id, file).await?
        };
        self.notify_workspace_mutated().await;
        Ok(res)
    }

    pub async fn resolve_media_asset(
        &self,
        page_id: &str,
        rel_segs: &[String],
    ) -> Result<Option<PathBuf>, DomainError> {
        let rt = self.runtime.read().await;
        rt.media.resolve_asset_path(page_id, rel_segs).await
    }

    pub async fn list_page_assets(&self, page_id: &str) -> Result<Vec<PageAssetInfo>, DomainError> {
        let rt = self.runtime.read().await;
        rt.media.list_assets(page_id).await
    }

    pub async fn read_page_asset(
        &self,
        page_id: &str,
        asset_name: &str,
    ) -> Result<Option<PageAssetData>, DomainError> {
        let rt = self.runtime.read().await;
        rt.media.read_asset(page_id, asset_name).await
    }

    pub async fn get_cached_file_meta(
        &self,
        file_id: &str,
    ) -> Result<Option<CachedChatFileMeta>, DomainError> {
        let rt = self.runtime.read().await;
        rt.chat_cache.get_meta(file_id).await
    }

    pub async fn read_cached_file_pages(
        &self,
        file_id: &str,
    ) -> Result<Option<Vec<CachedDocumentPage>>, DomainError> {
        let rt = self.runtime.read().await;
        rt.chat_cache.read_pages(file_id).await
    }

    pub async fn read_cached_file_bytes(
        &self,
        file_id: &str,
    ) -> Result<Option<Vec<u8>>, DomainError> {
        let rt = self.runtime.read().await;
        rt.chat_cache.read_source_bytes(file_id).await
    }

    pub async fn chat_cache_stats(&self) -> Result<ChatCacheStats, DomainError> {
        let rt = self.runtime.read().await;
        rt.chat_cache.stats().await
    }

    pub async fn clear_chat_cache(&self) -> Result<CleanupResult, DomainError> {
        let rt = self.runtime.read().await;
        rt.chat_cache.clear().await
    }

    pub async fn scan_unused_media(&self) -> Result<Vec<UnusedAssetItem>, DomainError> {
        let rt = self.runtime.read().await;
        rt.media.scan_unused().await
    }

    pub async fn delete_unused_media(
        &self,
        items: Vec<AssetRef>,
    ) -> Result<CleanupResult, DomainError> {
        let res = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.media.delete_unused(items).await?
        };
        self.notify_workspace_mutated().await;
        Ok(res)
    }

    pub async fn get_settings(&self) -> Result<PublicSettings, DomainError> {
        let settings = self.settings.read().await;
        self.settings_mgr
            .to_public(&settings, self.secrets.as_ref())
            .await
    }

    pub async fn save_settings(&self, patch: SettingsPatch) -> Result<PublicSettings, DomainError> {
        let mut root_changed = false;
        let prev_os_enabled = self.settings.read().await.notifications.os_enabled;
        let next_res: Result<AppSettings, DomainError> = async {
            let _guard = self.write_lock.lock().await;
            let next = {
                let mut settings = self.settings.write().await;
                let patch_res = self
                    .settings_mgr
                    .apply_patch(&settings, patch, self.secrets.as_ref())
                    .await;
                match patch_res {
                    Ok(updated) => {
                        *settings = updated.clone();
                        self.sync_config_gen
                            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        updated
                    }
                    Err(err) => {
                        self.sync_config_gen
                            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        return Err(err);
                    }
                }
            };

            let next_root = self.settings_mgr.resolve_root(&next);
            let cur_root = self.runtime.read().await.root.clone();
            if next_root != cur_root {
                let new_rt = WorkspaceRuntime::open(next_root).await?;
                Self::reconcile_task_reminders_runtime(&new_rt).await?;
                new_rt.reminders.sweep_missed_on_startup().await?;
                let mut rt_guard = self.runtime.write().await;
                *rt_guard = new_rt;
                drop(rt_guard);
                self.sync_config_gen
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                root_changed = true;
                self.event_sink.emit(AppEvent::PagesChanged {
                    reason: "dataDir".to_string(),
                    touched_ids: Vec::new(),
                });
            }
            Ok(next)
        }
        .await;

        let next = match next_res {
            Ok(next) => next,
            Err(err) => {
                self.refresh_sync_state_from_current_settings().await;
                return Err(err);
            }
        };

        if root_changed {
            let _ = self.refresh_widget_today_snapshot().await;
            self.emit_tasks_changed(true);
        }
        if root_changed || next.notifications.os_enabled != prev_os_enabled {
            self.sync_scheduled_notifications().await;
        }

        self.refresh_sync_state_from_current_settings().await;
        self.settings_mgr
            .to_public(&next, self.secrets.as_ref())
            .await
    }

    pub async fn load_chat_history(
        &self,
        page_id: &str,
    ) -> Result<Vec<ChatMessageRecord>, DomainError> {
        let rt = self.runtime.read().await;
        rt.cache.load_chat_history(page_id).await
    }

    pub async fn save_chat_history(
        &self,
        page_id: &str,
        messages: Vec<ChatMessageRecord>,
    ) -> Result<(), DomainError> {
        let _guard = self.write_lock.lock().await;
        let rt = self.runtime.read().await;
        rt.cache.save_chat_history(page_id, messages).await
    }

    pub async fn clear_chat_history(&self, page_id: &str) -> Result<(), DomainError> {
        let _guard = self.write_lock.lock().await;
        let rt = self.runtime.read().await;
        rt.cache.clear_chat_history(page_id).await
    }

    pub async fn list_chat_sessions(
        &self,
        context_key: Option<&str>,
    ) -> Result<Vec<ChatSessionSummary>, DomainError> {
        let rt = self.runtime.read().await;
        rt.cache.list_chat_sessions(context_key).await
    }

    pub async fn load_chat_session(
        &self,
        session_id: &str,
    ) -> Result<Vec<ChatMessageRecord>, DomainError> {
        let rt = self.runtime.read().await;
        rt.cache.load_chat_session(session_id).await
    }

    pub async fn save_chat_session(
        &self,
        session_id: &str,
        context_key: &str,
        title: &str,
        messages: Vec<ChatMessageRecord>,
    ) -> Result<Option<ChatSessionSummary>, DomainError> {
        let _guard = self.write_lock.lock().await;
        let rt = self.runtime.read().await;
        rt.cache
            .save_chat_session(session_id, context_key, title, messages)
            .await
    }

    pub async fn delete_chat_session(&self, session_id: &str) -> Result<(), DomainError> {
        let _guard = self.write_lock.lock().await;
        let rt = self.runtime.read().await;
        rt.cache.delete_chat_session(session_id).await
    }

    pub async fn handle_external_fs_change(&self, _paths: Vec<PathBuf>) -> Result<(), DomainError> {
        let reminders_changed = {
            let _guard = self.write_lock.lock().await;
            let rt = self.runtime.read().await;
            rt.cache.rebuild().await?;
            Self::reconcile_task_reminders_runtime(&rt).await?
        };
        self.event_sink.emit(AppEvent::PagesChanged {
            reason: "watcher".to_string(),
            touched_ids: Vec::new(),
        });
        let _ = self.refresh_widget_today_snapshot().await;
        self.emit_tasks_changed(reminders_changed);
        if reminders_changed {
            self.sync_scheduled_notifications().await;
        }
        self.notify_workspace_mutated().await;
        Ok(())
    }

    pub fn settings_dir(&self) -> &Path {
        self.settings_mgr.config_dir()
    }

    pub async fn browse_dir(&self, path: &str) -> Result<BrowseResponse, DomainError> {
        browse_dir(path).await
    }

    pub async fn make_dir(&self, path: &str, name: &str) -> Result<String, DomainError> {
        make_dir(path, name).await
    }
}
