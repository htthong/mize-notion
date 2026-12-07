use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};

use mize_domain::templates::find_builtin_template;
use mize_domain::text::{extract_image_refs, extract_links, fold_vi, page_folder};
use mize_domain::{AiWorkspacePort, CreateFromTemplateInput, PageMeta, TemplateSourceKind};

use crate::prompt::ResolvedTimeContext;

use super::{err_json, req_str};

fn with_json_object_fields(
    serialized: Result<Value, serde_json::Error>,
    enrich: impl FnOnce(&mut serde_json::Map<String, Value>),
) -> Value {
    match serialized {
        Ok(Value::Object(mut obj)) => {
            enrich(&mut obj);
            Value::Object(obj)
        }
        Ok(other) => other,
        Err(e) => err_json(e.to_string()),
    }
}

fn can_reparent(pages: &HashMap<String, PageMeta>, id: &str, target_parent_id: &str) -> bool {
    let Some(page) = pages.get(id) else {
        return false;
    };
    if page.is_template || target_parent_id == id {
        return false;
    }
    if target_parent_id == "root" {
        return true;
    }
    let Some(target) = pages.get(target_parent_id) else {
        return false;
    };
    if target.is_template {
        return false;
    }
    let mut cur = Some(target_parent_id);
    let mut seen = HashSet::new();
    while let Some(cid) = cur {
        if cid == "root" || !seen.insert(cid.to_string()) {
            break;
        }
        if cid == id {
            return false;
        }
        cur = pages.get(cid).map(|p| p.parent_id.as_str());
    }
    true
}

pub(super) async fn exec_get_page(app: &dyn AiWorkspacePort, args: &Value) -> Value {
    let Some(id) = req_str(args, "id") else {
        return err_json("getPage: id is required");
    };
    match app.get_page(id).await {
        Ok(Some(detail)) => serde_json::to_value(detail).unwrap_or_else(|e| err_json(e.to_string())),
        Ok(None) => err_json(format!("page not found: {id}")),
        Err(e) => err_json(e.to_string()),
    }
}

pub(super) async fn exec_search_pages(app: &dyn AiWorkspacePort, args: &Value) -> Value {
    let q = args.get("q").and_then(Value::as_str).unwrap_or("");
    let fq = fold_vi(q).trim().to_string();
    if fq.is_empty() {
        return json!([]);
    }
    match app.list_pages(Some(q)).await {
        Ok(view) => serde_json::to_value(view.pages).unwrap_or_else(|e| err_json(e.to_string())),
        Err(e) => err_json(e.to_string()),
    }
}

pub(super) async fn exec_search_content(app: &dyn AiWorkspacePort, args: &Value) -> Value {
    let q = args.get("q").and_then(Value::as_str).unwrap_or("");
    if q.trim().is_empty() {
        return json!([]);
    }
    match app.search_content(q, 20).await {
        Ok(hits) => serde_json::to_value(hits).unwrap_or_else(|e| err_json(e.to_string())),
        Err(e) => err_json(e.to_string()),
    }
}

