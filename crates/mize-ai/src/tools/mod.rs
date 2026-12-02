mod definitions;
mod media;
mod pages;
mod task_plan;
mod tasks;

use serde_json::{json, Value};

use mize_domain::AiWorkspacePort;

use crate::prompt::ResolvedTimeContext;

pub use definitions::tool_definitions;
pub use tasks::resolve_reminder_input;

#[derive(Debug, Clone)]
pub struct ToolInjectedImage {
    pub label: String,
    pub data_url: String,
}

#[derive(Debug, Clone)]
pub struct ToolExecutionOutput {
    pub result: Value,
    pub injected_images: Vec<ToolInjectedImage>,
}

pub(super) fn ok_out(result: Value) -> ToolExecutionOutput {
    ToolExecutionOutput {
        result,
        injected_images: Vec::new(),
    }
}

pub(super) fn err_out(msg: impl Into<String>) -> ToolExecutionOutput {
    ok_out(err_json(msg))
}

pub(super) fn err_json(msg: impl Into<String>) -> Value {
    json!({ "error": msg.into() })
}

pub(super) fn req_str<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

pub async fn execute_tool_with_media(
    app: &dyn AiWorkspacePort,
    name: &str,
    args: Value,
) -> ToolExecutionOutput {
    let local = ResolvedTimeContext::now_local();
    execute_tool_with_context(app, name, args, &local).await
}

pub async fn execute_tool_with_context(
    app: &dyn AiWorkspacePort,
    name: &str,
    args: Value,
    time_ctx: &ResolvedTimeContext,
) -> ToolExecutionOutput {
    execute_tool_with_options(app, name, args, time_ctx, false).await
}

pub async fn execute_tool_with_options(
    app: &dyn AiWorkspacePort,
    name: &str,
    args: Value,
    time_ctx: &ResolvedTimeContext,
    review_edits_before_apply: bool,
) -> ToolExecutionOutput {
    match name {
        "getPage" => ok_out(pages::exec_get_page(app, &args).await),
        "searchPages" => ok_out(pages::exec_search_pages(app, &args).await),
        "searchContent" => ok_out(pages::exec_search_content(app, &args).await),
        "updateContent" => {
            ok_out(pages::exec_update_content(app, &args, review_edits_before_apply).await)
        }
        "createSubPage" => ok_out(pages::exec_create_sub_page(app, &args).await),
        "renamePage" => ok_out(pages::exec_rename_page(app, &args).await),
        "movePage" => ok_out(pages::exec_move_page(app, &args).await),
        "moveToTrash" => ok_out(pages::exec_move_to_trash(app, &args).await),
        "restorePage" => ok_out(pages::exec_restore_page(app, &args).await),
        "listTemplates" => ok_out(pages::exec_list_templates(app, &args).await),
        "createPageFromTemplate" => {
            ok_out(pages::exec_create_page_from_template(app, &args, time_ctx).await)
        }
        "savePageAsTemplate" => ok_out(pages::exec_save_page_as_template(app, &args).await),
        "listPageImages" => ok_out(media::exec_list_page_images(app, &args).await),
        "readPageImage" => media::exec_read_page_image(app, &args).await,
        "searchDocument" => ok_out(media::exec_search_document(app, &args).await),
        "readDocumentPages" => ok_out(media::exec_read_document_pages(app, &args).await),
        "renderDocumentPage" => media::exec_render_document_page(app, &args).await,
        "saveDocumentImageToPage" => {
            ok_out(media::exec_save_document_image_to_page(app, &args, review_edits_before_apply).await)
        }
        "listTasks" => ok_out(tasks::exec_list_tasks(app, &args, time_ctx).await),
        "createTask" => ok_out(tasks::exec_create_task(app, &args, time_ctx).await),
        "updateTask" => ok_out(tasks::exec_update_task(app, &args, time_ctx).await),
        "completeTask" => ok_out(tasks::exec_complete_task(app, &args, time_ctx).await),
        "rescheduleTasks" => ok_out(tasks::exec_reschedule_tasks(app, &args, time_ctx).await),
        "deleteTask" => ok_out(tasks::exec_delete_task(app, &args).await),
        "proposeTaskPlan" => ok_out(task_plan::exec_propose_task_plan(app, &args, time_ctx).await),
        _ => err_out(format!("unknown tool: {name}")),
    }
}

pub async fn execute_tool(app: &dyn AiWorkspacePort, name: &str, args: Value) -> Value {
    execute_tool_with_media(app, name, args).await.result
}
