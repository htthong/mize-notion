use std::collections::HashMap;
use std::io::{Cursor, Write};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use image::{DynamicImage, ImageFormat, Rgba, RgbaImage};
use lopdf::{dictionary, Document, Object, Stream};
use serde_json::json;
use zip::write::SimpleFileOptions;
use zip::ZipWriter;

use mize_ai::{
    build_active_reminders_block, build_compacted_continuation, build_context_block_full,
    build_context_block_with_assets, build_context_block_with_images, build_document_manifest,
    build_opencode_headers, build_openai_messages, build_static_system_prompt,
    build_task_summary_block, build_time_context_block,
    build_tree_snapshot, execute_tool, execute_tool_with_context, execute_tool_with_media,
    execute_tool_with_options, extract_document_pages, extract_file_bytes,
    extract_file_bytes_with_options,
    is_opencode_base_url, optimize_image_data_url, prepare_vision_image, prune_old_tool_images,
    tool_action_group, truncate_body, ActiveReminderContext, AttachmentKind, ExtractOptions,
    IncomingChatMessage, ProgressLedger, ResolvedTimeContext, StallDetector, StepBudget,
    BODY_CONTEXT_LIMIT, MAX_AUTO_COMPACTS, MAX_RAW_ROUNDS, MAX_SAME_GROUP_MERGE, MAX_STEPS,
    TREE_SNAPSHOT_LIMIT, VISION_MAX_DIM,
};
use mize_domain::frontmatter::parse_main;
use mize_domain::task_frontmatter::parse_task;
use mize_domain::text::{extract_image_refs, extract_links, fold_vi, make_snippet};
use mize_domain::{
    AiWorkspacePort, CachedChatFileMeta, CachedDocumentPage, Clock, CreateFromTemplateInput,
    CreateTaskInput, DocumentRenderRequest, DomainError, FullTextHit, IndexCache, IndexView,
    MainFrontmatter, MatchIn, MediaInput, PageAssetData, PageAssetInfo, PageDetail, PageMeta,
    PageService, PageStore, RandomIdGenerator, RebuildStats, RenderedDocumentImage, TaskFilter,
    TaskIndexCache, TaskItem, TaskService, TaskStatus, TaskStore, TrashEntry, TrashStore,
    UpdateTaskInput,
};

#[derive(Default)]
struct MemState {
    pages_raw: HashMap<String, String>,
    trash_raw: HashMap<String, String>,
    trash_meta: HashMap<String, TrashEntry>,
    index_pages: HashMap<String, PageMeta>,
    index_bodies: HashMap<String, String>,
    index_trash: HashMap<String, TrashEntry>,
    tasks_raw: HashMap<String, String>,
    index_tasks: HashMap<String, TaskItem>,
}

#[derive(Default)]
struct MemAdapter {
    state: Mutex<MemState>,
}

#[async_trait]
impl PageStore for MemAdapter {
    async fn read_page(&self, folder: &str) -> Result<Option<String>, DomainError> {
        Ok(self.state.lock().unwrap().pages_raw.get(folder).cloned())
    }
    async fn write_page(&self, folder: &str, raw: &str) -> Result<(), DomainError> {
        self.state
            .lock()
            .unwrap()
            .pages_raw
            .insert(folder.to_string(), raw.to_string());
        Ok(())
    }
    async fn list_folders(&self) -> Result<Vec<String>, DomainError> {
        Ok(self.state.lock().unwrap().pages_raw.keys().cloned().collect())
    }
    async fn rename_folder(&self, from: &str, to: &str) -> Result<(), DomainError> {
        if from == to {
            return Ok(());
        }
        let mut st = self.state.lock().unwrap();
        let raw = st
            .pages_raw
            .remove(from)
            .ok_or_else(|| DomainError::NotFound(format!("folder not found: {from}")))?;
        st.pages_raw.insert(to.to_string(), raw);
        Ok(())
    }
    async fn move_to_trash(&self, folder: &str, trash_name: &str) -> Result<(), DomainError> {
        let mut st = self.state.lock().unwrap();
        let raw = st
            .pages_raw
            .remove(folder)
            .ok_or_else(|| DomainError::NotFound(format!("folder not found: {folder}")))?;
        st.trash_raw.insert(trash_name.to_string(), raw);
        Ok(())
    }
    async fn restore_from_trash(&self, trash_name: &str, folder: &str) -> Result<(), DomainError> {
        let mut st = self.state.lock().unwrap();
        let raw = st
            .trash_raw
            .remove(trash_name)
            .ok_or_else(|| DomainError::NotFound(format!("trash not found: {trash_name}")))?;
        st.trash_meta.remove(trash_name);
        st.pages_raw.insert(folder.to_string(), raw);
        Ok(())
    }
    async fn remove_trash(&self, trash_name: &str) -> Result<(), DomainError> {
        let mut st = self.state.lock().unwrap();
        st.trash_raw.remove(trash_name);
        st.trash_meta.remove(trash_name);
        Ok(())
    }
    async fn read_trash(&self, trash_name: &str) -> Result<Option<String>, DomainError> {
        Ok(self.state.lock().unwrap().trash_raw.get(trash_name).cloned())
    }
    async fn list_trash(&self) -> Result<Vec<String>, DomainError> {
        Ok(self.state.lock().unwrap().trash_raw.keys().cloned().collect())
    }
}

#[async_trait]
impl TrashStore for MemAdapter {
    async fn list(&self) -> Result<Vec<TrashEntry>, DomainError> {
        Ok(self.state.lock().unwrap().index_trash.values().cloned().collect())
    }
    async fn write_meta(&self, trash_name: &str, entry: &TrashEntry) -> Result<(), DomainError> {
        self.state
            .lock()
            .unwrap()
            .trash_meta
            .insert(trash_name.to_string(), entry.clone());
        Ok(())
    }
    async fn read_meta(&self, trash_name: &str) -> Result<Option<TrashEntry>, DomainError> {
        Ok(self.state.lock().unwrap().trash_meta.get(trash_name).cloned())
    }
}

#[async_trait]
impl IndexCache for MemAdapter {
    async fn get_view(&self) -> Result<IndexView, DomainError> {
        let st = self.state.lock().unwrap();
        Ok(IndexView {
            pages: st.index_pages.values().cloned().collect(),
            trash: st.index_trash.values().cloned().collect(),
        })
    }
    async fn get_page_meta(&self, id: &str) -> Result<Option<PageMeta>, DomainError> {
        Ok(self.state.lock().unwrap().index_pages.get(id).cloned())
    }
    async fn upsert_page(&self, meta: &PageMeta, body: &str) -> Result<(), DomainError> {
        let mut st = self.state.lock().unwrap();
        st.index_pages.insert(meta.id.clone(), meta.clone());
        st.index_bodies.insert(meta.id.clone(), body.to_string());
        Ok(())
    }
    async fn delete_page(&self, id: &str) -> Result<(), DomainError> {
        let mut st = self.state.lock().unwrap();
        st.index_pages.remove(id);
        st.index_bodies.remove(id);
        Ok(())
    }
    async fn upsert_trash(&self, entry: &TrashEntry) -> Result<(), DomainError> {
        self.state
            .lock()
            .unwrap()
            .index_trash
            .insert(entry.id.clone(), entry.clone());
        Ok(())
    }
    async fn delete_trash(&self, id: &str) -> Result<(), DomainError> {
        self.state.lock().unwrap().index_trash.remove(id);
        Ok(())
    }
    async fn search_full_text(&self, query: &str, limit: usize) -> Result<Vec<FullTextHit>, DomainError> {
        let fq = fold_vi(query).trim().to_string();
        if fq.is_empty() {
            return Ok(Vec::new());
        }
        let st = self.state.lock().unwrap();
        let mut hits = Vec::new();
        for p in st.index_pages.values() {
            let title_hit = fold_vi(&p.title).contains(&fq);
            let body = st.index_bodies.get(&p.id).map(String::as_str).unwrap_or("");
            let (snippet, body_hit) = make_snippet(body, query, 140);
            if title_hit || body_hit {
                hits.push(FullTextHit {
                    id: p.id.clone(),
                    title: p.title.clone(),
                    icon: p.icon.clone(),
                    parent_id: p.parent_id.clone(),
                    updated: p.updated.clone(),
                    match_in: match (title_hit, body_hit) {
                        (true, true) => MatchIn::Both,
                        (true, false) => MatchIn::Title,
                        (false, true) => MatchIn::Body,
                        _ => unreachable!(),
                    },
                    snippet,
                });
            }
        }
        hits.truncate(limit);
        Ok(hits)
    }
    async fn rebuild(&self) -> Result<RebuildStats, DomainError> {
        let mut st = self.state.lock().unwrap();
        st.index_pages.clear();
        st.index_bodies.clear();
        let entries: Vec<(String, String)> = st
            .pages_raw
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        for (folder, raw) in entries {
            if let Ok((fm, body)) = parse_main(&raw) {
                st.index_pages.insert(
                    fm.id.clone(),
                    PageMeta {
                        id: fm.id.clone(),
                        title: fm.title,
                        folder,
                        parent_id: fm.parent_id,
                        updated: fm.updated,
                        links_out: extract_links(&body).into_iter().map(|l| l.id).collect(),
                        icon: fm.icon,
                        no_sync: fm.no_sync,
                        is_template: fm.is_template,
                    },
                );
                st.index_bodies.insert(fm.id, body);
            }
        }
        Ok(RebuildStats {
            count: st.index_pages.len(),
            trash_count: st.index_trash.len(),
            rebuilt_at: "2026-11-29T00:00:00Z".to_string(),
        })
    }
}

#[async_trait]
impl TaskStore for MemAdapter {
    async fn read_task(&self, file_name: &str) -> Result<Option<String>, DomainError> {
        Ok(self.state.lock().unwrap().tasks_raw.get(file_name).cloned())
    }
    async fn write_task(&self, file_name: &str, raw: &str) -> Result<(), DomainError> {
        self.state
            .lock()
            .unwrap()
            .tasks_raw
            .insert(file_name.to_string(), raw.to_string());
        Ok(())
    }
    async fn delete_task(&self, file_name: &str) -> Result<bool, DomainError> {
        Ok(self
            .state
            .lock()
            .unwrap()
            .tasks_raw
            .remove(file_name)
            .is_some())
    }
    async fn list_task_files(&self) -> Result<Vec<String>, DomainError> {
        let mut files: Vec<String> = self
            .state
            .lock()
            .unwrap()
            .tasks_raw
            .keys()
            .cloned()
            .collect();
        files.sort();
        Ok(files)
    }
}

#[async_trait]
impl TaskIndexCache for MemAdapter {
    async fn list_tasks(&self, filter: &TaskFilter) -> Result<Vec<TaskItem>, DomainError> {
        let guard = self.state.lock().unwrap();
        let has_date_bounds = filter.from_date.is_some() || filter.to_date.is_some();
        let include_undated = filter.include_undated.unwrap_or(!has_date_bounds);

        let mut out: Vec<TaskItem> = guard
            .index_tasks
            .values()
            .filter(|item| {
                if let Some(status) = filter.status {
                    if item.status != status {
                        return false;
                    }
                }
                if let Some(ref page_id) = filter.page_id {
                    if item.page_id.as_deref() != Some(page_id.as_str()) {
                        return false;
                    }
                }
                match item.due_date.as_deref() {
                    None => include_undated,
                    Some(d) => {
                        if let Some(ref from) = filter.from_date {
                            if d < from.as_str() {
                                return false;
                            }
                        }
                        if let Some(ref to) = filter.to_date {
                            if d > to.as_str() {
                                return false;
                            }
                        }
                        true
                    }
                }
            })
            .cloned()
            .collect();

        out.sort_by(|a, b| {
            a.due_date
                .is_none()
                .cmp(&b.due_date.is_none())
                .then_with(|| a.due_date.cmp(&b.due_date))
                .then_with(|| a.due_time.is_none().cmp(&b.due_time.is_none()))
                .then_with(|| a.due_time.cmp(&b.due_time))
                .then_with(|| a.created.cmp(&b.created))
                .then_with(|| a.id.cmp(&b.id))
        });
        Ok(out)
    }

    async fn get_task(&self, id: &str) -> Result<Option<TaskItem>, DomainError> {
        Ok(self.state.lock().unwrap().index_tasks.get(id).cloned())
    }

    async fn upsert_task(&self, item: &TaskItem) -> Result<(), DomainError> {
        self.state
            .lock()
            .unwrap()
            .index_tasks
            .insert(item.id.clone(), item.clone());
        Ok(())
    }

    async fn delete_task(&self, id: &str) -> Result<bool, DomainError> {
        Ok(self.state.lock().unwrap().index_tasks.remove(id).is_some())
    }

    async fn rebuild_tasks(&self) -> Result<usize, DomainError> {
        let mut st = self.state.lock().unwrap();
        st.index_tasks.clear();
        let entries: Vec<(String, String)> = st
            .tasks_raw
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        for (file_name, raw) in entries {
            if let Ok((fm, notes)) = parse_task(&raw) {
                st.index_tasks.insert(
                    fm.id.clone(),
                    TaskItem {
                        id: fm.id,
                        file_name,
                        title: fm.title,
                        status: fm.status,
                        due_date: fm.due_date,
                        due_time: fm.due_time,
                        reminder_at: fm.reminder_at,
                        repeat: fm.repeat,
                        page_id: fm.page_id,
                        notes,
                        completed_at: fm.completed_at,
                        created: fm.created,
                        updated: fm.updated,
                    },
                );
            }
        }
        Ok(st.index_tasks.len())
    }
}

struct SeqClock(Mutex<u64>);
impl Clock for SeqClock {
    fn now_iso(&self) -> String {
        let mut n = self.0.lock().unwrap();
        *n += 1;
        format!("2026-11-29T00:00:{:02}Z", *n)
    }
}

struct CachedDocEntry {
    meta: CachedChatFileMeta,
    pages: Vec<CachedDocumentPage>,
    bytes: Vec<u8>,
}

struct FakeWorkspace {
    pages: PageService,
    tasks: TaskService,
    mem: Arc<MemAdapter>,
    assets: Mutex<HashMap<(String, String), PageAssetData>>,
    cached_docs: Mutex<HashMap<String, CachedDocEntry>>,
    rendered_requests: Mutex<Vec<DocumentRenderRequest>>,
}

