use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;

use mize_domain::reminders::ReminderService;
use mize_domain::task_frontmatter::{parse_task, stringify_task};
use mize_domain::text::task_file_name;
use mize_domain::{
    AppEvent, Clock, CreateTaskInput, DomainError, IdGenerator, NotificationStore, ReminderItem,
    ReminderStatus, TaskFilter, TaskFrontmatter, TaskIndexCache, TaskItem, TaskRepeat,
    TaskService, TaskStatus, TaskStore, UpdateTaskInput, UpsertReminderInput,
};

struct FakeClock {
    now: Mutex<String>,
}

impl FakeClock {
    fn new(iso: &str) -> Arc<Self> {
        Arc::new(Self {
            now: Mutex::new(iso.to_string()),
        })
    }

    fn set(&self, iso: &str) {
        *self.now.lock().unwrap() = iso.to_string();
    }
}

impl Clock for FakeClock {
    fn now_iso(&self) -> String {
        self.now.lock().unwrap().clone()
    }
}

struct SeqIds {
    next: Mutex<u64>,
}

impl SeqIds {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            next: Mutex::new(0),
        })
    }
}

impl IdGenerator for SeqIds {
    fn next_short_id(&self) -> String {
        let mut guard = self.next.lock().unwrap();
        *guard += 1;
        format!("t{:03}", *guard)
    }
}

struct QueueIds {
    ids: Mutex<VecDeque<String>>,
}

impl QueueIds {
    fn new(ids: &[&str]) -> Arc<Self> {
        Arc::new(Self {
            ids: Mutex::new(ids.iter().map(|s| (*s).to_string()).collect()),
        })
    }
}

impl IdGenerator for QueueIds {
    fn next_short_id(&self) -> String {
        self.ids
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| "fallback".to_string())
    }
}

struct InMemoryTaskStore {
    files: Mutex<HashMap<String, String>>,
}

impl InMemoryTaskStore {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            files: Mutex::new(HashMap::new()),
        })
    }

    fn contains_file(&self, file_name: &str) -> bool {
        self.files.lock().unwrap().contains_key(file_name)
    }

    fn file_count(&self) -> usize {
        self.files.lock().unwrap().len()
    }
}

#[async_trait]
impl TaskStore for InMemoryTaskStore {
    async fn read_task(&self, file_name: &str) -> Result<Option<String>, DomainError> {
        Ok(self.files.lock().unwrap().get(file_name).cloned())
    }

    async fn write_task(&self, file_name: &str, raw: &str) -> Result<(), DomainError> {
        self.files
            .lock()
            .unwrap()
            .insert(file_name.to_string(), raw.to_string());
        Ok(())
    }

    async fn delete_task(&self, file_name: &str) -> Result<bool, DomainError> {
        Ok(self.files.lock().unwrap().remove(file_name).is_some())
    }

    async fn list_task_files(&self) -> Result<Vec<String>, DomainError> {
        let mut list: Vec<String> = self.files.lock().unwrap().keys().cloned().collect();
        list.sort();
        Ok(list)
    }
}

struct InMemoryTaskIndexCache {
    store: Arc<InMemoryTaskStore>,
    items: Mutex<HashMap<String, TaskItem>>,
}

impl InMemoryTaskIndexCache {
    fn new(store: Arc<InMemoryTaskStore>) -> Arc<Self> {
        Arc::new(Self {
            store,
            items: Mutex::new(HashMap::new()),
        })
    }
}

#[async_trait]
impl TaskIndexCache for InMemoryTaskIndexCache {
    async fn list_tasks(&self, filter: &TaskFilter) -> Result<Vec<TaskItem>, DomainError> {
        let guard = self.items.lock().unwrap();
        let has_date_bounds = filter.from_date.is_some() || filter.to_date.is_some();
        let include_undated = filter.include_undated.unwrap_or(!has_date_bounds);

        let mut out: Vec<TaskItem> = guard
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

        out.sort_by(|a, b| a.created.cmp(&b.created).then_with(|| a.id.cmp(&b.id)));
        Ok(out)
    }

    async fn get_task(&self, id: &str) -> Result<Option<TaskItem>, DomainError> {
        Ok(self.items.lock().unwrap().get(id).cloned())
    }

    async fn upsert_task(&self, item: &TaskItem) -> Result<(), DomainError> {
        self.items
            .lock()
            .unwrap()
            .insert(item.id.clone(), item.clone());
        Ok(())
    }

    async fn delete_task(&self, id: &str) -> Result<bool, DomainError> {
        Ok(self.items.lock().unwrap().remove(id).is_some())
    }

    async fn rebuild_tasks(&self) -> Result<usize, DomainError> {
        let files = self.store.files.lock().unwrap().clone();
        let mut next = HashMap::new();
        for (file_name, raw) in files {
            if let Ok((fm, notes)) = parse_task(&raw) {
                next.insert(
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
        let count = next.len();
        *self.items.lock().unwrap() = next;
        Ok(count)
    }
}

struct InMemoryNotificationStore {
    items: Mutex<HashMap<String, ReminderItem>>,
}

impl InMemoryNotificationStore {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            items: Mutex::new(HashMap::new()),
        })
    }
}

#[async_trait]
impl NotificationStore for InMemoryNotificationStore {
    async fn upsert_reminder(&self, item: &ReminderItem) -> Result<(), DomainError> {
        self.items
            .lock()
            .unwrap()
            .insert(item.id.clone(), item.clone());
        Ok(())
    }

    async fn get_reminder(&self, id: &str) -> Result<Option<ReminderItem>, DomainError> {
        Ok(self.items.lock().unwrap().get(id).cloned())
    }

    async fn find_by_source_key(&self, key: &str) -> Result<Option<ReminderItem>, DomainError> {
        Ok(self
            .items
            .lock()
            .unwrap()
            .values()
            .find(|item| item.source_key.as_deref() == Some(key))
            .cloned())
    }

    async fn list_active(&self) -> Result<Vec<ReminderItem>, DomainError> {
        Ok(self
            .items
            .lock()
            .unwrap()
            .values()
            .filter(|item| item.status != ReminderStatus::Dismissed)
            .cloned()
            .collect())
    }

