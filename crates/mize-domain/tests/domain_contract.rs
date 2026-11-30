use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;

use mize_domain::diff::{compute_line_diff, diff_stats};
use mize_domain::frontmatter::{parse_main, stringify_main};
use mize_domain::text::{
    extract_image_refs, extract_links, fold_vi, make_snippet, page_folder, slugify,
};
use mize_domain::{
    Clock, DiffKind, DomainError, FullTextHit, IdGenerator, IndexCache, IndexView, MainFrontmatter,
    MatchIn, PageMeta, PageService, PageStore, RebuildStats, TrashEntry, TrashStore,
};

struct MemoryState {
    pages_raw: HashMap<String, String>,
    trash_raw: HashMap<String, String>,
    trash_meta: HashMap<String, TrashEntry>,
    index_pages: HashMap<String, PageMeta>,
    index_bodies: HashMap<String, String>,
    index_trash: HashMap<String, TrashEntry>,
}

impl MemoryState {
    fn new() -> Self {
        Self {
            pages_raw: HashMap::new(),
            trash_raw: HashMap::new(),
            trash_meta: HashMap::new(),
            index_pages: HashMap::new(),
            index_bodies: HashMap::new(),
            index_trash: HashMap::new(),
        }
    }
}

struct MemoryAdapter {
    state: Mutex<MemoryState>,
}

impl MemoryAdapter {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(MemoryState::new()),
        })
    }
}

#[async_trait]
impl PageStore for MemoryAdapter {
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
        let mut list: Vec<String> = self
            .state
            .lock()
            .unwrap()
            .pages_raw
            .keys()
            .cloned()
            .collect();
        list.sort();
        Ok(list)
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
        let mut list: Vec<String> = self
            .state
            .lock()
            .unwrap()
            .trash_raw
            .keys()
            .cloned()
            .collect();
        list.sort();
        Ok(list)
    }
}

#[async_trait]
impl TrashStore for MemoryAdapter {
    async fn list(&self) -> Result<Vec<TrashEntry>, DomainError> {
        Ok(self
            .state
            .lock()
            .unwrap()
            .index_trash
            .values()
            .cloned()
            .collect())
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
        Ok(self
            .state
            .lock()
            .unwrap()
            .trash_meta
            .get(trash_name)
            .cloned())
    }
}

#[async_trait]
impl IndexCache for MemoryAdapter {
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

