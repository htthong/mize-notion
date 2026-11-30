use std::fs;
use std::io::Cursor;
use std::sync::Arc;

use image::{ImageBuffer, ImageFormat, Rgba};
use tempfile::TempDir;

use mize_domain::{
    AssetRef, CachedDocumentPage, ChatFileCachePort, ChatMessageRecord, IndexCache, MatchIn,
    MediaInput, MediaMaintenance, MediaStore, PageService, PageStore, RandomIdGenerator,
    SyncFileRecord, SyncStateStore, SystemClock, TrashStore,
};
use mize_storage::{
    FsChatFileCache, FsMediaStore, FsPageStore, SqliteIndexCache, MEDIA_MAX_BYTES,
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
