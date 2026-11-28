use std::fs;
use std::path::Path;
use std::sync::Arc;

use tempfile::TempDir;

use mize_app::{InMemorySecretStore, MizeApp, NoopEventSink, SECRET_AI_API_KEY};
use mize_domain::{AiSettingsPatch, SecretStore, SettingsPatch};

fn copy_dir(src: &Path, dst: &Path) {
    fs::create_dir_all(dst).unwrap();
    for ent in fs::read_dir(src).unwrap() {
        let ent = ent.unwrap();
        let target = dst.join(ent.file_name());
        if ent.file_type().unwrap().is_dir() {
            copy_dir(&ent.path(), &target);
        } else {
            fs::copy(ent.path(), target).unwrap();
        }
    }
}

#[tokio::test]
async fn write_lock_prevents_lost_updates_under_concurrency() {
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

    let mut handles = Vec::new();
    for i in 0..20 {
        let app_c = app.clone();
        handles.push(tokio::spawn(async move {
            let p = app_c
                .create_page(&format!("Trang đồng thời {i}"), "root")
                .await
                .unwrap();
            app_c
                .update_body(&p.id, &format!("Nội dung của trang {i}"))
                .await
                .unwrap();
        }));
    }
    for h in handles {
        h.await.unwrap();
    }

    let view = app.list_pages(None).await.unwrap();
    assert_eq!(view.pages.len(), 20);
}

#[tokio::test]
async fn v1_settings_secret_migrates_to_secret_store_and_never_leaks() {
    let tmp = TempDir::new().unwrap();
    fs::write(
        tmp.path().join("settings.json"),
        r#"{"version":1,"ai":{"baseUrl":"https://openrouter.ai/api/v1","apiKey":"sk-secret-123","model":"gpt-4o"},"dataDir":""}"#,
    )
    .unwrap();

    let secrets = Arc::new(InMemorySecretStore::new());
    let app = MizeApp::open(tmp.path(), secrets.clone(), Arc::new(NoopEventSink))
        .await
        .unwrap();

    // Secret migrated out of settings.json into SecretStore
    assert_eq!(
        secrets.get(SECRET_AI_API_KEY).await.unwrap().as_deref(),
        Some("sk-secret-123")
    );
    let rewritten = fs::read_to_string(tmp.path().join("settings.json")).unwrap();
    assert!(!rewritten.contains("sk-secret-123"));

    let pub_s = app.get_settings().await.unwrap();
    assert!(pub_s.ai_key_configured);
    assert_eq!(pub_s.ai.model, "gpt-4o");

    // Patching apiKey to empty clears secret
    let cleared = app
        .save_settings(SettingsPatch {
            ai: Some(AiSettingsPatch {
                base_url: None,
                api_key: Some(String::new()),
                model: None,
            }),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(!cleared.ai_key_configured);
    assert_eq!(secrets.get(SECRET_AI_API_KEY).await.unwrap(), None);
}

#[tokio::test]
async fn live_switch_data_dir_loads_other_workspace() {
    let cfg = TempDir::new().unwrap();
    let dir_a = TempDir::new().unwrap();
    let dir_b = TempDir::new().unwrap();

    let app = MizeApp::open(
        cfg.path(),
        Arc::new(InMemorySecretStore::new()),
        Arc::new(NoopEventSink),
    )
    .await
    .unwrap();

    app.save_settings(SettingsPatch {
        data_dir: Some(dir_a.path().to_string_lossy().to_string()),
        ..Default::default()
    })
    .await
    .unwrap();
    app.create_page("Trong A", "root").await.unwrap();

    app.save_settings(SettingsPatch {
        data_dir: Some(dir_b.path().to_string_lossy().to_string()),
        ..Default::default()
    })
    .await
    .unwrap();
    assert!(app.list_pages(None).await.unwrap().pages.is_empty());
    app.create_page("Trong B", "root").await.unwrap();
    assert_eq!(app.list_pages(None).await.unwrap().pages.len(), 1);
}

#[tokio::test]
async fn smoke_test_loads_copy_of_real_repo_seed_pages() {
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    let seed_pages = repo_root.join("pages");
    if !seed_pages.is_dir() {
        return;
    }

    let tmp = TempDir::new().unwrap();
    copy_dir(&seed_pages, &tmp.path().join("pages"));

    let app = MizeApp::open(
        tmp.path(),
        Arc::new(InMemorySecretStore::new()),
        Arc::new(NoopEventSink),
    )
    .await
    .unwrap();

    let view = app.list_pages(None).await.unwrap();
    assert!(view.pages.len() >= 6);
    let hits = app.search_content("ke hoach", 20).await.unwrap();
    assert!(!hits.is_empty());
}
