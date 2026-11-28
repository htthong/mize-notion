use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};

use mize_domain::text::{extract_links, fold_vi, page_folder};
use mize_domain::{AiWorkspacePort, PageMeta};

fn err_json(msg: impl Into<String>) -> Value {
    json!({ "error": msg.into() })
}

fn req_str<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn can_reparent(pages: &HashMap<String, PageMeta>, id: &str, target_parent_id: &str) -> bool {
    if !pages.contains_key(id) || target_parent_id == id {
        return false;
    }
    if target_parent_id == "root" {
        return true;
    }
    if !pages.contains_key(target_parent_id) {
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

pub fn tool_definitions() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "getPage",
                "description": "Đọc một trang: trả về {meta, body} (body là nội dung main.md). Dùng trước khi sửa trang.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "description": "ID trang cần đọc" }
                    },
                    "required": ["id"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "searchPages",
                "description": "Tìm trang theo tiêu đề (không phân biệt dấu/hoa-thường). Dùng thay vì đoán id.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "q": { "type": "string", "description": "Từ khóa tìm kiếm" }
                    },
                    "required": ["q"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "searchContent",
                "description": "Tìm kiếm toàn văn trên cả tiêu đề và nội dung các trang (không phân biệt dấu), trả về đoạn trích snippet.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "q": { "type": "string", "description": "Từ khóa cần tìm trong nội dung" }
                    },
                    "required": ["q"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "updateContent",
                "description": "Ghi toàn bộ nội dung mới cho trang. BẮT BUỘC giữ nguyên mọi dòng [[page:id|...]] đang có, trừ khi user yêu cầu gỡ rõ ràng (khi đó thêm allowDropCards:true). baseUpdated = EXACTLY giá trị updated trong ngữ cảnh; nếu lỗi stale, rebase lên currentBody rồi gọi lại.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pageId": { "type": "string" },
                        "newBody": { "type": "string", "description": "Toàn bộ body mới (giữ nguyên các dòng [[page:]] trừ khi được phép gỡ)" },
                        "baseUpdated": { "type": "string", "description": "Giá trị updated của trang lúc đọc ngữ cảnh" },
                        "allowDropCards": { "type": "boolean", "description": "Chỉ true khi user yêu cầu gỡ thẻ rõ ràng hoặc sau unlink/xóa cùng lượt" }
                    },
                    "required": ["pageId", "newBody", "baseUpdated"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "createSubPage",
                "description": "Tạo trang con (folder + index). KHÔNG tự chèn dòng [[page:]] vào trang cha — client tự chèn sau khi tool 200.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "parentId": { "type": "string", "description": "ID trang cha (\"root\" nếu tạo ở gốc)" },
                        "title": { "type": "string", "description": "Tiêu đề trang con" }
                    },
                    "required": ["parentId", "title"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "renamePage",
                "description": "Đổi tiêu đề trang (giữ folder). renameFolder=true đổi cả folder — destructive, lần đầu gọi KHÔNG kèm confirm để lấy preview, chờ user xác nhận rồi gọi lại với confirm:true.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string" },
                        "title": { "type": "string", "description": "Tiêu đề mới" },
                        "renameFolder": { "type": "boolean" },
                        "confirm": { "type": "boolean" }
                    },
                    "required": ["id", "title"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "movePage",
                "description": "Di chuyển trang sang trang cha mới (hoặc \"root\"). Thay đổi cấu trúc — lần đầu gọi KHÔNG kèm confirm để lấy preview {needsConfirm:true}; chờ user xác nhận rồi gọi lại với confirm:true.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "description": "ID trang cần di chuyển" },
                        "newParentId": { "type": "string", "description": "ID trang cha mới hoặc \"root\"" },
                        "confirm": { "type": "boolean" }
                    },
                    "required": ["id", "newParentId"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "moveToTrash",
                "description": "Xóa trang vào thùng rác — destructive. Lần đầu gọi KHÔNG kèm confirm để lấy preview {needsConfirm:true}; trình bày cho user và CHỜ xác nhận; khi user xác nhận, gọi lại với confirm:true.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string" },
                        "confirm": { "type": "boolean" }
                    },
                    "required": ["id"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "restorePage",
                "description": "Khôi phục trang từ thùng rác (undo an toàn, không cần confirm).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string" }
                    },
                    "required": ["id"]
                }
            }
        }),
    ]
}

pub async fn execute_tool(app: &dyn AiWorkspacePort, name: &str, args: Value) -> Value {
    match name {
        "getPage" => exec_get_page(app, &args).await,
        "searchPages" => exec_search_pages(app, &args).await,
        "searchContent" => exec_search_content(app, &args).await,
        "updateContent" => exec_update_content(app, &args).await,
        "createSubPage" => exec_create_sub_page(app, &args).await,
        "renamePage" => exec_rename_page(app, &args).await,
        "movePage" => exec_move_page(app, &args).await,
        "moveToTrash" => exec_move_to_trash(app, &args).await,
        "restorePage" => exec_restore_page(app, &args).await,
        _ => err_json(format!("unknown tool: {name}")),
    }
}

async fn exec_get_page(app: &dyn AiWorkspacePort, args: &Value) -> Value {
    let Some(id) = req_str(args, "id") else {
        return err_json("getPage: id is required");
    };
    match app.get_page(id).await {
        Ok(Some(detail)) => serde_json::to_value(detail).unwrap_or_else(|e| err_json(e.to_string())),
        Ok(None) => err_json(format!("page not found: {id}")),
        Err(e) => err_json(e.to_string()),
    }
}

async fn exec_search_pages(app: &dyn AiWorkspacePort, args: &Value) -> Value {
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

async fn exec_search_content(app: &dyn AiWorkspacePort, args: &Value) -> Value {
    let q = args.get("q").and_then(Value::as_str).unwrap_or("");
    if q.trim().is_empty() {
        return json!([]);
    }
    match app.search_content(q, 20).await {
        Ok(hits) => serde_json::to_value(hits).unwrap_or_else(|e| err_json(e.to_string())),
        Err(e) => err_json(e.to_string()),
    }
}

async fn exec_update_content(app: &dyn AiWorkspacePort, args: &Value) -> Value {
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

    match app.update_body(page_id, new_body).await {
        Ok(next_meta) => json!({
            "meta": next_meta,
            "body": new_body,
            "prevBody": detail.body,
        }),
        Err(e) => err_json(e.to_string()),
    }
}

async fn exec_create_sub_page(app: &dyn AiWorkspacePort, args: &Value) -> Value {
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

async fn exec_rename_page(app: &dyn AiWorkspacePort, args: &Value) -> Value {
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
        Ok(updated) => serde_json::to_value(updated).unwrap_or_else(|e| err_json(e.to_string())),
        Err(e) => err_json(e.to_string()),
    }
}

async fn exec_move_page(app: &dyn AiWorkspacePort, args: &Value) -> Value {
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
        Ok(updated) => serde_json::to_value(updated).unwrap_or_else(|e| err_json(e.to_string())),
        Err(e) => err_json(e.to_string()),
    }
}

async fn exec_move_to_trash(app: &dyn AiWorkspacePort, args: &Value) -> Value {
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

async fn exec_restore_page(app: &dyn AiWorkspacePort, args: &Value) -> Value {
    let Some(id) = req_str(args, "id") else {
        return err_json("restorePage: id is required");
    };
    match app.restore_page(id).await {
        Ok(meta) => serde_json::to_value(meta).unwrap_or_else(|e| err_json(e.to_string())),
        Err(e) => err_json(e.to_string()),
    }
}