impl FakeWorkspace {
    fn new() -> Self {
        let mem = Arc::new(MemAdapter::default());
        let clock: Arc<dyn Clock> = Arc::new(SeqClock(Mutex::new(0)));
        let ids: Arc<dyn mize_domain::IdGenerator> = Arc::new(RandomIdGenerator);
        let pages = PageService::new(
            mem.clone(),
            mem.clone(),
            mem.clone(),
            clock.clone(),
            ids.clone(),
        );
        let tasks = TaskService::new(mem.clone(), mem.clone(), clock, ids);
        Self {
            pages,
            tasks,
            mem,
            assets: Mutex::new(HashMap::new()),
            cached_docs: Mutex::new(HashMap::new()),
            rendered_requests: Mutex::new(Vec::new()),
        }
    }

    fn add_asset(&self, page_id: &str, file_name: &str, mime: &str, bytes: Vec<u8>) {
        self.assets.lock().unwrap().insert(
            (page_id.to_string(), file_name.to_string()),
            PageAssetData {
                file_name: file_name.to_string(),
                mime: mime.to_string(),
                bytes,
            },
        );
    }

    fn add_cached_doc(
        &self,
        meta: CachedChatFileMeta,
        pages: Vec<CachedDocumentPage>,
        bytes: Vec<u8>,
    ) {
        self.cached_docs.lock().unwrap().insert(
            meta.file_id.clone(),
            CachedDocEntry { meta, pages, bytes },
        );
    }
}

#[async_trait]
impl AiWorkspacePort for FakeWorkspace {
    async fn list_pages(&self, q: Option<&str>) -> Result<IndexView, DomainError> {
        let mut view = self.mem.get_view().await?;
        if let Some(query) = q.map(str::trim).filter(|s| !s.is_empty()) {
            let fq = fold_vi(query);
            view.pages.retain(|p| fold_vi(&p.title).contains(&fq));
            view.pages.truncate(50);
        }
        Ok(view)
    }
    async fn get_page(&self, id: &str) -> Result<Option<PageDetail>, DomainError> {
        self.pages.get_page(id).await
    }
    async fn create_page(&self, title: &str, parent_id: &str) -> Result<PageMeta, DomainError> {
        self.pages.create_page(title, parent_id).await
    }
    async fn update_body(&self, id: &str, body: &str) -> Result<PageMeta, DomainError> {
        self.pages.update_body(id, body).await
    }
    async fn rename_page(&self, id: &str, new_title: &str, rename_folder: bool) -> Result<PageMeta, DomainError> {
        self.pages.rename_page(id, new_title, rename_folder).await
    }
    async fn reparent(&self, id: &str, new_parent_id: &str) -> Result<PageMeta, DomainError> {
        self.pages.reparent(id, new_parent_id).await
    }
    async fn unlink_child(&self, parent_id: &str, child_id: &str) -> Result<(), DomainError> {
        self.pages.unlink_child(parent_id, child_id).await
    }
    async fn move_to_trash(&self, id: &str) -> Result<TrashEntry, DomainError> {
        self.pages.move_to_trash(id).await
    }
    async fn restore_page(&self, id: &str) -> Result<PageMeta, DomainError> {
        self.pages.restore_page(id).await
    }
    async fn create_page_from_template(
        &self,
        input: CreateFromTemplateInput,
    ) -> Result<PageMeta, DomainError> {
        self.pages
            .create_from_template(&input, chrono::Local::now().date_naive())
            .await
    }
    async fn save_page_as_template(&self, page_id: &str) -> Result<PageMeta, DomainError> {
        self.pages.save_page_as_template(page_id).await
    }
    async fn search_content(&self, query: &str, limit: usize) -> Result<Vec<FullTextHit>, DomainError> {
        self.mem.search_full_text(query, limit).await
    }
    async fn list_page_assets(&self, page_id: &str) -> Result<Vec<PageAssetInfo>, DomainError> {
        let detail = self
            .pages
            .get_page(page_id)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("page not found: {page_id}")))?;
        let refs = extract_image_refs(&detail.body);
        let ref_map: HashMap<String, (usize, Option<String>)> = refs
            .into_iter()
            .enumerate()
            .map(|(i, r)| (r.file_name, (i, r.alt)))
            .collect();

        let guard = self.assets.lock().unwrap();
        let mut items: Vec<(Option<usize>, PageAssetInfo)> = guard
            .iter()
            .filter(|((pid, _), _)| pid == page_id)
            .map(|((_, _), asset)| {
                let (ord, alt) = match ref_map.get(&asset.file_name) {
                    Some((idx, a)) => (Some(*idx), a.clone()),
                    None => (None, None),
                };
                let referenced = ord.is_some();
                (
                    ord,
                    PageAssetInfo {
                        file_name: asset.file_name.clone(),
                        rel_path: format!("./assets/{}", asset.file_name),
                        mime: asset.mime.clone(),
                        size_bytes: asset.bytes.len() as u64,
                        referenced,
                        alt,
                    },
                )
            })
            .collect();
        items.sort_by(|(oa, a), (ob, b)| {
            (!a.referenced)
                .cmp(&(!b.referenced))
                .then_with(|| oa.unwrap_or(usize::MAX).cmp(&ob.unwrap_or(usize::MAX)))
                .then_with(|| a.file_name.cmp(&b.file_name))
        });
        Ok(items.into_iter().map(|(_, v)| v).collect())
    }
    async fn read_page_asset(
        &self,
        page_id: &str,
        asset_name: &str,
    ) -> Result<Option<PageAssetData>, DomainError> {
        if self.pages.get_page(page_id).await?.is_none() {
            return Err(DomainError::NotFound(format!("page not found: {page_id}")));
        }
        let clean = asset_name
            .trim()
            .trim_start_matches("./assets/")
            .trim_start_matches("assets/")
            .to_string();
        Ok(self
            .assets
            .lock()
            .unwrap()
            .get(&(page_id.to_string(), clean))
            .cloned())
    }
    async fn save_page_media(&self, page_id: &str, file: MediaInput) -> Result<String, DomainError> {
        if self.pages.get_page(page_id).await?.is_none() {
            return Err(DomainError::NotFound(format!("page not found: {page_id}")));
        }
        let saved_name = format!("saved-{}", file.name);
        self.add_asset(page_id, &saved_name, &file.mime, file.data);
        Ok(format!("./assets/{saved_name}"))
    }
    async fn get_cached_file_meta(
        &self,
        file_id: &str,
    ) -> Result<Option<CachedChatFileMeta>, DomainError> {
        Ok(self
            .cached_docs
            .lock()
            .unwrap()
            .get(file_id)
            .map(|d| d.meta.clone()))
    }
    async fn read_cached_file_pages(
        &self,
        file_id: &str,
    ) -> Result<Option<Vec<CachedDocumentPage>>, DomainError> {
        Ok(self
            .cached_docs
            .lock()
            .unwrap()
            .get(file_id)
            .map(|d| d.pages.clone()))
    }
    async fn read_cached_file_bytes(&self, file_id: &str) -> Result<Option<Vec<u8>>, DomainError> {
        Ok(self
            .cached_docs
            .lock()
            .unwrap()
            .get(file_id)
            .map(|d| d.bytes.clone()))
    }
    async fn render_document_page(
        &self,
        req: DocumentRenderRequest,
    ) -> Result<RenderedDocumentImage, DomainError> {
        let total_pages = self
            .cached_docs
            .lock()
            .unwrap()
            .get(&req.file_id)
            .map(|d| d.meta.total_pages)
            .ok_or_else(|| DomainError::NotFound("cache miss".to_string()))?;
        self.rendered_requests.lock().unwrap().push(req.clone());
        let (w, h) = if req.crop.is_some() { (320, 180) } else { (640, 820) };
        let png = make_png_bytes(w, h, [15, 90, 210, 255]);
        Ok(RenderedDocumentImage {
            mime: "image/png".to_string(),
            bytes: png,
            width: w,
            height: h,
            page: req.page,
            total_pages,
        })
    }
    async fn list_tasks(&self, filter: TaskFilter) -> Result<Vec<TaskItem>, DomainError> {
        self.tasks.list_tasks(filter).await
    }
    async fn get_task(&self, id: &str) -> Result<Option<TaskItem>, DomainError> {
        self.tasks.get_task(id).await
    }
    async fn create_task(&self, input: CreateTaskInput) -> Result<TaskItem, DomainError> {
        self.tasks.create_task(input).await
    }
    async fn update_task(&self, id: &str, patch: UpdateTaskInput) -> Result<TaskItem, DomainError> {
        self.tasks.update_task(id, patch).await
    }
    async fn toggle_task(&self, id: &str, done: bool) -> Result<TaskItem, DomainError> {
        self.tasks.toggle_task(id, done).await
    }
    async fn toggle_task_with_next(
        &self,
        id: &str,
        done: bool,
        utc_offset_minutes: Option<i32>,
    ) -> Result<(TaskItem, Option<TaskItem>), DomainError> {
        self.tasks
            .toggle_task_with_next_at(id, done, None, utc_offset_minutes)
            .await
    }
    async fn delete_task(&self, id: &str) -> Result<bool, DomainError> {
        self.tasks.delete_task(id).await
    }
}

#[tokio::test]
async fn ai_tools_enforce_guards_and_full_lifecycle() {
    let ws = FakeWorkspace::new();

    let parent = ws.create_page("Kepler Q4", "root").await.unwrap();
    let child = ws.create_page("Marketing", &parent.id).await.unwrap();
    let initial_body = format!("Mở đầu\n[[page:{}|{}]]\nKết thúc", child.id, child.title);
    let updated_parent = ws.update_body(&parent.id, &initial_body).await.unwrap();

    // searchPages & searchContent
    let found = execute_tool(&ws, "searchPages", json!({ "q": "kepler" })).await;
    assert_eq!(found.as_array().unwrap().len(), 1);
    assert_eq!(found[0]["id"], parent.id);

    let hits = execute_tool(&ws, "searchContent", json!({ "q": "mo dau" })).await;
    assert_eq!(hits.as_array().unwrap().len(), 1);

    // updateContent stale rejection (R-T8-conflict)
    let stale = execute_tool(
        &ws,
        "updateContent",
        json!({
            "pageId": parent.id,
            "newBody": "Sửa đè",
            "baseUpdated": "1999-01-01T00:00:00Z"
        }),
    )
    .await;
    assert_eq!(stale["error"], "stale");
    assert_eq!(stale["currentBody"], initial_body);

    // updateContent refuses dropping page cards unless allowDropCards=true (R-T8-merge)
    let dropped = execute_tool(
        &ws,
        "updateContent",
        json!({
            "pageId": parent.id,
            "newBody": "Không còn card nữa",
            "baseUpdated": updated_parent.updated
        }),
    )
    .await;
    assert_eq!(dropped["error"], "would drop page cards");
    assert_eq!(dropped["dropped"][0], child.id);

    // updateContent succeeds when cards preserved
    let new_body = format!("Đã thêm mục tiêu\n[[page:{}|{}]]", child.id, child.title);
    let ok_upd = execute_tool(
        &ws,
        "updateContent",
        json!({
            "pageId": parent.id,
            "newBody": new_body,
            "baseUpdated": updated_parent.updated
        }),
    )
    .await;
    assert_eq!(ok_upd["prevBody"], initial_body);
    assert_eq!(ok_upd["body"], new_body);

    // createSubPage
    let sub = execute_tool(
        &ws,
        "createSubPage",
        json!({ "parentId": parent.id, "title": "Thiết kế" }),
    )
    .await;
    assert_eq!(sub["parentId"], parent.id);

    // renamePage title-only executes immediately; renameFolder=true requires confirm (R-T8-confirm)
    let r_title = execute_tool(
        &ws,
        "renamePage",
        json!({ "id": child.id, "title": "Marketing V2" }),
    )
    .await;
    assert_eq!(r_title["title"], "Marketing V2");
    assert_eq!(r_title["folder"], child.folder);
    assert_eq!(r_title["prevTitle"], "Marketing");
    assert_eq!(r_title["prevFolder"], child.folder);
    assert_eq!(r_title["renameFolder"], false);

    let r_preview = execute_tool(
        &ws,
        "renamePage",
        json!({ "id": child.id, "title": "Marketing Moi", "renameFolder": true }),
    )
    .await;
    assert_eq!(r_preview["needsConfirm"], true);

    let r_folder = execute_tool(
        &ws,
        "renamePage",
        json!({ "id": child.id, "title": "Marketing Moi", "renameFolder": true, "confirm": true }),
    )
    .await;
    assert_eq!(r_folder["title"], "Marketing Moi");
    assert_eq!(r_folder["prevTitle"], "Marketing V2");
    assert_eq!(r_folder["prevFolder"], child.folder);
    assert_eq!(r_folder["renameFolder"], true);
    assert_ne!(r_folder["folder"], child.folder);

    // movePage requires confirm and rejects cycles
    let move_cycle = execute_tool(
        &ws,
        "movePage",
        json!({ "id": parent.id, "newParentId": child.id }),
    )
    .await;
    assert!(move_cycle["error"].as_str().unwrap().contains("invalid parent"));

    let move_preview = execute_tool(
        &ws,
        "movePage",
        json!({ "id": child.id, "newParentId": "root" }),
    )
    .await;
    assert_eq!(move_preview["needsConfirm"], true);

    let moved = execute_tool(
        &ws,
        "movePage",
        json!({ "id": child.id, "newParentId": "root", "confirm": true }),
    )
    .await;
    assert_eq!(moved["parentId"], "root");
    assert_eq!(moved["prevParentId"], parent.id);

    // moveToTrash needs confirm, then restorePage runs immediately
    let trash_preview = execute_tool(&ws, "moveToTrash", json!({ "id": child.id })).await;
    assert_eq!(trash_preview["needsConfirm"], true);
    let trashed = execute_tool(
        &ws,
        "moveToTrash",
        json!({ "id": child.id, "confirm": true }),
    )
    .await;
    assert_eq!(trashed["id"], child.id);

    let restored = execute_tool(&ws, "restorePage", json!({ "id": child.id })).await;
    assert_eq!(restored["id"], child.id);
}

#[test]
fn prompt_budget_and_opencode_headers() {
    let pages: Vec<PageMeta> = (0..120)
        .map(|i| PageMeta {
            id: format!("id{i}"),
            title: format!("Page {i}"),
            folder: format!("page-{i}_id{i}"),
            parent_id: "root".to_string(),
            updated: "2026-11-29T00:00:00Z".to_string(),
            links_out: Vec::new(),
            icon: None,
            no_sync: false,
            is_template: false,
        })
        .collect();
    let snap = build_tree_snapshot(&pages, TREE_SNAPSHOT_LIMIT);
    assert!(snap.truncated);
    assert_eq!(snap.entries.len(), TREE_SNAPSHOT_LIMIT);
    assert!(snap.text.contains("còn 20 trang khác"));

    let long_body = "a".repeat(BODY_CONTEXT_LIMIT + 500);
    let body_snap = truncate_body(&long_body, BODY_CONTEXT_LIMIT);
    assert!(body_snap.truncated);
    assert!(body_snap.text.contains("còn 500 ký tự"));

    assert!(is_opencode_base_url("https://opencode.ai/zen/go/v1"));
    assert!(!is_opencode_base_url("https://api.openai.com/v1"));
    let headers =
        build_opencode_headers(Some("https://opencode.ai/zen/v1"), Some("s1"), Some("p1"))
            .unwrap();
    assert_eq!(headers[0], ("x-opencode-session", "s1".to_string()));
}

