use std::fs;
use std::sync::Arc;
use std::time::Instant;

use serde_json::json;
use tempfile::TempDir;

use mize_ai::execute_tool;
use mize_app::{InMemorySecretStore, MizeApp, NoopEventSink, SECRET_AI_API_KEY};
use mize_domain::frontmatter::parse_main;
use mize_domain::text::page_folder;
use mize_domain::{SecretStore, SettingsPatch, SyncSettingsPatch, SyncStatus};

fn seed_1000_pages(root: &std::path::Path) -> (String, usize) {
    let pages_dir = root.join("pages");
    fs::create_dir_all(&pages_dir).unwrap();

    let seeded_matches = 20;
    let mut prev_id = String::new();
    for i in 0..1000usize {
        let id = format!("p{i:04}");
        let title = if i < seeded_matches {
            format!("Kế hoạch ngân sách quý 4 mục tiêu {i}")
        } else {
            format!("Tài liệu kỹ thuật phần {i}")
        };
        let folder = page_folder(&title, &id);
        let dir = pages_dir.join(&folder);
        fs::create_dir_all(&dir).unwrap();

        let link_line = if i > 0 {
            format!("[[page:{prev_id}|Trang trước]]\n")
        } else {
            String::new()
        };
        let extra = if i < seeded_matches {
            "Phân bổ ngân sách quý 4 triển khai sản phẩm mới và tối ưu hiệu năng."
        } else {
            "Ghi chú kiến trúc hệ thống local-first với SQLite FTS5 và đồng bộ GitHub."
        };
        let raw = format!(
            "---\nid: {id}\ntitle: {title}\nparentId: root\ncreated: 2026-11-29T00:00:00Z\nupdated: 2026-11-29T00:{:02}:{:02}Z\n---\n{link_line}{extra}\nDòng mô tả chi tiết cho trang số {i}.\n",
            (i / 60) % 60,
            i % 60,
        );
        fs::write(dir.join("main.md"), raw).unwrap();
        prev_id = id;
    }

    (prev_id, seeded_matches)
}

#[tokio::test]
async fn benchmark_1000_pages_rebuild_and_fts5_search() {
    let tmp = TempDir::new().unwrap();
    let (_last_id, seeded_matches) = seed_1000_pages(tmp.path());

    let app = MizeApp::open(
        tmp.path(),
        Arc::new(InMemorySecretStore::new()),
        Arc::new(NoopEventSink),
    )
    .await
    .unwrap();

    let t_rebuild = Instant::now();
    let stats = app.rebuild_index().await.unwrap();
    let rebuild_ms = t_rebuild.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(stats.count, 1000);

    let mut search_samples_ms = Vec::with_capacity(20);
    let mut hits_count = 0usize;
    for _ in 0..20 {
        let t_search = Instant::now();
        let hits = app.search_content("ngan sach", 30).await.unwrap();
        search_samples_ms.push(t_search.elapsed().as_secs_f64() * 1000.0);
        hits_count = hits.len();
    }

    let search_avg_ms =
        search_samples_ms.iter().sum::<f64>() / (search_samples_ms.len() as f64);
    let search_max_ms = search_samples_ms
        .iter()
        .copied()
        .fold(0.0f64, f64::max);

    println!(
        "[BENCH 1000 pages] rebuild_ms={rebuild_ms:.2} search_avg_ms={search_avg_ms:.2} search_max_ms={search_max_ms:.2} hits={hits_count}"
    );

    assert!(hits_count >= seeded_matches);

    #[cfg(not(debug_assertions))]
    {
        assert!(
            search_avg_ms < 20.0,
            "FTS5 search_avg_ms={search_avg_ms:.2} exceeded 20ms release target"
        );
        assert!(
            rebuild_ms < 500.0,
            "rebuild_ms={rebuild_ms:.2} exceeded 500ms release target"
        );
    }

    #[cfg(debug_assertions)]
    {
        assert!(search_avg_ms < 100.0);
        assert!(rebuild_ms < 3000.0);
    }
}