    async fn search_full_text(
        &self,
        query: &str,
        limit: usize,
    ) -> Result<Vec<FullTextHit>, DomainError> {
        let fq = fold_vi(query).trim().to_string();
        if fq.is_empty() {
            return Ok(Vec::new());
        }
        let st = self.state.lock().unwrap();
        let mut hits = Vec::new();
        for p in st.index_pages.values() {
            let title_hit = fold_vi(&p.title).contains(&fq);
            let body = st
                .index_bodies
                .get(&p.id)
                .map(String::as_str)
                .unwrap_or("");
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
                if folder.ends_with(&format!("_{}", fm.id)) {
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

struct QueueIds(Mutex<VecDeque<String>>, Mutex<usize>);
impl QueueIds {
    fn new(ids: &[&str]) -> Arc<Self> {
        Arc::new(Self(
            Mutex::new(ids.iter().map(|s| (*s).to_string()).collect()),
            Mutex::new(0),
        ))
    }
}
impl IdGenerator for QueueIds {
    fn next_short_id(&self) -> String {
        *self.1.lock().unwrap() += 1;
        self.0
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| "fallback".to_string())
    }
}

struct ConstId(&'static str, Mutex<usize>);
impl IdGenerator for ConstId {
    fn next_short_id(&self) -> String {
        *self.1.lock().unwrap() += 1;
        self.0.to_string()
    }
}

fn make_service(ids: Arc<dyn IdGenerator>) -> (PageService, Arc<MemoryAdapter>) {
    let mem = MemoryAdapter::new();
    let svc = PageService::new(
        mem.clone(),
        mem.clone(),
        mem.clone(),
        Arc::new(SeqClock(Mutex::new(0))),
        ids,
    );
    (svc, mem)
}

#[test]
fn vietnamese_slug_and_folding() {
    assert_eq!(slugify("Kế hoạch: Q4/2026 *hot*?"), "ke-hoach-q4-2026-hot");
    assert_eq!(slugify("Đổi tên"), "doi-ten");
    assert_eq!(page_folder("Tuyển dụng", "t5r6"), "tuyen-dung_t5r6");
    assert_eq!(fold_vi("ĐÀ NẴNG triển khai"), "da nang trien khai");
}

#[test]
fn frontmatter_roundtrip_and_links() {
    let fm = MainFrontmatter {
        id: "a1b2".to_string(),
        title: "Cha".to_string(),
        parent_id: "root".to_string(),
        created: "2026-10-01T00:00:00Z".to_string(),
        updated: "2026-10-04T00:00:00Z".to_string(),
        icon: None,
        no_sync: false,
    };
    let raw = stringify_main(&fm, "Hi\n[[page:m3n4|Marketing]]");
    assert!(!raw.contains("icon:"));
    assert!(!raw.contains("noSync:"));
    let (parsed, body) = parse_main(&raw).unwrap();
    assert_eq!(parsed.title, "Cha");
    assert_eq!(parsed.icon, None);
    assert!(!parsed.no_sync);
    assert_eq!(extract_links(&body)[0].id, "m3n4");

    let mut fm_icon = fm;
    fm_icon.icon = Some("🚀".to_string());
    fm_icon.no_sync = true;
    let raw_icon = stringify_main(&fm_icon, "Body");
    assert!(raw_icon.contains("noSync: true"));
    let (parsed_icon, _) = parse_main(&raw_icon).unwrap();
    assert_eq!(parsed_icon.icon.as_deref(), Some("🚀"));
    assert!(parsed_icon.no_sync);
}

#[test]
fn snippet_preserves_vietnamese_diacritics() {
    let prefix = "a ".repeat(80);
    let body = format!("{prefix}Báo cáo ngân sách marketing quý bốn.{}", " z".repeat(60));
    let (snippet, matched) = make_snippet(&body, "ngan sach", 90);
    assert!(matched);
    assert!(snippet.contains("ngân sách"));
    assert!(snippet.chars().count() <= 100);
}

#[test]
fn diff_handles_large_files_without_400_line_cap() {
    let old_lines: Vec<String> = (1..=1200).map(|i| format!("line {i}")).collect();
    let mut new_lines = old_lines.clone();
    new_lines[599] = "line 600 edited".to_string();
    let lines = compute_line_diff(&old_lines.join("\n"), &new_lines.join("\n"));
    let stats = diff_stats(&lines);
    assert_eq!(stats.added, 1);
    assert_eq!(stats.removed, 1);
    assert!(lines
        .iter()
        .any(|l| l.kind == DiffKind::Add && l.text == "line 600 edited"));
}

#[tokio::test]
async fn contract_create_trash_restore_and_missing_parent_fallback() {
    let (svc, mem) = make_service(QueueIds::new(&["p1a2", "c3d4"]));
    let parent = svc.create_page("Cha mất", "root").await.unwrap();
    let child = svc.create_page("Con mồ côi", &parent.id).await.unwrap();
    assert_eq!(parent.folder, "cha-mat_p1a2");

    let t_parent = svc.move_to_trash(&parent.id).await.unwrap();
    assert_eq!(t_parent.deleted_from, "root");
    svc.move_to_trash(&child.id).await.unwrap();

    let restored = svc.restore_page(&child.id).await.unwrap();
    assert_eq!(restored.parent_id, "root");
    assert_eq!(restored.folder, page_folder("Con mồ côi", &child.id));
    assert!(mem.get_page_meta(&child.id).await.unwrap().is_some());
}

#[tokio::test]
async fn contract_update_rename_unlink_reparent_and_icon() {
    let (svc, mem) = make_service(QueueIds::new(&["pa11", "ch22", "gc33"]));
    let parent = svc.create_page("Cha", "root").await.unwrap();
    let child = svc.create_page("Con", &parent.id).await.unwrap();
    let grandchild = svc.create_page("Cháu", &child.id).await.unwrap();

    let updated = svc
        .update_body(
            &parent.id,
            &format!("mở đầu\n[[page:{}|{}]]\nkết thúc", child.id, child.title),
        )
        .await
        .unwrap();
    assert_eq!(updated.links_out, vec![child.id.clone()]);

    // title-only rename keeps folder
    let r1 = svc.rename_page(&parent.id, "Đổi tên", false).await.unwrap();
    assert_eq!(r1.folder, parent.folder);

    // with-folder rename updates folder
    let r2 = svc
        .rename_page(&parent.id, "Tên mới hẳn", true)
        .await
        .unwrap();
    assert_eq!(r2.folder, page_folder("Tên mới hẳn", &parent.id));
    let folders = mem.list_folders().await.unwrap();
    assert!(folders.contains(&r2.folder));
    assert!(!folders.contains(&parent.folder));

    // cycle guard on reparent
    let err_self = svc.reparent(&parent.id, &parent.id).await.unwrap_err();
    assert_eq!(err_self.code(), "CYCLE_DETECTED");
    let err_cycle = svc.reparent(&parent.id, &grandchild.id).await.unwrap_err();
    assert_eq!(err_cycle.code(), "CYCLE_DETECTED");

    // unlinkChild drops link line and orphans child to root
    svc.unlink_child(&parent.id, &child.id).await.unwrap();
    let parent_raw = mem.read_page(&r2.folder).await.unwrap().unwrap();
    assert!(!parent_raw.contains(&child.id));
    assert!(parent_raw.contains("mở đầu"));
    assert!(parent_raw.contains("kết thúc"));
    assert_eq!(
        mem.get_page_meta(&child.id)
            .await
            .unwrap()
            .unwrap()
            .parent_id,
        "root"
    );

    // icon set & clear
    let with_icon = svc
        .set_icon(&parent.id, Some("🎯".to_string()))
        .await
        .unwrap();
    assert_eq!(with_icon.icon.as_deref(), Some("🎯"));
    let cleared = svc.set_icon(&parent.id, None).await.unwrap();
    assert_eq!(cleared.icon, None);
}

#[tokio::test]
async fn contract_id_collision_and_unknown_ids() {
    let ids = QueueIds::new(&["dup", "dup", "fresh"]);
    let (svc, _) = make_service(ids);
    let p1 = svc.create_page("Một", "root").await.unwrap();
    assert_eq!(p1.id, "dup");
    let p2 = svc.create_page("Hai", "root").await.unwrap();
    assert_eq!(p2.id, "fresh");

    let const_ids = Arc::new(ConstId("dup", Mutex::new(0)));
    let (svc_const, _) = make_service(const_ids.clone());
    svc_const.create_page("Một", "root").await.unwrap();
    let err = svc_const.create_page("Hai", "root").await.unwrap_err();
    assert_eq!(err.code(), "VALIDATION");
    assert_eq!(*const_ids.1.lock().unwrap(), 11);

    assert!(svc.update_body("nope", "x").await.is_err());
    assert!(svc.rename_page("nope", "t", false).await.is_err());
    assert!(svc.move_to_trash("nope").await.is_err());
    assert!(svc.restore_page("nope").await.is_err());
    assert!(svc.unlink_child("nope", "nope2").await.is_err());
}

#[tokio::test]
async fn contract_empty_trash() {
    let (svc, mem) = make_service(QueueIds::new(&["x1y2"]));
    let p = svc.create_page("Xóa hẳn", "root").await.unwrap();
    svc.move_to_trash(&p.id).await.unwrap();
    assert_eq!(mem.list().await.unwrap().len(), 1);
    svc.empty_trash().await.unwrap();
    assert!(mem.list().await.unwrap().is_empty());
    assert!(mem.list_trash().await.unwrap().is_empty());
    assert!(mem.get_page_meta(&p.id).await.unwrap().is_none());
}

#[test]
fn extract_image_refs_handles_markdown_html_encoding_and_traversal() {
    let body = r#"
Đoạn 1
![](<./assets/diagram%20one.png> "kiến trúc")
<img alt="Biểu đồ doanh thu" src="./assets/chart.webp?v=2#top" />
![Bản sao không alt](./assets/diagram%20one.png)
![Khác alt](./assets/diagram one.png)
![Thứ hai](./assets/screen-shot.jpg "Ảnh chụp")
![Traversal](../secret.png)
![Subdir](./assets/sub/bad.png)
![DotDot](./assets/..hidden.png)
<img src='./assets/single-quote.gif' />
"#;

    let refs = extract_image_refs(body);
    let names: Vec<&str> = refs.iter().map(|r| r.file_name.as_str()).collect();
    assert_eq!(
        names,
        vec![
            "diagram one.png",
            "chart.webp",
            "screen-shot.jpg",
            "single-quote.gif"
        ]
    );
    assert_eq!(refs[0].alt.as_deref(), Some("Bản sao không alt"));
    assert_eq!(refs[0].rel_path, "./assets/diagram one.png");
    assert_eq!(refs[1].alt.as_deref(), Some("Biểu đồ doanh thu"));
    assert_eq!(refs[2].alt.as_deref(), Some("Thứ hai"));
    assert_eq!(refs[3].alt, None);
}