pub(super) async fn exec_update_content(
    app: &dyn AiWorkspacePort,
    args: &Value,
    review_edits_before_apply: bool,
) -> Value {
    let Some(page_id) = req_str(args, "pageId") else {
        return err_json("updateContent: pageId is required");
    };
    let Some(new_body) = args.get("newBody").and_then(Value::as_str) else {
        return err_json("updateContent: newBody must be a string");
    };
    let Some(base_updated) = args
        .get("baseUpdated")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return err_json(
            "updateContent: baseUpdated is required (pass the page updated from context)",
        );
    };
    let allow_drop_cards = args
        .get("allowDropCards")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let allow_drop_assets = args
        .get("allowDropAssets")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let detail = match app.get_page(page_id).await {
        Ok(Some(d)) => d,
        Ok(None) => return err_json(format!("page not found: {page_id}")),
        Err(e) => return err_json(e.to_string()),
    };

    // R-T8-conflict: never clobber concurrent autosave.
    if detail.meta.updated != base_updated {
        return json!({
            "error": "stale",
            "currentBody": detail.body,
        });
    }

    // R-T8-merge: never silently drop page cards.
    let next_ids: HashSet<String> = extract_links(new_body).into_iter().map(|l| l.id).collect();
    let mut dropped_seen = HashSet::new();
    let mut dropped = Vec::new();
    for link in extract_links(&detail.body) {
        if !next_ids.contains(&link.id) && dropped_seen.insert(link.id.clone()) {
            dropped.push(link.id);
        }
    }
    if !dropped.is_empty() && !allow_drop_cards {
        return json!({
            "error": "would drop page cards",
            "dropped": dropped,
        });
    }

    // BL-38: never silently drop embedded ./assets/... image references.
    let next_assets: HashSet<String> = extract_image_refs(new_body)
        .into_iter()
        .map(|img| img.file_name)
        .collect();
    let mut dropped_assets_seen = HashSet::new();
    let mut dropped_assets = Vec::new();
    for img in extract_image_refs(&detail.body) {
        if !next_assets.contains(&img.file_name)
            && dropped_assets_seen.insert(img.file_name.clone())
        {
            dropped_assets.push(img.rel_path);
        }
    }
    if !dropped_assets.is_empty() && !allow_drop_assets {
        return json!({
            "error": "would drop page assets",
            "droppedAssets": dropped_assets,
            "hint": "Giữ nguyên các ảnh ./assets/... đang nhúng, hoặc truyền allowDropAssets:true nếu user yêu cầu gỡ/xóa ảnh.",
        });
    }

    if review_edits_before_apply {
        return json!({
            "proposal": true,
            "kind": "contentDiff",
            "pageId": page_id,
            "title": detail.meta.title,
            "baseUpdated": detail.meta.updated,
            "prevBody": detail.body,
            "newBody": new_body,
            "allowDropCards": allow_drop_cards,
            "allowDropAssets": allow_drop_assets,
        });
    }

    match app.update_body(page_id, new_body).await {
        Ok(next_meta) => json!({
            "meta": next_meta,
            "body": new_body,
            "prevBody": detail.body,
        }),
        Err(e) => err_json(e.to_string()),
    }
}

pub(super) async fn exec_create_sub_page(app: &dyn AiWorkspacePort, args: &Value) -> Value {
    let Some(parent_id) = req_str(args, "parentId") else {
        return err_json("createSubPage: parentId is required");
    };
    let Some(title) = req_str(args, "title") else {
        return err_json("createSubPage: title is required");
    };
    if parent_id != "root" {
        let view = match app.list_pages(None).await {
            Ok(v) => v,
            Err(e) => return err_json(e.to_string()),
        };
        if !view.pages.iter().any(|p| p.id == parent_id) {
            return err_json(format!("parent not found: {parent_id}"));
        }
    }
    match app.create_page(title, parent_id).await {
        Ok(meta) => serde_json::to_value(meta).unwrap_or_else(|e| err_json(e.to_string())),
        Err(e) => err_json(e.to_string()),
    }
}

pub(super) async fn exec_rename_page(app: &dyn AiWorkspacePort, args: &Value) -> Value {
    let Some(id) = req_str(args, "id") else {
        return err_json("renamePage: id is required");
    };
    let Some(title) = req_str(args, "title") else {
        return err_json("renamePage: title must be a non-empty string");
    };
    let rename_folder = args
        .get("renameFolder")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let confirm = args
        .get("confirm")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let view = match app.list_pages(None).await {
        Ok(v) => v,
        Err(e) => return err_json(e.to_string()),
    };
    let Some(meta) = view.pages.into_iter().find(|p| p.id == id) else {
        return err_json(format!("page not found: {id}"));
    };

    if rename_folder && !confirm {
        return json!({
            "needsConfirm": true,
            "preview": {
                "id": id,
                "title": title,
                "renameFolder": true,
                "currentFolder": meta.folder,
                "nextFolder": page_folder(title, id),
            }
        });
    }

    match app.rename_page(id, title, rename_folder).await {
        Ok(updated) => {
            let folder_changed = rename_folder && updated.folder != meta.folder;
            with_json_object_fields(serde_json::to_value(&updated), |obj| {
                obj.insert("prevTitle".to_string(), Value::String(meta.title));
                obj.insert("prevFolder".to_string(), Value::String(meta.folder));
                obj.insert("renameFolder".to_string(), Value::Bool(folder_changed));
            })
        }
        Err(e) => err_json(e.to_string()),
    }
}