#[test]
fn document_extraction_handles_docx_pptx_text_and_rejects_binary() {
    let txt = extract_file_bytes(
        "notes.md",
        Some("text/markdown"),
        b"# Hello\nVietnamese: K\xe1\xba\xbf ho\xe1\xba\xa1ch",
    )
    .unwrap();
    assert_eq!(txt.kind, AttachmentKind::Text);
    assert!(txt.text.contains("Kế hoạch"));

    assert!(extract_file_bytes("bad.txt", Some("text/plain"), b"abc\0def").is_err());

    let mut docx_buf = Vec::new();
    {
        let mut zw = ZipWriter::new(std::io::Cursor::new(&mut docx_buf));
        zw.start_file("word/document.xml", SimpleFileOptions::default())
            .unwrap();
        zw.write_all(
            br#"<w:document><w:body><w:p><w:r><w:t>Xin chao Word</w:t></w:r></w:p></w:body></w:document>"#,
        )
        .unwrap();
        zw.finish().unwrap();
    }
    let docx = extract_file_bytes("report.docx", None, &docx_buf).unwrap();
    assert_eq!(docx.kind, AttachmentKind::Docx);
    assert_eq!(docx.text, "Xin chao Word");

    let mut pptx_buf = Vec::new();
    {
        let mut zw = ZipWriter::new(std::io::Cursor::new(&mut pptx_buf));
        zw.start_file("ppt/slides/slide1.xml", SimpleFileOptions::default())
            .unwrap();
        zw.write_all(
            br#"<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Slide mot</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#,
        )
        .unwrap();
        zw.finish().unwrap();
    }
    let pptx = extract_file_bytes("deck.pptx", None, &pptx_buf).unwrap();
    assert_eq!(pptx.kind, AttachmentKind::Pptx);
    assert_eq!(pptx.page_count, Some(1));
    assert!(pptx.text.contains("### Slide 1\nSlide mot"));
}

fn make_png_bytes(w: u32, h: u32, rgba: [u8; 4]) -> Vec<u8> {
    let img = RgbaImage::from_fn(w, h, |x, y| {
        if x == 0 && y == 0 {
            Rgba(rgba)
        } else {
            Rgba([
                ((x * 7) % 255) as u8,
                ((y * 11) % 255) as u8,
                rgba[2],
                rgba[3],
            ])
        }
    });
    let mut out = Vec::new();
    DynamicImage::ImageRgba8(img)
        .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
        .unwrap();
    out
}

fn make_jpeg_bytes(w: u32, h: u32) -> Vec<u8> {
    let img = RgbaImage::from_fn(w, h, |x, y| Rgba([(x % 255) as u8, (y % 255) as u8, 120, 255]));
    let mut out = Vec::new();
    DynamicImage::ImageRgba8(img)
        .to_rgb8()
        .write_to(&mut Cursor::new(&mut out), ImageFormat::Jpeg)
        .unwrap();
    out
}

#[test]
fn vision_optimizer_handles_passthrough_downscale_alpha_and_data_url() {
    let small_png = make_png_bytes(64, 48, [10, 20, 30, 255]);
    let p_small = prepare_vision_image(&small_png, Some("image/png"), VISION_MAX_DIM).unwrap();
    assert_eq!(p_small.mime, "image/png");
    assert!(!p_small.resized);
    assert_eq!((p_small.width, p_small.height), (64, 48));
    assert!(p_small.data_url.starts_with("data:image/png;base64,"));

    let large_png = make_png_bytes(2200, 1100, [20, 40, 60, 0]);
    let p_large = prepare_vision_image(&large_png, Some("image/png"), VISION_MAX_DIM).unwrap();
    assert_eq!(p_large.mime, "image/jpeg");
    assert!(p_large.resized);
    assert!(p_large.width <= VISION_MAX_DIM);
    assert!(p_large.height <= VISION_MAX_DIM);
    assert!(p_large.data_url.starts_with("data:image/jpeg;base64,"));

    // Verify transparent pixel (0,0) flattened to white when encoded to JPEG
    let comma = p_large.data_url.find(',').unwrap();
    let decoded_jpg = BASE64.decode(&p_large.data_url[comma + 1..]).unwrap();
    let reloaded = image::load_from_memory(&decoded_jpg).unwrap().to_rgb8();
    let top_left = reloaded.get_pixel(0, 0);
    assert!(top_left[0] > 200 && top_left[1] > 200 && top_left[2] > 200);

    let small_url = format!("data:image/png;base64,{}", BASE64.encode(&small_png));
    assert_eq!(optimize_image_data_url(&small_url), small_url);
}

#[tokio::test]
async fn page_image_tools_list_read_and_validate_assets() {
    let ws = FakeWorkspace::new();
    let page = ws.create_page("Kiến trúc", "root").await.unwrap();
    let png = make_png_bytes(120, 80, [10, 100, 200, 255]);
    ws.add_asset(&page.id, "20261130-abcd-arch.png", "image/png", png);
    ws.add_asset(
        &page.id,
        "20261130-efgh-extra.png",
        "image/png",
        make_png_bytes(40, 40, [50, 50, 50, 255]),
    );
    ws.add_asset(&page.id, "spec.pdf", "application/pdf", b"%PDF-1.4".to_vec());
    ws.update_body(&page.id, "![Sơ đồ hệ thống](./assets/20261130-abcd-arch.png)")
        .await
        .unwrap();

    let listed = execute_tool(&ws, "listPageImages", json!({ "pageId": page.id })).await;
    assert_eq!(listed["count"], 2);
    let imgs = listed["images"].as_array().unwrap();
    assert_eq!(imgs[0]["fileName"], "20261130-abcd-arch.png");
    assert_eq!(imgs[0]["referenced"], true);
    assert_eq!(imgs[0]["alt"], "Sơ đồ hệ thống");
    assert_eq!(imgs[1]["fileName"], "20261130-efgh-extra.png");
    assert_eq!(imgs[1]["referenced"], false);

    let read_out = execute_tool_with_media(
        &ws,
        "readPageImage",
        json!({ "pageId": page.id, "assetName": "20261130-abcd-arch.png" }),
    )
    .await;
    assert_eq!(read_out.result["loaded"], true);
    assert_eq!(read_out.result["width"], 120);
    assert_eq!(read_out.result["height"], 80);
    assert_eq!(read_out.injected_images.len(), 1);
    assert!(read_out.injected_images[0]
        .data_url
        .starts_with("data:image/png;base64,"));

    let missing = execute_tool_with_media(
        &ws,
        "readPageImage",
        json!({ "pageId": page.id, "assetName": "missing.png" }),
    )
    .await;
    assert!(missing.result["error"].as_str().is_some());
    assert!(missing.injected_images.is_empty());

    let non_img = execute_tool_with_media(
        &ws,
        "readPageImage",
        json!({ "pageId": page.id, "assetName": "spec.pdf" }),
    )
    .await;
    assert!(non_img.result["error"]
        .as_str()
        .unwrap()
        .contains("not an image"));
    assert!(non_img.injected_images.is_empty());
}

#[test]
fn document_extraction_extracts_docx_pptx_and_scanned_pdf_images() {
    let valid_png = make_png_bytes(64, 64, [30, 80, 180, 255]);
    let tiny_icon = make_png_bytes(8, 8, [255, 0, 0, 255]);

    // DOCX with 64x64 image and tiny 8x8 icon filtered out
    let mut docx_buf = Vec::new();
    {
        let mut zw = ZipWriter::new(Cursor::new(&mut docx_buf));
        zw.start_file("word/document.xml", SimpleFileOptions::default())
            .unwrap();
        zw.write_all(
            br#"<w:document><w:body><w:p><w:r><w:t>Bao cao hinh anh</w:t></w:r></w:p></w:body></w:document>"#,
        )
        .unwrap();
        zw.start_file("word/media/image1.png", SimpleFileOptions::default())
            .unwrap();
        zw.write_all(&valid_png).unwrap();
        zw.start_file("word/media/icon.png", SimpleFileOptions::default())
            .unwrap();
        zw.write_all(&tiny_icon).unwrap();
        zw.finish().unwrap();
    }
    let docx = extract_file_bytes_with_options(
        "report.docx",
        None,
        &docx_buf,
        ExtractOptions {
            extract_images: true,
            max_images: 4,
        },
    )
    .unwrap();
    assert_eq!(docx.images.len(), 1);
    assert_eq!(docx.total_images_found, 1);
    assert_eq!(docx.images[0].name, "image1.png");
    assert_eq!(docx.images[0].source_label.as_deref(), Some("Word"));

    // PPTX with slide-mapped image
    let mut pptx_buf = Vec::new();
    {
        let mut zw = ZipWriter::new(Cursor::new(&mut pptx_buf));
        zw.start_file("ppt/slides/slide1.xml", SimpleFileOptions::default())
            .unwrap();
        zw.write_all(
            br#"<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Slide co anh</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#,
        )
        .unwrap();
        zw.start_file(
            "ppt/slides/_rels/slide1.xml.rels",
            SimpleFileOptions::default(),
        )
        .unwrap();
        zw.write_all(
            br#"<Relationships><Relationship Id="rId1" Target="../media/chart1.png"/></Relationships>"#,
        )
        .unwrap();
        zw.start_file("ppt/media/chart1.png", SimpleFileOptions::default())
            .unwrap();
        zw.write_all(&valid_png).unwrap();
        zw.finish().unwrap();
    }
    let pptx = extract_file_bytes_with_options(
        "slides.pptx",
        None,
        &pptx_buf,
        ExtractOptions {
            extract_images: true,
            max_images: 4,
        },
    )
    .unwrap();
    assert_eq!(pptx.images.len(), 1);
    assert_eq!(pptx.images[0].source_label.as_deref(), Some("Slide 1"));

    // Scanned PDF with embedded DCTDecode JPEG and no text layer
    let jpg_bytes = make_jpeg_bytes(96, 64);
    let mut pdf_doc = Document::with_version("1.5");
    let pages_id = pdf_doc.new_object_id();
    let img_stream = Stream::new(
        dictionary! {
            "Type" => "XObject",
            "Subtype" => "Image",
            "Width" => 96i64,
            "Height" => 64i64,
            "ColorSpace" => "DeviceRGB",
            "BitsPerComponent" => 8i64,
            "Filter" => "DCTDecode",
        },
        jpg_bytes,
    );
    let img_id = pdf_doc.add_object(Object::Stream(img_stream));
    let resources_id = pdf_doc.add_object(dictionary! {
        "XObject" => dictionary! {
            "Im0" => img_id,
        },
    });
    let content_stream = Stream::new(dictionary! {}, b"q 96 0 0 64 0 0 cm /Im0 Do Q".to_vec());
    let content_id = pdf_doc.add_object(Object::Stream(content_stream));
    let page_id = pdf_doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "MediaBox" => vec![0.into(), 0.into(), 200.into(), 200.into()],
        "Resources" => resources_id,
        "Contents" => content_id,
    });
    pdf_doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => vec![page_id.into()],
            "Count" => 1i64,
        }),
    );
    let catalog_id = pdf_doc.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => pages_id,
    });
    pdf_doc.trailer.set("Root", catalog_id);
    let mut pdf_bytes = Vec::new();
    pdf_doc.save_to(&mut pdf_bytes).unwrap();

    let scanned = extract_file_bytes("scan.pdf", Some("application/pdf"), &pdf_bytes).unwrap();
    assert_eq!(scanned.kind, AttachmentKind::Pdf);
    assert_eq!(scanned.page_count, Some(1));
    assert_eq!(scanned.images.len(), 1);
    assert_eq!(scanned.images[0].source_label.as_deref(), Some("Trang 1"));
    assert!(scanned.text.contains("không có lớp văn bản"));
}

#[test]
fn openai_messages_and_context_block_include_page_images() {
    let snap = build_tree_snapshot(&[], TREE_SNAPSHOT_LIMIT);
    let fm = MainFrontmatter {
        id: "p1".to_string(),
        title: "Báo cáo".to_string(),
        parent_id: "root".to_string(),
        created: "2026-11-30T00:00:00Z".to_string(),
        updated: "2026-11-30T00:00:00Z".to_string(),
        icon: None,
        no_sync: false,
        is_template: false,
    };
    let body_snap = truncate_body("Nội dung", BODY_CONTEXT_LIMIT);
    let refs = extract_image_refs("![Sơ đồ](./assets/arch.png)");
    let ctx = build_context_block_with_images(&snap, Some((&fm, &body_snap)), &refs, 0);
    assert!(ctx.contains("arch.png (./assets/arch.png) — alt: Sơ đồ"));

    let msgs = vec![IncomingChatMessage {
        role: "user".to_string(),
        content: Some("Giải thích sơ đồ".to_string()),
        parts: None,
        experimental_attachments: None,
    }];
    let preloaded = vec![(
        "./assets/arch.png".to_string(),
        "data:image/png;base64,AAAA".to_string(),
    )];
    let openai = build_openai_messages("sys", &ctx, &msgs, &preloaded);
    assert_eq!(openai.len(), 2);
    let content = openai[1]["content"].as_array().unwrap();
    assert_eq!(content[0]["type"], "text");
    assert!(content[0]["text"]
        .as_str()
        .unwrap()
        .contains("./assets/arch.png"));
    assert_eq!(content[1]["type"], "image_url");
    assert_eq!(content[1]["image_url"]["url"], "data:image/png;base64,AAAA");
}

