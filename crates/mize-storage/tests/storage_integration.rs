use std::fs;
use std::io::Cursor;
use std::sync::Arc;

use image::{ImageBuffer, ImageFormat, Rgba};
use tempfile::TempDir;

use mize_domain::{
    canonicalize_utc_iso, AssetRef, CachedDocumentPage, ChatFileCachePort, ChatMessageRecord,
    CreateFromTemplateInput, CreateTaskInput, IndexCache, MatchIn, MediaInput, MediaMaintenance,
    MediaStore, NotificationStore, PageService, PageStore, RandomIdGenerator, ReminderItem,
    ReminderStatus, ReminderTargetKind, SyncFileRecord, SyncStateStore, SystemClock, TaskFilter,
    TaskIndexCache, TaskItem, TaskRepeat, TaskService, TaskStatus, TaskStore, TemplateSourceKind,
    TrashStore, UpdateTaskInput,
};
use mize_storage::{
    FsChatFileCache, FsMediaStore, FsPageStore, FsTaskStore, SqliteIndexCache, WorkspaceWatcher,
    MEDIA_MAX_BYTES,
};

fn make_service(root: &std::path::Path) -> (PageService, Arc<FsPageStore>, Arc<SqliteIndexCache>) {
    let fs_pages = Arc::new(FsPageStore::new(root));
    let cache = Arc::new(SqliteIndexCache::open(root).unwrap());
    let svc = PageService::new(
        fs_pages.clone(),
        fs_pages.clone(),
        cache.clone(),
        Arc::new(SystemClock),
        Arc::new(RandomIdGenerator),
    );
    (svc, fs_pages, cache)
}

#[tokio::test]
async fn fs_and_sqlite_full_page_lifecycle_and_trash_json() {
    let tmp = TempDir::new().unwrap();
    let (svc, fs_pages, cache) = make_service(tmp.path());

    let parent = svc.create_page("Kế hoạch Q4", "root").await.unwrap();
    let child = svc.create_page("Tuyển dụng", &parent.id).await.unwrap();
    svc.update_body(
        &parent.id,
        &format!("Mục tiêu quý 4\n[[page:{}|{}]]", child.id, child.title),
    )
    .await
    .unwrap();

    // Verify main.md on disk and links_out in SQLite.
    let view = cache.get_view().await.unwrap();
    assert_eq!(view.pages.len(), 2);
    let p_meta = cache.get_page_meta(&parent.id).await.unwrap().unwrap();
    assert_eq!(p_meta.links_out, vec![child.id.clone()]);

    // Soft-delete writes trash.json inside .trash/<trashName>/
    let entry = svc.move_to_trash(&child.id).await.unwrap();
    assert_eq!(entry.deleted_from, parent.id);
    let trash_dirs = fs_pages.list_trash().await.unwrap();
    assert_eq!(trash_dirs.len(), 1);
    let trash_json = tmp
        .path()
        .join(".trash")
        .join(&trash_dirs[0])
        .join("trash.json");
    assert!(trash_json.is_file());

    // Restore moves folder back and removes trash.json from pages/<folder>/
    let restored = svc.restore_page(&child.id).await.unwrap();
    assert_eq!(restored.parent_id, parent.id);
    assert!(!tmp
        .path()
        .join("pages")
        .join(&restored.folder)
        .join("trash.json")
        .exists());
    assert!(fs_pages.list().await.unwrap().is_empty());
}

#[tokio::test]
async fn rebuild_skips_corrupt_yaml_and_reads_legacy_v2_trash() {
    let tmp = TempDir::new().unwrap();
    let pages_dir = tmp.path().join("pages");
    let trash_dir = tmp.path().join(".trash");
    let mize_dir = tmp.path().join(".mize");

    // Valid page
    fs::create_dir_all(pages_dir.join("hop-le_a1b2")).unwrap();
    fs::write(
        pages_dir.join("hop-le_a1b2/main.md"),
        "---\nid: a1b2\ntitle: Hợp lệ\nparentId: root\ncreated: 2026-10-01T00:00:00Z\nupdated: 2026-10-02T00:00:00Z\n---\nNội dung\n",
    )
    .unwrap();

    // Corrupt YAML page (must be skipped, not abort rebuild)
    fs::create_dir_all(pages_dir.join("hong_c3d4")).unwrap();
    fs::write(
        pages_dir.join("hong_c3d4/main.md"),
        "---\nid: [unclosed\ntitle: \"bad\n---\nbody\n",
    )
    .unwrap();

    // Legacy v2 trash folder without trash.json + legacy .mize/index.json
    fs::create_dir_all(trash_dir.join("x9y0_20261004T103000Z")).unwrap();
    fs::write(
        trash_dir.join("x9y0_20261004T103000Z/main.md"),
        "---\nid: x9y0\ntitle: Trang cũ đã xóa\nparentId: a1b2\ncreated: 2026-10-01T00:00:00Z\nupdated: 2026-10-02T00:00:00Z\n---\nOld\n",
    )
    .unwrap();
    fs::create_dir_all(&mize_dir).unwrap();
    fs::write(
        mize_dir.join("index.json"),
        r#"{"version":1,"updatedAt":"2026-10-04T00:00:00Z","pages":{},"trash":[{"id":"x9y0","deletedFrom":"a1b2","deletedAt":"2026-10-04T10:30:00Z"}]}"#,
    )
    .unwrap();

    let cache = SqliteIndexCache::open(tmp.path()).unwrap();
    let stats = cache.rebuild().await.unwrap();
    assert_eq!(stats.count, 1);
    assert_eq!(stats.trash_count, 1);

    let view = cache.get_view().await.unwrap();
    assert_eq!(view.pages[0].id, "a1b2");
    assert_eq!(view.trash[0].id, "x9y0");
    assert_eq!(view.trash[0].title, "Trang cũ đã xóa");
    assert_eq!(view.trash[0].deleted_from, "a1b2");
}

