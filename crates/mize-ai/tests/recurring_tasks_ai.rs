use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde_json::json;

use mize_ai::{execute_tool_with_context, ResolvedTimeContext};
use mize_domain::{
    AiWorkspacePort, CachedChatFileMeta, CachedDocumentPage, Clock, CreateFromTemplateInput,
    CreateTaskInput, DocumentRenderRequest, DomainError, FullTextHit, IndexView, MediaInput,
    PageAssetData, PageAssetInfo, PageDetail, PageMeta, RenderedDocumentImage, TaskFilter,
    TaskIndexCache, TaskItem, TaskRepeat, TaskService, TaskStatus, TaskStore, TrashEntry,
    UpdateTaskInput,
};

struct FixedClock(String);

impl Clock for FixedClock {
    fn now_iso(&self) -> String {
        self.0.clone()
    }
}

struct SeqIds(Mutex<u64>);

impl mize_domain::IdGenerator for SeqIds {
    fn next_short_id(&self) -> String {
        let mut guard = self.0.lock().unwrap();
        *guard += 1;
        format!("rt{:03}", *guard)
    }
}

#[derive(Default)]
struct MemTaskStore {
    files: Mutex<HashMap<String, String>>,
    items: Mutex<HashMap<String, TaskItem>>,
}

#[async_trait]
impl TaskStore for MemTaskStore {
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
        Ok(self.files.lock().unwrap().keys().cloned().collect())
    }
}

