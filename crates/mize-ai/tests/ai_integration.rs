use std::collections::HashMap;
use std::io::Write;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde_json::json;
use zip::write::SimpleFileOptions;
use zip::ZipWriter;

use mize_ai::{
    build_opencode_headers, build_tree_snapshot, execute_tool, extract_file_bytes,
    is_opencode_base_url, truncate_body, AttachmentKind, BODY_CONTEXT_LIMIT, TREE_SNAPSHOT_LIMIT,
};
use mize_domain::frontmatter::parse_main;
use mize_domain::text::{extract_links, fold_vi, make_snippet};
use mize_domain::{
    AiWorkspacePort, Clock, DomainError, FullTextHit, IndexCache, IndexView, MatchIn, PageDetail,
    PageMeta, PageService, PageStore, RandomIdGenerator, RebuildStats, TrashEntry, TrashStore,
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

struct FakeWorkspace {
    pages: PageService,
    mem: Arc<MemAdapter>,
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
        Self { pages, mem }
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