#[tokio::test]
async fn fts5_vietnamese_search_ranks_and_handles_punctuation() {
    let tmp = TempDir::new().unwrap();
    let (svc, _, cache) = make_service(tmp.path());

    let p_body = svc.create_page("Ghi chú chung", "root").await.unwrap();
    svc.update_body(
        &p_body.id,
        "Lịch họp triển khai sản phẩm mới vào thứ năm.\nChi tiết ngân sách quý.",
    )
    .await
    .unwrap();

    let p_title = svc.create_page("Triển khai Q4", "root").await.unwrap();
    svc.update_body(&p_title.id, "Nội dung tổng quan.")
        .await
        .unwrap();

    let p_both = svc.create_page("Kế hoạch triển khai", "root").await.unwrap();
    svc.update_body(&p_both.id, "Mục tiêu triển khai trong tháng 11.")
        .await
        .unwrap();

    let hits = cache.search_full_text("trien khai", 30).await.unwrap();
    let ids: Vec<String> = hits.iter().map(|h| h.id.clone()).collect();
    assert_eq!(ids, vec![p_both.id.clone(), p_title.id, p_body.id]);
    assert_eq!(hits[0].match_in, MatchIn::Both);
    assert_eq!(hits[1].match_in, MatchIn::Title);
    assert_eq!(hits[2].match_in, MatchIn::Body);
    assert!(hits[2].snippet.to_lowercase().contains("triển khai"));

    // Punctuation should never crash FTS5 MATCH
    let safe = cache.search_full_text("ngan-sach: (quy)* \"test\"", 10).await.unwrap();
    assert_eq!(safe.len(), 0);

    // Substring fallback check
    let sub = cache.search_full_text("hoach", 10).await.unwrap();
    assert_eq!(sub.len(), 1);
    assert_eq!(sub[0].id, p_both.id);
}

#[tokio::test]
async fn media_save_traversal_cleanup_and_webp_compression() {
    let tmp = TempDir::new().unwrap();
    let (svc, _, cache) = make_service(tmp.path());
    let page = svc.create_page("Media Page", "root").await.unwrap();
    let media = FsMediaStore::new(tmp.path(), cache.clone(), true);

    // Small PNG stays .png with safe ASCII filename
    let png_1px: Vec<u8> = vec![
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
        0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
        0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78,
        0x9C, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
        0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];
    let rel = media
        .save(
            &page.id,
            MediaInput {
                name: "Kế hoạch Q4 🌅.png".to_string(),
                mime: "image/png".to_string(),
                data: png_1px,
            },
        )
        .await
        .unwrap();
    assert!(rel.starts_with("./assets/") && rel.ends_with("-ke-hoach-q4.png"));

    let asset_name = rel.trim_start_matches("./assets/").to_string();
    assert!(media
        .resolve_asset_path(&page.id, &["assets".into(), asset_name.clone()])
        .await
        .unwrap()
        .is_some());
    assert!(media
        .resolve_asset_path(&page.id, &["assets".into(), "..".into(), "main.md".into()])
        .await
        .unwrap()
        .is_none());

    // Reference this asset in main.md
    svc.update_body(&page.id, &format!("![img]({rel})"))
        .await
        .unwrap();

    // Generate a >64KB noisy PNG to exercise WebP compression path, and leave it unreferenced
    let img: ImageBuffer<Rgba<u8>, Vec<u8>> = ImageBuffer::from_fn(256, 256, |x, y| {
        Rgba([(x % 255) as u8, (y % 255) as u8, ((x ^ y) % 255) as u8, 255])
    });
    let mut big_png = Vec::new();
    img.write_to(&mut Cursor::new(&mut big_png), ImageFormat::Png)
        .unwrap();
    // Ensure input is large enough if PNG compressed tightly; otherwise test compression still succeeds cleanly
    let rel_unused = media
        .save(
            &page.id,
            MediaInput {
                name: "unused-large.png".to_string(),
                mime: "image/png".to_string(),
                data: big_png,
            },
        )
        .await
        .unwrap();
    let unused_name = rel_unused.trim_start_matches("./assets/").to_string();

    let unused = media.scan_unused().await.unwrap();
    assert_eq!(unused.len(), 1);
    assert_eq!(unused[0].file_name, unused_name);

    let cleaned = media
        .delete_unused(vec![
            AssetRef {
                page_id: page.id.clone(),
                file_name: asset_name.clone(), // still referenced -> must NOT be deleted
            },
            AssetRef {
                page_id: page.id.clone(),
                file_name: unused_name.clone(),
            },
        ])
        .await
        .unwrap();
    assert_eq!(cleaned.deleted_count, 1);
    assert!(cleaned.freed_bytes > 0);
    assert!(media
        .resolve_asset_path(&page.id, &["assets".into(), asset_name])
        .await
        .unwrap()
        .is_some());

    // Unsupported & oversize rejections
    assert_eq!(
        media
            .save(
                &page.id,
                MediaInput {
                    name: "evil.exe".into(),
                    mime: "application/octet-stream".into(),
                    data: vec![1, 2, 3],
                }
            )
            .await
            .unwrap_err()
            .code(),
        "MEDIA_ERROR"
    );
    assert_eq!(
        media
            .save(
                &page.id,
                MediaInput {
                    name: "huge.png".into(),
                    mime: "image/png".into(),
                    data: vec![0u8; MEDIA_MAX_BYTES + 1],
                }
            )
            .await
            .unwrap_err()
            .code(),
        "MEDIA_ERROR"
    );
}

#[tokio::test]
async fn media_list_and_read_assets_respects_order_alt_and_traversal() {
    let tmp = TempDir::new().unwrap();
    let (svc, _, cache) = make_service(tmp.path());
    let page = svc.create_page("Assets Page", "root").await.unwrap();
    let media = FsMediaStore::new(tmp.path(), cache, false);

    let png_1px: Vec<u8> = vec![
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
        0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
        0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78,
        0x9C, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
        0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];

    let rel_a = media
        .save(
            &page.id,
            MediaInput {
                name: "z-first-in-doc.png".into(),
                mime: "image/png".into(),
                data: png_1px.clone(),
            },
        )
        .await
        .unwrap();
    let rel_b = media
        .save(
            &page.id,
            MediaInput {
                name: "a-second-in-doc.png".into(),
                mime: "image/png".into(),
                data: png_1px.clone(),
            },
        )
        .await
        .unwrap();
    let rel_unused = media
        .save(
            &page.id,
            MediaInput {
                name: "b-unreferenced.png".into(),
                mime: "image/png".into(),
                data: png_1px.clone(),
            },
        )
        .await
        .unwrap();

    let name_a = rel_a.trim_start_matches("./assets/").to_string();
    let name_b = rel_b.trim_start_matches("./assets/").to_string();
    let name_unused = rel_unused.trim_start_matches("./assets/").to_string();

    svc.update_body(
        &page.id,
        &format!("![Sơ đồ 1]({rel_a})\nVăn bản\n![Biểu đồ 2]({rel_b})"),
    )
    .await
    .unwrap();

    let listed = media.list_assets(&page.id).await.unwrap();
    assert_eq!(listed.len(), 3);
    assert_eq!(listed[0].file_name, name_a);
    assert!(listed[0].referenced);
    assert_eq!(listed[0].alt.as_deref(), Some("Sơ đồ 1"));
    assert_eq!(listed[1].file_name, name_b);
    assert!(listed[1].referenced);
    assert_eq!(listed[1].alt.as_deref(), Some("Biểu đồ 2"));
    assert_eq!(listed[2].file_name, name_unused);
    assert!(!listed[2].referenced);
    assert_eq!(listed[2].alt, None);

    // Read by plain name and ./assets/ prefix
    let loaded = media.read_asset(&page.id, &name_a).await.unwrap().unwrap();
    assert_eq!(loaded.mime, "image/png");
    assert_eq!(loaded.bytes, png_1px);
    let loaded_rel = media.read_asset(&page.id, &rel_b).await.unwrap().unwrap();
    assert_eq!(loaded_rel.file_name, name_b);

    // Reject path traversal & missing files
    assert!(media.read_asset(&page.id, "../main.md").await.unwrap().is_none());
    assert!(media.read_asset(&page.id, "missing.png").await.unwrap().is_none());
}

