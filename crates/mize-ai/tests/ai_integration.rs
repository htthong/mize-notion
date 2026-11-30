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
    build_compacted_continuation, build_context_block_with_assets, build_context_block_with_images,
    build_document_manifest, build_opencode_headers, build_openai_messages, build_tree_snapshot,
    execute_tool, execute_tool_with_media, extract_document_pages, extract_file_bytes,
    extract_file_bytes_with_options, is_opencode_base_url, optimize_image_data_url,
    prepare_vision_image, prune_old_tool_images, tool_action_group, truncate_body, AttachmentKind,
    ExtractOptions, IncomingChatMessage, ProgressLedger, StallDetector, StepBudget,
    BODY_CONTEXT_LIMIT, MAX_AUTO_COMPACTS, MAX_RAW_ROUNDS, MAX_SAME_GROUP_MERGE, MAX_STEPS,
    TREE_SNAPSHOT_LIMIT, VISION_MAX_DIM,
};
use mize_domain::frontmatter::parse_main;
use mize_domain::text::{extract_image_refs, extract_links, fold_vi, make_snippet};
use mize_domain::{
    AiWorkspacePort, CachedChatFileMeta, CachedDocumentPage, Clock, DocumentRenderRequest,
    DomainError, FullTextHit, IndexCache, IndexView, MainFrontmatter, MatchIn, MediaInput,
    PageAssetData, PageAssetInfo, PageDetail, PageMeta, PageService, PageStore, RandomIdGenerator,
    RebuildStats, RenderedDocumentImage, TrashEntry, TrashStore,
};

#[derive(Default)]
struct MemState {
    pages_raw: HashMap<String, String>,
    trash_raw: HashMap<String, String>,
    trash_meta: HashMap<String, TrashEntry>,
    index_pages: HashMap<String, PageMeta>,
    index_bodies: HashMap<String, String>,
    index_trash: HashMap<String, TrashEntry>,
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
    mem: Arc<MemAdapter>,
    assets: Mutex<HashMap<(String, String), PageAssetData>>,
    cached_docs: Mutex<HashMap<String, CachedDocEntry>>,
    rendered_requests: Mutex<Vec<DocumentRenderRequest>>,
}

impl FakeWorkspace {
    fn new() -> Self {
        let mem = Arc::new(MemAdapter::default());
        let pages = PageService::new(
            mem.clone(),
            mem.clone(),
            mem.clone(),
            Arc::new(SeqClock(Mutex::new(0))),
            Arc::new(RandomIdGenerator),
        );
        Self {
            pages,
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

    let r_preview = execute_tool(
        &ws,
        "renamePage",
        json!({ "id": child.id, "title": "Marketing Moi", "renameFolder": true }),
    )
    .await;
    assert_eq!(r_preview["needsConfirm"], true);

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