    async fn list_recent_dismissed(&self, limit: usize) -> Result<Vec<ReminderItem>, DomainError> {
        let mut items: Vec<ReminderItem> = self
            .items
            .lock()
            .unwrap()
            .values()
            .filter(|item| item.status == ReminderStatus::Dismissed)
            .cloned()
            .collect();
        items.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| b.fire_at.cmp(&a.fire_at))
                .then_with(|| a.id.cmp(&b.id))
        });
        items.truncate(limit);
        Ok(items)
    }

    async fn list_due_scheduled(&self, now_iso: &str) -> Result<Vec<ReminderItem>, DomainError> {
        Ok(self
            .items
            .lock()
            .unwrap()
            .values()
            .filter(|item| {
                item.status == ReminderStatus::Scheduled && item.fire_at.as_str() <= now_iso
            })
            .cloned()
            .collect())
    }

    async fn next_scheduled_fire_at(&self) -> Result<Option<String>, DomainError> {
        Ok(self
            .items
            .lock()
            .unwrap()
            .values()
            .filter(|item| item.status == ReminderStatus::Scheduled)
            .map(|item| item.fire_at.clone())
            .min())
    }

    async fn delete_reminder(&self, id: &str) -> Result<(), DomainError> {
        self.items.lock().unwrap().remove(id);
        Ok(())
    }

    async fn delete_by_source_key(&self, key: &str) -> Result<bool, DomainError> {
        let mut guard = self.items.lock().unwrap();
        let target = guard
            .iter()
            .find(|(_, item)| item.source_key.as_deref() == Some(key))
            .map(|(id, _)| id.clone());
        match target {
            Some(id) => {
                guard.remove(&id);
                Ok(true)
            }
            None => Ok(false),
        }
    }

    async fn prune_dismissed_before(&self, cutoff_iso: &str) -> Result<usize, DomainError> {
        let mut guard = self.items.lock().unwrap();
        let before = guard.len();
        guard.retain(|_, item| {
            !(item.status == ReminderStatus::Dismissed && item.updated_at.as_str() < cutoff_iso)
        });
        Ok(before - guard.len())
    }
}

fn make_task_service(
    now_iso: &str,
) -> (
    TaskService,
    Arc<InMemoryTaskStore>,
    Arc<InMemoryTaskIndexCache>,
    Arc<FakeClock>,
) {
    let store = InMemoryTaskStore::new();
    let cache = InMemoryTaskIndexCache::new(store.clone());
    let clock = FakeClock::new(now_iso);
    let ids = SeqIds::new();
    let svc = TaskService::new(store.clone(), cache.clone(), clock.clone(), ids);
    (svc, store, cache, clock)
}

#[test]
fn task_file_name_and_event_serde_contract() {
    assert_eq!(
        task_file_name("Họp kế hoạch Q4", "a1b2"),
        "hop-ke-hoach-q4_a1b2.md"
    );
    assert_eq!(TaskStatus::Todo.as_str(), "todo");
    assert_eq!(TaskStatus::Done.as_str(), "done");
    assert_eq!(TaskStatus::parse("TODO"), Some(TaskStatus::Todo));
    assert_eq!(TaskStatus::parse(" Done "), Some(TaskStatus::Done));
    assert_eq!(TaskStatus::parse("wip"), None);

    let ev = serde_json::to_value(AppEvent::TasksChanged).unwrap();
    assert_eq!(ev["event"], "tasks:changed");
}

#[test]
fn task_frontmatter_roundtrip_handles_bom_crlf_and_ignores_unknown_fields() {
    let raw = "\u{FEFF}---\r\nid: ab12\r\ntitle: \"Gửi báo cáo tuần\"\r\nstatus: DONE\r\ndueDate: 2026-12-01\r\ndueTime: \"09:30\"\r\nreminderAt: 2026-12-01T02:00:00.000Z\r\npageId: p99\r\ncompletedAt: 2026-12-01T03:00:00.000Z\r\npriority: high\r\nrepeat: weekly\r\ncreated: 2026-11-30T08:00:00.000Z\r\nupdated: 2026-12-01T03:00:00.000Z\r\n---\r\nDòng 1\r\nDòng 2\r\n";

    let (meta, notes) = parse_task(raw).unwrap();
    assert_eq!(meta.id, "ab12");
    assert_eq!(meta.title, "Gửi báo cáo tuần");
    assert_eq!(meta.status, TaskStatus::Done);
    assert_eq!(meta.due_date.as_deref(), Some("2026-12-01"));
    assert_eq!(meta.due_time.as_deref(), Some("09:30"));
    assert_eq!(
        meta.reminder_at.as_deref(),
        Some("2026-12-01T02:00:00.000Z")
    );
    assert_eq!(meta.repeat, Some(TaskRepeat::Weekly));
    assert_eq!(meta.page_id.as_deref(), Some("p99"));
    assert_eq!(
        meta.completed_at.as_deref(),
        Some("2026-12-01T03:00:00.000Z")
    );
    assert_eq!(notes, "Dòng 1\nDòng 2\n");

    let dirty_meta = TaskFrontmatter {
        id: "cd34".to_string(),
        title: "Không ghi chú".to_string(),
        status: TaskStatus::Todo,
        due_date: Some("   ".to_string()),
        due_time: None,
        reminder_at: Some("".to_string()),
        repeat: None,
        page_id: Some("undefined".to_string()),
        completed_at: None,
        created: "2026-11-30T08:00:00.000Z".to_string(),
        updated: "2026-11-30T08:00:00.000Z".to_string(),
    };
    let serialized = stringify_task(&dirty_meta, "a\r\nb");
    assert!(!serialized.contains("dueDate:"));
    assert!(!serialized.contains("reminderAt:"));
    assert!(!serialized.contains("pageId:"));

    let (reparsed, reparsed_notes) = parse_task(&serialized).unwrap();
    assert_eq!(reparsed.status, TaskStatus::Todo);
    assert_eq!(reparsed.due_date, None);
    assert_eq!(reparsed.page_id, None);
    assert_eq!(reparsed_notes, "a\nb");

    let empty_notes_raw = stringify_task(&dirty_meta, "");
    let (empty_meta, empty_notes) = parse_task(&empty_notes_raw).unwrap();
    assert_eq!(empty_meta.id, "cd34");
    assert_eq!(empty_notes, "");

    let absent_status = "---\nid: ef56\ntitle: Mặc định todo\ncreated: 2026-11-30T08:00:00.000Z\nupdated: 2026-11-30T08:00:00.000Z\ndueDate: null\npageId: undefined\n---\n";
    let (defaulted, defaulted_notes) = parse_task(absent_status).unwrap();
    assert_eq!(defaulted.status, TaskStatus::Todo);
    assert_eq!(defaulted.due_date, None);
    assert_eq!(defaulted.page_id, None);
    assert_eq!(defaulted_notes, "");

    let bad_status = "---\nid: ef56\ntitle: Sai trạng thái\nstatus: archived\ncreated: 2026-11-30T08:00:00.000Z\nupdated: 2026-11-30T08:00:00.000Z\n---\n";
    assert!(matches!(
        parse_task(bad_status),
        Err(DomainError::Validation(_))
    ));

    let bad_required = "---\nid: undefined\ntitle: Thiếu id\ncreated: 2026-11-30T08:00:00.000Z\nupdated: 2026-11-30T08:00:00.000Z\n---\n";
    assert!(matches!(
        parse_task(bad_required),
        Err(DomainError::Validation(_))
    ));

    let unquoted = "---\nid: gh78\ntitle: Unquoted time\ndueDate: 2026-12-01\ndueTime: 09:30\ncreated: 2026-11-30T08:00:00.000Z\nupdated: 2026-11-30T08:00:00.000Z\n---\n";
    let (uq_meta, _) = parse_task(unquoted).unwrap();
    assert_eq!(uq_meta.due_date.as_deref(), Some("2026-12-01"));
    assert_eq!(uq_meta.due_time.as_deref(), Some("09:30"));

    assert!(matches!(
        parse_task("no frontmatter"),
        Err(DomainError::Validation(_))
    ));
    assert!(matches!(
        parse_task("---\nid: ab\ntitle: unclosed\n"),
        Err(DomainError::Validation(_))
    ));
}