#[tokio::test]
async fn chat_history_roundtrip_in_sqlite() {
    let tmp = TempDir::new().unwrap();
    let cache = SqliteIndexCache::open(tmp.path()).unwrap();

    let msgs = vec![
        ChatMessageRecord {
            id: "m1".into(),
            role: "user".into(),
            payload_json: r#"{"id":"m1","role":"user","content":"Xin chào"}"#.into(),
            created_at: "2026-11-29T00:00:01Z".into(),
        },
        ChatMessageRecord {
            id: "m2".into(),
            role: "assistant".into(),
            payload_json: r#"{"id":"m2","role":"assistant","content":"Chào bạn"}"#.into(),
            created_at: "2026-11-29T00:00:02Z".into(),
        },
    ];
    cache.save_chat_history("a1b2", msgs.clone()).await.unwrap();
    let loaded = cache.load_chat_history("a1b2").await.unwrap();
    assert_eq!(loaded, msgs);

    cache.clear_chat_history("a1b2").await.unwrap();
    assert!(cache.load_chat_history("a1b2").await.unwrap().is_empty());
}

#[tokio::test]
async fn sync_state_store_roundtrip_and_clear() {
    let tmp = TempDir::new().unwrap();
    let cache = SqliteIndexCache::open(tmp.path()).unwrap();

    assert_eq!(cache.get_meta("repo").await.unwrap(), None);
    cache.set_meta("repo", "user/notes").await.unwrap();
    cache.set_meta("branch", "main").await.unwrap();
    assert_eq!(cache.get_meta("repo").await.unwrap().as_deref(), Some("user/notes"));

    let rec = SyncFileRecord {
        rel_path: "pages/demo_a1b2/main.md".into(),
        base_blob_sha: Some("1111111111111111111111111111111111111111".into()),
        local_blob_sha: Some("2222222222222222222222222222222222222222".into()),
        last_synced_at: Some("2026-11-29T00:00:00Z".into()),
    };
    cache.upsert_file(&rec).await.unwrap();
    let files = cache.list_files().await.unwrap();
    assert_eq!(files, vec![rec.clone()]);

    cache.delete_file(&rec.rel_path).await.unwrap();
    assert!(cache.list_files().await.unwrap().is_empty());

    cache.upsert_file(&rec).await.unwrap();
    cache.clear_all().await.unwrap();
    assert_eq!(cache.get_meta("repo").await.unwrap(), None);
    assert!(cache.list_files().await.unwrap().is_empty());
}