#[tokio::test]
async fn document_cache_tools_search_read_render_crop_and_insert_into_note() {
    let ws = FakeWorkspace::new();
    let note = ws.create_page("Unit 6 Notes", "root").await.unwrap();
    ws.update_body(&note.id, "## Tóm tắt\n\nNội dung bài học")
        .await
        .unwrap();

    let meta = CachedChatFileMeta {
        file_id: "cf_0123456789abcdef".to_string(),
        file_name: "Unit 6 Association Analysis.pdf".to_string(),
        kind: "pdf".to_string(),
        mime: "application/pdf".to_string(),
        size_bytes: 1_250_000,
        total_pages: 55,
        is_scanned: false,
        created_at: "2026-11-30T00:00:00Z".to_string(),
        last_accessed_at: "2026-11-30T00:00:00Z".to_string(),
    };
    let pages: Vec<CachedDocumentPage> = (1..=55)
        .map(|p| CachedDocumentPage {
            page: p,
            label: format!("Trang {p}"),
            text: if p == 8 {
                "Bảng giao dịch mẫu Market-Basket Transactions và thuật toán Apriori".to_string()
            } else if p == 13 {
                "Công thức tính Support, Confidence và Lift trong luật kết hợp".to_string()
            } else {
                format!("Nội dung lý thuyết trang {p}")
            },
        })
        .collect();

    let manifest = build_document_manifest(&meta, &pages);
    assert!(manifest.contains("fileId: cf_0123456789abcdef"));
    assert!(manifest.contains("số trang: 55"));
    assert!(manifest.chars().count() < 15_000);

    ws.add_cached_doc(meta, pages, b"%PDF-1.4".to_vec());

    // searchDocument locates page 8 across 55 pages without diacritics
    let search_res = execute_tool(
        &ws,
        "searchDocument",
        json!({ "fileId": "cf_0123456789abcdef", "query": "apriori" }),
    )
    .await;
    let matches = search_res["matches"].as_array().unwrap();
    assert_eq!(matches.len(), 1);
    assert_eq!(matches[0]["page"], 8);

    // readDocumentPages returns exact requested range
    let read_res = execute_tool(
        &ws,
        "readDocumentPages",
        json!({ "fileId": "cf_0123456789abcdef", "fromPage": 12, "toPage": 13 }),
    )
    .await;
    let read_pages = read_res["pages"].as_array().unwrap();
    assert_eq!(read_pages.len(), 2);
    assert!(read_pages[1]["text"].as_str().unwrap().contains("Confidence"));

    // renderDocumentPage without crop defaults showGrid=true, then with crop defaults showGrid=false
    let full_render = execute_tool_with_media(
        &ws,
        "renderDocumentPage",
        json!({ "fileId": "cf_0123456789abcdef", "page": 8 }),
    )
    .await;
    assert_eq!(full_render.result["loaded"], true);
    assert_eq!(full_render.result["showGrid"], true);
    assert_eq!(full_render.injected_images.len(), 1);

    let crop_render = execute_tool_with_media(
        &ws,
        "renderDocumentPage",
        json!({
            "fileId": "cf_0123456789abcdef",
            "page": 8,
            "crop": { "x": 0.1, "y": 0.25, "width": 0.8, "height": 0.4 }
        }),
    )
    .await;
    assert_eq!(crop_render.result["cropped"], true);
    assert_eq!(crop_render.result["showGrid"], false);
    assert_eq!(crop_render.injected_images.len(), 1);

    // saveDocumentImageToPage with appendToPage=false returns markdown and forces showGrid=false
    let saved_only = execute_tool(
        &ws,
        "saveDocumentImageToPage",
        json!({
            "fileId": "cf_0123456789abcdef",
            "page": 8,
            "targetPageId": note.id,
            "crop": { "x": 0.1, "y": 0.25, "width": 0.8, "height": 0.4 },
            "alt": "Bảng giao dịch Apriori",
            "appendToPage": false
        }),
    )
    .await;
    assert_eq!(saved_only["appended"], false);
    assert!(saved_only["markdown"]
        .as_str()
        .unwrap()
        .starts_with("![Bảng giao dịch Apriori](./assets/"));

    // saveDocumentImageToPage with appendToPage=true appends to note body cleanly
    let saved_append = execute_tool(
        &ws,
        "saveDocumentImageToPage",
        json!({
            "fileId": "cf_0123456789abcdef",
            "page": 13,
            "targetPageId": note.id,
            "alt": "Công thức Lift",
            "appendToPage": true
        }),
    )
    .await;
    assert_eq!(saved_append["appended"], true);
    assert!(saved_append["body"]
        .as_str()
        .unwrap()
        .contains("![Công thức Lift](./assets/"));

    // Verify all saveDocumentImageToPage render requests forced showGrid=false
    {
        let reqs = ws.rendered_requests.lock().unwrap();
        assert_eq!(reqs.len(), 4);
        assert!(reqs[0].show_grid);
        assert!(!reqs[2].show_grid);
        assert!(!reqs[3].show_grid);
    }

    // Cache-miss returns helpful Vietnamese message
    let missing = execute_tool(
        &ws,
        "searchDocument",
        json!({ "fileId": "cf_missing00000000", "query": "test" }),
    )
    .await;
    assert!(missing["error"].as_str().unwrap().contains("cache"));

    // PPTX page-level extraction produces per-slide entries
    let mut pptx_buf = Vec::new();
    {
        let mut zw = ZipWriter::new(Cursor::new(&mut pptx_buf));
        zw.start_file("ppt/slides/slide1.xml", SimpleFileOptions::default())
            .unwrap();
        zw.write_all(
            br#"<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Slide 1 text</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#,
        )
        .unwrap();
        zw.finish().unwrap();
    }
    let (kind, pptx_pages, scanned) = extract_document_pages("deck.pptx", None, &pptx_buf).unwrap();
    assert_eq!(kind, AttachmentKind::Pptx);
    assert!(!scanned);
    assert_eq!(pptx_pages.len(), 1);
    assert_eq!(pptx_pages[0].label, "Slide 1");
}

#[test]
fn step_budget_merges_same_action_group_and_enforces_limits() {
    assert_eq!(tool_action_group("renderDocumentPage"), "render_document");
    assert_eq!(tool_action_group("saveDocumentImageToPage"), "save_document_image");
    assert_eq!(tool_action_group("updateContent"), "edit_notes");

    let mut budget = StepBudget::default();
    assert_eq!(budget.record_tool_round(&["renderDocumentPage", "renderDocumentPage"]), 1);
    assert_eq!(budget.raw_rounds, 1);

    // Consecutive rounds of the same action group merge into the same logical step (up to MAX_SAME_GROUP_MERGE)
    for _ in 0..MAX_SAME_GROUP_MERGE {
        assert_eq!(budget.record_tool_round(&["renderDocumentPage"]), 1);
    }
    assert_eq!(budget.raw_rounds, 1 + MAX_SAME_GROUP_MERGE);

    // Once streak saturates, next same-group round starts a new logical step
    assert_eq!(budget.record_tool_round(&["renderDocumentPage"]), 2);

    // Mixed action group increments logical steps and resets streak
    assert_eq!(budget.record_tool_round(&["getPage", "saveDocumentImageToPage"]), 3);
    assert_eq!(budget.record_tool_round(&["saveDocumentImageToPage"]), 4);
    assert_eq!(budget.record_tool_round(&["saveDocumentImageToPage", "saveDocumentImageToPage"]), 4);
    assert!(!budget.is_exhausted());

    while !budget.is_exhausted() {
        budget.record_tool_round(&["getPage", "updateContent"]);
    }
    assert!(budget.should_warn_near_limit());
    assert!(budget.logical_steps <= MAX_STEPS && budget.raw_rounds <= MAX_RAW_ROUNDS);
    assert!(budget.logical_steps == MAX_STEPS || budget.raw_rounds == MAX_RAW_ROUNDS);
}

#[test]
fn context_lists_unreferenced_assets_and_openai_messages_keep_tool_summaries() {
    let snap = build_tree_snapshot(&[], TREE_SNAPSHOT_LIMIT);
    let fm = MainFrontmatter {
        id: "zc3e".to_string(),
        title: "Unit 6".to_string(),
        parent_id: "root".to_string(),
        created: "2026-11-30T00:00:00Z".to_string(),
        updated: "2026-11-30T00:00:00Z".to_string(),
        icon: None,
        no_sync: false,
        is_template: false,
    };
    let body_snap = truncate_body("Nội dung chưa chèn ảnh", BODY_CONTEXT_LIMIT);
    let unref = vec![
        PageAssetInfo {
            file_name: "fig-6-1.webp".to_string(),
            rel_path: "./assets/fig-6-1.webp".to_string(),
            mime: "image/webp".to_string(),
            size_bytes: 12345,
            referenced: false,
            alt: None,
        },
    ];
    let ctx = build_context_block_with_assets(&snap, Some((&fm, &body_snap)), &[], &unref, 0);
    assert!(ctx.contains("CHƯA chèn vào main.md"));
    assert!(ctx.contains("fig-6-1.webp (./assets/fig-6-1.webp)"));

    let history: Vec<IncomingChatMessage> = serde_json::from_value(json!([
        {
            "role": "user",
            "content": "Update mấy ảnh trong slide giúp mình"
        },
        {
            "role": "assistant",
            "content": "",
            "parts": [
                { "type": "tool-invocation" },
                {
                    "type": "tool-summary",
                    "toolName": "saveDocumentImageToPage",
                    "summary": "saveDocumentImageToPage: đã lưu ảnh tài liệu trang 20 vào ./assets/fig-6-1.webp (appendToPage=false, CHƯA chèn vào main.md)"
                }
            ]
        },
        {
            "role": "user",
            "content": "update chưa"
        }
    ]))
    .unwrap();

    let openai = build_openai_messages("sys", &ctx, &history, &[]);
    assert_eq!(openai.len(), 4);
    let prev_assistant_text = openai[2]["content"].as_str().unwrap();
    assert!(prev_assistant_text.contains("[Thao tác đã thực hiện ở lượt trước:"));
    assert!(prev_assistant_text.contains("./assets/fig-6-1.webp"));
}

#[test]
fn step_budget_handles_empty_and_unknown_tools_and_openai_merges_user_turns() {
    let mut b = StepBudget::default();
    assert_eq!(b.record_tool_round(&[]), 1);
    assert_eq!(tool_action_group("unknownToolX"), "other");
    assert_eq!(b.record_tool_round(&["unknownToolX"]), 2);

    let history: Vec<IncomingChatMessage> = serde_json::from_value(json!([
        { "role": "user", "content": "Câu 1 bị ngắt" },
        { "role": "user", "content": "Câu 2 tiếp theo" },
        {
            "role": "assistant",
            "content": "Mình đã kiểm tra.",
            "parts": [
                { "type": "text", "text": "Mình đã kiểm tra." },
                {
                    "type": "tool-summary",
                    "toolName": "updateContent",
                    "summary": "đã cập nhật zc3e"
                }
            ]
        },
        { "role": "user", "content": "Tốt lắm" }
    ]))
    .unwrap();

    let openai = build_openai_messages("sys", "CTX", &history, &[]);
    // Consecutive user turns merge into one; system role in history would be skipped.
    assert_eq!(openai.len(), 4); // system, merged user, assistant, user
    let merged_user = openai[1]["content"].as_str().unwrap();
    assert!(merged_user.contains("Câu 1 bị ngắt"));
    assert!(merged_user.contains("Câu 2 tiếp theo"));
    let asst = openai[2]["content"].as_str().unwrap();
    assert!(asst.contains("Mình đã kiểm tra."));
    assert!(asst.contains("updateContent: đã cập nhật zc3e"));
}

#[test]
fn prune_old_tool_images_keeps_user_uploads_and_recent_tool_frames() {
    let mut conv = vec![
        json!({
            "role": "user",
            "content": [
                { "type": "text", "text": "[NGỮ CẢNH HIỆN TẠI]\nXem ảnh đính kèm của mình" },
                { "type": "image_url", "image_url": { "url": "data:image/png;base64,USER" } }
            ]
        }),
        json!({
            "role": "user",
            "content": [
                { "type": "text", "text": "[Ảnh vừa đọc từ tool: doc.pdf · Trang 1]" },
                { "type": "image_url", "image_url": { "url": "data:image/jpeg;base64,OLD1" } }
            ]
        }),
        json!({
            "role": "user",
            "content": [
                { "type": "text", "text": "[Ảnh vừa đọc từ tool: doc.pdf · Trang 2]" },
                { "type": "image_url", "image_url": { "url": "data:image/jpeg;base64,KEEP1" } }
            ]
        }),
        json!({
            "role": "user",
            "content": [
                { "type": "text", "text": "[Ảnh vừa đọc từ tool: doc.pdf · Trang 3]" },
                { "type": "image_url", "image_url": { "url": "data:image/jpeg;base64,KEEP2" } }
            ]
        }),
    ];

    prune_old_tool_images(&mut conv, 2);

    // Regular user image upload must remain an array untouched
    assert!(conv[0]["content"].is_array());
    // Oldest tool-injected image turn compacted to plain string keeping header
    let old_text = conv[1]["content"].as_str().unwrap();
    assert!(old_text.contains("[Ảnh vừa đọc từ tool: doc.pdf · Trang 1]"));
    assert!(old_text.contains("tự động rút gọn"));
    // Two most recent tool-injected turns keep their image arrays
    assert!(conv[2]["content"].is_array());
    assert!(conv[3]["content"].is_array());
}

#[test]
fn progress_ledger_compacted_continuation_and_stall_detector_work() {
    let mut ledger = ProgressLedger::default();
    let args_render = json!({ "page": 20 });
    let res_render = json!({ "fileName": "unit6.pdf", "page": 20 });
    let args_save = json!({ "page": 20, "targetPageId": "zc3e" });
    let res_save = json!({
        "pageId": "zc3e",
        "sourcePage": 20,
        "fileName": "fig-6-1.webp",
        "relPath": "./assets/fig-6-1.webp",
        "appended": false
    });
    let res_upd = json!({ "meta": { "id": "zc3e" }, "body": "ok" });

    ledger.record_round(
        "Đã cắt xong hình 6.1, tiếp tục chèn.",
        &[
            ("renderDocumentPage", &args_render, &res_render),
            ("saveDocumentImageToPage", &args_save, &res_save),
            ("updateContent", &json!({}), &res_upd),
        ],
    );
    assert_eq!(ledger.saved_image_count(), 1);

    let orig: Vec<IncomingChatMessage> = serde_json::from_value(json!([
        { "role": "user", "content": "Cắt hết ảnh slide vào note" }
    ]))
    .unwrap();
    let compacted = build_compacted_continuation(
        "sys",
        "FRESH_CTX(baseUpdated=2026-11-30T10:00:00Z)",
        &orig,
        &ledger,
        1,
        MAX_AUTO_COMPACTS,
    );
    // system -> original user -> compacted assistant progress -> system continuation user
    assert_eq!(compacted.len(), 4);
    assert_eq!(compacted[0]["role"], "system");
    assert_eq!(compacted[1]["role"], "user");
    assert!(compacted[1]["content"].as_str().unwrap().contains("FRESH_CTX"));
    assert_eq!(compacted[2]["role"], "assistant");
    let asst_summary = compacted[2]["content"].as_str().unwrap();
    assert!(asst_summary.contains("unit6.pdf: trang 20"));
    assert!(asst_summary.contains("./assets/fig-6-1.webp"));
    assert!(asst_summary.contains("updateContent: trang zc3e"));
    assert_eq!(compacted[3]["role"], "user");
    assert!(compacted[3]["content"].as_str().unwrap().contains("nén ngữ cảnh & tiếp tục (1/"));

    // Stall detector triggers after 3 identical rounds or 3 all-error rounds
    let mut stall = StallDetector::default();
    let err_res = json!({ "error": "stale" });
    assert!(!stall.record_round(&[("updateContent", &args_save, &json!({ "ok": true }))]));
    assert!(!stall.record_round(&[("updateContent", &args_save, &json!({ "ok": true }))]));
    assert!(stall.record_round(&[("updateContent", &args_save, &json!({ "ok": true }))]));

    let mut err_stall = StallDetector::default();
    assert!(!err_stall.record_round(&[("a", &json!({ "p": 1 }), &err_res)]));
    assert!(!err_stall.record_round(&[("a", &json!({ "p": 2 }), &err_res)]));
    assert!(err_stall.record_round(&[("a", &json!({ "p": 3 }), &err_res)]));
}