#[tokio::test]
async fn concurrent_autosave_ai_and_sync_dirty_preserves_integrity() {
    let tmp = TempDir::new().unwrap();
    let app = Arc::new(
        MizeApp::open(
            tmp.path(),
            Arc::new(InMemorySecretStore::new()),
            Arc::new(NoopEventSink),
        )
        .await
        .unwrap(),
    );

    app.save_settings(SettingsPatch {
        sync: Some(SyncSettingsPatch {
            enabled: Some(true),
            repo: Some("owner/mize-test".to_string()),
            branch: Some("main".to_string()),
            github_token: Some("ghp_dummy_token_for_dirty_state".to_string()),
            ..Default::default()
        }),
        ..Default::default()
    })
    .await
    .unwrap();

    let parent = app.create_page("Trang chính", "root").await.unwrap();
    let child = app.create_page("Trang con", &parent.id).await.unwrap();
    let initial_body = format!("Khởi tạo\n[[page:{}|{}]]", child.id, child.title);
    let initial_meta = app.update_body(&parent.id, &initial_body).await.unwrap();

    // Verify AI guard blocks dropping page cards even under concurrent workload
    let drop_attempt = execute_tool(
        app.as_ref(),
        "updateContent",
        json!({
            "pageId": parent.id,
            "newBody": "Ghi đè làm mất thẻ con",
            "baseUpdated": initial_meta.updated,
        }),
    )
    .await;
    assert_eq!(drop_attempt["error"], "would drop page cards");

    let app_w = app.clone();
    let pid_w = parent.id.clone();
    let cid_w = child.id.clone();
    let ctitle_w = child.title.clone();
    let writer = tokio::spawn(async move {
        for i in 1..=15 {
            let body = format!("Autosave lần {i}\n[[page:{cid_w}|{ctitle_w}]]");
            app_w.update_body(&pid_w, &body).await.unwrap();
        }
    });

    let app_r = app.clone();
    let reader = tokio::spawn(async move {
        for _ in 0..15 {
            let _ = app_r.list_pages(None).await.unwrap();
            let _ = app_r.get_sync_state().await;
            tokio::task::yield_now().await;
        }
    });

    writer.await.unwrap();
    reader.await.unwrap();

    // After rapid autosave advanced `updated`, passing stale `initial_meta.updated` to AI must reject cleanly
    let stale_attempt = execute_tool(
        app.as_ref(),
        "updateContent",
        json!({
            "pageId": parent.id,
            "newBody": format!("Bản AI cũ\n[[page:{}|{}]]", child.id, child.title),
            "baseUpdated": initial_meta.updated,
        }),
    )
    .await;
    assert_eq!(stale_attempt["error"], "stale");

    // Verify disk YAML and SQLite cache remain 100% consistent
    let detail = app.get_page(&parent.id).await.unwrap().unwrap();
    assert!(detail.body.contains("Autosave lần 15"));
    assert!(detail.body.contains(&format!("[[page:{}|", child.id)));

    let disk_raw = fs::read_to_string(tmp.path().join("pages").join(&parent.folder).join("main.md")).unwrap();
    let (fm, _) = parse_main(&disk_raw).unwrap();
    assert_eq!(fm.id, parent.id);

    let sync_state = app.get_sync_state().await;
    assert_eq!(sync_state.status, SyncStatus::Dirty);
    assert!(sync_state.dirty_count >= 2);
}

#[tokio::test]
async fn v2_workspace_migration_and_secret_isolation() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();

    // Legacy v1 settings.json with plaintext apiKey
    fs::write(
        root.join("settings.json"),
        r#"{"version":1,"ai":{"baseUrl":"https://api.openai.com/v1","apiKey":"sk-legacy-plain-123","model":"gpt-4o-mini"},"dataDir":""}"#,
    )
    .unwrap();

    // Legacy v2 page + ./assets/pic.png + legacy trash without trash.json
    let page_dir = root.join("pages").join("ghi-chu-cu_v201");
    fs::create_dir_all(page_dir.join("assets")).unwrap();
    fs::write(
        page_dir.join("main.md"),
        "---\nid: v201\ntitle: Ghi chú cũ\nparentId: root\ncreated: 2026-10-01T00:00:00Z\nupdated: 2026-10-02T00:00:00Z\n---\nẢnh cũ: ![pic](./assets/pic.png)\n",
    )
    .unwrap();
    fs::write(page_dir.join("assets").join("pic.png"), [0x89, 0x50, 0x4E, 0x47]).unwrap();

    fs::create_dir_all(root.join(".trash").join("v202_20261004T090000Z")).unwrap();
    fs::write(
        root.join(".trash").join("v202_20261004T090000Z").join("main.md"),
        "---\nid: v202\ntitle: Trang rác v2\nparentId: v201\ncreated: 2026-10-01T00:00:00Z\nupdated: 2026-10-02T00:00:00Z\n---\nOld trash\n",
    )
    .unwrap();
    fs::create_dir_all(root.join(".mize")).unwrap();
    fs::write(
        root.join(".mize").join("index.json"),
        r#"{"version":1,"updatedAt":"2026-10-04T09:00:00Z","pages":{},"trash":[{"id":"v202","deletedFrom":"v201","deletedAt":"2026-10-04T09:00:00Z"}]}"#,
    )
    .unwrap();

    let secrets = Arc::new(InMemorySecretStore::new());
    let app = MizeApp::open(root, secrets.clone(), Arc::new(NoopEventSink))
        .await
        .unwrap();

    let pub_settings = app.get_settings().await.unwrap();
    assert!(pub_settings.ai_key_configured);
    assert_eq!(
        secrets.get(SECRET_AI_API_KEY).await.unwrap().as_deref(),
        Some("sk-legacy-plain-123")
    );
    let rewritten_settings = fs::read_to_string(root.join("settings.json")).unwrap();
    assert!(!rewritten_settings.contains("sk-legacy-plain-123"));

    let view = app.list_pages(None).await.unwrap();
    assert_eq!(view.pages.len(), 1);
    assert_eq!(view.pages[0].id, "v201");
    assert_eq!(view.trash.len(), 1);
    assert_eq!(view.trash[0].id, "v202");

    let resolved = app
        .resolve_media_asset("v201", &["assets".into(), "pic.png".into()])
        .await
        .unwrap();
    assert!(resolved.is_some());
}
