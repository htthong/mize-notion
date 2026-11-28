use std::io::Write;
use std::sync::Arc;

use serde_json::json;
use tempfile::TempDir;
use zip::write::SimpleFileOptions;
use zip::ZipWriter;

use mize_ai::{
    build_opencode_headers, build_tree_snapshot, execute_tool, extract_file_bytes,
    is_opencode_base_url, truncate_body, AttachmentKind, BODY_CONTEXT_LIMIT, TREE_SNAPSHOT_LIMIT,
};
use mize_app::{InMemorySecretStore, MizeApp, NoopEventSink};
use mize_domain::PageMeta;

async fn setup_app() -> (TempDir, MizeApp) {
    let tmp = TempDir::new().unwrap();
    let app = MizeApp::open(
        tmp.path(),
        Arc::new(InMemorySecretStore::new()),
        Arc::new(NoopEventSink),
    )
    .await
    .unwrap();
    (tmp, app)
}

#[tokio::test]
async fn ai_tools_enforce_guards_and_full_lifecycle() {
    let (_tmp, app) = setup_app().await;

    let parent = app.create_page("Kepler Q4", "root").await.unwrap();
    let child = app.create_page("Marketing", &parent.id).await.unwrap();
    let initial_body = format!("Mở đầu\n[[page:{}|{}]]\nKết thúc", child.id, child.title);
    let updated_parent = app.update_body(&parent.id, &initial_body).await.unwrap();

    // searchPages & searchContent
    let found = execute_tool(&app, "searchPages", json!({ "q": "kepler" })).await;
    assert_eq!(found.as_array().unwrap().len(), 1);
    assert_eq!(found[0]["id"], parent.id);

    let hits = execute_tool(&app, "searchContent", json!({ "q": "mo dau" })).await;
    assert_eq!(hits.as_array().unwrap().len(), 1);

    // updateContent stale rejection (R-T8-conflict)
    let stale = execute_tool(
        &app,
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
        &app,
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
        &app,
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
        &app,
        "createSubPage",
        json!({ "parentId": parent.id, "title": "Thiết kế" }),
    )
    .await;
    assert_eq!(sub["parentId"], parent.id);

    // renamePage title-only executes immediately; renameFolder=true requires confirm (R-T8-confirm)
    let r_title = execute_tool(
        &app,
        "renamePage",
        json!({ "id": child.id, "title": "Marketing V2" }),
    )
    .await;
    assert_eq!(r_title["title"], "Marketing V2");
    assert_eq!(r_title["folder"], child.folder);

    let r_preview = execute_tool(
        &app,
        "renamePage",
        json!({ "id": child.id, "title": "Marketing Moi", "renameFolder": true }),
    )
    .await;
    assert_eq!(r_preview["needsConfirm"], true);

    // movePage requires confirm and rejects cycles
    let move_cycle = execute_tool(
        &app,
        "movePage",
        json!({ "id": parent.id, "newParentId": child.id }),
    )
    .await;
    assert!(move_cycle["error"].as_str().unwrap().contains("invalid parent"));

    let move_preview = execute_tool(
        &app,
        "movePage",
        json!({ "id": child.id, "newParentId": "root" }),
    )
    .await;
    assert_eq!(move_preview["needsConfirm"], true);

    let moved = execute_tool(
        &app,
        "movePage",
        json!({ "id": child.id, "newParentId": "root", "confirm": true }),
    )
    .await;
    assert_eq!(moved["parentId"], "root");

    // moveToTrash needs confirm, then restorePage runs immediately
    let trash_preview = execute_tool(&app, "moveToTrash", json!({ "id": child.id })).await;
    assert_eq!(trash_preview["needsConfirm"], true);
    let trashed = execute_tool(
        &app,
        "moveToTrash",
        json!({ "id": child.id, "confirm": true }),
    )
    .await;
    assert_eq!(trashed["id"], child.id);

    let restored = execute_tool(&app, "restorePage", json!({ "id": child.id })).await;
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
    // Plain text
    let txt = extract_file_bytes("notes.md", Some("text/markdown"), b"# Hello\nVietnamese: K\xe1\xba\xbf ho\xe1\xba\xa1ch").unwrap();
    assert_eq!(txt.kind, AttachmentKind::Text);
    assert!(txt.text.contains("Kế hoạch"));

    // Binary NUL rejection
    assert!(extract_file_bytes("bad.txt", Some("text/plain"), b"abc\0def").is_err());

    // Synthetic DOCX zip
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

    // Synthetic PPTX zip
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