fn make_sample_task(
    id: &str,
    title: &str,
    status: TaskStatus,
    due_date: Option<&str>,
    due_time: Option<&str>,
    page_id: Option<&str>,
) -> TaskItem {
    TaskItem {
        id: id.to_string(),
        file_name: format!("{id}.md"),
        title: title.to_string(),
        status,
        due_date: due_date.map(str::to_string),
        due_time: due_time.map(str::to_string),
        reminder_at: None,
        repeat: None,
        page_id: page_id.map(str::to_string),
        notes: String::new(),
        completed_at: None,
        created: "2026-11-30T00:00:00.000Z".to_string(),
        updated: "2026-11-30T00:00:00.000Z".to_string(),
    }
}

#[test]
fn time_context_block_renders_vietnamese_weekday_and_7_day_anchor() {
    let ctx = ResolvedTimeContext::from_parts(
        "2026-12-01",
        "09:15",
        420,
        Some("Asia/Ho_Chi_Minh".to_string()),
    )
    .expect("valid time context");
    let block = build_time_context_block(&ctx);
    assert!(block.contains("[THỜI GIAN HIỆN TẠI]"));
    assert!(block.contains("2026-12-01"));
    assert!(block.contains("09:15"));
    assert!(block.contains("Thứ 3"));
    assert!(block.contains("UTC+07:00"));
    assert!(block.contains("Asia/Ho_Chi_Minh"));
    assert!(block.contains("Hôm nay: Thứ 3 (2026-12-01)"));
    assert!(block.contains("Ngày mai: Thứ 4 (2026-12-02)"));
    assert!(block.contains("2026-12-07"));
    assert!(!block.contains("2026-12-08"));
}

#[test]
fn time_context_rejects_out_of_range_offset_and_falls_back() {
    assert!(ResolvedTimeContext::from_parts("2026-12-01", "09:15", 999, None).is_none());
    assert!(ResolvedTimeContext::from_parts("2026-12-01", "09:15", -800, None).is_none());
    assert!(ResolvedTimeContext::from_parts("2026-13-40", "09:15", 420, None).is_none());
    assert!(ResolvedTimeContext::from_parts("2026-12-01", "25:00", 420, None).is_none());
}

#[test]
fn task_summary_block_counts_and_lists_current_page_tasks() {
    let tasks = vec![
        make_sample_task("t_over", "Nộp thuế", TaskStatus::Todo, Some("2026-11-28"), None, None),
        make_sample_task(
            "t_today",
            "Gửi báo cáo Q4",
            TaskStatus::Todo,
            Some("2026-12-01"),
            Some("09:00"),
            Some("p1"),
        ),
        make_sample_task("t_up", "Họp cuối tuần", TaskStatus::Todo, Some("2026-12-05"), None, Some("p1")),
        make_sample_task("t_none", "Đọc tài liệu", TaskStatus::Todo, None, None, None),
        make_sample_task("t_done", "Việc xong", TaskStatus::Done, Some("2026-12-01"), None, None),
    ];
    let block = build_task_summary_block(&tasks, "2026-12-01", Some("p1"));
    assert!(block.contains("[TỔNG QUAN LỊCH & CÔNG VIỆC]"));
    assert!(block.contains("quá hạn: 1"));
    assert!(block.contains("hôm nay: 1"));
    assert!(block.contains("sắp tới: 1"));
    assert!(block.contains("chưa xếp ngày: 1"));
    assert!(block.contains("đã xong: 1"));
    assert!(block.contains("[t_over]"));
    assert!(block.contains("[t_today]"));
    assert!(block.contains("[t_up]"));
}

#[test]
fn active_reminders_block_formats_local_time_and_target_id() {
    let ctx = ResolvedTimeContext::from_parts("2026-12-01", "09:00", 420, None).unwrap();
    let reminders = vec![ActiveReminderContext {
        id: "rem_1".to_string(),
        title: "Nộp báo cáo Q4".to_string(),
        fire_at: "2026-12-01T02:00:00.000Z".to_string(),
        target_kind: Some("task".to_string()),
        target_id: Some("t_today".to_string()),
    }];
    let block = build_active_reminders_block(&reminders, &ctx);
    assert!(block.contains("[NHẮC HẸN ĐANG ĐƯỢC NHẮC]"));
    assert!(block.contains("09:00"));
    assert!(block.contains("Nộp báo cáo Q4"));
    assert!(block.contains("t_today"));
}

#[test]
fn step_budget_merges_edit_tasks_group_and_ledger_tracks_task_mutations() {
    assert_eq!(tool_action_group("listTasks"), "read_tasks");
    assert_eq!(tool_action_group("createTask"), "edit_tasks");
    assert_eq!(tool_action_group("updateTask"), "edit_tasks");
    assert_eq!(tool_action_group("completeTask"), "edit_tasks");
    assert_eq!(tool_action_group("rescheduleTasks"), "edit_tasks");
    assert_eq!(tool_action_group("deleteTask"), "edit_tasks");

    let mut budget = StepBudget::default();
    assert_eq!(budget.record_tool_round(&["createTask"]), 1);
    assert_eq!(budget.record_tool_round(&["createTask"]), 1);
    assert_eq!(budget.record_tool_round(&["updateTask"]), 1);

    let mut ledger = ProgressLedger::default();
    let res_create = json!({
        "action": "create",
        "task": { "id": "t1", "title": "Chốt OKR", "dueDate": "2026-12-03" }
    });
    let res_resched = json!({
        "action": "reschedule",
        "targetDate": "2026-12-02",
        "count": 3
    });
    ledger.record_round(
        "Đang xếp lại lịch.",
        &[
            ("createTask", &json!({}), &res_create),
            ("rescheduleTasks", &json!({ "confirm": true }), &res_resched),
        ],
    );
    let summary = ledger.render_summary(1, MAX_AUTO_COMPACTS);
    assert!(summary.contains("createTask"));
    assert!(summary.contains("Chốt OKR"));
    assert!(summary.contains("rescheduleTasks"));
}

#[tokio::test]
async fn list_tasks_filters_overdue_keyword_and_attaches_page_title() {
    let ws = FakeWorkspace::new();
    let page = ws.create_page("Kế hoạch Q4", "root").await.unwrap();
    let ctx = ResolvedTimeContext::from_parts("2026-12-01", "09:00", 420, None).unwrap();

    ws.create_task(CreateTaskInput {
        title: "Nộp báo cáo thuế".to_string(),
        due_date: Some("2026-11-29".to_string()),
        due_time: Some("10:00".to_string()),
        reminder_at: None,
        page_id: Some(page.id.clone()),
        notes: None,
        ..Default::default()
    })
    .await
    .unwrap();
    ws.create_task(CreateTaskInput {
        title: "Họp báo cáo tuần".to_string(),
        due_date: Some("2026-12-01".to_string()),
        due_time: None,
        reminder_at: None,
        page_id: None,
        notes: None,
        ..Default::default()
    })
    .await
    .unwrap();
    let done_task = ws
        .create_task(CreateTaskInput {
            title: "Báo cáo cũ đã xong".to_string(),
            due_date: Some("2026-11-25".to_string()),
            due_time: None,
            reminder_at: None,
            page_id: None,
            notes: None,
            ..Default::default()
        })
        .await
        .unwrap();
    ws.toggle_task(&done_task.id, true).await.unwrap();

    let out = execute_tool_with_context(
        &ws,
        "listTasks",
        json!({ "overdueOnly": true, "q": "bao cao" }),
        &ctx,
    )
    .await
    .result;

    assert_eq!(out["today"], "2026-12-01");
    assert_eq!(out["total"], 1);
    let tasks = out["tasks"].as_array().unwrap();
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0]["title"], "Nộp báo cáo thuế");
    assert_eq!(tasks[0]["pageTitle"], "Kế hoạch Q4");
}

#[tokio::test]
async fn create_task_resolves_naive_reminder_and_minutes_before_with_utc_offset() {
    let ws = FakeWorkspace::new();
    let ctx = ResolvedTimeContext::from_parts("2026-12-01", "09:00", 420, None).unwrap();

    let out1 = execute_tool_with_context(
        &ws,
        "createTask",
        json!({
            "title": "Nộp báo cáo Q4",
            "dueDate": "2026-12-03",
            "dueTime": "09:00",
            "reminderMinutesBefore": 15
        }),
        &ctx,
    )
    .await
    .result;
    assert_eq!(out1["action"], "create");
    assert_eq!(out1["task"]["reminderAt"], "2026-12-03T01:45:00.000Z");

    let out2 = execute_tool_with_context(
        &ws,
        "createTask",
        json!({
            "title": "Gọi đối tác",
            "dueDate": "2026-12-04",
            "reminderAt": "2026-12-04T14:30"
        }),
        &ctx,
    )
    .await
    .result;
    assert_eq!(out2["action"], "create");
    assert_eq!(out2["task"]["reminderAt"], "2026-12-04T07:30:00.000Z");
}

#[tokio::test]
async fn create_task_rejects_unknown_page_id() {
    let ws = FakeWorkspace::new();
    let ctx = ResolvedTimeContext::from_parts("2026-12-01", "09:00", 420, None).unwrap();

    let out = execute_tool_with_context(
        &ws,
        "createTask",
        json!({
            "title": "Việc mồ côi",
            "pageId": "khong-ton-tai"
        }),
        &ctx,
    )
    .await
    .result;
    assert!(out["error"].as_str().is_some());
    assert!(ws.list_tasks(TaskFilter::default()).await.unwrap().is_empty());
}