pub(super) async fn exec_move_page(app: &dyn AiWorkspacePort, args: &Value) -> Value {
    let Some(id) = req_str(args, "id") else {
        return err_json("movePage: id is required");
    };
    let Some(new_parent_id) = req_str(args, "newParentId") else {
        return err_json("movePage: newParentId is required");
    };
    let confirm = args
        .get("confirm")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let view = match app.list_pages(None).await {
        Ok(v) => v,
        Err(e) => return err_json(e.to_string()),
    };
    let map: HashMap<String, PageMeta> = view
        .pages
        .into_iter()
        .map(|p| (p.id.clone(), p))
        .collect();
    let Some(meta) = map.get(id) else {
        return err_json(format!("page not found: {id}"));
    };
    let prev_parent_id = meta.parent_id.clone();
    if new_parent_id != "root" && !map.contains_key(new_parent_id) {
        return err_json(format!("parent not found: {new_parent_id}"));
    }
    if !can_reparent(&map, id, new_parent_id) {
        return err_json(format!(
            "invalid parent: cannot move {id} under {new_parent_id}"
        ));
    }

    if !confirm {
        let to_parent_title = if new_parent_id == "root" {
            "root".to_string()
        } else {
            map[new_parent_id].title.clone()
        };
        return json!({
            "needsConfirm": true,
            "preview": {
                "id": id,
                "title": meta.title,
                "fromParentId": meta.parent_id,
                "toParentId": new_parent_id,
                "toParentTitle": to_parent_title,
            }
        });
    }

    match app.reparent(id, new_parent_id).await {
        Ok(updated) => with_json_object_fields(serde_json::to_value(&updated), |obj| {
            obj.insert("prevParentId".to_string(), Value::String(prev_parent_id));
        }),
        Err(e) => err_json(e.to_string()),
    }
}

pub(super) async fn exec_move_to_trash(app: &dyn AiWorkspacePort, args: &Value) -> Value {
    let Some(id) = req_str(args, "id") else {
        return err_json("moveToTrash: id is required");
    };
    let confirm = args
        .get("confirm")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let view = match app.list_pages(None).await {
        Ok(v) => v,
        Err(e) => return err_json(e.to_string()),
    };
    let Some(meta) = view.pages.into_iter().find(|p| p.id == id) else {
        return err_json(format!("page not found: {id}"));
    };

    if !confirm {
        return json!({
            "needsConfirm": true,
            "preview": {
                "id": id,
                "title": meta.title,
                "parentId": meta.parent_id,
            }
        });
    }

    match app.move_to_trash(id).await {
        Ok(entry) => serde_json::to_value(entry).unwrap_or_else(|e| err_json(e.to_string())),
        Err(e) => err_json(e.to_string()),
    }
}

pub(super) async fn exec_restore_page(app: &dyn AiWorkspacePort, args: &Value) -> Value {
    let Some(id) = req_str(args, "id") else {
        return err_json("restorePage: id is required");
    };
    match app.restore_page(id).await {
        Ok(meta) => serde_json::to_value(meta).unwrap_or_else(|e| err_json(e.to_string())),
        Err(e) => err_json(e.to_string()),
    }
}

