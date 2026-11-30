use tauri::State;

use mize_domain::{CreateTaskInput, TaskFilter, TaskItem, UpdateTaskInput};

use super::{err_str, DesktopState};

#[tauri::command]
pub async fn tasks_list(
    state: State<'_, DesktopState>,
    filter: Option<TaskFilter>,
) -> Result<Vec<TaskItem>, String> {
    state
        .app
        .list_tasks(filter.unwrap_or_default())
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn tasks_get(
    state: State<'_, DesktopState>,
    id: String,
) -> Result<Option<TaskItem>, String> {
    state.app.get_task(&id).await.map_err(err_str)
}

#[tauri::command]
pub async fn tasks_create(
    state: State<'_, DesktopState>,
    input: CreateTaskInput,
) -> Result<TaskItem, String> {
    state.app.create_task(input).await.map_err(err_str)
}

#[tauri::command]
pub async fn tasks_update(
    state: State<'_, DesktopState>,
    id: String,
    patch: UpdateTaskInput,
) -> Result<TaskItem, String> {
    state.app.update_task(&id, patch).await.map_err(err_str)
}

#[tauri::command]
pub async fn tasks_toggle(
    state: State<'_, DesktopState>,
    id: String,
    done: bool,
) -> Result<TaskItem, String> {
    state.app.toggle_task(&id, done).await.map_err(err_str)
}

#[tauri::command]
pub async fn tasks_reschedule_overdue(
    state: State<'_, DesktopState>,
    today_ymd: String,
) -> Result<Vec<TaskItem>, String> {
    state
        .app
        .reschedule_overdue_tasks(&today_ymd)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn tasks_delete(state: State<'_, DesktopState>, id: String) -> Result<bool, String> {
    state.app.delete_task(&id).await.map_err(err_str)
}

#[cfg(test)]
mod tests {
    use mize_domain::{CreateTaskInput, TaskFilter, TaskStatus, UpdateTaskInput};

    #[test]
    fn update_task_input_deserializes_omitted_null_and_string_double_options() {
        let empty: UpdateTaskInput = serde_json::from_str("{}").unwrap();
        assert_eq!(empty, UpdateTaskInput::default());

        let clear_and_set: UpdateTaskInput = serde_json::from_str(
            r#"{
                "title": "Cập nhật báo cáo",
                "dueDate": null,
                "dueTime": "09:30",
                "reminderAt": null,
                "notes": "Bổ sung số liệu",
                "status": "done"
            }"#,
        )
        .unwrap();

        assert_eq!(clear_and_set.title.as_deref(), Some("Cập nhật báo cáo"));
        assert_eq!(clear_and_set.due_date, Some(None));
        assert_eq!(clear_and_set.due_time, Some(Some("09:30".to_string())));
        assert_eq!(clear_and_set.reminder_at, Some(None));
        assert_eq!(clear_and_set.page_id, None);
        assert_eq!(clear_and_set.notes.as_deref(), Some("Bổ sung số liệu"));
        assert_eq!(clear_and_set.status, Some(TaskStatus::Done));

        let set_remaining: UpdateTaskInput = serde_json::from_str(
            r#"{
                "dueDate": "2026-12-05",
                "reminderAt": "2026-12-05T02:00:00Z",
                "pageId": null
            }"#,
        )
        .unwrap();

        assert_eq!(set_remaining.title, None);
        assert_eq!(
            set_remaining.due_date,
            Some(Some("2026-12-05".to_string()))
        );
        assert_eq!(set_remaining.due_time, None);
        assert_eq!(
            set_remaining.reminder_at,
            Some(Some("2026-12-05T02:00:00Z".to_string()))
        );
        assert_eq!(set_remaining.page_id, Some(None));
        assert_eq!(set_remaining.notes, None);
        assert_eq!(set_remaining.status, None);

        let set_page: UpdateTaskInput = serde_json::from_str(
            r#"{
                "pageId": "pg_42",
                "dueTime": null
            }"#,
        )
        .unwrap();
        assert_eq!(set_page.page_id, Some(Some("pg_42".to_string())));
        assert_eq!(set_page.due_time, Some(None));
    }

    #[test]
    fn create_task_input_and_filter_deserialize_camel_case_fields() {
        let create: CreateTaskInput = serde_json::from_str(
            r#"{
                "title": "Soạn đề cương",
                "dueDate": "2026-12-03",
                "dueTime": "14:00",
                "reminderAt": "2026-12-03T06:45:00Z",
                "pageId": "pg1",
                "notes": "Gửi trước buổi họp"
            }"#,
        )
        .unwrap();
        assert_eq!(create.title, "Soạn đề cương");
        assert_eq!(create.due_date.as_deref(), Some("2026-12-03"));
        assert_eq!(create.due_time.as_deref(), Some("14:00"));
        assert_eq!(
            create.reminder_at.as_deref(),
            Some("2026-12-03T06:45:00Z")
        );
        assert_eq!(create.page_id.as_deref(), Some("pg1"));
        assert_eq!(create.notes.as_deref(), Some("Gửi trước buổi họp"));

        let filter: TaskFilter = serde_json::from_str(
            r#"{
                "status": "todo",
                "pageId": "pg1",
                "fromDate": "2026-12-01",
                "toDate": "2026-12-07",
                "includeUndated": true
            }"#,
        )
        .unwrap();
        assert_eq!(filter.status, Some(TaskStatus::Todo));
        assert_eq!(filter.page_id.as_deref(), Some("pg1"));
        assert_eq!(filter.from_date.as_deref(), Some("2026-12-01"));
        assert_eq!(filter.to_date.as_deref(), Some("2026-12-07"));
        assert_eq!(filter.include_undated, Some(true));
    }
}