#[tokio::test]
async fn update_task_preserves_omitted_fields_and_clears_explicit_null() {
    let ws = FakeWorkspace::new();
    let page = ws.create_page("Dự án A", "root").await.unwrap();
    let ctx = ResolvedTimeContext::from_parts("2026-12-01", "09:00", 420, None).unwrap();

    let created = ws
        .create_task(CreateTaskInput {
            title: "Tên cũ".to_string(),
            due_date: Some("2026-12-05".to_string()),
            due_time: Some("10:30".to_string()),
            reminder_at: Some("2026-12-05T03:00:00.000Z".to_string()),
            page_id: Some(page.id.clone()),
            notes: Some("Ghi chú".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();

    let renamed = execute_tool_with_context(
        &ws,
        "updateTask",
        json!({ "id": created.id, "title": "Tên mới" }),
        &ctx,
    )
    .await
    .result;
    assert_eq!(renamed["action"], "update");
    assert_eq!(renamed["prevTask"]["title"], "Tên cũ");
    assert_eq!(renamed["task"]["dueDate"], "2026-12-05");
    assert_eq!(renamed["task"]["dueTime"], "10:30");
    assert_eq!(renamed["task"]["reminderAt"], "2026-12-05T03:00:00.000Z");
    assert_eq!(renamed["task"]["pageId"], page.id);

    let cleared = execute_tool_with_context(
        &ws,
        "updateTask",
        json!({ "id": created.id, "dueTime": null, "reminderAt": null }),
        &ctx,
    )
    .await
    .result;
    assert!(cleared["task"]["dueTime"].is_null());
    assert!(cleared["task"]["reminderAt"].is_null());
    assert_eq!(cleared["task"]["dueDate"], "2026-12-05");
    assert_eq!(cleared["task"]["pageId"], page.id);
}

#[tokio::test]
async fn complete_task_toggles_and_returns_prev_task() {
    let ws = FakeWorkspace::new();
    let ctx = ResolvedTimeContext::from_parts("2026-12-01", "09:00", 420, None).unwrap();
    let t = ws
        .create_task(CreateTaskInput {
            title: "Review PR".to_string(),
            due_date: None,
            due_time: None,
            reminder_at: None,
            page_id: None,
            notes: None,
            ..Default::default()
        })
        .await
        .unwrap();

    let done = execute_tool_with_context(&ws, "completeTask", json!({ "id": t.id }), &ctx)
        .await
        .result;
    assert_eq!(done["action"], "complete");
    assert_eq!(done["done"], true);
    assert_eq!(done["task"]["status"], "done");
    assert_eq!(done["prevTask"]["status"], "todo");

    let reopened = execute_tool_with_context(
        &ws,
        "completeTask",
        json!({ "id": t.id, "done": false }),
        &ctx,
    )
    .await
    .result;
    assert_eq!(reopened["done"], false);
    assert_eq!(reopened["task"]["status"], "todo");
    assert_eq!(reopened["prevTask"]["status"], "done");
}

#[tokio::test]
async fn reschedule_tasks_requires_confirm_then_moves_and_clears_past_reminders() {
    let ws = FakeWorkspace::new();
    let ctx = ResolvedTimeContext::from_parts("2026-12-01", "09:00", 420, None).unwrap();

    let t1 = ws
        .create_task(CreateTaskInput {
            title: "Việc trễ 1".to_string(),
            due_date: Some("2026-11-29".to_string()),
            due_time: Some("08:00".to_string()),
            reminder_at: Some("2026-11-29T01:00:00.000Z".to_string()),
            page_id: None,
            notes: None,
            ..Default::default()
        })
        .await
        .unwrap();
    let t2 = ws
        .create_task(CreateTaskInput {
            title: "Việc trễ 2".to_string(),
            due_date: Some("2026-11-30".to_string()),
            due_time: None,
            reminder_at: None,
            page_id: None,
            notes: None,
            ..Default::default()
        })
        .await
        .unwrap();

    let preview = execute_tool_with_context(
        &ws,
        "rescheduleTasks",
        json!({ "mode": "overdue", "targetDate": "2026-12-02", "targetTime": "09:00" }),
        &ctx,
    )
    .await
    .result;
    assert_eq!(preview["needsConfirm"], true);
    assert_eq!(preview["preview"]["count"], 2);
    assert_eq!(
        ws.get_task(&t1.id).await.unwrap().unwrap().due_date.as_deref(),
        Some("2026-11-29")
    );

    let confirmed = execute_tool_with_context(
        &ws,
        "rescheduleTasks",
        json!({ "mode": "overdue", "targetDate": "2026-12-02", "targetTime": "09:00", "confirm": true }),
        &ctx,
    )
    .await
    .result;
    assert_eq!(confirmed["action"], "reschedule");
    assert_eq!(confirmed["count"], 2);
    assert_eq!(confirmed["prevTasks"].as_array().unwrap().len(), 2);
    let after1 = ws.get_task(&t1.id).await.unwrap().unwrap();
    let after2 = ws.get_task(&t2.id).await.unwrap().unwrap();
    assert_eq!(after1.due_date.as_deref(), Some("2026-12-02"));
    assert_eq!(after1.due_time.as_deref(), Some("09:00"));
    assert!(after1.reminder_at.is_none());
    assert_eq!(after2.due_date.as_deref(), Some("2026-12-02"));
}

#[tokio::test]
async fn delete_task_requires_confirm_and_returns_prev_task_snapshot() {
    let ws = FakeWorkspace::new();
    let ctx = ResolvedTimeContext::from_parts("2026-12-01", "09:00", 420, None).unwrap();
    let t = ws
        .create_task(CreateTaskInput {
            title: "Mua cáp USB-C".to_string(),
            due_date: Some("2026-12-01".to_string()),
            due_time: None,
            reminder_at: None,
            page_id: None,
            notes: None,
            ..Default::default()
        })
        .await
        .unwrap();

    let preview = execute_tool_with_context(&ws, "deleteTask", json!({ "id": t.id }), &ctx)
        .await
        .result;
    assert_eq!(preview["needsConfirm"], true);
    assert_eq!(preview["preview"]["title"], "Mua cáp USB-C");
    assert!(ws.get_task(&t.id).await.unwrap().is_some());

    let deleted = execute_tool_with_context(
        &ws,
        "deleteTask",
        json!({ "id": t.id, "confirm": true }),
        &ctx,
    )
    .await
    .result;
    assert_eq!(deleted["action"], "delete");
    assert_eq!(deleted["deleted"], true);
    assert_eq!(deleted["prevTask"]["title"], "Mua cáp USB-C");
    assert!(ws.get_task(&t.id).await.unwrap().is_none());
}

#[tokio::test]
async fn reminder_input_null_does_not_suppress_minutes_before_and_validates_types() {
    let ws = FakeWorkspace::new();
    let ctx = ResolvedTimeContext::from_parts("2026-12-01", "09:00", 420, None).unwrap();

    // Rejects out-of-range utcOffsetMinutes directly in resolve_reminder_input
    assert!(mize_ai::resolve_reminder_input(
        Some(&json!("2026-12-03T08:45")),
        None,
        Some("2026-12-03"),
        Some("09:00"),
        1200,
    )
    .is_err());

    // Rejects non-integer reminderMinutesBefore in createTask
    let bad_create = execute_tool_with_context(
        &ws,
        "createTask",
        json!({
            "title": "Việc lỗi minutes",
            "dueDate": "2026-12-03",
            "dueTime": "09:00",
            "reminderMinutesBefore": "15"
        }),
        &ctx,
    )
    .await
    .result;
    assert!(bad_create["error"].as_str().is_some());

    // createTask with explicit reminderAt: null + reminderMinutesBefore: 15 computes 08:45 local -> 01:45Z
    let created = execute_tool_with_context(
        &ws,
        "createTask",
        json!({
            "title": "Họp với schema nullable",
            "dueDate": "2026-12-03",
            "dueTime": "09:00",
            "reminderAt": null,
            "reminderMinutesBefore": 15
        }),
        &ctx,
    )
    .await
    .result;
    let task_id = created["task"]["id"].as_str().unwrap().to_string();
    assert_eq!(
        created["task"]["reminderAt"].as_str(),
        Some("2026-12-03T01:45:00.000Z")
    );

    // updateTask with reminderAt: null + reminderMinutesBefore: 30 + dueTime: "10:00" computes 02:30Z
    let updated_null = execute_tool_with_context(
        &ws,
        "updateTask",
        json!({
            "id": task_id,
            "dueTime": "10:00",
            "reminderAt": null,
            "reminderMinutesBefore": 30
        }),
        &ctx,
    )
    .await
    .result;
    assert_eq!(
        updated_null["task"]["reminderAt"].as_str(),
        Some("2026-12-03T02:30:00.000Z")
    );

    // updateTask with reminderAt: "" + reminderMinutesBefore: 10 computes 02:50Z
    let updated_empty = execute_tool_with_context(
        &ws,
        "updateTask",
        json!({
            "id": task_id,
            "dueTime": "10:00",
            "reminderAt": "",
            "reminderMinutesBefore": 10
        }),
        &ctx,
    )
    .await
    .result;
    assert_eq!(
        updated_empty["task"]["reminderAt"].as_str(),
        Some("2026-12-03T02:50:00.000Z")
    );

    // updateTask with reminderAt: null and NO reminderMinutesBefore clears reminderAt
    let cleared = execute_tool_with_context(
        &ws,
        "updateTask",
        json!({
            "id": task_id,
            "reminderAt": null
        }),
        &ctx,
    )
    .await
    .result;
    assert!(cleared["task"]["reminderAt"].is_null());
}

#[test]
fn static_system_prompt_enforces_concise_no_filler_style_and_reference_only_context() {
    let sys = build_static_system_prompt();
    assert!(sys.contains("PHONG CÁCH TRẢ LỜI"));
    assert!(sys.contains("KHÔNG chào hỏi"));
    assert!(sys.contains("KHÔNG tự giới thiệu"));
    assert!(sys.contains("KHÔNG thêm câu kết gợi mở"));
    assert!(sys.contains("TUYỆT ĐỐI không tự ý nhắc"));

    let tasks = vec![make_sample_task(
        "t_over",
        "Nộp thuế",
        TaskStatus::Todo,
        Some("2026-11-28"),
        None,
        None,
    )];
    let summary = build_task_summary_block(&tasks, "2026-12-01", None);
    assert!(summary.contains("KHÔNG tự nhắc nếu user không hỏi"));
    assert!(summary.contains("Quá hạn & hôm nay"));
    assert!(!summary.contains("Cần chú ý"));

    let snap = build_tree_snapshot(&[], TREE_SNAPSHOT_LIMIT);
    let ctx = build_context_block_full(&snap, None, &[], &[], 0, None, &[], &[]);
    assert!(ctx.contains("NGỮ CẢNH (dữ liệu tham khảo nền"));
}

#[tokio::test]
async fn list_tasks_single_day_attaches_busy_times_and_free_slots() {
    let ws = FakeWorkspace::new();
    let ctx = ResolvedTimeContext::from_parts("2026-12-01", "10:00", 420, None).unwrap();

    ws.create_task(CreateTaskInput {
        title: "Họp chiều".to_string(),
        due_date: Some("2026-12-01".to_string()),
        due_time: Some("14:00".to_string()),
        reminder_at: None,
        page_id: None,
        notes: None,
        ..Default::default()
    })
    .await
    .unwrap();
    ws.create_task(CreateTaskInput {
        title: "Họp sáng".to_string(),
        due_date: Some("2026-12-01".to_string()),
        due_time: Some("09:00".to_string()),
        reminder_at: None,
        page_id: None,
        notes: None,
        ..Default::default()
    })
    .await
    .unwrap();

    let res = execute_tool_with_context(
        &ws,
        "listTasks",
        json!({ "fromDate": "2026-12-01", "toDate": "2026-12-01" }),
        &ctx,
    )
    .await
    .result;

    let busy = res["busyTimes"].as_array().expect("busyTimes array");
    assert_eq!(busy.len(), 2);
    assert_eq!(busy[0]["dueTime"], "09:00");
    assert_eq!(busy[1]["dueTime"], "14:00");

    let free = res["suggestedFreeSlots"]
        .as_array()
        .expect("suggestedFreeSlots array");
    assert!(!free.is_empty());
    assert!(free.len() <= 4);
    for slot_val in free {
        let slot = slot_val.as_str().unwrap();
        assert!(slot > "10:00");
        assert!(slot != "13:30" && slot != "14:00" && slot != "14:30");
    }
}

#[tokio::test]
async fn propose_task_plan_validates_detects_conflicts_and_stays_read_only() {
    let ws = FakeWorkspace::new();
    let page = ws.create_page("Sprint 12", "root").await.unwrap();
    let ctx = ResolvedTimeContext::from_parts("2026-12-01", "09:00", 420, None).unwrap();

    let existing_14 = ws
        .create_task(CreateTaskInput {
            title: "Chốt thiết kế".to_string(),
            due_date: Some("2026-12-01".to_string()),
            due_time: Some("14:00".to_string()),
            reminder_at: None,
            page_id: Some(page.id.clone()),
            notes: None,
            ..Default::default()
        })
        .await
        .unwrap();
    let existing_move = ws
        .create_task(CreateTaskInput {
            title: "Dọn backlog".to_string(),
            due_date: Some("2026-11-30".to_string()),
            due_time: None,
            reminder_at: None,
            page_id: None,
            notes: None,
            ..Default::default()
        })
        .await
        .unwrap();
    let existing_done = ws
        .create_task(CreateTaskInput {
            title: "Gửi email xác nhận".to_string(),
            due_date: Some("2026-12-01".to_string()),
            due_time: None,
            reminder_at: None,
            page_id: None,
            notes: None,
            ..Default::default()
        })
        .await
        .unwrap();

    // Unknown taskId fails cleanly
    let bad_task = execute_tool_with_context(
        &ws,
        "proposeTaskPlan",
        json!({
            "summary": "Lỗi id",
            "items": [{ "op": "update", "taskId": "missing_task", "dueDate": "2026-12-01" }]
        }),
        &ctx,
    )
    .await
    .result;
    assert!(bad_task["error"].as_str().is_some());

    // Unknown pageId fails cleanly
    let bad_page = execute_tool_with_context(
        &ws,
        "proposeTaskPlan",
        json!({
            "summary": "Lỗi page",
            "items": [{ "op": "create", "title": "Việc mới", "pageId": "missing_page" }]
        }),
        &ctx,
    )
    .await
    .result;
    assert!(bad_page["error"].as_str().is_some());

    assert_eq!(tool_action_group("proposeTaskPlan"), "edit_tasks");

    // Valid mixed plan detects time conflict near 14:00, resolves reminderAt & pageTitle, and does NOT write
    let plan = execute_tool_with_context(
        &ws,
        "proposeTaskPlan",
        json!({
            "summary": "Sắp xếp việc hôm nay",
            "items": [
                {
                    "op": "create",
                    "title": "Họp khách hàng",
                    "dueDate": "2026-12-01",
                    "dueTime": "14:15",
                    "reminderMinutesBefore": 15,
                    "pageId": page.id,
                    "reason": "Khách hẹn đầu giờ chiều"
                },
                {
                    "op": "update",
                    "taskId": existing_move.id,
                    "dueDate": "2026-12-01",
                    "dueTime": "16:30",
                    "reminderAt": null,
                    "reason": "Chuyển việc quá hạn sang chiều nay"
                },
                {
                    "op": "complete",
                    "taskId": existing_done.id,
                    "done": true,
                    "reason": "Đã xong"
                }
            ]
        }),
        &ctx,
    )
    .await
    .result;

    assert_eq!(plan["proposal"], true);
    assert_eq!(plan["kind"], "taskPlan");
    assert_eq!(plan["summary"], "Sắp xếp việc hôm nay");

    let conflicts = plan["conflicts"].as_array().expect("conflicts array");
    assert!(!conflicts.is_empty());
    assert!(conflicts
        .iter()
        .any(|c| c.as_str().unwrap_or("").contains("14:15")));
    assert!(!plan["suggestedFreeSlots"].as_array().unwrap().is_empty());

    // Multi-day plan reports per-day free slots under suggestedFreeSlotsByDate
    let multi_day = execute_tool_with_context(
        &ws,
        "proposeTaskPlan",
        json!({
            "summary": "Lịch 2 ngày",
            "items": [
                {
                    "op": "create",
                    "title": "Việc ngày mai",
                    "dueDate": "2026-12-02",
                    "dueTime": "10:00"
                },
                {
                    "op": "create",
                    "title": "Việc ngày kia",
                    "dueDate": "2026-12-03",
                    "dueTime": "11:00"
                }
            ]
        }),
        &ctx,
    )
    .await
    .result;
    let by_date = multi_day["suggestedFreeSlotsByDate"]
        .as_array()
        .expect("suggestedFreeSlotsByDate array");
    assert_eq!(by_date.len(), 2);
    assert_eq!(by_date[0]["date"], "2026-12-02");
    assert_eq!(by_date[1]["date"], "2026-12-03");
    assert!(!by_date[0]["slots"].as_array().unwrap().is_empty());
    assert!(!by_date[1]["slots"].as_array().unwrap().is_empty());

    let items = plan["items"].as_array().expect("items array");
    assert_eq!(items.len(), 3);
    assert_eq!(items[0]["itemId"], "p_0");
    assert_eq!(items[0]["op"], "create");
    assert_eq!(items[0]["pageTitle"], "Sprint 12");
    assert_eq!(items[0]["reminderAt"], "2026-12-01T07:00:00.000Z");

    assert_eq!(items[1]["op"], "update");
    assert_eq!(items[1]["prevTask"]["dueDate"], "2026-11-30");
    assert_eq!(items[1]["patch"]["dueDate"], "2026-12-01");
    assert_eq!(items[1]["patch"]["dueTime"], "16:30");
    assert!(items[1]["patch"]["reminderAt"].is_null());

    assert_eq!(items[2]["op"], "complete");
    assert_eq!(items[2]["done"], true);

    // Must remain strictly read-only until accepted in UI
    let all_after = ws.list_tasks(TaskFilter::default()).await.unwrap();
    assert_eq!(all_after.len(), 3);
    assert_eq!(
        ws.get_task(&existing_14.id).await.unwrap().unwrap().due_time.as_deref(),
        Some("14:00")
    );
    assert_eq!(
        ws.get_task(&existing_move.id).await.unwrap().unwrap().due_date.as_deref(),
        Some("2026-11-30")
    );
    assert_eq!(
        ws.get_task(&existing_done.id).await.unwrap().unwrap().status,
        TaskStatus::Todo
    );
}

#[tokio::test]
async fn update_content_review_mode_returns_content_diff_proposal_without_writing() {
    let ws = FakeWorkspace::new();
    let child = ws.create_page("Trang con", "root").await.unwrap();
    let page = ws.create_page("Ghi chú họp", "root").await.unwrap();
    let initial_body = format!("Nội dung gốc\n[[page:{}|{}]]", child.id, child.title);
    let updated_meta = ws.update_body(&page.id, &initial_body).await.unwrap();
    let ctx = ResolvedTimeContext::from_parts("2026-12-01", "10:00", 420, None).unwrap();

    // Guards (stale baseUpdated & would drop page cards) still trigger before proposing
    let stale_res = execute_tool_with_options(
        &ws,
        "updateContent",
        json!({
            "pageId": page.id,
            "newBody": initial_body,
            "baseUpdated": "stale-ts"
        }),
        &ctx,
        true,
    )
    .await
    .result;
    assert_eq!(stale_res["error"], "stale");

    let drop_res = execute_tool_with_options(
        &ws,
        "updateContent",
        json!({
            "pageId": page.id,
            "newBody": "Mất thẻ trang con",
            "baseUpdated": updated_meta.updated
        }),
        &ctx,
        true,
    )
    .await
    .result;
    assert_eq!(drop_res["error"], "would drop page cards");

    // Review mode ON returns contentDiff proposal and leaves body untouched on disk
    let next_body = format!("Nội dung mới\n[[page:{}|{}]]", child.id, child.title);
    let proposal = execute_tool_with_options(
        &ws,
        "updateContent",
        json!({
            "pageId": page.id,
            "newBody": next_body,
            "baseUpdated": updated_meta.updated
        }),
        &ctx,
        true,
    )
    .await
    .result;
    assert_eq!(proposal["proposal"], true);
    assert_eq!(proposal["kind"], "contentDiff");
    assert_eq!(proposal["pageId"], page.id);
    assert_eq!(proposal["title"], "Ghi chú họp");
    assert_eq!(proposal["baseUpdated"], updated_meta.updated);
    assert_eq!(proposal["prevBody"], initial_body);
    assert_eq!(proposal["newBody"], next_body);

    let after_proposal = ws.get_page(&page.id).await.unwrap().unwrap();
    assert_eq!(after_proposal.body, initial_body);

    // Review mode OFF writes immediately as before
    let immediate = execute_tool_with_options(
        &ws,
        "updateContent",
        json!({
            "pageId": page.id,
            "newBody": next_body,
            "baseUpdated": updated_meta.updated
        }),
        &ctx,
        false,
    )
    .await
    .result;
    assert!(immediate["proposal"].is_null());
    assert_eq!(immediate["body"], next_body);
    assert_eq!(ws.get_page(&page.id).await.unwrap().unwrap().body, next_body);
}

#[tokio::test]
async fn save_document_image_review_mode_returns_content_diff_without_writing() {
    let ws = FakeWorkspace::new();
    let page = ws.create_page("Ghi chú chèn ảnh", "root").await.unwrap();
    let base_meta = ws.update_body(&page.id, "Đoạn mở đầu").await.unwrap();
    ws.add_cached_doc(
        CachedChatFileMeta {
            file_id: "cf_review_img01".to_string(),
            file_name: "slides.pdf".to_string(),
            kind: "pdf".to_string(),
            mime: "application/pdf".to_string(),
            size_bytes: 1024,
            total_pages: 5,
            is_scanned: false,
            created_at: "2026-12-01T09:00:00Z".to_string(),
            last_accessed_at: "2026-12-01T09:00:00Z".to_string(),
        },
        vec![CachedDocumentPage {
            page: 2,
            label: "Trang 2".to_string(),
            text: "Biểu đồ".to_string(),
        }],
        b"%PDF-1.4".to_vec(),
    );

    let ctx = ResolvedTimeContext::from_parts("2026-12-01", "10:00", 420, None).unwrap();
    let proposal = execute_tool_with_options(
        &ws,
        "saveDocumentImageToPage",
        json!({
            "fileId": "cf_review_img01",
            "page": 2,
            "targetPageId": page.id,
            "alt": "Biểu đồ kiến trúc",
            "appendToPage": true
        }),
        &ctx,
        true,
    )
    .await
    .result;

    assert_eq!(proposal["proposal"], true);
    assert_eq!(proposal["kind"], "contentDiff");
    assert_eq!(proposal["pageId"], page.id);
    assert_eq!(proposal["baseUpdated"], base_meta.updated);
    assert_eq!(proposal["prevBody"], "Đoạn mở đầu");
    assert_eq!(proposal["appended"], false);
    assert!(proposal["newBody"]
        .as_str()
        .unwrap()
        .contains("![Biểu đồ kiến trúc](./assets/"));

    // Asset is saved on disk, while main.md stays untouched awaiting user accept
    let imgs = ws.list_page_assets(&page.id).await.unwrap();
    assert_eq!(imgs.len(), 1);
    assert_eq!(ws.get_page(&page.id).await.unwrap().unwrap().body, "Đoạn mở đầu");
}

#[tokio::test]
async fn create_task_and_update_task_support_repeat_with_explicit_null_clear() {
    let ws = FakeWorkspace::new();
    let ctx = ResolvedTimeContext::from_parts("2026-12-01", "09:00", 420, None).unwrap();

    let created = execute_tool_with_context(
        &ws,
        "createTask",
        json!({
            "title": "Standup sáng",
            "dueDate": "2026-12-01",
            "dueTime": "09:00",
            "repeat": "weekdays"
        }),
        &ctx,
    )
    .await
    .result;
    let task_id = created["task"]["id"].as_str().unwrap().to_string();
    assert_eq!(created["task"]["repeat"], "weekdays");

    let renamed_only = execute_tool_with_context(
        &ws,
        "updateTask",
        json!({
            "id": task_id,
            "title": "Standup nhóm"
        }),
        &ctx,
    )
    .await
    .result;
    assert_eq!(renamed_only["task"]["repeat"], "weekdays");

    let cleared = execute_tool_with_context(
        &ws,
        "updateTask",
        json!({
            "id": task_id,
            "repeat": null
        }),
        &ctx,
    )
    .await
    .result;
    assert!(cleared["task"]["repeat"].is_null());

    // Completing recurring tasks via updateTask(status: "done") or completeTask spawns next occurrence & returns spawnedTask
    let rec_a = execute_tool_with_context(
        &ws,
        "createTask",
        json!({
            "title": "Báo cáo ngày",
            "dueDate": "2026-12-01",
            "repeat": "daily"
        }),
        &ctx,
    )
    .await
    .result;
    let rec_a_id = rec_a["task"]["id"].as_str().unwrap().to_string();
    let upd_done = execute_tool_with_context(
        &ws,
        "updateTask",
        json!({
            "id": rec_a_id,
            "title": "Báo cáo hằng ngày",
            "status": "done"
        }),
        &ctx,
    )
    .await
    .result;
    assert_eq!(upd_done["task"]["status"], "done");
    assert_eq!(upd_done["task"]["title"], "Báo cáo hằng ngày");
    assert_eq!(upd_done["spawnedTask"]["title"], "Báo cáo hằng ngày");
    assert_eq!(upd_done["spawnedTask"]["status"], "todo");
    assert_eq!(upd_done["spawnedTask"]["repeat"], "daily");

    let cmp_next = execute_tool_with_context(
        &ws,
        "completeTask",
        json!({
            "id": upd_done["spawnedTask"]["id"],
            "done": true
        }),
        &ctx,
    )
    .await
    .result;
    assert_eq!(cmp_next["task"]["status"], "done");
    assert_eq!(cmp_next["spawnedTask"]["status"], "todo");
}

#[tokio::test]
async fn move_page_and_tree_snapshot_respect_is_template() {
    let ws = FakeWorkspace::new();
    let regular = ws.create_page("Dự án", "root").await.unwrap();
    let tpl = ws
        .pages
        .save_page_as_template(&regular.id)
        .await
        .unwrap();
    assert!(tpl.is_template);

    let view = ws.mem.get_view().await.unwrap();
    let snap = build_tree_snapshot(&view.pages, TREE_SNAPSHOT_LIMIT);
    let reg_entry = snap.entries.iter().find(|e| e.id == regular.id).unwrap();
    assert!(!reg_entry.is_template);
    let tpl_entry = snap.entries.iter().find(|e| e.id == tpl.id).unwrap();
    assert!(tpl_entry.is_template);
    let reg_line = snap
        .text
        .lines()
        .find(|l| l.contains(&format!("[{}]", regular.id)))
        .unwrap();
    assert!(!reg_line.contains("[template]"));
    let tpl_line = snap
        .text
        .lines()
        .find(|l| l.contains(&format!("[{}]", tpl.id)))
        .unwrap();
    assert!(tpl_line.contains("[template]"));

    let err_move_tpl = execute_tool(
        &ws,
        "movePage",
        json!({ "id": tpl.id, "newParentId": regular.id }),
    )
    .await;
    assert!(err_move_tpl.get("needsConfirm").is_none());
    assert!(err_move_tpl["error"]
        .as_str()
        .unwrap()
        .contains("invalid parent"));

    let err_under_tpl = execute_tool(
        &ws,
        "movePage",
        json!({ "id": regular.id, "newParentId": tpl.id }),
    )
    .await;
    assert!(err_under_tpl.get("needsConfirm").is_none());
    assert!(err_under_tpl["error"]
        .as_str()
        .unwrap()
        .contains("invalid parent"));
}

#[tokio::test]
async fn ai_template_tools_list_create_and_save_as_template() {
    let ws = FakeWorkspace::new();
    let ctx = ResolvedTimeContext::from_parts("2026-12-01", "10:00", 420, None).unwrap();

    // 1. listTemplates (default includeBody=false) sees all 6 built-in templates and 0 custom.
    let initial = execute_tool(&ws, "listTemplates", json!({})).await;
    assert_eq!(initial["total"], 6);
    assert_eq!(initial["builtinCount"], 6);
    assert_eq!(initial["customCount"], 0);
    let builtins = initial["builtin"].as_array().unwrap();
    assert_eq!(builtins.len(), 6);
    assert!(builtins[0].get("body").is_none());

    // 2. savePageAsTemplate clones a regular page without altering source page.
    let hub = ws.create_page("Nghiên cứu NLP", "root").await.unwrap();
    ws.update_body(&hub.id, "## {{title}}\nNgày {{date}}")
        .await
        .unwrap();
    let saved_tpl = execute_tool(
        &ws,
        "savePageAsTemplate",
        json!({ "pageId": hub.id }),
    )
    .await;
    assert_eq!(saved_tpl["isTemplate"], true);
    let tpl_id = saved_tpl["id"].as_str().unwrap().to_string();
    let hub_after = ws.pages.get_page(&hub.id).await.unwrap().unwrap();
    assert!(!hub_after.meta.is_template);

    // 3. listTemplates(includeBody=true) returns 7 total with custom template body included.
    let full = execute_tool(&ws, "listTemplates", json!({ "includeBody": true })).await;
    assert_eq!(full["total"], 7);
    assert_eq!(full["builtinCount"], 6);
    assert_eq!(full["customCount"], 1);
    let custom_items = full["custom"].as_array().unwrap();
    assert_eq!(custom_items[0]["id"], tpl_id);
    assert!(custom_items[0]["body"]
        .as_str()
        .unwrap()
        .contains("## {{title}}"));

    // 4. createPageFromTemplate from built-in resolves week & date variables.
    let created_builtin = execute_tool_with_context(
        &ws,
        "createPageFromTemplate",
        json!({ "templateId": "weekly-plan" }),
        &ctx,
    )
    .await
    .result;
    assert_eq!(
        created_builtin["title"],
        "Kế hoạch tuần W49 · 30/11–06/12"
    );
    assert!(created_builtin.get("isTemplate").is_none());

    // 5. createPageFromTemplate from custom template under regular parent works & rejects template parent.
    let created_sub = execute_tool_with_context(
        &ws,
        "createPageFromTemplate",
        json!({
            "kind": "custom",
            "templateId": tpl_id,
            "parentId": hub.id,
            "title": "Bài tuần này"
        }),
        &ctx,
    )
    .await
    .result;
    assert_eq!(created_sub["parentId"], hub.id);
    assert_eq!(created_sub["title"], "Bài tuần này");
    let sub_detail = ws
        .pages
        .get_page(created_sub["id"].as_str().unwrap())
        .await
        .unwrap()
        .unwrap();
    assert!(sub_detail.body.contains("## Bài tuần này"));
    assert!(sub_detail.body.contains("Ngày 2026-12-01"));

    let err_under_tpl = execute_tool_with_context(
        &ws,
        "createPageFromTemplate",
        json!({
            "templateId": "paper-reading",
            "parentId": tpl_id
        }),
        &ctx,
    )
    .await
    .result;
    assert!(err_under_tpl["error"]
        .as_str()
        .unwrap()
        .contains("cannot nest page under template"));

    // 6. tool_action_group & system prompt awareness.
    assert_eq!(tool_action_group("listTemplates"), "read_notes");
    assert_eq!(tool_action_group("createPageFromTemplate"), "edit_notes");
    assert_eq!(tool_action_group("savePageAsTemplate"), "edit_notes");
    let sys_prompt = build_static_system_prompt();
    assert!(sys_prompt.contains("listTemplates"));
    assert!(sys_prompt.contains("createPageFromTemplate"));
}

#[test]
fn bl38_static_prompt_and_tool_schemas_cover_note_writing_blocknote_and_templates() {
    let sys = build_static_system_prompt();
    // Preserved concise no-filler style & language preservation
    assert!(sys.contains("PHONG CÁCH TRẢ LỜI"));
    assert!(sys.contains("KHÔNG chào hỏi"));
    assert!(sys.contains("KHÔNG tự giới thiệu"));
    assert!(sys.contains("KHÔNG thêm câu kết gợi mở"));
    assert!(sys.contains("TUYỆT ĐỐI không tự ý nhắc"));
    assert!(sys.contains("giữ nguyên ngôn ngữ gốc của trang"));

    // Ask/Suggest vs Edit/Write + Surgical edit + truncation protection
    assert!(sys.contains("Phân định Hỏi/Đề xuất vs Ghi/Sửa trang"));
    assert!(sys.contains("Surgical edit"));
    assert!(sys.contains("- [x]"));
    assert!(sys.contains("./assets/..."));
    assert!(sys.contains("không chèn lời mở đầu, giải thích hay kết luận kiểu hội thoại vào `main.md`"));
    assert!(sys.contains("8.000 ký tự"));
    assert!(sys.contains("getPage(id)"));
    assert!(sys.contains("allowDropAssets:true"));

    // BlockNote / TOC / Chat Markdown compatibility
    assert!(sys.contains("KHÔNG lặp tiêu đề trang bằng `#`"));
    assert!(sys.contains("`##`"));
    assert!(sys.contains("`###`"));
    assert!(sys.contains("PageCardBlock"));
    assert!(sys.contains("1 dòng độc lập"));

    // Checklist vs Tasks, Rule 5 createPageFromTemplate, 3-step split, searchContent, 6 templates
    assert!(sys.contains("Checklist Markdown `- [ ]`"));
    assert!(sys.contains("`createSubPage` hoặc `createPageFromTemplate`"));
    assert!(sys.contains("Quy trình 3 bước"));
    assert!(sys.contains("`searchContent`"));
    for tpl_id in [
        "paper-reading",
        "experiment-log",
        "meeting-notes",
        "weekly-plan",
        "tech-spec",
        "project-hub",
    ] {
        assert!(sys.contains(tpl_id), "missing template id in system prompt: {tpl_id}");
    }

    // Tool definitions reflect truncation & asset guard
    let defs = mize_ai::tool_definitions();
    let get_page_def = defs
        .iter()
        .find(|d| d["function"]["name"] == "getPage")
        .unwrap();
    assert!(get_page_def["function"]["description"]
        .as_str()
        .unwrap()
        .contains("8.000 ký tự"));

    let upd_def = defs
        .iter()
        .find(|d| d["function"]["name"] == "updateContent")
        .unwrap();
    assert!(upd_def["function"]["description"]
        .as_str()
        .unwrap()
        .contains("allowDropAssets:true"));
    assert_eq!(
        upd_def["function"]["parameters"]["properties"]["allowDropAssets"]["type"],
        "boolean"
    );
}

#[tokio::test]
async fn bl38_update_content_protects_embedded_assets_and_allows_explicit_drop() {
    let ws = FakeWorkspace::new();
    let page = ws.create_page("Ghi chú có ảnh", "root").await.unwrap();
    let initial_body = "## Kiến trúc\n\n![Sơ đồ cũ](./assets/arch-v1.png)\n\nGhi chú thêm.";
    let meta = ws.update_body(&page.id, initial_body).await.unwrap();
    let ctx = ResolvedTimeContext::from_parts("2026-12-07", "10:00", 420, None).unwrap();

    // Dropping ./assets/... without allowDropAssets is rejected (direct mode)
    let dropped = execute_tool_with_options(
        &ws,
        "updateContent",
        json!({
            "pageId": page.id,
            "newBody": "## Kiến trúc\n\nĐã viết lại không còn ảnh.",
            "baseUpdated": meta.updated
        }),
        &ctx,
        false,
    )
    .await
    .result;
    assert_eq!(dropped["error"], "would drop page assets");
    assert_eq!(dropped["droppedAssets"], json!(["./assets/arch-v1.png"]));

    // Asset guard also blocks before returning a contentDiff proposal in review mode
    let review_dropped = execute_tool_with_options(
        &ws,
        "updateContent",
        json!({
            "pageId": page.id,
            "newBody": "## Kiến trúc\n\nMất ảnh ở review mode.",
            "baseUpdated": meta.updated
        }),
        &ctx,
        true,
    )
    .await
    .result;
    assert_eq!(review_dropped["error"], "would drop page assets");
    assert!(review_dropped["proposal"].is_null());

    // Editing alt text while preserving ./assets/arch-v1.png succeeds
    let alt_updated = execute_tool_with_options(
        &ws,
        "updateContent",
        json!({
            "pageId": page.id,
            "newBody": "## Kiến trúc\n\n![Sơ đồ hệ thống mới](./assets/arch-v1.png)\n\nGhi chú cập nhật.",
            "baseUpdated": meta.updated
        }),
        &ctx,
        false,
    )
    .await
    .result;
    assert!(alt_updated.get("error").is_none());
    let next_updated = alt_updated["meta"]["updated"].as_str().unwrap().to_string();

    // Explicit allowDropAssets: true permits removing the image
    let allowed = execute_tool_with_options(
        &ws,
        "updateContent",
        json!({
            "pageId": page.id,
            "newBody": "## Kiến trúc\n\nĐã gỡ ảnh theo yêu cầu.",
            "baseUpdated": next_updated,
            "allowDropAssets": true
        }),
        &ctx,
        false,
    )
    .await
    .result;
    assert!(allowed.get("error").is_none());
    assert_eq!(
        ws.get_page(&page.id).await.unwrap().unwrap().body,
        "## Kiến trúc\n\nĐã gỡ ảnh theo yêu cầu."
    );
}

#[test]
fn bl38_indented_tree_prioritizes_active_branch_handles_cycles_and_renders_breadcrumb_and_template_flag() {
    let make_meta = |id: &str, title: &str, parent_id: &str, is_template: bool| PageMeta {
        id: id.to_string(),
        title: title.to_string(),
        folder: format!("f_{id}"),
        parent_id: parent_id.to_string(),
        updated: "2026-12-07T00:00:00Z".to_string(),
        links_out: Vec::new(),
        icon: None,
        no_sync: false,
        is_template,
    };

    // 125 pages where active branch starts with "Zebra" (alphabetically past limit 100)
    let mut pages: Vec<PageMeta> = (0..120)
        .map(|i| make_meta(&format!("a{i:03}"), &format!("Alpha Note {i:03}"), "root", false))
        .collect();
    pages.push(make_meta("z_root", "Zebra Hub", "root", false));
    pages.push(make_meta("z_sub", "Zebra Sub", "z_root", false));
    pages.push(make_meta("z_cur", "Zebra Active", "z_sub", false));
    pages.push(make_meta("z_sib", "Zebra Sibling", "z_sub", false));
    pages.push(make_meta("z_child", "Zebra Child", "z_cur", false));

    // Standard snapshot stored in TreeSnapshot (as called by chat/mod.rs), then focused in build_context_block_full
    let raw_tree = build_tree_snapshot(&pages, TREE_SNAPSHOT_LIMIT);
    let fm = MainFrontmatter {
        id: "z_cur".to_string(),
        title: "Zebra Active".to_string(),
        parent_id: "z_sub".to_string(),
        created: "2026-12-07T00:00:00Z".to_string(),
        updated: "2026-12-07T01:00:00Z".to_string(),
        icon: None,
        no_sync: false,
        is_template: false,
    };
    let long_body = "x".repeat(BODY_CONTEXT_LIMIT + 123);
    let body_snap = truncate_body(&long_body, BODY_CONTEXT_LIMIT);
    let ctx = build_context_block_full(&raw_tree, Some((&fm, &body_snap)), &[], &[], 0, None, &[], &[]);

    // Active branch prioritized and properly indented
    assert!(ctx.contains("- [z_root] Zebra Hub"));
    assert!(ctx.contains("  - [z_sub] Zebra Sub"));
    assert!(ctx.contains("    - [z_cur] Zebra Active [đang mở]"));
    assert!(ctx.contains("      - [z_child] Zebra Child"));
    assert!(ctx.contains("    - [z_sib] Zebra Sibling"));
    assert!(ctx.contains("còn 25 trang khác"));
    // Breadcrumb, isTemplate: false, and truncation warning
    assert!(ctx.contains("vị trí (breadcrumb): Zebra Hub [z_root] > Zebra Sub [z_sub] > Zebra Active"));
    assert!(ctx.contains("isTemplate: false"));
    assert!(ctx.contains("CẢNH BÁO CẮT NỘI DUNG"));
    assert!(ctx.contains("getPage(\"z_cur\")"));

    // Template page shows explicit isTemplate: true warning and Mẫu của tôi breadcrumb
    let tpl_fm = MainFrontmatter {
        id: "tpl_1".to_string(),
        title: "Khuôn Paper".to_string(),
        parent_id: "root".to_string(),
        created: "2026-12-07T00:00:00Z".to_string(),
        updated: "2026-12-07T01:00:00Z".to_string(),
        icon: None,
        no_sync: false,
        is_template: true,
    };
    let short_body = truncate_body("Body", BODY_CONTEXT_LIMIT);
    let tpl_ctx =
        build_context_block_full(&raw_tree, Some((&tpl_fm, &short_body)), &[], &[], 0, None, &[], &[]);
    assert!(tpl_ctx.contains("isTemplate: true (TRANG MẪU"));
    assert!(tpl_ctx.contains("vị trí (breadcrumb): Mẫu của tôi > Khuôn Paper"));

    // Intentional limit == 0 is preserved inside build_context_block_full (no silent override to 100)
    let zero_tree = build_tree_snapshot(&pages, 0);
    assert!(zero_tree.entries.is_empty());
    assert!(zero_tree.truncated);
    let zero_ctx =
        build_context_block_full(&zero_tree, Some((&fm, &short_body)), &[], &[], 0, None, &[], &[]);
    assert!(zero_ctx.contains("tối đa 0, đã cắt bớt, tổng 125 trang"));
    assert!(zero_ctx.contains("còn 125 trang khác"));

    // Cycle + orphan + self-parent safety
    let cyclic_pages = vec![
        make_meta("cyc_a", "Cycle A", "cyc_b", false),
        make_meta("cyc_b", "Cycle B", "cyc_a", false),
        make_meta("orphan_1", "Orphan", "missing_parent", false),
        make_meta("self_1", "Self Loop", "self_1", false),
    ];
    let cyc_snap = mize_ai::prompt::build_tree_snapshot_for_page(&cyclic_pages, 10, Some("cyc_a"));
    assert_eq!(cyc_snap.entries.len(), 4);
    assert!(cyc_snap.text.contains("[cyc_a] Cycle A [đang mở]"));
    assert!(cyc_snap.text.contains("[orphan_1] Orphan"));
    assert!(cyc_snap.text.contains("[self_1] Self Loop"));

    let self_fm = MainFrontmatter {
        id: "self_1".to_string(),
        title: "Self Loop".to_string(),
        parent_id: "self_1".to_string(),
        created: "2026-12-07T00:00:00Z".to_string(),
        updated: "2026-12-07T01:00:00Z".to_string(),
        icon: None,
        no_sync: false,
        is_template: false,
    };
    let self_ctx =
        build_context_block_full(&cyc_snap, Some((&self_fm, &short_body)), &[], &[], 0, None, &[], &[]);
    assert!(!self_ctx.contains("Self Loop [self_1] > Self Loop"));
    assert!(!self_ctx.contains("vị trí (breadcrumb):"));
}

#[test]
fn bl38_compacted_continuation_generalizes_across_note_task_and_image_runs() {
    let orig: Vec<IncomingChatMessage> = serde_json::from_value(json!([
        { "role": "user", "content": "Tổng hợp các ghi chú nghiên cứu" }
    ]))
    .unwrap();

    // 1. Pure note/research run: no hardcoded image-only prompt
    let mut note_ledger = ProgressLedger::default();
    note_ledger.record_round(
        "Đã đọc 3 trang liên quan.",
        &[("createSubPage", &json!({}), &json!({ "id": "p2", "title": "Tổng hợp" }))],
    );
    let note_conv = build_compacted_continuation(
        "sys",
        "FRESH_CTX",
        &orig,
        &note_ledger,
        1,
        MAX_AUTO_COMPACTS,
    );
    let note_prompt = note_conv.last().unwrap()["content"].as_str().unwrap();
    assert!(!note_prompt.contains("nếu đã đủ ảnh"));
    assert!(!note_prompt.contains("cắt trùng các ảnh"));
    assert!(note_prompt.contains("gọi getPage trước nếu nội dung trang bị cắt"));

    // 2. Pending contentDiff proposal
    let mut diff_ledger = ProgressLedger::default();
    diff_ledger.record_round(
        "",
        &[(
            "updateContent",
            &json!({}),
            &json!({ "proposal": true, "kind": "contentDiff", "pageId": "p1" }),
        )],
    );
    let diff_conv = build_compacted_continuation(
        "sys",
        "FRESH_CTX",
        &orig,
        &diff_ledger,
        1,
        MAX_AUTO_COMPACTS,
    );
    let diff_prompt = diff_conv.last().unwrap()["content"].as_str().unwrap();
    assert!(diff_prompt.contains("contentDiff"));
    assert!(diff_prompt.contains("KHÔNG gọi lại updateContent"));

    // 3. Pending proposeTaskPlan
    let mut task_ledger = ProgressLedger::default();
    task_ledger.record_round(
        "",
        &[(
            "proposeTaskPlan",
            &json!({}),
            &json!({ "proposal": true, "summary": "Lịch hôm nay", "items": [{ "op": "create" }] }),
        )],
    );
    let task_conv = build_compacted_continuation(
        "sys",
        "FRESH_CTX",
        &orig,
        &task_ledger,
        1,
        MAX_AUTO_COMPACTS,
    );
    let task_prompt = task_conv.last().unwrap()["content"].as_str().unwrap();
    assert!(task_prompt.contains("proposeTaskPlan"));
    assert!(task_prompt.contains("KHÔNG tạo/sửa trùng"));

    // 4. Uninserted saved image (without subsequent updateContent) reminds conditionally to insert
    let mut img_ledger = ProgressLedger::default();
    img_ledger.record_round(
        "",
        &[(
            "saveDocumentImageToPage",
            &json!({ "page": 3 }),
            &json!({ "sourcePage": 3, "relPath": "./assets/fig3.png", "appended": false }),
        )],
    );
    let img_conv = build_compacted_continuation(
        "sys",
        "FRESH_CTX",
        &orig,
        &img_ledger,
        1,
        MAX_AUTO_COMPACTS,
    );
    let img_prompt = img_conv.last().unwrap()["content"].as_str().unwrap();
    assert!(img_prompt.contains("chưa chèn vào main.md"));

    // 5. After updateContent already ran AND fresh context no longer lists unreferenced assets, stop nagging
    img_ledger.record_round(
        "",
        &[(
            "updateContent",
            &json!({}),
            &json!({ "meta": { "id": "p1" }, "body": "![Fig 3](./assets/fig3.png)" }),
        )],
    );
    let post_insert_conv = build_compacted_continuation(
        "sys",
        "FRESH_CTX_CLEAN",
        &orig,
        &img_ledger,
        2,
        MAX_AUTO_COMPACTS,
    );
    let post_insert_prompt = post_insert_conv.last().unwrap()["content"].as_str().unwrap();
    assert!(!post_insert_prompt.contains("vẫn còn ảnh trong assets/ chưa chèn vào main.md"));
}