#[test]
fn update_task_input_deserializes_omitted_null_and_value_distinctly() {
    let omitted: UpdateTaskInput = serde_json::from_str("{}").unwrap();
    assert_eq!(omitted.due_date, None);
    assert_eq!(omitted.due_time, None);
    assert_eq!(omitted.reminder_at, None);
    assert_eq!(omitted.page_id, None);

    let cleared: UpdateTaskInput = serde_json::from_str(
        r#"{"dueDate": null, "dueTime": null, "reminderAt": null, "pageId": null}"#,
    )
    .unwrap();
    assert_eq!(cleared.due_date, Some(None));
    assert_eq!(cleared.due_time, Some(None));
    assert_eq!(cleared.reminder_at, Some(None));
    assert_eq!(cleared.page_id, Some(None));

    let set: UpdateTaskInput = serde_json::from_str(
        r#"{"dueDate": "2026-12-05", "dueTime": "14:30", "reminderAt": "2026-12-05T07:00:00Z", "pageId": "pg1"}"#,
    )
    .unwrap();
    assert_eq!(set.due_date, Some(Some("2026-12-05".to_string())));
    assert_eq!(set.due_time, Some(Some("14:30".to_string())));
    assert_eq!(
        set.reminder_at,
        Some(Some("2026-12-05T07:00:00Z".to_string()))
    );
    assert_eq!(set.page_id, Some(Some("pg1".to_string())));

    let partial = UpdateTaskInput {
        due_date: Some(None),
        due_time: None,
        reminder_at: Some(Some("2026-12-05T07:00:00Z".to_string())),
        ..Default::default()
    };
    let roundtrip: UpdateTaskInput =
        serde_json::from_value(serde_json::to_value(&partial).unwrap()).unwrap();
    assert_eq!(roundtrip, partial);
}