pub(super) async fn exec_list_templates(app: &dyn AiWorkspacePort, args: &Value) -> Value {
    let include_body = args
        .get("includeBody")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let builtins = app.list_builtin_templates();
    let view = match app.list_pages(None).await {
        Ok(v) => v,
        Err(e) => return err_json(e.to_string()),
    };
    let mut customs: Vec<PageMeta> = view.pages.into_iter().filter(|p| p.is_template).collect();
    customs.sort_by_key(|p| p.title.to_lowercase());

    let builtin_items: Vec<Value> = builtins
        .into_iter()
        .map(|t| {
            let mut obj = json!({
                "kind": "builtin",
                "id": t.id,
                "name": t.name,
                "tagline": t.tagline,
                "defaultTitle": t.default_title,
                "icon": t.icon,
            });
            if let Some(m) = obj.as_object_mut().filter(|_| include_body) {
                m.insert("body".to_string(), Value::String(t.body));
            }
            obj
        })
        .collect();

    let mut custom_items = Vec::with_capacity(customs.len());
    for p in customs {
        let mut obj = json!({
            "kind": "custom",
            "id": p.id,
            "title": p.title,
            "icon": p.icon,
            "updated": p.updated,
        });
        if include_body {
            let body = match app.get_page(&p.id).await {
                Ok(Some(d)) => d.body,
                _ => String::new(),
            };
            if let Some(m) = obj.as_object_mut() {
                m.insert("body".to_string(), Value::String(body));
            }
        }
        custom_items.push(obj);
    }

    let builtin_count = builtin_items.len();
    let custom_count = custom_items.len();
    json!({
        "total": builtin_count + custom_count,
        "builtinCount": builtin_count,
        "customCount": custom_count,
        "builtin": builtin_items,
        "custom": custom_items,
    })
}

pub(super) async fn exec_create_page_from_template(
    app: &dyn AiWorkspacePort,
    args: &Value,
    time_ctx: &ResolvedTimeContext,
) -> Value {
    let Some(template_id) = req_str(args, "templateId") else {
        return err_json("createPageFromTemplate: templateId is required");
    };
    let kind = match args.get("kind").and_then(Value::as_str).map(str::trim) {
        None | Some("") => {
            if find_builtin_template(template_id).is_some() {
                TemplateSourceKind::Builtin
            } else {
                TemplateSourceKind::Custom
            }
        }
        Some("builtin") => TemplateSourceKind::Builtin,
        Some("custom") => TemplateSourceKind::Custom,
        Some(other) => {
            return err_json(format!(
                "createPageFromTemplate: invalid kind '{other}' (expected 'builtin' or 'custom')"
            ))
        }
    };
    let parent_id = req_str(args, "parentId").unwrap_or("root");
    if parent_id != "root" {
        let view = match app.list_pages(None).await {
            Ok(v) => v,
            Err(e) => return err_json(e.to_string()),
        };
        let Some(parent) = view.pages.iter().find(|p| p.id == parent_id) else {
            return err_json(format!("parent not found: {parent_id}"));
        };
        if parent.is_template {
            return err_json(format!("cannot nest page under template: {parent_id}"));
        }
    }
    let title = req_str(args, "title").map(ToString::to_string);
    let input = CreateFromTemplateInput {
        kind,
        template_id: template_id.to_string(),
        parent_id: parent_id.to_string(),
        title,
        local_date: Some(time_ctx.local_date.clone()),
        week_label: None,
    };
    match app.create_page_from_template(input).await {
        Ok(meta) => serde_json::to_value(meta).unwrap_or_else(|e| err_json(e.to_string())),
        Err(e) => err_json(e.to_string()),
    }
}

pub(super) async fn exec_save_page_as_template(app: &dyn AiWorkspacePort, args: &Value) -> Value {
    let Some(page_id) = req_str(args, "pageId") else {
        return err_json("savePageAsTemplate: pageId is required");
    };
    match app.save_page_as_template(page_id).await {
        Ok(meta) => serde_json::to_value(meta).unwrap_or_else(|e| err_json(e.to_string())),
        Err(e) => err_json(e.to_string()),
    }
}