#[async_trait]
impl TaskIndexCache for MemTaskStore {
    async fn list_tasks(&self, filter: &TaskFilter) -> Result<Vec<TaskItem>, DomainError> {
        let guard = self.items.lock().unwrap();
        let has_bounds = filter.from_date.is_some() || filter.to_date.is_some();
        let include_undated = filter.include_undated.unwrap_or(!has_bounds);
        let mut out: Vec<TaskItem> = guard
            .values()
            .filter(|t| {
                if let Some(st) = filter.status {
                    if t.status != st {
                        return false;
                    }
                }
                if let Some(ref pid) = filter.page_id {
                    if t.page_id.as_deref() != Some(pid.as_str()) {
                        return false;
                    }
                }
                match t.due_date.as_deref() {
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
        Ok(self.items.lock().unwrap().len())
    }
}

struct RecurringTestWorkspace {
    tasks: TaskService,
    pages: Mutex<Vec<PageMeta>>,
}

impl RecurringTestWorkspace {
    fn new(now_iso: &str) -> Self {
        let store = Arc::new(MemTaskStore::default());
        let tasks = TaskService::new(
            store.clone(),
            store,
            Arc::new(FixedClock(now_iso.to_string())),
            Arc::new(SeqIds(Mutex::new(0))),
        );
        Self {
            tasks,
            pages: Mutex::new(vec![PageMeta {
                id: "pg_ops".to_string(),
                title: "Sổ vận hành".to_string(),
                folder: "so-van-hanh_pg_ops".to_string(),
                parent_id: "root".to_string(),
                updated: now_iso.to_string(),
                links_out: Vec::new(),
                icon: None,
                no_sync: false,
                is_template: false,
            }]),
        }
    }
}

#[async_trait]
impl AiWorkspacePort for RecurringTestWorkspace {
    async fn list_pages(&self, _q: Option<&str>) -> Result<IndexView, DomainError> {
        Ok(IndexView {
            pages: self.pages.lock().unwrap().clone(),
            trash: Vec::new(),
        })
    }
    async fn get_page(&self, id: &str) -> Result<Option<PageDetail>, DomainError> {
        let found = self
            .pages
            .lock()
            .unwrap()
            .iter()
            .find(|p| p.id == id)
            .cloned();
        Ok(found.map(|p| PageDetail {
            meta: mize_domain::MainFrontmatter {
                id: p.id,
                title: p.title,
                parent_id: p.parent_id,
                created: p.updated.clone(),
                updated: p.updated,
                icon: p.icon,
                no_sync: p.no_sync,
                is_template: p.is_template,
            },
            body: String::new(),
        }))
    }
    async fn create_page(&self, _title: &str, _parent_id: &str) -> Result<PageMeta, DomainError> {
        Err(DomainError::Validation("unused".to_string()))
    }
    async fn update_body(&self, _id: &str, _body: &str) -> Result<PageMeta, DomainError> {
        Err(DomainError::Validation("unused".to_string()))
    }
    async fn rename_page(
        &self,
        _id: &str,
        _new_title: &str,
        _rename_folder: bool,
    ) -> Result<PageMeta, DomainError> {
        Err(DomainError::Validation("unused".to_string()))
    }
    async fn reparent(&self, _id: &str, _new_parent_id: &str) -> Result<PageMeta, DomainError> {
        Err(DomainError::Validation("unused".to_string()))
    }
    async fn unlink_child(&self, _parent_id: &str, _child_id: &str) -> Result<(), DomainError> {
        Ok(())
    }
    async fn move_to_trash(&self, _id: &str) -> Result<TrashEntry, DomainError> {
        Err(DomainError::Validation("unused".to_string()))
    }
    async fn restore_page(&self, _id: &str) -> Result<PageMeta, DomainError> {
        Err(DomainError::Validation("unused".to_string()))
    }
    async fn create_page_from_template(
        &self,
        _input: CreateFromTemplateInput,
    ) -> Result<PageMeta, DomainError> {
        Err(DomainError::Validation("unused".to_string()))
    }
    async fn save_page_as_template(&self, _page_id: &str) -> Result<PageMeta, DomainError> {
        Err(DomainError::Validation("unused".to_string()))
    }
    async fn search_content(
        &self,
        _query: &str,
        _limit: usize,
    ) -> Result<Vec<FullTextHit>, DomainError> {
        Ok(Vec::new())
    }
    async fn list_page_assets(&self, _page_id: &str) -> Result<Vec<PageAssetInfo>, DomainError> {
        Ok(Vec::new())
    }
    async fn read_page_asset(
        &self,
        _page_id: &str,
        _asset_name: &str,
    ) -> Result<Option<PageAssetData>, DomainError> {
        Ok(None)
    }
    async fn save_page_media(&self, _page_id: &str, _file: MediaInput) -> Result<String, DomainError> {
        Err(DomainError::Validation("unused".to_string()))
    }
    async fn get_cached_file_meta(
        &self,
        _file_id: &str,
    ) -> Result<Option<CachedChatFileMeta>, DomainError> {
        Ok(None)
    }
    async fn read_cached_file_pages(
        &self,
        _file_id: &str,
    ) -> Result<Option<Vec<CachedDocumentPage>>, DomainError> {
        Ok(None)
    }
    async fn read_cached_file_bytes(&self, _file_id: &str) -> Result<Option<Vec<u8>>, DomainError> {
        Ok(None)
    }
    async fn render_document_page(
        &self,
        _req: DocumentRenderRequest,
    ) -> Result<RenderedDocumentImage, DomainError> {
        Err(DomainError::Validation("unused".to_string()))
    }
    async fn list_tasks(&self, filter: TaskFilter) -> Result<Vec<TaskItem>, DomainError> {
        self.tasks.list_tasks(filter).await
    }
    async fn get_task(&self, id: &str) -> Result<Option<TaskItem>, DomainError> {
        self.tasks.get_task(id).await
    }
    async fn create_task(&self, input: CreateTaskInput) -> Result<TaskItem, DomainError> {
        self.tasks.create_task(input).await
    }
    async fn update_task(&self, id: &str, patch: UpdateTaskInput) -> Result<TaskItem, DomainError> {
        self.tasks.update_task(id, patch).await
    }
    async fn toggle_task(&self, id: &str, done: bool) -> Result<TaskItem, DomainError> {
        self.tasks.toggle_task(id, done).await
    }
    async fn toggle_task_with_next(
        &self,
        id: &str,
        done: bool,
        utc_offset_minutes: Option<i32>,
    ) -> Result<(TaskItem, Option<TaskItem>), DomainError> {
        self.tasks
            .toggle_task_with_next_at(id, done, None, utc_offset_minutes)
            .await
    }
    async fn delete_task(&self, id: &str) -> Result<bool, DomainError> {
        self.tasks.delete_task(id).await
    }
}

#[tokio::test]
async fn list_tasks_projects_recurring_virtuals_busy_times_free_slots_and_sorts_undated_last() {
    let ws = RecurringTestWorkspace::new("2026-12-07T02:00:00.000Z");
    let ctx = ResolvedTimeContext::from_parts("2026-12-07", "08:30", 420, None).unwrap(); // Mon

    let standup = ws
        .create_task(CreateTaskInput {
            title: "Standup sáng".to_string(),
            due_date: Some("2026-12-07".to_string()),
            due_time: Some("09:00".to_string()),
            repeat: Some(TaskRepeat::Weekdays),
            page_id: Some("pg_ops".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let undated = ws
        .create_task(CreateTaskInput {
            title: "Ý tưởng không hạn".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    let done_rep = ws
        .create_task(CreateTaskInput {
            title: "Việc lặp đã xong".to_string(),
            due_date: Some("2026-12-07".to_string()),
            due_time: Some("14:00".to_string()),
            repeat: Some(TaskRepeat::Daily),
            ..Default::default()
        })
        .await
        .unwrap();
    ws.update_task(
        &done_rep.id,
        UpdateTaskInput {
            status: Some(TaskStatus::Done),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    // 1. Single future weekday (Wed 2026-12-09) with includeUndated=true:
    //    virtual standup comes BEFORE undated task, populates busyTimes & excludes 09:00 window from suggestedFreeSlots
    let wed = execute_tool_with_context(
        &ws,
        "listTasks",
        json!({
            "fromDate": "2026-12-09",
            "toDate": "2026-12-09",
            "includeUndated": true
        }),
        &ctx,
    )
    .await
    .result;

    assert_eq!(wed["total"], 2);
    let tasks = wed["tasks"].as_array().unwrap();
    assert_eq!(tasks[0]["isVirtualOccurrence"], true);
    assert_eq!(tasks[0]["sourceTaskId"], standup.id);
    assert_eq!(tasks[0]["sourceDueDate"], "2026-12-07");
    assert_eq!(tasks[0]["dueDate"], "2026-12-09");
    assert_eq!(tasks[0]["pageTitle"], "Sổ vận hành");
    assert_eq!(tasks[1]["id"], undated.id); // undated sorted AFTER dated virtual

    let busy = wed["busyTimes"].as_array().unwrap();
    assert_eq!(busy.len(), 1);
    assert_eq!(busy[0]["isVirtualOccurrence"], true);
    assert_eq!(busy[0]["sourceTaskId"], standup.id);
    assert_eq!(busy[0]["dueTime"], "09:00");

    let free: Vec<&str> = wed["suggestedFreeSlots"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(!free.contains(&"08:30"));
    assert!(!free.contains(&"09:00"));
    assert!(!free.contains(&"09:30"));
    assert!(free.contains(&"10:00"));

    // 2. Saturday 2026-12-12: weekdays task does NOT project
    let sat = execute_tool_with_context(
        &ws,
        "listTasks",
        json!({ "fromDate": "2026-12-12", "toDate": "2026-12-12" }),
        &ctx,
    )
    .await
    .result;
    assert_eq!(sat["total"], 0);
    assert!(sat["busyTimes"].as_array().unwrap().is_empty());

    // 3. status="done" and overdueOnly=true NEVER emit virtual occurrences
    let done_list = execute_tool_with_context(
        &ws,
        "listTasks",
        json!({ "status": "done", "fromDate": "2026-12-09", "toDate": "2026-12-09" }),
        &ctx,
    )
    .await
    .result;
    assert_eq!(done_list["total"], 0);

    // 4. Giant multi-year range is safely capped at 90 days of virtual projection
    let giant = execute_tool_with_context(
        &ws,
        "listTasks",
        json!({ "fromDate": "2026-12-07", "toDate": "2035-12-31", "limit": 100 }),
        &ctx,
    )
    .await
    .result;
    let total_giant = giant["total"].as_u64().unwrap();
    assert!(total_giant > 50 && total_giant <= 70, "expected <= 90-day weekdays cap, got {total_giant}");
}

#[tokio::test]
async fn propose_task_plan_detects_conflicts_against_virtual_occurrences_and_respects_exclusions() {
    let ws = RecurringTestWorkspace::new("2026-12-07T02:00:00.000Z");
    let ctx = ResolvedTimeContext::from_parts("2026-12-07", "08:30", 420, None).unwrap(); // Mon

    // Overdue daily task at 14:00 (due Fri Dec 4) -> projects >= today (Dec 7, Dec 8, Dec 9...)
    let daily_14 = ws
        .create_task(CreateTaskInput {
            title: "Ôn tập tiếng Anh".to_string(),
            due_date: Some("2026-12-04".to_string()),
            due_time: Some("14:00".to_string()),
            repeat: Some(TaskRepeat::Daily),
            ..Default::default()
        })
        .await
        .unwrap();

    // Weekly task on Wednesdays at 10:00
    let _weekly_wed = ws
        .create_task(CreateTaskInput {
            title: "Đồng bộ sprint".to_string(),
            due_date: Some("2026-12-02".to_string()),
            due_time: Some("10:00".to_string()),
            repeat: Some(TaskRepeat::Weekly),
            ..Default::default()
        })
        .await
        .unwrap();

    // Proposing new tasks near 14:00 (daily) and 10:00 (weekly) on Wed Dec 9 catches BOTH virtual conflicts
    let plan = execute_tool_with_context(
        &ws,
        "proposeTaskPlan",
        json!({
            "summary": "Lịch thứ 4",
            "items": [
                {
                    "op": "create",
                    "title": "Họp khách hàng",
                    "dueDate": "2026-12-09",
                    "dueTime": "10:15"
                },
                {
                    "op": "create",
                    "title": "Review PR",
                    "dueDate": "2026-12-09",
                    "dueTime": "14:20"
                }
            ]
        }),
        &ctx,
    )
    .await
    .result;

    let conflicts: Vec<&str> = plan["conflicts"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(
        conflicts
            .iter()
            .any(|c| c.contains("Đồng bộ sprint") && c.contains("lặp dự kiến")),
        "expected conflict with weekly virtual occurrence: {conflicts:?}"
    );
    assert!(
        conflicts
            .iter()
            .any(|c| c.contains("Ôn tập tiếng Anh") && c.contains("lặp dự kiến")),
        "expected conflict with daily virtual occurrence: {conflicts:?}"
    );

    // Updating the recurring task itself MUST NOT false-conflict with its own virtual occurrence
    let self_update = execute_tool_with_context(
        &ws,
        "proposeTaskPlan",
        json!({
            "summary": "Đổi giờ học",
            "items": [
                {
                    "op": "update",
                    "taskId": daily_14.id,
                    "dueDate": "2026-12-09",
                    "dueTime": "14:15"
                }
            ]
        }),
        &ctx,
    )
    .await
    .result;
    assert!(
        self_update["conflicts"].as_array().unwrap().is_empty(),
        "updating a recurring task must not conflict with itself: {:?}",
        self_update["conflicts"]
    );

    // Past date before today (Dec 6) must NOT project overdue daily_14 as a virtual conflict
    let past_day = execute_tool_with_context(
        &ws,
        "proposeTaskPlan",
        json!({
            "summary": "Ghi bù quá khứ",
            "items": [
                {
                    "op": "create",
                    "title": "Bù log",
                    "dueDate": "2026-12-06",
                    "dueTime": "14:00"
                }
            ]
        }),
        &ctx,
    )
    .await
    .result;
    assert!(past_day["conflicts"].as_array().unwrap().is_empty());
}
