use serde::Deserialize;
use tauri::State;

use mize_domain::{
    ApplyTemplateInput, BuiltinTemplate, CreateFromTemplateInput, FullTextHit, IndexView,
    PageDetail, PageMeta, RebuildStats,
};

use super::{err_str, DesktopState};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PagePatchArg {
    pub title: Option<String>,
    pub body: Option<String>,
    pub parent_id: Option<String>,
    pub icon: Option<Option<String>>,
    pub no_sync: Option<bool>,
    pub is_template: Option<bool>,
    pub rename_folder: Option<bool>,
    pub unlink_child_id: Option<String>,
}

#[tauri::command]
pub async fn pages_list(
    state: State<'_, DesktopState>,
    q: Option<String>,
) -> Result<IndexView, String> {
    state.app.list_pages(q.as_deref()).await.map_err(err_str)
}

#[tauri::command]
pub async fn pages_create(
    state: State<'_, DesktopState>,
    title: String,
    parent_id: String,
) -> Result<PageMeta, String> {
    state
        .app
        .create_page(&title, &parent_id)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn pages_get(
    state: State<'_, DesktopState>,
    id: String,
) -> Result<PageDetail, String> {
    state
        .app
        .get_page(&id)
        .await
        .map_err(err_str)?
        .ok_or_else(|| format!("page not found: {id}"))
}

#[tauri::command]
pub async fn pages_update(
    state: State<'_, DesktopState>,
    id: String,
    patch: PagePatchArg,
) -> Result<PageMeta, String> {
    if patch.title.is_none()
        && patch.body.is_none()
        && patch.parent_id.is_none()
        && patch.unlink_child_id.is_none()
        && patch.icon.is_none()
        && patch.no_sync.is_none()
        && patch.is_template.is_none()
    {
        return Err(
            "nothing to update: provide title, body, parentId, icon, noSync, isTemplate, and/or unlinkChildId"
                .to_string(),
        );
    }

    let mut meta: Option<PageMeta> = None;
    if let Some(title) = patch.title {
        meta = Some(
            state
                .app
                .rename_page(&id, &title, patch.rename_folder == Some(true))
                .await
                .map_err(err_str)?,
        );
    }
    if let Some(icon_opt) = patch.icon {
        meta = Some(state.app.set_icon(&id, icon_opt).await.map_err(err_str)?);
    }
    if let Some(no_sync) = patch.no_sync {
        meta = Some(
            state
                .app
                .set_no_sync(&id, no_sync)
                .await
                .map_err(err_str)?,
        );
    }
    if let Some(is_template) = patch.is_template {
        meta = Some(
            state
                .app
                .set_is_template(&id, is_template)
                .await
                .map_err(err_str)?,
        );
    }
    if let Some(body) = patch.body {
        meta = Some(state.app.update_body(&id, &body).await.map_err(err_str)?);
    }
    if let Some(parent_id) = patch.parent_id {
        meta = Some(
            state
                .app
                .reparent(&id, &parent_id)
                .await
                .map_err(err_str)?,
        );
    }
    if let Some(child_id) = patch.unlink_child_id {
        state
            .app
            .unlink_child(&id, &child_id)
            .await
            .map_err(err_str)?;
        let view = state.app.list_pages(None).await.map_err(err_str)?;
        meta = view.pages.into_iter().find(|p| p.id == id);
    }

    meta.ok_or_else(|| format!("page not found: {id}"))
}

#[tauri::command]
pub async fn pages_delete(
    state: State<'_, DesktopState>,
    id: String,
    permanent: bool,
) -> Result<serde_json::Value, String> {
    if permanent {
        let deleted = state.app.delete_permanently(&id).await.map_err(err_str)?;
        Ok(serde_json::json!({ "deleted": deleted }))
    } else {
        let entry = state.app.move_to_trash(&id).await.map_err(err_str)?;
        serde_json::to_value(entry).map_err(err_str)
    }
}

#[tauri::command]
pub async fn pages_restore(
    state: State<'_, DesktopState>,
    id: String,
) -> Result<PageMeta, String> {
    state.app.restore_page(&id).await.map_err(err_str)
}

#[tauri::command]
pub async fn pages_rebuild(state: State<'_, DesktopState>) -> Result<RebuildStats, String> {
    state.app.rebuild_index().await.map_err(err_str)
}

#[tauri::command]
pub async fn pages_search(
    state: State<'_, DesktopState>,
    q: String,
) -> Result<Vec<FullTextHit>, String> {
    state.app.search_content(&q, 30).await.map_err(err_str)
}

#[tauri::command]
pub fn pages_list_templates(state: State<'_, DesktopState>) -> Vec<BuiltinTemplate> {
    state.app.list_builtin_templates()
}

#[tauri::command]
pub async fn pages_create_from_template(
    state: State<'_, DesktopState>,
    input: CreateFromTemplateInput,
) -> Result<PageMeta, String> {
    state
        .app
        .create_page_from_template(input)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn pages_apply_template(
    state: State<'_, DesktopState>,
    input: ApplyTemplateInput,
) -> Result<PageDetail, String> {
    state
        .app
        .apply_template_to_page(input)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn pages_clone_builtin_template(
    state: State<'_, DesktopState>,
    template_id: String,
) -> Result<PageMeta, String> {
    state
        .app
        .clone_builtin_template(&template_id)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn pages_save_as_template(
    state: State<'_, DesktopState>,
    page_id: String,
) -> Result<PageMeta, String> {
    state
        .app
        .save_page_as_template(&page_id)
        .await
        .map_err(err_str)
}