#[tokio::test]
async fn multi_session_chat_history_lifecycle_and_legacy_migration() {
    let tmp = TempDir::new().unwrap();
    {
        let cache = SqliteIndexCache::open(tmp.path()).unwrap();

        let s1_msgs = vec![ChatMessageRecord {
            id: "s1-m1".into(),
            role: "user".into(),
            payload_json: r#"{"id":"s1-m1","role":"user","content":"Phiên 1"}"#.into(),
            created_at: "2026-11-29T00:00:01Z".into(),
        }];
        let s1 = cache
            .save_chat_session("sess-1", "p1", "Phiên 1", s1_msgs.clone())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(s1.message_count, 1);

        tokio::time::sleep(std::time::Duration::from_millis(5)).await;

        let s2_msgs = vec![
            ChatMessageRecord {
                id: "s2-m1".into(),
                role: "user".into(),
                payload_json: r#"{"id":"s2-m1","role":"user","content":"Phiên 2"}"#.into(),
                created_at: "2026-11-29T00:00:02Z".into(),
            },
            ChatMessageRecord {
                id: "s2-m2".into(),
                role: "assistant".into(),
                payload_json: r#"{"id":"s2-m2","role":"assistant","content":"OK"}"#.into(),
                created_at: "2026-11-29T00:00:03Z".into(),
            },
        ];
        cache
            .save_chat_session("sess-2", "p1", "Phiên 2", s2_msgs.clone())
            .await
            .unwrap()
            .unwrap();

        cache
            .save_chat_session(
                "sess-3",
                "p2",
                "Trang khác",
                vec![ChatMessageRecord {
                    id: "s3-m1".into(),
                    role: "user".into(),
                    payload_json: r#"{"id":"s3-m1","role":"user","content":"Trang khác"}"#.into(),
                    created_at: "2026-11-29T00:00:04Z".into(),
                }],
            )
            .await
            .unwrap()
            .unwrap();

        let p1_list = cache.list_chat_sessions(Some("p1")).await.unwrap();
        assert_eq!(p1_list.len(), 2);
        assert_eq!(p1_list[0].id, "sess-2");
        assert_eq!(p1_list[1].id, "sess-1");

        let all_list = cache.list_chat_sessions(None).await.unwrap();
        assert_eq!(all_list.len(), 3);

        assert_eq!(cache.load_chat_session("sess-2").await.unwrap(), s2_msgs);

        let updated = cache
            .save_chat_session("sess-1", "p1", "Phiên 1 mới", s1_msgs.clone())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(updated.created_at, s1.created_at);
        assert_eq!(updated.title, "Phiên 1 mới");

        cache.delete_chat_session("sess-2").await.unwrap();
        assert!(cache.load_chat_session("sess-2").await.unwrap().is_empty());
        assert_eq!(cache.list_chat_sessions(Some("p1")).await.unwrap().len(), 1);

        // Seed legacy v1 chat_threads + chat_messages for an unmigrated context_key
        cache
            .save_chat_history(
                "legacy_ctx",
                vec![ChatMessageRecord {
                    id: "leg-m1".into(),
                    role: "user".into(),
                    payload_json: r#"{"id":"leg-m1","role":"user","content":"Hỏi cũ từ v1"}"#
                        .into(),
                    created_at: "2026-11-29T00:00:05Z".into(),
                }],
            )
            .await
            .unwrap();
    }

    let reopened = SqliteIndexCache::open(tmp.path()).unwrap();
    let migrated = reopened.list_chat_sessions(Some("legacy_ctx")).await.unwrap();
    assert_eq!(migrated.len(), 1);
    assert_eq!(migrated[0].id, "legacy-legacy_ctx");
    assert_eq!(migrated[0].title, "Hỏi cũ từ v1");
    let loaded_leg = reopened.load_chat_session("legacy-legacy_ctx").await.unwrap();
    assert_eq!(loaded_leg.len(), 1);
    assert_eq!(loaded_leg[0].id, "leg-m1");

    // Duplicate message IDs should not crash the SQLite session save transaction.
    let saved_dup = reopened
        .save_chat_session(
            "sess-dup",
            "p1",
            "Trùng ID",
            vec![
                ChatMessageRecord {
                    id: "dup-1".into(),
                    role: "user".into(),
                    payload_json: r#"{"id":"dup-1","role":"user","content":"1"}"#.into(),
                    created_at: "2026-11-29T00:00:06Z".into(),
                },
                ChatMessageRecord {
                    id: "dup-1".into(),
                    role: "assistant".into(),
                    payload_json: r#"{"id":"dup-1","role":"assistant","content":"2"}"#.into(),
                    created_at: "2026-11-29T00:00:07Z".into(),
                },
            ],
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(saved_dup.id, "sess-dup");
    assert_eq!(saved_dup.message_count, 2);
    let loaded_dup = reopened.load_chat_session("sess-dup").await.unwrap();
    assert_eq!(loaded_dup.len(), 2);
    assert_eq!(loaded_dup[0].id, "dup-1");
    assert_eq!(loaded_dup[1].id, "dup-1__2");
}

#[tokio::test]
async fn chat_file_cache_dedups_reads_stats_clears_and_rejects_traversal() {
    let tmp = TempDir::new().unwrap();
    let cache = FsChatFileCache::new(tmp.path());

    let raw = b"%PDF-1.4\nSample PDF bytes".to_vec();
    let pages = vec![
        CachedDocumentPage {
            page: 1,
            label: "Trang 1".into(),
            text: "Giới thiệu Apriori".into(),
        },
        CachedDocumentPage {
            page: 2,
            label: "Trang 2".into(),
            text: "Confidence & Lift".into(),
        },
    ];

    let m1 = cache
        .put_file(
            "unit6.pdf",
            "pdf",
            "application/pdf",
            raw.clone(),
            pages.clone(),
            2,
            false,
        )
        .await
        .unwrap();
    let m2 = cache
        .put_file(
            "unit6-copy.pdf",
            "pdf",
            "application/pdf",
            raw.clone(),
            pages.clone(),
            2,
            false,
        )
        .await
        .unwrap();
    assert_eq!(m1.file_id, m2.file_id);
    assert!(m1.file_id.starts_with("cf_"));

    assert_eq!(cache.read_source_bytes(&m1.file_id).await.unwrap().unwrap(), raw);
    assert_eq!(cache.read_pages(&m1.file_id).await.unwrap().unwrap(), pages);
    assert!(cache.get_meta("../secret").await.unwrap().is_none());
    assert!(cache.read_source_bytes("cf_bad/path").await.unwrap().is_none());

    let st = cache.stats().await.unwrap();
    assert_eq!(st.file_count, 1);
    assert!(st.total_bytes >= raw.len() as u64);

    let cleared = cache.clear().await.unwrap();
    assert_eq!(cleared.deleted_count, 1);
    assert!(cleared.freed_bytes > 0);
    assert_eq!(cache.stats().await.unwrap().file_count, 0);
    assert!(cache.get_meta(&m1.file_id).await.unwrap().is_none());
}

#[tokio::test]
async fn sqlite_reminders_crud_source_key_and_utc_due_ordering() {
    let tmp = TempDir::new().unwrap();
    let cache = SqliteIndexCache::open(tmp.path()).unwrap();

    assert_eq!(cache.next_scheduled_fire_at().await.unwrap(), None);
    assert!(cache.list_active().await.unwrap().is_empty());

    let fire_1 = canonicalize_utc_iso("2026-11-30T17:00:00+07:00").unwrap();
    let fire_2 = canonicalize_utc_iso("2026-11-30T19:00:00+07:00").unwrap();
    assert_eq!(fire_1, "2026-11-30T10:00:00.000Z");
    assert_eq!(fire_2, "2026-11-30T12:00:00.000Z");

    let r1 = ReminderItem {
        id: "r1".into(),
        source_key: Some("task:t1".into()),
        title: "Nộp báo cáo".into(),
        body: Some("Bản nháp".into()),
        fire_at: fire_1.clone(),
        snoozed_from: None,
        status: ReminderStatus::Scheduled,
        popup_acked: false,
        target_kind: Some(ReminderTargetKind::Task),
        target_id: Some("t1".into()),
        created_at: "2026-11-30T08:00:00.000Z".into(),
        updated_at: "2026-11-30T08:00:00.000Z".into(),
    };
    let r2 = ReminderItem {
        id: "r2".into(),
        source_key: Some("task:t2".into()),
        title: "Họp nhóm".into(),
        body: None,
        fire_at: fire_2.clone(),
        snoozed_from: None,
        status: ReminderStatus::Scheduled,
        popup_acked: false,
        target_kind: Some(ReminderTargetKind::Page),
        target_id: Some("p2".into()),
        created_at: "2026-11-30T08:05:00.000Z".into(),
        updated_at: "2026-11-30T08:05:00.000Z".into(),
    };

    cache.upsert_reminder(&r1).await.unwrap();
    cache.upsert_reminder(&r2).await.unwrap();

    assert_eq!(
        cache.find_by_source_key("task:t1").await.unwrap(),
        Some(r1.clone())
    );
    assert_eq!(cache.find_by_source_key("missing").await.unwrap(), None);
    assert_eq!(cache.get_reminder("r2").await.unwrap(), Some(r2.clone()));
    assert_eq!(cache.get_reminder("missing").await.unwrap(), None);

    // Updating an existing row in place keeps the same id.
    let mut r1_updated = r1.clone();
    r1_updated.title = "Nộp báo cáo Q4".into();
    r1_updated.updated_at = "2026-11-30T08:30:00.000Z".into();
    cache.upsert_reminder(&r1_updated).await.unwrap();

    let found_updated = cache.find_by_source_key("task:t1").await.unwrap().unwrap();
    assert_eq!(found_updated.id, "r1");
    assert_eq!(found_updated, r1_updated);
    assert_eq!(cache.list_active().await.unwrap().len(), 2);

    // UTC due filtering & ordering (also checking offset normalization).
    let due_11 = cache
        .list_due_scheduled("2026-11-30T11:00:00.000Z")
        .await
        .unwrap();
    assert_eq!(due_11.len(), 1);
    assert_eq!(due_11[0].id, "r1");

    let due_offset = cache
        .list_due_scheduled("2026-11-30T19:00:00+07:00")
        .await
        .unwrap();
    assert_eq!(
        due_offset.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
        vec!["r1", "r2"]
    );
    assert_eq!(
        cache.next_scheduled_fire_at().await.unwrap().as_deref(),
        Some("2026-11-30T10:00:00.000Z")
    );

    // Active list excludes Dismissed; prune_dismissed_before removes only older dismissed rows.
    let fired = ReminderItem {
        id: "f1".into(),
        source_key: None,
        title: "Đã kêu".into(),
        body: None,
        fire_at: "2026-11-30T09:00:00.000Z".into(),
        snoozed_from: None,
        status: ReminderStatus::Fired,
        popup_acked: true,
        target_kind: None,
        target_id: None,
        created_at: "2026-11-30T07:00:00.000Z".into(),
        updated_at: "2026-11-30T09:00:00.000Z".into(),
    };
    let d_old = ReminderItem {
        id: "d_old".into(),
        source_key: None,
        title: "Cũ 35 ngày".into(),
        body: None,
        fire_at: "2026-10-01T00:00:00.000Z".into(),
        snoozed_from: None,
        status: ReminderStatus::Dismissed,
        popup_acked: true,
        target_kind: None,
        target_id: None,
        created_at: "2026-10-01T00:00:00.000Z".into(),
        updated_at: "2026-10-01T00:00:00.000Z".into(),
    };
    let d_recent = ReminderItem {
        id: "d_recent".into(),
        source_key: None,
        title: "Mới 5 ngày".into(),
        body: None,
        fire_at: "2026-11-25T00:00:00.000Z".into(),
        snoozed_from: None,
        status: ReminderStatus::Dismissed,
        popup_acked: true,
        target_kind: None,
        target_id: None,
        created_at: "2026-11-25T00:00:00.000Z".into(),
        updated_at: "2026-11-25T00:00:00.000Z".into(),
    };
    cache.upsert_reminder(&fired).await.unwrap();
    cache.upsert_reminder(&d_old).await.unwrap();
    cache.upsert_reminder(&d_recent).await.unwrap();

    let active_ids: Vec<String> = cache
        .list_active()
        .await
        .unwrap()
        .into_iter()
        .map(|r| r.id)
        .collect();
    assert_eq!(active_ids, vec!["f1", "r1", "r2"]);

    let recent_history: Vec<String> = cache
        .list_recent_dismissed(10)
        .await
        .unwrap()
        .into_iter()
        .map(|r| r.id)
        .collect();
    assert_eq!(recent_history, vec!["d_recent", "d_old"]);
    let capped_history: Vec<String> = cache
        .list_recent_dismissed(1)
        .await
        .unwrap()
        .into_iter()
        .map(|r| r.id)
        .collect();
    assert_eq!(capped_history, vec!["d_recent"]);

    let due_still_scheduled_only: Vec<String> = cache
        .list_due_scheduled("2026-11-30T11:00:00.000Z")
        .await
        .unwrap()
        .into_iter()
        .map(|r| r.id)
        .collect();
    assert_eq!(due_still_scheduled_only, vec!["r1"]);

    // Strict `<` cutoff & offset normalization on prune_dismissed_before.
    assert_eq!(
        cache
            .prune_dismissed_before("2026-11-25T07:00:00+07:00")
            .await
            .unwrap(),
        1
    );
    assert_eq!(cache.get_reminder("d_old").await.unwrap(), None);
    assert_eq!(cache.get_reminder("d_recent").await.unwrap(), Some(d_recent));
    assert_eq!(cache.get_reminder("f1").await.unwrap(), Some(fired));

    assert!(cache.delete_by_source_key("task:t1").await.unwrap());
    assert!(!cache.delete_by_source_key("task:t1").await.unwrap());
    assert_eq!(cache.get_reminder("r1").await.unwrap(), None);

    cache.delete_reminder("r2").await.unwrap();
    assert_eq!(cache.get_reminder("r2").await.unwrap(), None);
    assert_eq!(cache.next_scheduled_fire_at().await.unwrap(), None);
}

#[tokio::test]
async fn sqlite_cache_rebuild_preserves_reminders() {
    let tmp = TempDir::new().unwrap();
    let (svc, _, cache) = make_service(tmp.path());

    let page = svc.create_page("Ghi chú nhắc việc", "root").await.unwrap();
    let item = ReminderItem {
        id: "rem_rebuild".into(),
        source_key: Some(format!("page:{}", page.id)),
        title: "Kiểm tra lại tài liệu".into(),
        body: Some("Sau khi rebuild cache".into()),
        fire_at: "2026-11-30T15:00:00.000Z".into(),
        snoozed_from: None,
        status: ReminderStatus::Scheduled,
        popup_acked: false,
        target_kind: Some(ReminderTargetKind::Page),
        target_id: Some(page.id.clone()),
        created_at: "2026-11-30T10:00:00.000Z".into(),
        updated_at: "2026-11-30T10:00:00.000Z".into(),
    };
    cache.upsert_reminder(&item).await.unwrap();

    let stats = cache.rebuild().await.unwrap();
    assert_eq!(stats.count, 1);
    assert_eq!(cache.get_reminder(&item.id).await.unwrap(), Some(item));
}

#[tokio::test]
async fn sqlite_reminders_schema_survives_reopen() {
    let tmp = TempDir::new().unwrap();
    let item = ReminderItem {
        id: "rem_persist".into(),
        source_key: Some("task:persist_1".into()),
        title: "Báo cáo cuối tháng".into(),
        body: Some("Kiểm tra số liệu".into()),
        fire_at: "2026-11-30T16:30:00.000Z".into(),
        snoozed_from: Some("2026-11-30T16:00:00.000Z".into()),
        status: ReminderStatus::Missed,
        popup_acked: true,
        target_kind: Some(ReminderTargetKind::Task),
        target_id: Some("persist_1".into()),
        created_at: "2026-11-30T09:00:00.000Z".into(),
        updated_at: "2026-11-30T16:31:00.000Z".into(),
    };

    {
        let cache = SqliteIndexCache::open(tmp.path()).unwrap();
        cache.upsert_reminder(&item).await.unwrap();
    }

    let reopened = SqliteIndexCache::open(tmp.path()).unwrap();
    let loaded = reopened.get_reminder(&item.id).await.unwrap().unwrap();
    assert_eq!(loaded, item);
}

#[tokio::test]
async fn fs_task_store_crud_and_rejects_unsafe_filenames() {
    let tmp = TempDir::new().unwrap();
    let store = FsTaskStore::new(tmp.path());

    // Missing tasks/ directory returns empty list & Ok(None) on read, Ok(false) on delete.
    assert!(store.list_task_files().await.unwrap().is_empty());
    assert_eq!(store.read_task("missing_a1b2.md").await.unwrap(), None);
    assert!(!store.delete_task("missing_a1b2.md").await.unwrap());

    // Unsafe filenames must be rejected with DomainError::Validation across read/write/delete.
    let unsafe_names = [
        "",
        "   ",
        " lead_a1b2.md",
        "trail_a1b2.md ",
        ".hidden_a1b2.md",
        ".md",
        "draft.tmp-123.md",
        "sub/task_a1b2.md",
        "sub\\task_a1b2.md",
        "../evil_a1b2.md",
        "evil..name.md",
        "col:on_a1b2.md",
        "C:drive_a1b2.md",
        "bad\0name.md",
        "not-markdown.txt",
        "no-extension",
        ".",
        "..",
    ];
    for bad in unsafe_names {
        assert_eq!(
            store.read_task(bad).await.unwrap_err().code(),
            "VALIDATION",
            "expected read_task({bad:?}) to return Validation"
        );
        assert_eq!(
            store.write_task(bad, "x").await.unwrap_err().code(),
            "VALIDATION",
            "expected write_task({bad:?}) to return Validation"
        );
        assert_eq!(
            store.delete_task(bad).await.unwrap_err().code(),
            "VALIDATION",
            "expected delete_task({bad:?}) to return Validation"
        );
    }

    // Write & read valid task markdown files.
    let raw_b = "---\nid: b222\ntitle: Việc B\nstatus: todo\ncreated: 2026-11-30T08:00:00Z\nupdated: 2026-11-30T08:00:00Z\n---\nGhi chú B\n";
    let raw_a = "---\nid: a111\ntitle: Việc A\nstatus: todo\ncreated: 2026-11-30T08:00:00Z\nupdated: 2026-11-30T08:00:00Z\n---\nGhi chú A\n";
    store.write_task("viec-b_b222.md", raw_b).await.unwrap();
    store.write_task("viec-a_a111.md", raw_a).await.unwrap();

    assert_eq!(
        store.read_task("viec-a_a111.md").await.unwrap().as_deref(),
        Some(raw_a)
    );

    // Non-.md files, dotfiles, .tmp- files, and subdirectories under tasks/ must be ignored when listing.
    let tasks_dir = tmp.path().join("tasks");
    fs::write(tasks_dir.join(".hidden.md"), "ignored").unwrap();
    fs::write(tasks_dir.join("viec-a_a111.md.tmp-999"), "ignored").unwrap();
    fs::write(tasks_dir.join("viec-a.tmp-1.md"), "ignored").unwrap();
    fs::write(tasks_dir.join("notes.txt"), "ignored").unwrap();
    fs::create_dir_all(tasks_dir.join("nested.md")).unwrap();

    let listed = store.list_task_files().await.unwrap();
    assert_eq!(listed, vec!["viec-a_a111.md", "viec-b_b222.md"]);

    // Delete removes file and returns true, subsequent delete returns false.
    assert!(store.delete_task("viec-a_a111.md").await.unwrap());
    assert!(!store.delete_task("viec-a_a111.md").await.unwrap());
    assert_eq!(store.read_task("viec-a_a111.md").await.unwrap(), None);
    assert_eq!(store.list_task_files().await.unwrap(), vec!["viec-b_b222.md"]);
}

#[tokio::test]
async fn sqlite_task_index_crud_filters_ordering_and_rebuild_preserves_reminders() {
    let tmp = TempDir::new().unwrap();
    let cache = Arc::new(SqliteIndexCache::open(tmp.path()).unwrap());
    let task_store = Arc::new(FsTaskStore::new(tmp.path()));
    let page_store = Arc::new(FsPageStore::new(tmp.path()));

    let page_svc = PageService::new(
        page_store.clone(),
        page_store,
        cache.clone(),
        Arc::new(SystemClock),
        Arc::new(RandomIdGenerator),
    );
    let page_a = page_svc.create_page("Dự án Alpha", "root").await.unwrap();

    let task_svc = TaskService::new(
        task_store.clone(),
        cache.clone(),
        Arc::new(SystemClock),
        Arc::new(RandomIdGenerator),
    );

    // Seed reminder that must survive both rebuild_tasks and full IndexCache::rebuild.
    let reminder = ReminderItem {
        id: "rem_keep".into(),
        source_key: Some("task:keep".into()),
        title: "Nhắc giữ lại".into(),
        body: None,
        fire_at: "2026-12-01T09:00:00.000Z".into(),
        snoozed_from: None,
        status: ReminderStatus::Scheduled,
        popup_acked: false,
        target_kind: Some(ReminderTargetKind::Task),
        target_id: Some("keep".into()),
        created_at: "2026-11-30T08:00:00.000Z".into(),
        updated_at: "2026-11-30T08:00:00.000Z".into(),
    };
    cache.upsert_reminder(&reminder).await.unwrap();

    // Insert tasks via TaskIndexCache directly to test deterministic ordering and filters.
    let t_done_early = TaskItem {
        id: "t_done".into(),
        file_name: "da-xong_t_done.md".into(),
        title: "Đã xong sớm".into(),
        status: TaskStatus::Done,
        due_date: Some("2026-12-01".into()),
        due_time: Some("08:00".into()),
        reminder_at: None,
        repeat: None,
        page_id: Some(page_a.id.clone()),
        notes: "Hoàn thành".into(),
        completed_at: Some("2026-11-30T10:00:00.000Z".into()),
        created: "2026-11-30T07:00:00.000Z".into(),
        updated: "2026-11-30T10:00:00.000Z".into(),
    };
    let t_todo_dated_no_time = TaskItem {
        id: "t_d1_notime".into(),
        file_name: "viec-ngay-1-khong-gio_t_d1_notime.md".into(),
        title: "Việc ngày 1 không giờ".into(),
        status: TaskStatus::Todo,
        due_date: Some("2026-12-01".into()),
        due_time: None,
        reminder_at: None,
        repeat: None,
        page_id: Some(page_a.id.clone()),
        notes: String::new(),
        completed_at: None,
        created: "2026-11-30T07:01:00.000Z".into(),
        updated: "2026-11-30T07:01:00.000Z".into(),
    };
    let t_todo_dated_timed = TaskItem {
        id: "t_d1_0930".into(),
        file_name: "viec-ngay-1-0930_t_d1_0930.md".into(),
        title: "Việc ngày 1 lúc 09:30".into(),
        status: TaskStatus::Todo,
        due_date: Some("2026-12-01".into()),
        due_time: Some("09:30".into()),
        reminder_at: Some("2026-12-01T02:00:00.000Z".into()),
        repeat: None,
        page_id: Some(page_a.id.clone()),
        notes: "Chi tiết".into(),
        completed_at: None,
        created: "2026-11-30T07:02:00.000Z".into(),
        updated: "2026-11-30T07:02:00.000Z".into(),
    };
    let t_todo_later = TaskItem {
        id: "t_d5".into(),
        file_name: "viec-ngay-5_t_d5.md".into(),
        title: "Việc ngày 5".into(),
        status: TaskStatus::Todo,
        due_date: Some("2026-12-05".into()),
        due_time: Some("14:00".into()),
        reminder_at: None,
        repeat: None,
        page_id: Some("other_page".into()),
        notes: String::new(),
        completed_at: None,
        created: "2026-11-30T07:03:00.000Z".into(),
        updated: "2026-11-30T07:03:00.000Z".into(),
    };
    let t_todo_undated = TaskItem {
        id: "t_undated".into(),
        file_name: "viec-khong-han_t_undated.md".into(),
        title: "Việc không hạn".into(),
        status: TaskStatus::Todo,
        due_date: None,
        due_time: None,
        reminder_at: None,
        repeat: None,
        page_id: Some(page_a.id.clone()),
        notes: String::new(),
        completed_at: None,
        created: "2026-11-30T07:04:00.000Z".into(),
        updated: "2026-11-30T07:04:00.000Z".into(),
    };

    for item in [
        &t_done_early,
        &t_todo_undated,
        &t_todo_dated_no_time,
        &t_todo_later,
        &t_todo_dated_timed,
    ] {
        cache.upsert_task(item).await.unwrap();
    }

    assert_eq!(
        cache.get_task("t_d1_0930").await.unwrap(),
        Some(t_todo_dated_timed.clone())
    );
    assert_eq!(cache.get_task("missing").await.unwrap(), None);

    // Ordering: todo before done; dated before undated; due_date ASC; timed before untimed; due_time ASC.
    let all_ids: Vec<String> = cache
        .list_tasks(&TaskFilter::default())
        .await
        .unwrap()
        .into_iter()
        .map(|t| t.id)
        .collect();
    assert_eq!(
        all_ids,
        vec!["t_d1_0930", "t_d1_notime", "t_d5", "t_undated", "t_done"]
    );

    // Date range with include_undated = None (defaults to excluding undated when bounds set).
    let range_dated_only: Vec<String> = cache
        .list_tasks(&TaskFilter {
            from_date: Some("2026-12-01".into()),
            to_date: Some("2026-12-03".into()),
            include_undated: None,
            ..Default::default()
        })
        .await
        .unwrap()
        .into_iter()
        .map(|t| t.id)
        .collect();
    assert_eq!(range_dated_only, vec!["t_d1_0930", "t_d1_notime", "t_done"]);

    // Date range with include_undated = Some(true) + page_id (trimmed) + status = Todo.
    let range_with_undated: Vec<String> = cache
        .list_tasks(&TaskFilter {
            status: Some(TaskStatus::Todo),
            page_id: Some(format!("  {}  ", page_a.id)),
            from_date: Some("2026-12-01".into()),
            to_date: Some("2026-12-03".into()),
            include_undated: Some(true),
        })
        .await
        .unwrap()
        .into_iter()
        .map(|t| t.id)
        .collect();
    assert_eq!(
        range_with_undated,
        vec!["t_d1_0930", "t_d1_notime", "t_undated"]
    );

    // Unbounded date range with include_undated = Some(false) excludes undated tasks.
    let dated_only_no_bounds: Vec<String> = cache
        .list_tasks(&TaskFilter {
            status: Some(TaskStatus::Todo),
            include_undated: Some(false),
            ..Default::default()
        })
        .await
        .unwrap()
        .into_iter()
        .map(|t| t.id)
        .collect();
    assert_eq!(dated_only_no_bounds, vec!["t_d1_0930", "t_d1_notime", "t_d5"]);

    assert!(cache.delete_task("t_d5").await.unwrap());
    assert!(!cache.delete_task("t_d5").await.unwrap());

    // Now test disk scanning + deduplication + rebuild_tasks + full IndexCache::rebuild.
    // Create two real tasks via TaskService (writes tasks/*.md + upserts cache)
    let disk_t1 = task_svc
        .create_task(CreateTaskInput {
            title: "Đọc tài liệu".into(),
            due_date: Some("2026-12-02".into()),
            page_id: Some(page_a.id.clone()),
            notes: Some("Chương 1".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    let disk_t2 = task_svc
        .create_task(CreateTaskInput {
            title: "Viết kiểm thử".into(),
            due_date: Some("2026-12-03".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    task_svc
        .update_task(
            &disk_t2.id,
            UpdateTaskInput {
                status: Some(TaskStatus::Done),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    // Add a duplicate-ID non-canonical file (older/non-canonical) and a corrupt/temp/dotfile under tasks/
    let tasks_dir = tmp.path().join("tasks");
    fs::write(
        tasks_dir.join(format!("ban-sao-khong-chuan_{}.md", disk_t1.id)),
        format!(
            "---\nid: '{}'\ntitle: Đọc tài liệu\nstatus: todo\ncreated: 2026-11-30T08:00:00.000Z\nupdated: 2099-01-01T00:00:00.000Z\n---\nBản không chuẩn\n",
            disk_t1.id
        ),
    )
    .unwrap();
    fs::write(tasks_dir.join("hong_bad1.md"), "---\nid: [broken\n---\n").unwrap();
    fs::write(
        tasks_dir.join(".hidden_ign1.md"),
        "---\nid: ign1\ntitle: Hidden\ncreated: 2026-11-30T08:00:00Z\nupdated: 2026-11-30T08:00:00Z\n---\n",
    )
    .unwrap();
    fs::write(
        tasks_dir.join("temp.tmp-123.md"),
        "---\nid: ign2\ntitle: Temp\ncreated: 2026-11-30T08:00:00Z\nupdated: 2026-11-30T08:00:00Z\n---\n",
    )
    .unwrap();

    // Wipe stale memory-only rows via rebuild_tasks; only disk tasks (2 unique IDs) remain, canonical wins.
    let rebuilt_count = cache.rebuild_tasks().await.unwrap();
    assert_eq!(rebuilt_count, 2);

    let after_task_rebuild = cache.list_tasks(&TaskFilter::default()).await.unwrap();
    assert_eq!(after_task_rebuild.len(), 2);
    assert_eq!(after_task_rebuild[0].id, disk_t1.id);
    assert_eq!(after_task_rebuild[0].file_name, disk_t1.file_name);
    assert_eq!(after_task_rebuild[0].notes, "Chương 1");
    assert_eq!(after_task_rebuild[1].id, disk_t2.id);
    assert_eq!(after_task_rebuild[1].status, TaskStatus::Done);

    // Mutate SQLite tasks stale row, then run full IndexCache::rebuild() -> rebuilds pages AND tasks while preserving reminders!
    cache.delete_task(&disk_t1.id).await.unwrap();
    assert_eq!(cache.list_tasks(&TaskFilter::default()).await.unwrap().len(), 1);

    let stats = cache.rebuild().await.unwrap();
    assert_eq!(stats.count, 1); // 1 page
    assert_eq!(cache.list_tasks(&TaskFilter::default()).await.unwrap().len(), 2);
    assert_eq!(
        cache.get_task(&disk_t1.id).await.unwrap().unwrap().file_name,
        disk_t1.file_name
    );
    assert_eq!(cache.get_reminder(&reminder.id).await.unwrap(), Some(reminder));
}

#[test]
fn workspace_watcher_initializes_tasks_directory() {
    let tmp = TempDir::new().unwrap();
    let _watcher = WorkspaceWatcher::start(tmp.path(), |_| {}).unwrap();
    assert!(tmp.path().join("pages").is_dir());
    assert!(tmp.path().join(".trash").is_dir());
    assert!(tmp.path().join("tasks").is_dir());
}

#[tokio::test]
async fn sqlite_tasks_repeat_roundtrip_and_legacy_migration() {
    let tmp = TempDir::new().unwrap();
    fs::create_dir_all(tmp.path().join(".mize")).unwrap();
    let db_path = tmp.path().join(".mize").join("cache.db");

    // Seed a legacy `tasks` table without `repeat` column
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE tasks (
                id TEXT PRIMARY KEY,
                file_name TEXT NOT NULL UNIQUE,
                title TEXT NOT NULL,
                title_folded TEXT NOT NULL,
                status TEXT NOT NULL,
                due_date TEXT,
                due_time TEXT,
                reminder_at TEXT,
                page_id TEXT,
                notes TEXT NOT NULL DEFAULT '',
                completed_at TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );",
        )
        .unwrap();
    }

    // Reopen through SqliteIndexCache -> migrates `repeat` column automatically
    let cache = SqliteIndexCache::open(tmp.path()).unwrap();
    let task = TaskItem {
        id: "rec_1".into(),
        file_name: "tap-the-duc_rec_1.md".into(),
        title: "Tập thể dục".into(),
        status: TaskStatus::Todo,
        due_date: Some("2026-12-01".into()),
        due_time: Some("07:00".into()),
        reminder_at: None,
        repeat: Some(TaskRepeat::Daily),
        page_id: None,
        notes: String::new(),
        completed_at: None,
        created: "2026-12-01T00:00:00.000Z".into(),
        updated: "2026-12-01T00:00:00.000Z".into(),
    };
    cache.upsert_task(&task).await.unwrap();
    let loaded = cache.get_task("rec_1").await.unwrap().unwrap();
    assert_eq!(loaded.repeat, Some(TaskRepeat::Daily));
}

#[tokio::test]
async fn sqlite_is_template_migration_rebuild_and_copy_assets() {
    use chrono::NaiveDate;

    let tmp = TempDir::new().unwrap();
    fs::create_dir_all(tmp.path().join(".mize")).unwrap();
    let db_path = tmp.path().join(".mize").join("cache.db");

    // Seed a legacy `pages` table without `is_template` column
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE pages (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                title_folded TEXT NOT NULL,
                folder TEXT NOT NULL UNIQUE,
                parent_id TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                icon TEXT,
                no_sync INTEGER NOT NULL DEFAULT 0
            );",
        )
        .unwrap();
    }

    let (svc, fs_pages, cache) = make_service(tmp.path());
    let tpl = svc.create_page("Mẫu Sơ đồ", "root").await.unwrap();
    svc.set_is_template(&tpl.id, true).await.unwrap();
    svc.update_body(&tpl.id, "![Ảnh mẫu](./assets/diagram.png)\nNgày {{date}}")
        .await
        .unwrap();

    // Put an asset inside the custom template's ./assets directory
    let tpl_assets = tmp.path().join("pages").join(&tpl.folder).join("assets");
    fs::create_dir_all(&tpl_assets).unwrap();
    fs::write(tpl_assets.join("diagram.png"), b"png-bytes").unwrap();

    // Create new page from custom template -> copies asset & keeps regular is_template = false
    let created = svc
        .create_from_template(
            &CreateFromTemplateInput {
                kind: TemplateSourceKind::Custom,
                template_id: tpl.id.clone(),
                parent_id: "root".to_string(),
                title: Some("Bản mới".to_string()),
                local_date: Some("2026-12-01".to_string()),
                week_label: None,
            },
            NaiveDate::from_ymd_opt(2026, 12, 1).unwrap(),
        )
        .await
        .unwrap();
    assert!(!created.is_template);
    let copied_asset = tmp
        .path()
        .join("pages")
        .join(&created.folder)
        .join("assets")
        .join("diagram.png");
    assert!(copied_asset.is_file());
    assert_eq!(fs::read(copied_asset).unwrap(), b"png-bytes");

    // save_page_as_template clones regular page + its ./assets directory without modifying original
    let reg = svc.create_page("Ghi chú Có Ảnh", "root").await.unwrap();
    let reg_assets = tmp.path().join("pages").join(&reg.folder).join("assets");
    fs::create_dir_all(&reg_assets).unwrap();
    fs::write(reg_assets.join("cover.png"), b"cover-bytes").unwrap();
    let cloned_tpl = svc.save_page_as_template(&reg.id).await.unwrap();
    assert!(cloned_tpl.is_template);
    assert!(!cache.get_page_meta(&reg.id).await.unwrap().unwrap().is_template);
    let cloned_asset = tmp
        .path()
        .join("pages")
        .join(&cloned_tpl.folder)
        .join("assets")
        .join("cover.png");
    assert!(cloned_asset.is_file());
    assert_eq!(fs::read(cloned_asset).unwrap(), b"cover-bytes");

    // Rebuild index preserves `is_template` from frontmatter
    let stats = cache.rebuild().await.unwrap();
    assert_eq!(stats.count, 4);
    let reloaded_tpl = cache.get_page_meta(&tpl.id).await.unwrap().unwrap();
    assert!(reloaded_tpl.is_template);
    let reloaded_created = cache.get_page_meta(&created.id).await.unwrap().unwrap();
    assert!(!reloaded_created.is_template);
    assert!(fs_pages.read_page(&tpl.folder).await.unwrap().is_some());
}