#[tokio::test]
async fn create_and_update_validate_due_date_due_time_and_normalize_reminder_at() {
    let (svc, store, cache, _) = make_task_service("2026-11-30T08:00:00Z");

    assert!(matches!(
        svc.create_task(CreateTaskInput {
            title: "   ".to_string(),
            ..Default::default()
        })
        .await,
        Err(DomainError::Validation(_))
    ));

    for bad_date in ["2026-12-1", "2026/12/01", "2026-02-30", "+2026-12-01"] {
        assert!(
            matches!(
                svc.create_task(CreateTaskInput {
                    title: "Task".to_string(),
                    due_date: Some(bad_date.to_string()),
                    ..Default::default()
                })
                .await,
                Err(DomainError::Validation(_))
            ),
            "expected bad date {bad_date} to fail"
        );
    }

    for bad_time in ["9:30", "24:00", "12:60", "09:30:00"] {
        assert!(
            matches!(
                svc.create_task(CreateTaskInput {
                    title: "Task".to_string(),
                    due_time: Some(bad_time.to_string()),
                    ..Default::default()
                })
                .await,
                Err(DomainError::Validation(_))
            ),
            "expected bad time {bad_time} to fail"
        );
    }

    assert!(matches!(
        svc.create_task(CreateTaskInput {
            title: "Task".to_string(),
            reminder_at: Some("not-iso".to_string()),
            ..Default::default()
        })
        .await,
        Err(DomainError::Validation(_))
    ));

    let created = svc
        .create_task(CreateTaskInput {
            title: "  Nộp báo cáo  ".to_string(),
            due_date: Some("2026-12-01".to_string()),
            due_time: Some("09:00".to_string()),
            reminder_at: Some("2026-12-01T15:30:00+07:00".to_string()),
            page_id: Some("   ".to_string()),
            notes: Some("Line 1\r\nLine 2".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();

    assert_eq!(created.title, "Nộp báo cáo");
    assert_eq!(created.due_date.as_deref(), Some("2026-12-01"));
    assert_eq!(created.due_time.as_deref(), Some("09:00"));
    assert_eq!(
        created.reminder_at.as_deref(),
        Some("2026-12-01T08:30:00.000Z")
    );
    assert_eq!(created.page_id, None);
    assert_eq!(created.notes, "Line 1\nLine 2");
    assert_eq!(created.created, "2026-11-30T08:00:00.000Z");
    assert!(store.contains_file(&created.file_name));
    assert_eq!(cache.get_task(&created.id).await.unwrap(), Some(created.clone()));

    assert!(matches!(
        svc.update_task(
            &created.id,
            UpdateTaskInput {
                due_date: Some(Some("2026-12-1".to_string())),
                ..Default::default()
            }
        )
        .await,
        Err(DomainError::Validation(_))
    ));
    assert!(matches!(
        svc.update_task(
            &created.id,
            UpdateTaskInput {
                due_time: Some(Some("9:00".to_string())),
                ..Default::default()
            }
        )
        .await,
        Err(DomainError::Validation(_))
    ));

    let updated = svc
        .update_task(
            &created.id,
            UpdateTaskInput {
                reminder_at: Some(Some("2026-12-02T10:00:00+07:00".to_string())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        updated.reminder_at.as_deref(),
        Some("2026-12-02T03:00:00.000Z")
    );

    assert!(matches!(
        svc.list_tasks(TaskFilter {
            from_date: Some("bad-date".to_string()),
            ..Default::default()
        })
        .await,
        Err(DomainError::Validation(_))
    ));
}

#[tokio::test]
async fn update_preserves_file_name_and_double_option_clears_or_keeps_fields() {
    let (svc, store, _, clock) = make_task_service("2026-11-30T08:00:00Z");

    let created = svc
        .create_task(CreateTaskInput {
            title: "Tên ban đầu".to_string(),
            due_date: Some("2026-12-05".to_string()),
            due_time: Some("10:15".to_string()),
            reminder_at: Some("2026-12-05T03:00:00Z".to_string()),
            page_id: Some("p1".to_string()),
            notes: Some("Ghi chú cũ".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let original_file = created.file_name.clone();

    clock.set("2026-11-30T09:00:00Z");
    let patched: UpdateTaskInput = serde_json::from_str(
        r#"{
            "title": "Tên mới hoàn toàn",
            "dueDate": null,
            "dueTime": "",
            "pageId": null
        }"#,
    )
    .unwrap();

    let updated = svc.update_task(&created.id, patched).await.unwrap();
    assert_eq!(updated.file_name, original_file);
    assert_eq!(updated.title, "Tên mới hoàn toàn");
    assert_eq!(updated.due_date, None);
    assert_eq!(updated.due_time, None);
    assert_eq!(updated.page_id, None);
    assert_eq!(
        updated.reminder_at.as_deref(),
        Some("2026-12-05T03:00:00.000Z")
    );
    assert_eq!(updated.notes, "Ghi chú cũ");
    assert_eq!(updated.updated, "2026-11-30T09:00:00.000Z");
    assert_eq!(store.file_count(), 1);
    assert!(store.contains_file(&original_file));

    let raw = store.read_task(&original_file).await.unwrap().unwrap();
    let (fm, _) = parse_task(&raw).unwrap();
    assert_eq!(fm.title, "Tên mới hoàn toàn");
    assert_eq!(fm.due_date, None);
    assert_eq!(
        fm.reminder_at.as_deref(),
        Some("2026-12-05T03:00:00.000Z")
    );
}

#[tokio::test]
async fn toggle_task_sets_and_clears_completed_at() {
    let (svc, _, _, clock) = make_task_service("2026-11-30T08:00:00Z");

    let created = svc
        .create_task(CreateTaskInput {
            title: "Kiểm tra test".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(created.status, TaskStatus::Todo);
    assert_eq!(created.completed_at, None);

    clock.set("2026-11-30T10:15:00Z");
    let done = svc.toggle_task(&created.id, true).await.unwrap();
    assert_eq!(done.status, TaskStatus::Done);
    assert_eq!(
        done.completed_at.as_deref(),
        Some("2026-11-30T10:15:00.000Z")
    );

    clock.set("2026-11-30T11:00:00Z");
    let still_done = svc.toggle_task(&created.id, true).await.unwrap();
    assert_eq!(
        still_done.completed_at.as_deref(),
        Some("2026-11-30T10:15:00.000Z")
    );

    clock.set("2026-11-30T12:00:00Z");
    let reopened = svc.toggle_task(&created.id, false).await.unwrap();
    assert_eq!(reopened.status, TaskStatus::Todo);
    assert_eq!(reopened.completed_at, None);
    assert_eq!(reopened.updated, "2026-11-30T12:00:00.000Z");
}

#[tokio::test]
async fn reschedule_overdue_moves_only_past_todo_tasks_and_drops_only_past_reminders() {
    let (svc, store, _, clock) = make_task_service("2026-11-28T08:00:00Z");

    let past_with_past_rem = svc
        .create_task(CreateTaskInput {
            title: "Quá hạn + nhắc cũ".to_string(),
            due_date: Some("2026-11-28".to_string()),
            due_time: Some("09:00".to_string()),
            reminder_at: Some("2026-11-28T09:00:00Z".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();

    let past_with_future_rem = svc
        .create_task(CreateTaskInput {
            title: "Quá hạn + nhắc tương lai".to_string(),
            due_date: Some("2026-11-29".to_string()),
            reminder_at: Some("2026-11-30T15:00:00Z".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();

    let already_done = svc
        .create_task(CreateTaskInput {
            title: "Đã xong hôm qua".to_string(),
            due_date: Some("2026-11-29".to_string()),
            reminder_at: Some("2026-11-29T08:00:00Z".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    svc.toggle_task(&already_done.id, true).await.unwrap();

    let due_today = svc
        .create_task(CreateTaskInput {
            title: "Đúng hạn hôm nay".to_string(),
            due_date: Some("2026-11-30".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();

    let undated = svc
        .create_task(CreateTaskInput {
            title: "Không có hạn".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();

    clock.set("2026-11-30T10:00:00Z");
    assert!(matches!(
        svc.reschedule_overdue("bad-date").await,
        Err(DomainError::Validation(_))
    ));

    let moved = svc.reschedule_overdue("2026-11-30").await.unwrap();
    let moved_ids: Vec<&str> = moved.iter().map(|t| t.id.as_str()).collect();
    assert_eq!(
        moved_ids,
        vec![
            past_with_past_rem.id.as_str(),
            past_with_future_rem.id.as_str()
        ]
    );

    let r1 = svc.get_task(&past_with_past_rem.id).await.unwrap().unwrap();
    assert_eq!(r1.due_date.as_deref(), Some("2026-11-30"));
    assert_eq!(r1.due_time.as_deref(), Some("09:00"));
    assert_eq!(r1.reminder_at, None);
    assert_eq!(r1.updated, "2026-11-30T10:00:00.000Z");

    let raw1 = store.read_task(&r1.file_name).await.unwrap().unwrap();
    let (fm1, _) = parse_task(&raw1).unwrap();
    assert_eq!(fm1.due_date.as_deref(), Some("2026-11-30"));
    assert_eq!(fm1.reminder_at, None);

    let r2 = svc.get_task(&past_with_future_rem.id).await.unwrap().unwrap();
    assert_eq!(r2.due_date.as_deref(), Some("2026-11-30"));
    assert_eq!(
        r2.reminder_at.as_deref(),
        Some("2026-11-30T15:00:00.000Z")
    );

    let done_after = svc.get_task(&already_done.id).await.unwrap().unwrap();
    assert_eq!(done_after.due_date.as_deref(), Some("2026-11-29"));

    let today_after = svc.get_task(&due_today.id).await.unwrap().unwrap();
    assert_eq!(today_after.due_date.as_deref(), Some("2026-11-30"));

    let undated_after = svc.get_task(&undated.id).await.unwrap().unwrap();
    assert_eq!(undated_after.due_date, None);
}

#[tokio::test]
async fn delete_task_removes_file_and_cache_entry() {
    let (svc, store, cache, _) = make_task_service("2026-11-30T08:00:00Z");

    let created = svc
        .create_task(CreateTaskInput {
            title: "Việc cần xóa".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();

    assert!(store.contains_file(&created.file_name));
    assert!(cache.get_task(&created.id).await.unwrap().is_some());

    assert!(svc.delete_task(&created.id).await.unwrap());
    assert!(!store.contains_file(&created.file_name));
    assert!(cache.get_task(&created.id).await.unwrap().is_none());
    assert!(!svc.delete_task(&created.id).await.unwrap());
}

#[tokio::test]
async fn reminder_service_find_by_source_key_and_id_collision_guard() {
    let notif_store = InMemoryNotificationStore::new();
    let clock = FakeClock::new("2026-11-30T08:00:00Z");
    let rem_svc = ReminderService::new(notif_store, clock.clone(), SeqIds::new());

    assert_eq!(rem_svc.find_by_source_key("   ").await.unwrap(), None);
    assert_eq!(
        rem_svc.find_by_source_key("task:missing").await.unwrap(),
        None
    );

    let created_rem = rem_svc
        .upsert(UpsertReminderInput {
            source_key: Some("task:t1".to_string()),
            title: "Nhắc task".to_string(),
            fire_at: "2026-11-30T10:00:00Z".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    let found = rem_svc
        .find_by_source_key("  task:t1 ")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(found.id, created_rem.id);

    let store = InMemoryTaskStore::new();
    let cache = InMemoryTaskIndexCache::new(store.clone());
    let ids = QueueIds::new(&["dup1", "dup1", "uniq2"]);
    let task_svc = TaskService::new(store, cache, clock.clone(), ids);

    let first = task_svc
        .create_task(CreateTaskInput {
            title: "First".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(first.id, "dup1");

    let second = task_svc
        .create_task(CreateTaskInput {
            title: "Second".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(second.id, "uniq2");

    let exhausted_ids = QueueIds::new(&[
        "dup1", "dup1", "dup1", "dup1", "dup1", "dup1", "dup1", "dup1", "dup1", "dup1", "dup1",
    ]);
    let store2 = InMemoryTaskStore::new();
    let cache2 = InMemoryTaskIndexCache::new(store2.clone());
    let task_svc2 = TaskService::new(store2, cache2, clock.clone(), exhausted_ids);
    task_svc2
        .create_task(CreateTaskInput {
            title: "Seed".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(matches!(
        task_svc2
            .create_task(CreateTaskInput {
                title: "Collide".to_string(),
                ..Default::default()
            })
            .await,
        Err(DomainError::Validation(_))
    ));
}

#[tokio::test]
async fn list_tasks_and_update_error_paths() {
    let (svc, _, _, _) = make_task_service("2026-11-30T08:00:00Z");

    assert!(matches!(
        svc.update_task("missing", UpdateTaskInput::default()).await,
        Err(DomainError::NotFound(_))
    ));

    let t1 = svc
        .create_task(CreateTaskInput {
            title: "Task Page A".to_string(),
            due_date: Some("2026-12-01".to_string()),
            page_id: Some("pA".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let t2 = svc
        .create_task(CreateTaskInput {
            title: "Task Undated".to_string(),
            page_id: Some("pA".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let _t3 = svc
        .create_task(CreateTaskInput {
            title: "Task Later".to_string(),
            due_date: Some("2026-12-10".to_string()),
            page_id: Some("pB".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    svc.toggle_task(&t1.id, true).await.unwrap();

    assert!(matches!(
        svc.update_task(
            &t1.id,
            UpdateTaskInput {
                title: Some("   ".to_string()),
                ..Default::default()
            }
        )
        .await,
        Err(DomainError::Validation(_))
    ));

    let ranged_with_undated = svc
        .list_tasks(TaskFilter {
            page_id: Some(" pA ".to_string()),
            from_date: Some("2026-12-01".to_string()),
            to_date: Some("2026-12-05".to_string()),
            include_undated: Some(true),
            ..Default::default()
        })
        .await
        .unwrap();
    let ids: Vec<&str> = ranged_with_undated.iter().map(|t| t.id.as_str()).collect();
    assert_eq!(ids, vec![t1.id.as_str(), t2.id.as_str()]);

    let done_only = svc
        .list_tasks(TaskFilter {
            status: Some(TaskStatus::Done),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(done_only.len(), 1);
    assert_eq!(done_only[0].id, t1.id);
}

#[tokio::test]
async fn recurring_task_next_due_date_and_toggle_spawn_contract() {
    use chrono::NaiveDate;

    let thu = NaiveDate::from_ymd_opt(2026, 12, 3).unwrap();
    let fri = NaiveDate::from_ymd_opt(2026, 12, 4).unwrap();
    let sat = NaiveDate::from_ymd_opt(2026, 12, 5).unwrap();
    let sun = NaiveDate::from_ymd_opt(2026, 12, 6).unwrap();

    assert_eq!(TaskRepeat::Daily.next_due_date(fri), sat);
    assert_eq!(
        TaskRepeat::Weekdays.next_due_date(thu),
        fri
    );
    assert_eq!(
        TaskRepeat::Weekdays.next_due_date(fri),
        NaiveDate::from_ymd_opt(2026, 12, 7).unwrap()
    );
    assert_eq!(
        TaskRepeat::Weekdays.next_due_date(sat),
        NaiveDate::from_ymd_opt(2026, 12, 7).unwrap()
    );
    assert_eq!(
        TaskRepeat::Weekdays.next_due_date(sun),
        NaiveDate::from_ymd_opt(2026, 12, 7).unwrap()
    );
    assert_eq!(
        TaskRepeat::Weekly.next_due_date(fri),
        NaiveDate::from_ymd_opt(2026, 12, 11).unwrap()
    );

    // Overdue weekdays task completed on Friday spawns Monday with shifted reminder
    let (svc, store, _, clock) = make_task_service("2026-12-04T09:00:00Z");
    let task = svc
        .create_task(CreateTaskInput {
            title: "Standup sáng".to_string(),
            due_date: Some("2026-12-02".to_string()),
            due_time: Some("09:00".to_string()),
            reminder_at: Some("2026-12-02T01:45:00Z".to_string()),
            repeat: Some(TaskRepeat::Weekdays),
            page_id: Some("p_team".to_string()),
            notes: Some("Kiểm tra tiến độ".to_string()),
        })
        .await
        .unwrap();

    clock.set("2026-12-04T09:30:00Z");
    let (completed, next_opt) = svc.toggle_task_with_next(&task.id, true).await.unwrap();
    assert_eq!(completed.status, TaskStatus::Done);
    let spawned = next_opt.expect("next recurring occurrence should spawn on Todo -> Done");
    assert_eq!(spawned.status, TaskStatus::Todo);
    assert_eq!(spawned.title, "Standup sáng");
    assert_eq!(spawned.due_date.as_deref(), Some("2026-12-07"));
    assert_eq!(spawned.due_time.as_deref(), Some("09:00"));
    assert_eq!(
        spawned.reminder_at.as_deref(),
        Some("2026-12-07T01:45:00.000Z")
    );
    assert_eq!(spawned.repeat, Some(TaskRepeat::Weekdays));
    assert_eq!(spawned.page_id.as_deref(), Some("p_team"));
    assert_eq!(spawned.notes, "Kiểm tra tiến độ");

    // Re-toggling Done -> Done or Done -> Todo MUST NOT spawn duplicate occurrences
    let (_, dup_done) = svc.toggle_task_with_next(&task.id, true).await.unwrap();
    assert!(dup_done.is_none());
    let (_, reopened) = svc.toggle_task_with_next(&task.id, false).await.unwrap();
    assert!(reopened.is_none());

    let raw = store.read_task(&spawned.file_name).await.unwrap().unwrap();
    let (fm, _) = parse_task(&raw).unwrap();
    assert_eq!(fm.repeat, Some(TaskRepeat::Weekdays));

    // UTC+7 midnight boundary: 22:00 UTC on 2026-12-01 is 05:00 local on 2026-12-02
    let (svc_tz, _, _, clock_tz) = make_task_service("2026-12-01T21:00:00Z");
    let undated_overdue = svc_tz
        .create_task(CreateTaskInput {
            title: "Uống thuốc sáng".to_string(),
            due_date: None,
            due_time: Some("08:00".to_string()),
            reminder_at: Some("2026-11-30T01:00:00Z".to_string()), // 08:00 UTC+7
            repeat: Some(TaskRepeat::Daily),
            page_id: None,
            notes: None,
        })
        .await
        .unwrap();
    clock_tz.set("2026-12-01T22:00:00Z"); // 2026-12-02 05:00 UTC+7
    let (_, next_tz) = svc_tz
        .toggle_task_with_next_at(&undated_overdue.id, true, None, Some(420))
        .await
        .unwrap();
    let spawned_tz = next_tz.expect("spawned daily task using local calendar date");
    assert_eq!(spawned_tz.due_date.as_deref(), Some("2026-12-03"));
    // Undated overdue 08:00 UTC+7 reminder must jump onto future due_date (2026-12-03 08:00 UTC+7 = 01:00Z)
    assert_eq!(
        spawned_tz.reminder_at.as_deref(),
        Some("2026-12-03T01:00:00.000Z")
    );
}

#[test]
fn task_and_main_frontmatter_roundtrip_ambiguous_yaml_short_ids() {
    use mize_domain::frontmatter::{parse_main, stringify_main};
    use mize_domain::MainFrontmatter;

    let tricky_ids = [
        "0000", "0123", "0079", "0x1a", "0o10", "1e02", "0e00", "12e3", "9e99", "null", "true",
        "inf", "nan",
    ];
    for id in tricky_ids {
        let task_fm = TaskFrontmatter {
            id: id.to_string(),
            title: "Kiểm tra ID".to_string(),
            status: TaskStatus::Todo,
            due_date: None,
            due_time: None,
            reminder_at: None,
            repeat: None,
            page_id: None,
            completed_at: None,
            created: "2026-11-30T08:00:00.000Z".to_string(),
            updated: "2026-11-30T08:00:00.000Z".to_string(),
        };
        let raw_task = stringify_task(&task_fm, "notes\n");
        let (parsed_task, _) = parse_task(&raw_task)
            .unwrap_or_else(|e| panic!("task roundtrip failed for id={id:?} raw={raw_task:?}: {e}"));
        assert_eq!(
            parsed_task.id, id,
            "task id mutated for id={id:?} raw={raw_task:?}"
        );

        let main_fm = MainFrontmatter {
            id: id.to_string(),
            title: "Trang".to_string(),
            parent_id: "root".to_string(),
            created: "2026-11-30T08:00:00.000Z".to_string(),
            updated: "2026-11-30T08:00:00.000Z".to_string(),
            icon: None,
            no_sync: false,
            is_template: false,
        };
        let raw_main = stringify_main(&main_fm, "body\n");
        let (parsed_main, _) = parse_main(&raw_main)
            .unwrap_or_else(|e| panic!("main roundtrip failed for id={id:?} raw={raw_main:?}: {e}"));
        assert_eq!(
            parsed_main.id, id,
            "main id mutated for id={id:?} raw={raw_main:?}"
        );
    }
}

#[tokio::test]
async fn bl40_reschedule_overdue_at_preserves_future_today_reminder_and_clears_passed_time() {
    // 2026-12-07 10:00 UTC+7 == 2026-12-07T03:00:00Z
    let (svc, _, _, clock) = make_task_service("2026-12-06T01:00:00Z");

    // Yesterday evening 20:00+07:00 (= 13:00Z) -> still future on 2026-12-07 at 10:00+07:00
    let evening_daily = svc
        .create_task(CreateTaskInput {
            title: "Đọc sách tối".to_string(),
            due_date: Some("2026-12-06".to_string()),
            due_time: Some("20:00".to_string()),
            reminder_at: Some("2026-12-06T13:00:00Z".to_string()),
            repeat: Some(TaskRepeat::Daily),
            ..Default::default()
        })
        .await
        .unwrap();

    // Yesterday morning 08:00+07:00 (= 01:00Z) -> already passed on 2026-12-07 at 10:00+07:00
    let morning_task = svc
        .create_task(CreateTaskInput {
            title: "Gửi mail sáng".to_string(),
            due_date: Some("2026-12-06".to_string()),
            reminder_at: Some("2026-12-06T01:00:00Z".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();

    // 1-day-early evening reminder (due Dec 6, rem Dec 5 20:00+07:00) -> falls back to Dec 7 20:00+07:00
    let lead_day_task = svc
        .create_task(CreateTaskInput {
            title: "Chuẩn bị họp".to_string(),
            due_date: Some("2026-12-06".to_string()),
            reminder_at: Some("2026-12-05T13:00:00Z".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();

    // Already future reminder -> kept intact
    let already_future = svc
        .create_task(CreateTaskInput {
            title: "Theo dõi tiến độ".to_string(),
            due_date: Some("2026-12-06".to_string()),
            reminder_at: Some("2026-12-09T02:00:00Z".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();

    clock.set("2026-12-07T03:00:00Z"); // 2026-12-07 10:00 UTC+7
    let moved = svc.reschedule_overdue_at("2026-12-07", Some(420)).await.unwrap();
    assert_eq!(moved.len(), 4);

    let r_ev = svc.get_task(&evening_daily.id).await.unwrap().unwrap();
    assert_eq!(r_ev.due_date.as_deref(), Some("2026-12-07"));
    assert_eq!(
        r_ev.reminder_at.as_deref(),
        Some("2026-12-07T13:00:00.000Z")
    );

    let r_am = svc.get_task(&morning_task.id).await.unwrap().unwrap();
    assert_eq!(r_am.due_date.as_deref(), Some("2026-12-07"));
    assert_eq!(r_am.reminder_at, None);

    let r_lead = svc.get_task(&lead_day_task.id).await.unwrap().unwrap();
    assert_eq!(r_lead.due_date.as_deref(), Some("2026-12-07"));
    assert_eq!(
        r_lead.reminder_at.as_deref(),
        Some("2026-12-07T13:00:00.000Z")
    );

    let r_fut = svc.get_task(&already_future.id).await.unwrap().unwrap();
    assert_eq!(r_fut.due_date.as_deref(), Some("2026-12-07"));
    assert_eq!(
        r_fut.reminder_at.as_deref(),
        Some("2026-12-09T02:00:00.000Z")
    );
}

#[test]
fn bl40_recurring_reminder_rollover_handles_lead_days_dismiss_snooze_and_same_day_unread() {
    use chrono::{DateTime, Utc};
    use mize_domain::tasks::{
        compute_next_recurring_reminder_utc, resolve_effective_task_reminder_utc,
    };

    let parse_utc = |iso: &str| DateTime::parse_from_rfc3339(iso).unwrap().with_timezone(&Utc);
    let make_item = |id: &str, due: Option<&str>, rem: Option<&str>, rep: Option<TaskRepeat>| TaskItem {
        id: id.to_string(),
        file_name: format!("{id}.md"),
        title: format!("Task {id}"),
        status: TaskStatus::Todo,
        due_date: due.map(str::to_string),
        due_time: None,
        reminder_at: rem.map(str::to_string),
        repeat: rep,
        page_id: None,
        notes: String::new(),
        completed_at: None,
        created: "2026-12-01T00:00:00.000Z".to_string(),
        updated: "2026-12-01T00:00:00.000Z".to_string(),
    };
    let make_rem = |fire_at: &str, status: ReminderStatus, snoozed_from: Option<&str>| ReminderItem {
        id: "r1".to_string(),
        source_key: Some("task:t1".to_string()),
        title: "Task t1".to_string(),
        body: None,
        fire_at: fire_at.to_string(),
        snoozed_from: snoozed_from.map(str::to_string),
        status,
        popup_acked: false,
        target_kind: None,
        target_id: Some("t1".to_string()),
        created_at: "2026-12-01T00:00:00.000Z".to_string(),
        updated_at: "2026-12-01T00:00:00.000Z".to_string(),
    };

    // 1. Overdue daily (due Dec 6, rem Dec 6 20:00+07 = 13:00Z) checked on Dec 7 09:00+07 (= 02:00Z)
    let daily = make_item(
        "t1",
        Some("2026-12-06"),
        Some("2026-12-06T13:00:00.000Z"),
        Some(TaskRepeat::Daily),
    );
    let now_dec7_am = parse_utc("2026-12-07T02:00:00Z");
    assert_eq!(
        resolve_effective_task_reminder_utc(&daily, None, now_dec7_am, 420).unwrap(),
        Some("2026-12-07T13:00:00.000Z".to_string())
    );

    // 2. BL-41 multi-day early reminder on FUTURE weekly due_date (due Dec 10, rem Dec 6 09:00+07, lead_days=4)
    // Checked on Dec 7 10:00+07 (= 03:00Z): must NOT jump backwards / produce negative diff -> falls back to Dec 10 09:00+07 (= 02:00Z)
    let early_weekly = make_item(
        "t_early",
        Some("2026-12-10"),
        Some("2026-12-06T02:00:00.000Z"),
        Some(TaskRepeat::Weekly),
    );
    let now_dec7_10am = parse_utc("2026-12-07T03:00:00Z");
    assert_eq!(
        compute_next_recurring_reminder_utc(&early_weekly, now_dec7_10am, 420),
        Some("2026-12-10T02:00:00.000Z".to_string())
    );
    assert_eq!(
        resolve_effective_task_reminder_utc(&early_weekly, None, now_dec7_10am, 420).unwrap(),
        Some("2026-12-10T02:00:00.000Z".to_string())
    );

    // 3. Same-day dismiss -> rollover -> subsequent rebuild/title-edit regression guard:
    // Dec 6 20:05+07 (13:05Z): user dismissed today's 20:00 reminder -> rolls over to Dec 7 20:00+07
    let now_dec6_2005 = parse_utc("2026-12-06T13:05:00Z");
    let dismissed_dec6 = make_rem("2026-12-06T13:00:00.000Z", ReminderStatus::Dismissed, None);
    let rolled = resolve_effective_task_reminder_utc(&daily, Some(&dismissed_dec6), now_dec6_2005, 420)
        .unwrap();
    assert_eq!(rolled.as_deref(), Some("2026-12-07T13:00:00.000Z"));

    // Dec 6 20:15+07 (13:15Z): existing row is now Scheduled for Dec 7 20:00+07; rebuild/title-edit MUST NOT revert to Dec 6 20:00!
    let now_dec6_2015 = parse_utc("2026-12-06T13:15:00Z");
    let scheduled_dec7 = make_rem("2026-12-07T13:00:00.000Z", ReminderStatus::Scheduled, None);
    assert_eq!(
        resolve_effective_task_reminder_utc(&daily, Some(&scheduled_dec7), now_dec6_2015, 420)
            .unwrap()
            .as_deref(),
        Some("2026-12-07T13:00:00.000Z")
    );

    // 4. Same-day Fired unread alert is NOT overwritten on title edit
    let fired_dec6 = make_rem("2026-12-06T13:00:00.000Z", ReminderStatus::Fired, None);
    assert_eq!(
        resolve_effective_task_reminder_utc(&daily, Some(&fired_dec6), now_dec6_2005, 420)
            .unwrap()
            .as_deref(),
        Some("2026-12-06T13:00:00.000Z")
    );

    // 5. Overnight rollover replaces yesterday's unread Fired alert with today's upcoming occurrence
    assert_eq!(
        resolve_effective_task_reminder_utc(&daily, Some(&fired_dec6), now_dec7_am, 420)
            .unwrap()
            .as_deref(),
        Some("2026-12-07T13:00:00.000Z")
    );

    // 6. Active future snooze preserved on title edit, but cleared when task reminder clock time changes (20:00 -> 18:00)
    let now_dec7_2005 = parse_utc("2026-12-07T13:05:00Z");
    let snoozed_dec7 = make_rem(
        "2026-12-07T13:30:00.000Z",
        ReminderStatus::Scheduled,
        Some("2026-12-07T13:00:00.000Z"),
    );
    assert_eq!(
        resolve_effective_task_reminder_utc(&daily, Some(&snoozed_dec7), now_dec7_2005, 420)
            .unwrap()
            .as_deref(),
        Some("2026-12-07T13:30:00.000Z")
    );

    let daily_edited_clock = make_item(
        "t1",
        Some("2026-12-06"),
        Some("2026-12-06T11:00:00.000Z"), // 18:00+07 instead of 20:00+07
        Some(TaskRepeat::Daily),
    );
    assert_eq!(
        resolve_effective_task_reminder_utc(
            &daily_edited_clock,
            Some(&snoozed_dec7),
            now_dec7_2005,
            420
        )
        .unwrap()
        .as_deref(),
        Some("2026-12-08T11:00:00.000Z")
    );

    // 7. Weekdays skips weekend (overdue Fri Dec 4 09:00+07 checked on Sat Dec 5 10:00+07 -> Mon Dec 7 09:00+07)
    let weekdays = make_item(
        "t_wd",
        Some("2026-12-04"),
        Some("2026-12-04T02:00:00.000Z"),
        Some(TaskRepeat::Weekdays),
    );
    let now_sat = parse_utc("2026-12-05T03:00:00Z");
    assert_eq!(
        compute_next_recurring_reminder_utc(&weekdays, now_sat, 420).as_deref(),
        Some("2026-12-07T02:00:00.000Z")
    );
}

#[test]
fn bl40_project_virtual_occurrences_in_range_matches_frontend_rules() {
    use mize_domain::tasks::project_virtual_occurrences_in_range;

    let mk = |id: &str, title: &str, status: TaskStatus, due: &str, time: Option<&str>, rep: Option<TaskRepeat>| TaskItem {
        id: id.to_string(),
        file_name: format!("{id}.md"),
        title: title.to_string(),
        status,
        due_date: Some(due.to_string()),
        due_time: time.map(str::to_string),
        reminder_at: None,
        repeat: rep,
        page_id: None,
        notes: String::new(),
        completed_at: None,
        created: "2026-12-01T00:00:00.000Z".to_string(),
        updated: "2026-12-01T00:00:00.000Z".to_string(),
    };

    let tasks = vec![
        mk("over_d", "Uống thuốc", TaskStatus::Todo, "2026-12-04", Some("08:00"), Some(TaskRepeat::Daily)),
        mk("over_d2", "Uống thuốc", TaskStatus::Todo, "2026-12-04", Some("20:00"), Some(TaskRepeat::Daily)),
        mk("wk", "Họp tuần", TaskStatus::Todo, "2026-12-02", Some("14:00"), Some(TaskRepeat::Weekly)),
        mk("done_d", "Đã tắt", TaskStatus::Done, "2026-12-07", Some("10:00"), Some(TaskRepeat::Daily)),
        mk("old_j", "Nhật ký", TaskStatus::Todo, "2026-12-05", None, Some(TaskRepeat::Daily)),
        mk("new_j", "Nhật ký", TaskStatus::Todo, "2026-12-08", None, Some(TaskRepeat::Daily)),
        mk("done_09", "Uống thuốc", TaskStatus::Done, "2026-12-09", Some("08:00"), Some(TaskRepeat::Daily)),
    ];

    // Past window before today (2026-12-07) yields zero virtual occurrences
    assert!(project_virtual_occurrences_in_range(&tasks, "2026-12-05", "2026-12-06", "2026-12-07").is_empty());

    // Target 2026-12-09 (Wed):
    // - `over_d` (08:00) suppressed by real done `done_09`
    // - `wk` (14:00) projects from Wed Dec 2 -> Wed Dec 9
    // - `over_d2` (20:00) projects independently of 08:00
    // - `new_j` (newest due_date DESC) wins over `old_j`
    // - `done_d` never projects
    let dec09 = project_virtual_occurrences_in_range(&tasks, "2026-12-09", "2026-12-09", "2026-12-07");
    let ids: Vec<&str> = dec09.iter().map(|o| o.source_task.id.as_str()).collect();
    assert_eq!(ids, vec!["wk", "over_d2", "new_j"]);
    assert!(dec09.iter().all(|o| o.is_virtual && o.occurrence_date == "2026-12-09"));
}
