use std::fs;
use std::sync::{Arc, Mutex};

use chrono::{Duration, SecondsFormat, Utc};
use tempfile::TempDir;

use mize_app::{InMemorySecretStore, MizeApp, NoopEventSink};
use mize_domain::task_frontmatter::parse_task;
use mize_domain::{
    AppEvent, CreateTaskInput, EventSink, ReminderStatus, ReminderTargetKind, SettingsPatch,
    TaskFilter, TaskRepeat, TaskStatus, UpdateTaskInput,
};

#[derive(Default)]
struct SpySink {
    events: Mutex<Vec<AppEvent>>,
}

impl SpySink {
    fn take_events(&self) -> Vec<AppEvent> {
        std::mem::take(&mut *self.events.lock().unwrap())
    }
}

impl EventSink for SpySink {
    fn emit(&self, event: AppEvent) {
        self.events.lock().unwrap().push(event);
    }
}

fn iso_offset(delta: Duration) -> String {
    (Utc::now() + delta).to_rfc3339_opts(SecondsFormat::Millis, true)
}

#[tokio::test]
async fn task_crud_persists_markdown_files_and_filters_by_date_and_page() {
    let tmp = TempDir::new().unwrap();
    let sink = Arc::new(SpySink::default());
    let app = MizeApp::open(tmp.path(), Arc::new(InMemorySecretStore::new()), sink.clone())
        .await
        .unwrap();

    let page = app.create_page("Dự án Alpha", "root").await.unwrap();
    let _ = sink.take_events();

    let t_page_today = app
        .create_task(CreateTaskInput {
            title: "Chuẩn bị báo cáo".to_string(),
            due_date: Some("2026-12-01".to_string()),
            due_time: Some("09:30".to_string()),
            reminder_at: None,
            page_id: Some(page.id.clone()),
            notes: Some("Kiểm tra số liệu quý 4".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();

    let t_other_day = app
        .create_task(CreateTaskInput {
            title: "Họp tuần".to_string(),
            due_date: Some("2026-12-03".to_string()),
            due_time: None,
            reminder_at: None,
            page_id: None,
            notes: None,
            ..Default::default()
        })
        .await
        .unwrap();

    let t_undated = app
        .create_task(CreateTaskInput {
            title: "Ý tưởng mới".to_string(),
            due_date: None,
            due_time: None,
            reminder_at: None,
            page_id: Some(page.id.clone()),
            notes: Some("Ghi chú không ngày".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();

    let events = sink.take_events();
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(e, AppEvent::TasksChanged))
            .count(),
        3
    );
    assert!(!events
        .iter()
        .any(|e| matches!(e, AppEvent::NotificationsChanged)));

    // Disk persistence
    for task in [&t_page_today, &t_other_day, &t_undated] {
        let disk_path = tmp.path().join("tasks").join(&task.file_name);
        assert!(disk_path.is_file(), "missing task file: {:?}", disk_path);
        let raw = fs::read_to_string(&disk_path).unwrap();
        let (fm, _) = parse_task(&raw).unwrap();
        assert_eq!(fm.id, task.id);
        assert_eq!(fm.title, task.title);
    }

    assert_eq!(
        app.get_task(&t_page_today.id).await.unwrap().as_ref(),
        Some(&t_page_today)
    );

    // Filter: all
    let all = app.list_tasks(TaskFilter::default()).await.unwrap();
    assert_eq!(all.len(), 3);

    // Filter: by page_id
    let by_page = app
        .list_tasks(TaskFilter {
            page_id: Some(page.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(by_page.len(), 2);
    assert!(by_page.iter().any(|t| t.id == t_page_today.id));
    assert!(by_page.iter().any(|t| t.id == t_undated.id));

    // Filter: exact date excluding undated
    let day_only = app
        .list_tasks(TaskFilter {
            from_date: Some("2026-12-01".to_string()),
            to_date: Some("2026-12-01".to_string()),
            include_undated: Some(false),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(day_only.len(), 1);
    assert_eq!(day_only[0].id, t_page_today.id);

    // Filter: exact date including undated
    let day_with_undated = app
        .list_tasks(TaskFilter {
            from_date: Some("2026-12-01".to_string()),
            to_date: Some("2026-12-01".to_string()),
            include_undated: Some(true),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(day_with_undated.len(), 2);

    // Update task
    let updated = app
        .update_task(
            &t_page_today.id,
            UpdateTaskInput {
                title: Some("Báo cáo đã cập nhật".to_string()),
                due_time: Some(None),
                notes: Some("Số liệu mới".to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(updated.title, "Báo cáo đã cập nhật");
    assert_eq!(updated.due_time, None);
    assert_eq!(updated.due_date.as_deref(), Some("2026-12-01"));
    assert_eq!(updated.notes, "Số liệu mới");
    assert!(sink
        .take_events()
        .iter()
        .any(|e| matches!(e, AppEvent::TasksChanged)));

    let disk_updated =
        fs::read_to_string(tmp.path().join("tasks").join(&updated.file_name)).unwrap();
    let (fm_upd, notes_upd) = parse_task(&disk_updated).unwrap();
    assert_eq!(fm_upd.title, "Báo cáo đã cập nhật");
    assert_eq!(fm_upd.due_time, None);
    assert_eq!(notes_upd, "Số liệu mới");

    // Delete task
    assert!(app.delete_task(&t_other_day.id).await.unwrap());
    assert!(!tmp.path().join("tasks").join(&t_other_day.file_name).exists());
    assert_eq!(app.get_task(&t_other_day.id).await.unwrap(), None);
    assert!(sink
        .take_events()
        .iter()
        .any(|e| matches!(e, AppEvent::TasksChanged)));

    // Deleting missing task returns false and emits no events
    assert!(!app.delete_task(&t_other_day.id).await.unwrap());
    assert!(sink.take_events().is_empty());
}

#[tokio::test]
async fn task_reminder_bridge_creates_removes_on_done_and_rearms_on_reopen() {
    let tmp = TempDir::new().unwrap();
    let sink = Arc::new(SpySink::default());
    let app = MizeApp::open(tmp.path(), Arc::new(InMemorySecretStore::new()), sink.clone())
        .await
        .unwrap();

    let page = app.create_page("Trang họp", "root").await.unwrap();
    let _ = sink.take_events();

    let fire_at = iso_offset(Duration::hours(2));
    let t1 = app
        .create_task(CreateTaskInput {
            title: "Gửi biên bản".to_string(),
            due_date: Some("2026-12-02".to_string()),
            due_time: Some("14:00".to_string()),
            reminder_at: Some(fire_at.clone()),
            page_id: Some(page.id.clone()),
            notes: Some("Dòng ghi chú đầu\nDòng hai".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();

    let events = sink.take_events();
    assert!(events.iter().any(|e| matches!(e, AppEvent::TasksChanged)));
    assert!(events
        .iter()
        .any(|e| matches!(e, AppEvent::NotificationsChanged)));

    let snap = app.notifications_snapshot().await.unwrap();
    assert_eq!(snap.scheduled.len(), 1);
    let r1 = &snap.scheduled[0];
    assert_eq!(r1.source_key.as_deref(), Some(format!("task:{}", t1.id).as_str()));
    assert_eq!(r1.title, "Gửi biên bản");
    assert_eq!(r1.body.as_deref(), Some("Trang: Trang họp"));
    assert_eq!(r1.target_kind, Some(ReminderTargetKind::Task));
    assert_eq!(r1.target_id.as_deref(), Some(t1.id.as_str()));
    assert_eq!(r1.fire_at, fire_at);

    // Notes-fallback body truncation at 120 chars
    let long_line = "a".repeat(150);
    let t2 = app
        .create_task(CreateTaskInput {
            title: "Đọc tài liệu".to_string(),
            reminder_at: Some(iso_offset(Duration::hours(3))),
            notes: Some(format!("\n   \n  {long_line}  \nDòng phụ")),
            ..Default::default()
        })
        .await
        .unwrap();

    let snap = app.notifications_snapshot().await.unwrap();
    let r2 = snap
        .scheduled
        .iter()
        .find(|r| r.target_id.as_deref() == Some(t2.id.as_str()))
        .expect("scheduled reminder for t2");
    let expected_body = format!("{}…", "a".repeat(120));
    assert_eq!(r2.body.as_deref(), Some(expected_body.as_str()));

    // Exact 120 UTF-8 chars is not truncated; missing page_id falls back to notes
    let exact_120_vi = "đ".repeat(120);
    let t3 = app
        .create_task(CreateTaskInput {
            title: "Đúng 120 ký tự".to_string(),
            reminder_at: Some(iso_offset(Duration::hours(4))),
            page_id: Some("missing-page-id".to_string()),
            notes: Some(exact_120_vi.clone()),
            ..Default::default()
        })
        .await
        .unwrap();

    let snap = app.notifications_snapshot().await.unwrap();
    let r3 = snap
        .scheduled
        .iter()
        .find(|r| r.target_id.as_deref() == Some(t3.id.as_str()))
        .expect("scheduled reminder for t3");
    assert_eq!(r3.body.as_deref(), Some(exact_120_vi.as_str()));
    assert!(app.delete_task(&t3.id).await.unwrap());

    // Mark t1 Done -> removes t1's reminder
    let _ = sink.take_events();
    let done = app.toggle_task(&t1.id, true).await.unwrap();
    assert_eq!(done.status, TaskStatus::Done);
    assert!(done.completed_at.is_some());

    let events = sink.take_events();
    assert!(events.iter().any(|e| matches!(e, AppEvent::TasksChanged)));
    assert!(events
        .iter()
        .any(|e| matches!(e, AppEvent::NotificationsChanged)));

    let snap = app.notifications_snapshot().await.unwrap();
    assert!(!snap
        .scheduled
        .iter()
        .chain(snap.unread.iter())
        .any(|r| r.source_key.as_deref() == Some(format!("task:{}", t1.id).as_str())));

    // Reopen t1 -> re-arms t1's reminder
    let _ = sink.take_events();
    let reopened = app.toggle_task(&t1.id, false).await.unwrap();
    assert_eq!(reopened.status, TaskStatus::Todo);
    assert!(reopened.completed_at.is_none());
    assert_eq!(reopened.reminder_at.as_deref(), Some(fire_at.as_str()));

    let events = sink.take_events();
    assert!(events.iter().any(|e| matches!(e, AppEvent::TasksChanged)));
    assert!(events
        .iter()
        .any(|e| matches!(e, AppEvent::NotificationsChanged)));

    let snap = app.notifications_snapshot().await.unwrap();
    let rearmed = snap
        .scheduled
        .iter()
        .find(|r| r.source_key.as_deref() == Some(format!("task:{}", t1.id).as_str()))
        .expect("re-armed reminder for t1");
    assert_eq!(rearmed.fire_at, fire_at);
    assert_eq!(rearmed.target_kind, Some(ReminderTargetKind::Task));
    assert_eq!(rearmed.target_id.as_deref(), Some(t1.id.as_str()));

    // Delete t2 -> removes t2's reminder
    assert!(app.delete_task(&t2.id).await.unwrap());
    let snap = app.notifications_snapshot().await.unwrap();
    assert!(!snap
        .scheduled
        .iter()
        .any(|r| r.target_id.as_deref() == Some(t2.id.as_str())));
}

#[tokio::test]
async fn task_snooze_preserved_across_title_edit_and_reconcile() {
    let tmp = TempDir::new().unwrap();
    let sink = Arc::new(SpySink::default());
    let app = MizeApp::open(tmp.path(), Arc::new(InMemorySecretStore::new()), sink.clone())
        .await
        .unwrap();

    let orig_fire = iso_offset(Duration::minutes(5));
    let task = app
        .create_task(CreateTaskInput {
            title: "Gọi khách hàng".to_string(),
            reminder_at: Some(orig_fire.clone()),
            notes: Some("Chuẩn bị hợp đồng".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();

    let rem = app
        .notifications_snapshot()
        .await
        .unwrap()
        .scheduled
        .into_iter()
        .find(|r| r.target_id.as_deref() == Some(task.id.as_str()))
        .unwrap();

    let snoozed_fire = iso_offset(Duration::minutes(30));
    let snoozed = app.snooze_reminder(&rem.id, &snoozed_fire).await.unwrap();
    assert_eq!(snoozed.fire_at, snoozed_fire);
    assert_eq!(snoozed.snoozed_from.as_deref(), Some(orig_fire.as_str()));

    // Editing title and notes without changing reminder_at preserves snoozed fire_at & snoozed_from
    let _ = sink.take_events();
    app.update_task(
        &task.id,
        UpdateTaskInput {
            title: Some("Gọi khách hàng VIP".to_string()),
            notes: Some("Kèm phụ lục mới".to_string()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let snap = app.notifications_snapshot().await.unwrap();
    assert_eq!(snap.scheduled.len(), 1);
    assert_eq!(snap.scheduled[0].title, "Gọi khách hàng VIP");
    assert_eq!(snap.scheduled[0].body.as_deref(), Some("Kèm phụ lục mới"));
    assert_eq!(snap.scheduled[0].fire_at, snoozed_fire);
    assert_eq!(
        snap.scheduled[0].snoozed_from.as_deref(),
        Some(orig_fire.as_str())
    );

    // Reconcile via rebuild_index is a no-op for already-synced snoozed reminder
    let _ = sink.take_events();
    app.rebuild_index().await.unwrap();
    let events = sink.take_events();
    assert!(events.iter().any(|e| matches!(e, AppEvent::TasksChanged)));
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, AppEvent::NotificationsChanged)),
        "no-op reconcile should not emit spurious NotificationsChanged"
    );

    let snap = app.notifications_snapshot().await.unwrap();
    assert_eq!(snap.scheduled.len(), 1);
    assert_eq!(snap.scheduled[0].fire_at, snoozed_fire);
    assert_eq!(
        snap.scheduled[0].snoozed_from.as_deref(),
        Some(orig_fire.as_str())
    );

    // Explicitly changing reminder_at clears snooze and arms new fire_at
    let new_fire = iso_offset(Duration::hours(3));
    app.update_task(
        &task.id,
        UpdateTaskInput {
            reminder_at: Some(Some(new_fire.clone())),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let snap = app.notifications_snapshot().await.unwrap();
    assert_eq!(snap.scheduled.len(), 1);
    assert_eq!(snap.scheduled[0].fire_at, new_fire);
    assert_eq!(snap.scheduled[0].snoozed_from, None);
}

#[tokio::test]
async fn reschedule_overdue_tasks_moves_past_todos_clears_past_reminder_and_keeps_future_reminder() {
    use chrono::{Local, NaiveTime, TimeZone};

    let tmp = TempDir::new().unwrap();
    let sink = Arc::new(SpySink::default());
    let app = MizeApp::open(tmp.path(), Arc::new(InMemorySecretStore::new()), sink.clone())
        .await
        .unwrap();

    let today_date = Local::now().date_naive();
    let yesterday_date = today_date - Duration::days(1);
    let tomorrow_date = today_date + Duration::days(1);

    let today_ymd = today_date.format("%Y-%m-%d").to_string();
    let yesterday_ymd = yesterday_date.format("%Y-%m-%d").to_string();
    let tomorrow_ymd = tomorrow_date.format("%Y-%m-%d").to_string();

    // Yesterday at 00:00 local -> shifting to today 00:00 local is ALWAYS <= now (cleared)
    let midnight = NaiveTime::from_hms_opt(0, 0, 0).unwrap();
    let past_rem = Local
        .from_local_datetime(&yesterday_date.and_time(midnight))
        .earliest()
        .unwrap()
        .with_timezone(&Utc)
        .to_rfc3339_opts(SecondsFormat::Millis, true);
    let future_rem = iso_offset(Duration::hours(4));
    let other_future_rem = iso_offset(Duration::hours(5));

    let past_with_past_rem = app
        .create_task(CreateTaskInput {
            title: "Quá hạn nhắc cũ".to_string(),
            due_date: Some(yesterday_ymd.clone()),
            reminder_at: Some(past_rem),
            ..Default::default()
        })
        .await
        .unwrap();

    let past_with_future_rem = app
        .create_task(CreateTaskInput {
            title: "Quá hạn nhắc tương lai".to_string(),
            due_date: Some(yesterday_ymd.clone()),
            reminder_at: Some(future_rem.clone()),
            ..Default::default()
        })
        .await
        .unwrap();

    let past_done = app
        .create_task(CreateTaskInput {
            title: "Quá hạn đã xong".to_string(),
            due_date: Some(yesterday_ymd.clone()),
            ..Default::default()
        })
        .await
        .unwrap();
    app.toggle_task(&past_done.id, true).await.unwrap();

    let future_task = app
        .create_task(CreateTaskInput {
            title: "Việc ngày mai".to_string(),
            due_date: Some(tomorrow_ymd.clone()),
            reminder_at: Some(other_future_rem.clone()),
            ..Default::default()
        })
        .await
        .unwrap();

    let _ = sink.take_events();
    let moved = app.reschedule_overdue_tasks(&today_ymd).await.unwrap();
    assert_eq!(moved.len(), 2);

    let moved_past_rem = moved
        .iter()
        .find(|t| t.id == past_with_past_rem.id)
        .unwrap();
    assert_eq!(moved_past_rem.due_date.as_deref(), Some(today_ymd.as_str()));
    assert_eq!(moved_past_rem.reminder_at, None);

    let moved_future_rem = moved
        .iter()
        .find(|t| t.id == past_with_future_rem.id)
        .unwrap();
    assert_eq!(moved_future_rem.due_date.as_deref(), Some(today_ymd.as_str()));
    assert_eq!(
        moved_future_rem.reminder_at.as_deref(),
        Some(future_rem.as_str())
    );

    let events = sink.take_events();
    assert!(events.iter().any(|e| matches!(e, AppEvent::TasksChanged)));
    assert!(events
        .iter()
        .any(|e| matches!(e, AppEvent::NotificationsChanged)));

    // Past reminder deleted, future reminders retained
    let snap = app.notifications_snapshot().await.unwrap();
    assert!(!snap
        .scheduled
        .iter()
        .chain(snap.unread.iter())
        .any(|r| r.target_id.as_deref() == Some(past_with_past_rem.id.as_str())));
    assert!(snap
        .scheduled
        .iter()
        .any(|r| r.target_id.as_deref() == Some(past_with_future_rem.id.as_str())));
    assert!(snap
        .scheduled
        .iter()
        .any(|r| r.target_id.as_deref() == Some(future_task.id.as_str())));

    // Unmoved tasks unchanged
    assert_eq!(
        app.get_task(&past_done.id)
            .await
            .unwrap()
            .unwrap()
            .due_date
            .as_deref(),
        Some(yesterday_ymd.as_str())
    );
    assert_eq!(
        app.get_task(&future_task.id)
            .await
            .unwrap()
            .unwrap()
            .due_date
            .as_deref(),
        Some(tomorrow_ymd.as_str())
    );

    // Second call with no overdue tasks returns empty and emits no events
    let _ = sink.take_events();
    let second = app.reschedule_overdue_tasks(&today_ymd).await.unwrap();
    assert!(second.is_empty());
    assert!(sink.take_events().is_empty());
}

#[tokio::test]
async fn external_fs_change_and_rebuild_reconcile_tasks_and_reminders() {
    let tmp = TempDir::new().unwrap();
    let sink = Arc::new(SpySink::default());
    let app = MizeApp::open(tmp.path(), Arc::new(InMemorySecretStore::new()), sink.clone())
        .await
        .unwrap();

    let rem_del = iso_offset(Duration::hours(2));
    let t_del = app
        .create_task(CreateTaskInput {
            title: "Task sẽ bị xóa ngoài".to_string(),
            reminder_at: Some(rem_del),
            ..Default::default()
        })
        .await
        .unwrap();

    assert_eq!(app.notifications_snapshot().await.unwrap().scheduled.len(), 1);

    // Externally delete t_del and add ext1 on disk
    let tasks_dir = tmp.path().join("tasks");
    fs::remove_file(tasks_dir.join(&t_del.file_name)).unwrap();

    let ext_rem = iso_offset(Duration::hours(4));
    let ext_path = tasks_dir.join("nhiem-vu-ngoai_ext1.md");
    fs::write(
        &ext_path,
        format!(
            "---\nid: ext1\ntitle: Việc từ ngoài\nstatus: todo\ndueDate: 2026-12-05\nreminderAt: {ext_rem}\ncreated: 2026-11-30T08:00:00.000Z\nupdated: 2026-11-30T08:00:00.000Z\n---\nTừ file ngoài\n"
        ),
    )
    .unwrap();

    let _ = sink.take_events();
    app.handle_external_fs_change(vec![ext_path.clone()])
        .await
        .unwrap();

    let events = sink.take_events();
    assert!(events
        .iter()
        .any(|e| matches!(e, AppEvent::PagesChanged { reason, .. } if reason == "watcher")));
    assert!(events.iter().any(|e| matches!(e, AppEvent::TasksChanged)));
    assert!(events
        .iter()
        .any(|e| matches!(e, AppEvent::NotificationsChanged)));

    assert_eq!(app.get_task(&t_del.id).await.unwrap(), None);
    let ext_task = app.get_task("ext1").await.unwrap().expect("ext1 indexed");
    assert_eq!(ext_task.title, "Việc từ ngoài");

    let snap = app.notifications_snapshot().await.unwrap();
    assert_eq!(snap.scheduled.len(), 1);
    assert_eq!(snap.scheduled[0].target_id.as_deref(), Some("ext1"));
    assert_eq!(snap.scheduled[0].body.as_deref(), Some("Từ file ngoài"));

    // Mark ext1 done externally on disk, then call rebuild_index
    fs::write(
        &ext_path,
        format!(
            "---\nid: ext1\ntitle: Việc từ ngoài\nstatus: done\ndueDate: 2026-12-05\nreminderAt: {ext_rem}\ncompletedAt: 2026-11-30T09:00:00.000Z\ncreated: 2026-11-30T08:00:00.000Z\nupdated: 2026-11-30T09:00:00.000Z\n---\nTừ file ngoài\n"
        ),
    )
    .unwrap();

    let _ = sink.take_events();
    app.rebuild_index().await.unwrap();

    let events = sink.take_events();
    assert!(events
        .iter()
        .any(|e| matches!(e, AppEvent::PagesChanged { reason, .. } if reason == "rebuild")));
    assert!(events.iter().any(|e| matches!(e, AppEvent::TasksChanged)));
    assert!(events
        .iter()
        .any(|e| matches!(e, AppEvent::NotificationsChanged)));

    let ext_done = app.get_task("ext1").await.unwrap().unwrap();
    assert_eq!(ext_done.status, TaskStatus::Done);
    let snap = app.notifications_snapshot().await.unwrap();
    assert!(snap.scheduled.is_empty());
    assert!(snap.unread.is_empty());

    // Reopen ext1 on disk, remove SQLite cache, and reopen MizeApp to verify startup task upgrade rebuild
    fs::write(
        &ext_path,
        format!(
            "---\nid: ext1\ntitle: Việc từ ngoài\nstatus: todo\ndueDate: 2026-12-05\nreminderAt: {ext_rem}\ncreated: 2026-11-30T08:00:00.000Z\nupdated: 2026-11-30T10:00:00.000Z\n---\nTừ file ngoài\n"
        ),
    )
    .unwrap();
    drop(app);
    for entry in fs::read_dir(tmp.path().join(".mize")).unwrap() {
        let path = entry.unwrap().path();
        if path
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|n| n.starts_with("cache.db"))
        {
            fs::remove_file(path).unwrap();
        }
    }

    let reopened = MizeApp::open(
        tmp.path(),
        Arc::new(InMemorySecretStore::new()),
        Arc::new(NoopEventSink),
    )
    .await
    .unwrap();
    let tasks = reopened.list_tasks(TaskFilter::default()).await.unwrap();
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0].id, "ext1");
    let snap = reopened.notifications_snapshot().await.unwrap();
    assert_eq!(snap.scheduled.len(), 1);
    assert_eq!(snap.scheduled[0].target_id.as_deref(), Some("ext1"));
}

#[tokio::test]
async fn changing_data_dir_loads_new_workspace_tasks_and_sweeps_missed_reminders() {
    let cfg = TempDir::new().unwrap();
    let ws_a = TempDir::new().unwrap();
    let ws_b = TempDir::new().unwrap();

    // Seed ws_b purely via markdown task files on disk (no cache.db yet)
    let tasks_b = ws_b.path().join("tasks");
    fs::create_dir_all(&tasks_b).unwrap();
    let past_rem = iso_offset(Duration::minutes(-25));
    let future_rem = iso_offset(Duration::minutes(30));

    fs::write(
        tasks_b.join("viec-qua-han_wb01.md"),
        format!(
            "---\nid: wb01\ntitle: Việc quá hạn ở B\nstatus: todo\ndueDate: 2026-12-01\nreminderAt: {past_rem}\ncreated: 2026-11-30T08:00:00.000Z\nupdated: 2026-11-30T08:00:00.000Z\n---\nCần xử lý ngay\n"
        ),
    )
    .unwrap();
    fs::write(
        tasks_b.join("viec-sap-toi_wb02.md"),
        format!(
            "---\nid: wb02\ntitle: Việc sắp tới ở B\nstatus: todo\ndueDate: 2026-12-02\nreminderAt: {future_rem}\ncreated: 2026-11-30T08:00:00.000Z\nupdated: 2026-11-30T08:00:00.000Z\n---\n"
        ),
    )
    .unwrap();
    fs::write(
        tasks_b.join("viec-xong_wb03.md"),
        format!(
            "---\nid: wb03\ntitle: Việc xong ở B\nstatus: done\ndueDate: 2026-12-01\nreminderAt: {past_rem}\ncompletedAt: 2026-11-30T09:00:00.000Z\ncreated: 2026-11-30T08:00:00.000Z\nupdated: 2026-11-30T09:00:00.000Z\n---\n"
        ),
    )
    .unwrap();

    let sink = Arc::new(SpySink::default());
    let app = MizeApp::open(cfg.path(), Arc::new(InMemorySecretStore::new()), sink.clone())
        .await
        .unwrap();

    app.save_settings(SettingsPatch {
        data_dir: Some(ws_a.path().to_string_lossy().to_string()),
        ..Default::default()
    })
    .await
    .unwrap();
    app.create_task(CreateTaskInput {
        title: "Task riêng của A".to_string(),
        ..Default::default()
    })
    .await
    .unwrap();
    let _ = sink.take_events();

    // Switch dataDir to ws_b
    app.save_settings(SettingsPatch {
        data_dir: Some(ws_b.path().to_string_lossy().to_string()),
        ..Default::default()
    })
    .await
    .unwrap();

    let events = sink.take_events();
    assert!(events
        .iter()
        .any(|e| matches!(e, AppEvent::PagesChanged { reason, .. } if reason == "dataDir")));
    assert!(events.iter().any(|e| matches!(e, AppEvent::TasksChanged)));
    assert!(events
        .iter()
        .any(|e| matches!(e, AppEvent::NotificationsChanged)));

    let tasks = app.list_tasks(TaskFilter::default()).await.unwrap();
    assert_eq!(tasks.len(), 3);
    assert!(!tasks.iter().any(|t| t.title == "Task riêng của A"));

    let snap = app.notifications_snapshot().await.unwrap();
    assert_eq!(snap.missed_popup.len(), 1);
    assert_eq!(snap.missed_popup[0].target_id.as_deref(), Some("wb01"));
    assert_eq!(snap.missed_popup[0].status, ReminderStatus::Missed);
    assert_eq!(snap.missed_popup[0].body.as_deref(), Some("Cần xử lý ngay"));

    assert_eq!(snap.scheduled.len(), 1);
    assert_eq!(snap.scheduled[0].target_id.as_deref(), Some("wb02"));
}

#[tokio::test]
async fn chained_task_snooze_preserved_after_rebuild_index() {
    let tmp = TempDir::new().unwrap();
    let sink = Arc::new(SpySink::default());
    let app = MizeApp::open(tmp.path(), Arc::new(InMemorySecretStore::new()), sink.clone())
        .await
        .unwrap();

    let orig_fire = iso_offset(Duration::minutes(5));
    let task = app
        .create_task(CreateTaskInput {
            title: "Nhắc lần hai".to_string(),
            reminder_at: Some(orig_fire.clone()),
            ..Default::default()
        })
        .await
        .unwrap();

    let rem = app
        .notifications_snapshot()
        .await
        .unwrap()
        .scheduled
        .into_iter()
        .find(|r| r.target_id.as_deref() == Some(task.id.as_str()))
        .unwrap();

    let snooze_1 = iso_offset(Duration::minutes(20));
    let first = app.snooze_reminder(&rem.id, &snooze_1).await.unwrap();
    assert_eq!(first.snoozed_from.as_deref(), Some(orig_fire.as_str()));

    let snooze_2 = iso_offset(Duration::minutes(45));
    let second = app.snooze_reminder(&rem.id, &snooze_2).await.unwrap();
    assert_eq!(second.fire_at, snooze_2);
    assert_eq!(second.snoozed_from.as_deref(), Some(orig_fire.as_str()));

    let _ = sink.take_events();
    app.rebuild_index().await.unwrap();
    let events = sink.take_events();
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, AppEvent::NotificationsChanged)),
        "chained snooze reconcile should remain a no-op"
    );

    let snap = app.notifications_snapshot().await.unwrap();
    assert_eq!(snap.scheduled.len(), 1);
    assert_eq!(snap.scheduled[0].fire_at, snooze_2);
    assert_eq!(
        snap.scheduled[0].snoozed_from.as_deref(),
        Some(orig_fire.as_str())
    );
}

#[tokio::test]
async fn malformed_external_reminder_at_skipped_without_breaking_reconcile_or_open() {
    let tmp = TempDir::new().unwrap();
    let sink = Arc::new(SpySink::default());
    let app = MizeApp::open(tmp.path(), Arc::new(InMemorySecretStore::new()), sink.clone())
        .await
        .unwrap();

    // Task initially valid so it owns an active scheduled reminder in SQLite.
    let valid_fire = iso_offset(Duration::hours(2));
    let corrupted_target = app
        .create_task(CreateTaskInput {
            title: "Task sẽ bị sửa lỗi ngoài".to_string(),
            reminder_at: Some(valid_fire),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(app.notifications_snapshot().await.unwrap().scheduled.len(), 1);

    // Corrupt reminderAt externally on disk and add a valid sibling task file.
    let tasks_dir = tmp.path().join("tasks");
    fs::write(
        tasks_dir.join(&corrupted_target.file_name),
        format!(
            "---\nid: '{}'\ntitle: {}\nstatus: todo\nreminderAt: not-an-iso-timestamp\ncreated: 2026-11-30T08:00:00.000Z\nupdated: 2026-11-30T09:00:00.000Z\n---\n",
            corrupted_target.id, corrupted_target.title
        ),
    )
    .unwrap();

    let sibling_fire = iso_offset(Duration::hours(3));
    fs::write(
        tasks_dir.join("sibling-hop-le_sib1.md"),
        format!(
            "---\nid: sib1\ntitle: Sibling hợp lệ\nstatus: todo\nreminderAt: {sibling_fire}\ncreated: 2026-11-30T08:00:00.000Z\nupdated: 2026-11-30T08:00:00.000Z\n---\nGhi chú sibling\n"
        ),
    )
    .unwrap();

    // rebuild_index succeeds, prunes stale reminder of malformed task, and reconciles valid sibling.
    app.rebuild_index().await.unwrap();
    let snap = app.notifications_snapshot().await.unwrap();
    assert_eq!(snap.scheduled.len(), 1);
    assert_eq!(snap.scheduled[0].target_id.as_deref(), Some("sib1"));
    assert_eq!(snap.scheduled[0].fire_at, sibling_fire);
    assert_eq!(snap.scheduled[0].body.as_deref(), Some("Ghi chú sibling"));

    // MizeApp::open also succeeds even with a malformed task file present on disk.
    drop(app);
    for entry in fs::read_dir(tmp.path().join(".mize")).unwrap() {
        let path = entry.unwrap().path();
        if path
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|n| n.starts_with("cache.db"))
        {
            fs::remove_file(path).unwrap();
        }
    }

    let reopened = MizeApp::open(
        tmp.path(),
        Arc::new(InMemorySecretStore::new()),
        Arc::new(NoopEventSink),
    )
    .await
    .unwrap();
    let snap_reopened = reopened.notifications_snapshot().await.unwrap();
    assert_eq!(snap_reopened.scheduled.len(), 1);
    assert_eq!(snap_reopened.scheduled[0].target_id.as_deref(), Some("sib1"));
    assert_eq!(snap_reopened.scheduled[0].fire_at, sibling_fire);
}

#[tokio::test]
async fn completing_recurring_task_spawns_next_occurrence_and_schedules_reminder() {
    let tmp = TempDir::new().unwrap();
    let sink = Arc::new(SpySink::default());
    let app = MizeApp::open(tmp.path(), Arc::new(InMemorySecretStore::new()), sink.clone())
        .await
        .unwrap();

    let today_local = chrono::Local::now().date_naive().format("%Y-%m-%d").to_string();
    let fire_at = iso_offset(Duration::hours(2));
    let first = app
        .create_task(CreateTaskInput {
            title: "Kiểm tra email".to_string(),
            due_date: Some(today_local),
            due_time: Some("09:00".to_string()),
            reminder_at: Some(fire_at),
            repeat: Some(TaskRepeat::Daily),
            page_id: None,
            notes: Some("Ghi chú lặp".to_string()),
        })
        .await
        .unwrap();

    let _ = sink.take_events();
    let done = app.toggle_task(&first.id, true).await.unwrap();
    assert_eq!(done.status, TaskStatus::Done);

    let all = app.list_tasks(TaskFilter::default()).await.unwrap();
    assert_eq!(all.len(), 2);
    let next_todo = all
        .iter()
        .find(|t| t.status == TaskStatus::Todo)
        .expect("spawned recurring todo task");
    assert_eq!(next_todo.title, "Kiểm tra email");
    assert_eq!(next_todo.repeat, Some(TaskRepeat::Daily));
    assert!(next_todo.reminder_at.is_some());

    let snap = app.notifications_snapshot().await.unwrap();
    assert_eq!(snap.scheduled.len(), 1);
    assert_eq!(snap.scheduled[0].target_id.as_deref(), Some(next_todo.id.as_str()));
    assert!(sink
        .take_events()
        .iter()
        .any(|e| matches!(e, AppEvent::NotificationsChanged)));
}

#[tokio::test]
async fn bl40_reschedule_overdue_shifts_future_today_reminder_and_recurring_rollover_stays_non_destructive() {
    use chrono::{Local, NaiveTime, TimeZone, Timelike};

    let tmp = TempDir::new().unwrap();
    let sink = Arc::new(SpySink::default());
    let app = MizeApp::open(tmp.path(), Arc::new(InMemorySecretStore::new()), sink.clone())
        .await
        .unwrap();

    let now_local = Local::now();
    let today_date = now_local.date_naive();
    let yesterday_date = today_date - Duration::days(1);
    let tomorrow_date = today_date + Duration::days(1);

    // Midnight-safe target: if before 23:00 use today@23:55; during 23:xx use tomorrow@08:00
    let (target_date, rem_time) = if now_local.hour() < 23 {
        (today_date, NaiveTime::from_hms_opt(23, 55, 0).unwrap())
    } else {
        (tomorrow_date, NaiveTime::from_hms_opt(8, 0, 0).unwrap())
    };
    let yest_rem = Local
        .from_local_datetime(&yesterday_date.and_time(rem_time))
        .earliest()
        .unwrap()
        .with_timezone(&Utc)
        .to_rfc3339_opts(SecondsFormat::Millis, true);
    let expected_shifted = Local
        .from_local_datetime(&target_date.and_time(rem_time))
        .earliest()
        .unwrap()
        .with_timezone(&Utc)
        .to_rfc3339_opts(SecondsFormat::Millis, true);

    // 1. Overdue recurring task created on disk (simulating user forgot yesterday's occurrence)
    let recurring = app
        .create_task(CreateTaskInput {
            title: "Uống thuốc tối".to_string(),
            due_date: Some(yesterday_date.format("%Y-%m-%d").to_string()),
            due_time: Some("23:55".to_string()),
            reminder_at: Some(yest_rem.clone()),
            repeat: Some(TaskRepeat::Daily),
            page_id: None,
            notes: Some("Không được quên".to_string()),
        })
        .await
        .unwrap();

    // Non-destructive invariant: disk file STILL keeps overdue due_date + original reminder_at, ZERO fake done files
    let all_before = app.list_tasks(TaskFilter::default()).await.unwrap();
    assert_eq!(all_before.len(), 1);
    assert_eq!(all_before[0].status, TaskStatus::Todo);
    assert_eq!(
        all_before[0].due_date.as_deref(),
        Some(yesterday_date.format("%Y-%m-%d").to_string().as_str())
    );
    let disk_raw = fs::read_to_string(tmp.path().join("tasks").join(&recurring.file_name)).unwrap();
    let (disk_fm, _) = parse_task(&disk_raw).unwrap();
    assert_eq!(disk_fm.reminder_at.as_deref(), Some(yest_rem.as_str()));

    // SQLite reminder automatically rolled over into a future Scheduled occurrence!
    let snap = app.notifications_snapshot().await.unwrap();
    assert_eq!(snap.scheduled.len(), 1);
    assert_eq!(snap.scheduled[0].target_id.as_deref(), Some(recurring.id.as_str()));
    assert!(snap.scheduled[0].fire_at.as_str() > Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true).as_str());

    // rebuild_index is idempotent (does not emit spurious NotificationsChanged)
    let _ = sink.take_events();
    app.rebuild_index().await.unwrap();
    assert!(
        !sink
            .take_events()
            .iter()
            .any(|e| matches!(e, AppEvent::NotificationsChanged)),
        "rolled-over recurring reminder reconcile must be idempotent"
    );

    // Active future snooze on rolled-over recurring reminder survives title edit
    let snoozed_at = iso_offset(Duration::minutes(25));
    let rem_id = snap.scheduled[0].id.clone();
    app.snooze_reminder(&rem_id, &snoozed_at).await.unwrap();
    app.update_task(
        &recurring.id,
        UpdateTaskInput {
            title: Some("Uống thuốc tối (đã sửa)".to_string()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let snap_snoozed = app.notifications_snapshot().await.unwrap();
    assert_eq!(snap_snoozed.scheduled.len(), 1);
    assert_eq!(snap_snoozed.scheduled[0].fire_at, snoozed_at);
    assert_eq!(snap_snoozed.scheduled[0].title, "Uống thuốc tối (đã sửa)");

    // 2. Rescheduling overdue tasks to target_date shifts reminder_at onto target_date preserving local time:
    //    - non-snoozed overdue task's SQLite reminder immediately moves to expected_shifted
    //    - already-snoozed recurring task shifts reminder_at on disk while preserving its active snooze for that exact occurrence
    let one_off = app
        .create_task(CreateTaskInput {
            title: "Gửi báo cáo".to_string(),
            due_date: Some(yesterday_date.format("%Y-%m-%d").to_string()),
            due_time: Some("23:55".to_string()),
            reminder_at: Some(yest_rem.clone()),
            repeat: None,
            page_id: None,
            notes: None,
        })
        .await
        .unwrap();
    let moved = app
        .reschedule_overdue_tasks(&target_date.format("%Y-%m-%d").to_string())
        .await
        .unwrap();
    assert_eq!(moved.len(), 2);
    let moved_one_off = moved.iter().find(|t| t.id == one_off.id).unwrap();
    let moved_recurring = moved.iter().find(|t| t.id == recurring.id).unwrap();
    assert_eq!(
        moved_one_off.reminder_at.as_deref(),
        Some(expected_shifted.as_str())
    );
    assert_eq!(
        moved_recurring.reminder_at.as_deref(),
        Some(expected_shifted.as_str())
    );
    let snap_after_resched = app.notifications_snapshot().await.unwrap();
    let one_off_rem = snap_after_resched
        .scheduled
        .iter()
        .find(|r| r.target_id.as_deref() == Some(one_off.id.as_str()))
        .unwrap();
    assert_eq!(one_off_rem.fire_at, expected_shifted);
    let recurring_rem = snap_after_resched
        .scheduled
        .iter()
        .find(|r| r.target_id.as_deref() == Some(recurring.id.as_str()))
        .unwrap();
    assert_eq!(recurring_rem.fire_at, snoozed_at);

    // 3. Simulate overnight local date change via reconcile_task_reminders_at (+3 days from now)
    let three_days_later = Utc::now() + Duration::days(3);
    let offset_mins = Local::now().offset().local_minus_utc() / 60;
    let _ = sink.take_events();
    let changed = app
        .reconcile_task_reminders_at(three_days_later, offset_mins)
        .await
        .unwrap();
    assert!(changed);
    assert!(sink
        .take_events()
        .iter()
        .any(|e| matches!(e, AppEvent::NotificationsChanged)));
    let snap_overnight = app.notifications_snapshot().await.unwrap();
    let recurring_overnight = snap_overnight
        .scheduled
        .iter()
        .find(|r| r.target_id.as_deref() == Some(recurring.id.as_str()))
        .unwrap();
    assert!(
        recurring_overnight.fire_at.as_str()
            > three_days_later
                .to_rfc3339_opts(SecondsFormat::Millis, true)
                .as_str()
    );
}
