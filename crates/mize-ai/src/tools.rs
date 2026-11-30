use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};
use uuid::Uuid;

use mize_domain::text::{extract_links, fold_vi, make_snippet, page_folder, slugify};
use mize_domain::{
    AiWorkspacePort, DocumentRenderRequest, MediaInput, NormalizedCrop, PageMeta,
};

use crate::extract::{extract_office_image_by_index, list_office_images_summary, AttachmentKind};
use crate::vision::{prepare_vision_image, VISION_MAX_DIM};

const CACHE_MISS_MSG: &str =
    "Tệp không còn trong bộ nhớ đệm (cache) — hãy nhờ người dùng đính kèm lại tệp.";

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

fn ok_out(result: Value) -> ToolExecutionOutput {
    ToolExecutionOutput {
        result,
        injected_images: Vec::new(),
    }
}

fn err_out(msg: impl Into<String>) -> ToolExecutionOutput {
    ok_out(err_json(msg))
}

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
        json!({
            "type": "function",
            "function": {
                "name": "listPageImages",
                "description": "Liệt kê danh sách tệp ảnh hiện có trong thư mục assets/ của một trang (kèm fileName, kích thước, alt text và trạng thái được nhúng trong trang). Dùng trước khi gọi readPageImage.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pageId": { "type": "string", "description": "ID trang cần liệt kê ảnh" }
                    },
                    "required": ["pageId"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "readPageImage",
                "description": "Đọc một tệp ảnh nằm trong assets/ của trang để AI quan sát trực quan (ảnh chụp màn hình, biểu đồ, sơ đồ, tài liệu). Truyền fileName từ listPageImages hoặc tên tệp sau ./assets/.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pageId": { "type": "string", "description": "ID trang chứa ảnh" },
                        "assetName": { "type": "string", "description": "Tên tệp ảnh trong assets/ (ví dụ: 20261130-abcd-so-do.png)" }
                    },
                    "required": ["pageId", "assetName"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "searchDocument",
                "description": "Tìm kiếm từ khóa (không phân biệt dấu) trên toàn bộ các trang của tệp tài liệu đã cache (PDF/PPTX/DOCX/XLSX) để biết chính xác nội dung cần tìm nằm ở trang số mấy.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "fileId": { "type": "string", "description": "Mã fileId trong [TỆP TÀI LIỆU ĐÍNH KÈM]" },
                        "query": { "type": "string", "description": "Từ khóa cần tìm trong tài liệu" }
                    },
                    "required": ["fileId", "query"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "readDocumentPages",
                "description": "Đọc toàn bộ văn bản của các trang chỉ định (tối đa 5 trang/lượt) từ tệp tài liệu đã cache.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "fileId": { "type": "string", "description": "Mã fileId của tài liệu" },
                        "fromPage": { "type": "integer", "description": "Số trang bắt đầu (từ 1)" },
                        "toPage": { "type": "integer", "description": "Số trang kết thúc (mặc định bằng fromPage, tối đa fromPage + 4)" }
                    },
                    "required": ["fileId", "fromPage"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "renderDocumentPage",
                "description": "Render trang PDF thành ảnh để AI nhìn trực tiếp (đọc được PDF scan, sơ đồ, biểu đồ, công thức, bảng biểu). Lần đầu gọi không cần crop (tự bật lưới tọa độ 0..1 giúp định vị khung cắt); lần sau có thể truyền crop:{x,y,width,height} để zoom cắt đọc kỹ hoặc kiểm tra khung trước khi lưu. Với DOCX/PPTX, page là số thứ tự ảnh nhúng (từ 1).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "fileId": { "type": "string", "description": "Mã fileId của tài liệu" },
                        "page": { "type": "integer", "description": "Số trang PDF (từ 1) hoặc chỉ số ảnh nhúng với DOCX/PPTX" },
                        "crop": {
                            "type": "object",
                            "description": "Khung cắt chuẩn hóa theo tỷ lệ 0.0..1.0 của trang (tùy chọn)",
                            "properties": {
                                "x": { "type": "number" },
                                "y": { "type": "number" },
                                "width": { "type": "number" },
                                "height": { "type": "number" }
                            },
                            "required": ["x", "y", "width", "height"]
                        },
                        "showGrid": { "type": "boolean", "description": "Hiện lưới tọa độ 0.1..0.9 lên ảnh xem trước (mặc định true khi không có crop)" },
                        "autoTrim": { "type": "boolean", "description": "Tự động cắt gọn viền trắng quanh vùng crop" }
                    },
                    "required": ["fileId", "page"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "saveDocumentImageToPage",
                "description": "Render sạch (không lưới) và cắt đúng khung ảnh từ tài liệu rồi lưu vào ./assets/ của trang ghi chú đích. Nếu appendToPage=true sẽ nối luôn ![alt](./assets/...) vào cuối trang; nếu appendToPage=false sẽ trả về chuỗi markdown để chèn đúng vị trí bằng updateContent.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "fileId": { "type": "string", "description": "Mã fileId của tài liệu" },
                        "page": { "type": "integer", "description": "Số trang PDF (từ 1) hoặc chỉ số ảnh nhúng với DOCX/PPTX" },
                        "targetPageId": { "type": "string", "description": "ID trang ghi chú đích sẽ nhận ảnh" },
                        "crop": {
                            "type": "object",
                            "description": "Khung cắt chuẩn hóa 0.0..1.0 của trang",
                            "properties": {
                                "x": { "type": "number" },
                                "y": { "type": "number" },
                                "width": { "type": "number" },
                                "height": { "type": "number" }
                            },
                            "required": ["x", "y", "width", "height"]
                        },
                        "autoTrim": { "type": "boolean", "description": "Tự cắt gọn viền trắng quanh khung (mặc định true khi có crop)" },
                        "fileName": { "type": "string", "description": "Tên gợi ý cho tệp ảnh lưu (tùy chọn)" },
                        "alt": { "type": "string", "description": "Mô tả alt cho ảnh trong Markdown" },
                        "appendToPage": { "type": "boolean", "description": "true để nối ảnh vào cuối trang ngay; false để lấy markdown chèn đúng mục bằng updateContent" }
                    },
                    "required": ["fileId", "page", "targetPageId"]
                }
            }
        }),
    ]
}

pub async fn execute_tool_with_media(
    app: &dyn AiWorkspacePort,
    name: &str,
    args: Value,
) -> ToolExecutionOutput {
    match name {
        "getPage" => ok_out(exec_get_page(app, &args).await),
        "searchPages" => ok_out(exec_search_pages(app, &args).await),
        "searchContent" => ok_out(exec_search_content(app, &args).await),
        "updateContent" => ok_out(exec_update_content(app, &args).await),
        "createSubPage" => ok_out(exec_create_sub_page(app, &args).await),
        "renamePage" => ok_out(exec_rename_page(app, &args).await),
        "movePage" => ok_out(exec_move_page(app, &args).await),
        "moveToTrash" => ok_out(exec_move_to_trash(app, &args).await),
        "restorePage" => ok_out(exec_restore_page(app, &args).await),
        "listPageImages" => ok_out(exec_list_page_images(app, &args).await),
        "readPageImage" => exec_read_page_image(app, &args).await,
        "searchDocument" => ok_out(exec_search_document(app, &args).await),
        "readDocumentPages" => ok_out(exec_read_document_pages(app, &args).await),
        "renderDocumentPage" => exec_render_document_page(app, &args).await,
        "saveDocumentImageToPage" => ok_out(exec_save_document_image_to_page(app, &args).await),
        _ => err_out(format!("unknown tool: {name}")),
    }
}

pub async fn execute_tool(app: &dyn AiWorkspacePort, name: &str, args: Value) -> Value {
    execute_tool_with_media(app, name, args).await.result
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

async fn exec_list_page_images(app: &dyn AiWorkspacePort, args: &Value) -> Value {
    let Some(page_id) = req_str(args, "pageId") else {
        return err_json("listPageImages: pageId is required");
    };
    match app.list_page_assets(page_id).await {
        Ok(assets) => {
            let images: Vec<_> = assets
                .into_iter()
                .filter(|a| a.mime.starts_with("image/"))
                .collect();
            json!({
                "pageId": page_id,
                "count": images.len(),
                "images": images,
            })
        }
        Err(e) => err_json(e.to_string()),
    }
}

async fn exec_read_page_image(app: &dyn AiWorkspacePort, args: &Value) -> ToolExecutionOutput {
    let Some(page_id) = req_str(args, "pageId") else {
        return err_out("readPageImage: pageId is required");
    };
    let Some(asset_name) = req_str(args, "assetName") else {
        return err_out("readPageImage: assetName is required");
    };

    let asset = match app.read_page_asset(page_id, asset_name).await {
        Ok(Some(a)) => a,
        Ok(None) => return err_out(format!("image asset not found: {asset_name}")),
        Err(e) => return err_out(e.to_string()),
    };

    if !asset.mime.starts_with("image/") {
        return err_out(format!(
            "asset is not an image: {} ({})",
            asset.file_name, asset.mime
        ));
    }

    let file_name = asset.file_name.clone();
    let mime = asset.mime.clone();
    let bytes = asset.bytes;
    let prepared = match tokio::task::spawn_blocking(move || {
        prepare_vision_image(&bytes, Some(&mime), VISION_MAX_DIM)
    })
    .await
    {
        Ok(Ok(p)) => p,
        Ok(Err(e)) => return err_out(e.to_string()),
        Err(e) => return err_out(format!("Lỗi xử lý ảnh: {e}")),
    };

    ToolExecutionOutput {
        result: json!({
            "pageId": page_id,
            "fileName": file_name,
            "mime": prepared.mime,
            "width": prepared.width,
            "height": prepared.height,
            "encodedBytes": prepared.encoded_bytes,
            "resized": prepared.resized,
            "loaded": true,
        }),
        injected_images: vec![ToolInjectedImage {
            label: format!("Ảnh từ trang {page_id}: ./assets/{file_name}"),
            data_url: prepared.data_url,
        }],
    }
}

fn parse_normalized_crop(args: &Value) -> Result<Option<NormalizedCrop>, String> {
    let Some(crop_val) = args.get("crop") else {
        return Ok(None);
    };
    if crop_val.is_null() {
        return Ok(None);
    }
    let Some(obj) = crop_val.as_object() else {
        return Err("crop phải là object {x, y, width, height}".to_string());
    };
    let (Some(raw_x), Some(raw_y), Some(raw_w), Some(raw_h)) = (
        obj.get("x").and_then(Value::as_f64),
        obj.get("y").and_then(Value::as_f64),
        obj.get("width").and_then(Value::as_f64),
        obj.get("height").and_then(Value::as_f64),
    ) else {
        return Err("crop cần đủ 4 số thực x, y, width, height trong khoảng 0..1".to_string());
    };
    if ![raw_x, raw_y, raw_w, raw_h].iter().all(|v| v.is_finite()) {
        return Err("crop chứa giá trị không hợp lệ".to_string());
    }
    let x = raw_x.clamp(0.0, 0.98);
    let y = raw_y.clamp(0.0, 0.98);
    let width = raw_w.clamp(0.02, (1.0 - x).max(0.02));
    let height = raw_h.clamp(0.02, (1.0 - y).max(0.02));
    Ok(Some(NormalizedCrop {
        x,
        y,
        width,
        height,
    }))
}

fn office_kind_from_str(kind: &str) -> Option<AttachmentKind> {
    match kind {
        "docx" => Some(AttachmentKind::Docx),
        "pptx" => Some(AttachmentKind::Pptx),
        "xlsx" => Some(AttachmentKind::Xlsx),
        _ => None,
    }
}

async fn exec_search_document(app: &dyn AiWorkspacePort, args: &Value) -> Value {
    let Some(file_id) = req_str(args, "fileId") else {
        return err_json("searchDocument: fileId is required");
    };
    let query = args.get("query").and_then(Value::as_str).unwrap_or("").trim();

    let meta = match app.get_cached_file_meta(file_id).await {
        Ok(Some(m)) => m,
        Ok(None) => return err_json(CACHE_MISS_MSG),
        Err(e) => return err_json(e.to_string()),
    };
    let pages = match app.read_cached_file_pages(file_id).await {
        Ok(Some(p)) => p,
        Ok(None) => return err_json(CACHE_MISS_MSG),
        Err(e) => return err_json(e.to_string()),
    };

    if query.is_empty() {
        return json!({
            "fileId": file_id,
            "fileName": meta.file_name,
            "totalPages": meta.total_pages,
            "isScanned": meta.is_scanned,
            "matches": [],
        });
    }

    let folded_query = fold_vi(query);
    let tokens: Vec<&str> = folded_query.split_whitespace().collect();
    let mut matches = Vec::new();

    for p in &pages {
        let (snippet, exact) = make_snippet(&p.text, query, 180);
        if exact {
            matches.push(json!({
                "page": p.page,
                "label": p.label,
                "snippet": snippet,
            }));
        } else if !tokens.is_empty() {
            let folded_page = fold_vi(&p.text);
            if tokens.iter().all(|t| folded_page.contains(t)) {
                let (tok_snippet, _) = make_snippet(&p.text, tokens[0], 180);
                matches.push(json!({
                    "page": p.page,
                    "label": p.label,
                    "snippet": tok_snippet,
                }));
            }
        }
        if matches.len() >= 15 {
            break;
        }
    }

    json!({
        "fileId": file_id,
        "fileName": meta.file_name,
        "totalPages": meta.total_pages,
        "isScanned": meta.is_scanned,
        "matches": matches,
    })
}

async fn exec_read_document_pages(app: &dyn AiWorkspacePort, args: &Value) -> Value {
    let Some(file_id) = req_str(args, "fileId") else {
        return err_json("readDocumentPages: fileId is required");
    };
    let Some(from_u64) = args.get("fromPage").and_then(Value::as_u64) else {
        return err_json("readDocumentPages: fromPage is required");
    };
    let from = (from_u64 as usize).max(1);
    let to = args
        .get("toPage")
        .and_then(Value::as_u64)
        .map(|v| (v as usize).max(from))
        .unwrap_or(from)
        .min(from + 4);

    let meta = match app.get_cached_file_meta(file_id).await {
        Ok(Some(m)) => m,
        Ok(None) => return err_json(CACHE_MISS_MSG),
        Err(e) => return err_json(e.to_string()),
    };
    let pages = match app.read_cached_file_pages(file_id).await {
        Ok(Some(p)) => p,
        Ok(None) => return err_json(CACHE_MISS_MSG),
        Err(e) => return err_json(e.to_string()),
    };

    const BUDGET_CHARS: usize = 16_000;
    let mut used = 0usize;
    let mut out_pages = Vec::new();
    for p in pages.into_iter().filter(|p| p.page >= from && p.page <= to) {
        let left = BUDGET_CHARS.saturating_sub(used);
        if left == 0 {
            break;
        }
        let char_len = p.text.chars().count();
        let text = if char_len <= left {
            used += char_len;
            p.text
        } else {
            used += left;
            let prefix: String = p.text.chars().take(left).collect();
            format!("{prefix}\n…(cắt bớt do quá dài)")
        };
        out_pages.push(json!({
            "page": p.page,
            "label": p.label,
            "text": text,
        }));
    }

    json!({
        "fileId": file_id,
        "fileName": meta.file_name,
        "totalPages": meta.total_pages,
        "fromPage": from,
        "toPage": to,
        "pages": out_pages,
    })
}

async fn exec_render_document_page(
    app: &dyn AiWorkspacePort,
    args: &Value,
) -> ToolExecutionOutput {
    let Some(file_id) = req_str(args, "fileId") else {
        return err_out("renderDocumentPage: fileId is required");
    };
    let Some(page_u64) = args.get("page").and_then(Value::as_u64) else {
        return err_out("renderDocumentPage: page is required");
    };
    let page = page_u64 as usize;
    if page == 0 {
        return err_out("renderDocumentPage: page phải >= 1");
    }
    let crop = match parse_normalized_crop(args) {
        Ok(c) => c,
        Err(e) => return err_out(format!("renderDocumentPage: {e}")),
    };

    let meta = match app.get_cached_file_meta(file_id).await {
        Ok(Some(m)) => m,
        Ok(None) => return err_out(CACHE_MISS_MSG),
        Err(e) => return err_out(e.to_string()),
    };

    if meta.kind == "pdf" {
        let total_pages = meta.total_pages.max(1);
        if page > total_pages {
            return err_out(format!(
                "renderDocumentPage: trang {page} vượt quá tổng số trang ({total_pages})"
            ));
        }
        let show_grid = args
            .get("showGrid")
            .and_then(Value::as_bool)
            .unwrap_or(crop.is_none());
        let auto_trim = args
            .get("autoTrim")
            .and_then(Value::as_bool)
            .unwrap_or(crop.is_some());
        let req = DocumentRenderRequest {
            request_id: Uuid::new_v4().to_string(),
            file_id: file_id.to_string(),
            page,
            crop,
            show_grid,
            auto_trim,
            scale: Some(if crop.is_some() { 2.5 } else { 1.8 }),
        };
        let rendered = match app.render_document_page(req).await {
            Ok(r) => r,
            Err(e) => return err_out(e.to_string()),
        };

        let mime = rendered.mime.clone();
        let bytes = rendered.bytes;
        let prepared = match tokio::task::spawn_blocking(move || {
            prepare_vision_image(&bytes, Some(&mime), VISION_MAX_DIM)
        })
        .await
        {
            Ok(Ok(p)) => p,
            Ok(Err(e)) => return err_out(e.to_string()),
            Err(e) => return err_out(format!("Lỗi xử lý ảnh: {e}")),
        };

        let suffix = if crop.is_some() { " (đã cắt)" } else { "" };
        return ToolExecutionOutput {
            result: json!({
                "fileId": file_id,
                "fileName": meta.file_name,
                "page": page,
                "totalPages": rendered.total_pages,
                "cropped": crop.is_some(),
                "showGrid": show_grid,
                "width": prepared.width,
                "height": prepared.height,
                "loaded": true,
            }),
            injected_images: vec![ToolInjectedImage {
                label: format!("{} · Trang {page}{suffix}", meta.file_name),
                data_url: prepared.data_url,
            }],
        };
    }

    let Some(office_kind) = office_kind_from_str(&meta.kind) else {
        return err_out(format!(
            "renderDocumentPage chưa hỗ trợ loại tệp {}",
            meta.kind
        ));
    };
    let raw_doc = match app.read_cached_file_bytes(file_id).await {
        Ok(Some(b)) => b,
        Ok(None) => return err_out(CACHE_MISS_MSG),
        Err(e) => return err_out(e.to_string()),
    };
    let Some((img_name, img_mime, img_bytes)) =
        extract_office_image_by_index(&raw_doc, office_kind, page)
    else {
        let available = list_office_images_summary(&raw_doc, office_kind);
        return ok_out(json!({
            "error": format!("Không tìm thấy ảnh nhúng số {page} trong {}", meta.file_name),
            "availableImages": available,
        }));
    };
    let mime_for_prep = img_mime.clone();
    let prepared = match tokio::task::spawn_blocking(move || {
        prepare_vision_image(&img_bytes, Some(&mime_for_prep), VISION_MAX_DIM)
    })
    .await
    {
        Ok(Ok(p)) => p,
        Ok(Err(e)) => return err_out(e.to_string()),
        Err(e) => return err_out(format!("Lỗi xử lý ảnh: {e}")),
    };

    ToolExecutionOutput {
        result: json!({
            "fileId": file_id,
            "fileName": meta.file_name,
            "imageIndex": page,
            "imageName": img_name,
            "width": prepared.width,
            "height": prepared.height,
            "loaded": true,
        }),
        injected_images: vec![ToolInjectedImage {
            label: format!("{} · Ảnh #{page} ({img_name})", meta.file_name),
            data_url: prepared.data_url,
        }],
    }
}

fn ext_for_image_mime(mime: &str) -> &'static str {
    match mime.to_ascii_lowercase().as_str() {
        "image/png" => "png",
        "image/jpeg" | "image/jpg" => "jpg",
        "image/gif" => "gif",
        _ => "webp",
    }
}

async fn exec_save_document_image_to_page(app: &dyn AiWorkspacePort, args: &Value) -> Value {
    let Some(file_id) = req_str(args, "fileId") else {
        return err_json("saveDocumentImageToPage: fileId is required");
    };
    let Some(page_u64) = args.get("page").and_then(Value::as_u64) else {
        return err_json("saveDocumentImageToPage: page is required");
    };
    let page = page_u64 as usize;
    if page == 0 {
        return err_json("saveDocumentImageToPage: page phải >= 1");
    }
    let Some(target_page_id) = req_str(args, "targetPageId") else {
        return err_json("saveDocumentImageToPage: targetPageId is required");
    };
    let crop = match parse_normalized_crop(args) {
        Ok(c) => c,
        Err(e) => return err_json(format!("saveDocumentImageToPage: {e}")),
    };
    let append_to_page = args
        .get("appendToPage")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let target_detail = match app.get_page(target_page_id).await {
        Ok(Some(d)) => d,
        Ok(None) => return err_json(format!("page not found: {target_page_id}")),
        Err(e) => return err_json(e.to_string()),
    };
    let meta = match app.get_cached_file_meta(file_id).await {
        Ok(Some(m)) => m,
        Ok(None) => return err_json(CACHE_MISS_MSG),
        Err(e) => return err_json(e.to_string()),
    };

    let (mime, img_bytes, width, height) = if meta.kind == "pdf" {
        let total_pages = meta.total_pages.max(1);
        if page > total_pages {
            return err_json(format!(
                "saveDocumentImageToPage: trang {page} vượt quá tổng số trang ({total_pages})"
            ));
        }
        let auto_trim = args
            .get("autoTrim")
            .and_then(Value::as_bool)
            .unwrap_or(crop.is_some());
        let req = DocumentRenderRequest {
            request_id: Uuid::new_v4().to_string(),
            file_id: file_id.to_string(),
            page,
            crop,
            show_grid: false, // Clean output image — never burn grid lines into saved notes
            auto_trim,
            scale: Some(2.5),
        };
        let rendered = match app.render_document_page(req).await {
            Ok(r) => r,
            Err(e) => return err_json(e.to_string()),
        };
        (rendered.mime, rendered.bytes, rendered.width, rendered.height)
    } else if let Some(office_kind) = office_kind_from_str(&meta.kind) {
        let raw_doc = match app.read_cached_file_bytes(file_id).await {
            Ok(Some(b)) => b,
            Ok(None) => return err_json(CACHE_MISS_MSG),
            Err(e) => return err_json(e.to_string()),
        };
        let Some((_, img_mime, img_bytes)) =
            extract_office_image_by_index(&raw_doc, office_kind, page)
        else {
            return err_json(format!(
                "Không tìm thấy ảnh nhúng số {page} trong {}",
                meta.file_name
            ));
        };
        let (w, h) = image::load_from_memory(&img_bytes)
            .map(|i| (i.width(), i.height()))
            .unwrap_or((0, 0));
        (img_mime, img_bytes, w, h)
    } else {
        return err_json(format!(
            "saveDocumentImageToPage chưa hỗ trợ loại tệp {}",
            meta.kind
        ));
    };

    let ext = ext_for_image_mime(&mime);
    let doc_stem = meta
        .file_name
        .rsplit_once('.')
        .map(|(s, _)| s)
        .unwrap_or(&meta.file_name);
    let requested_stem = req_str(args, "fileName")
        .map(|n| n.rsplit_once('.').map(|(s, _)| s).unwrap_or(n))
        .map(slugify)
        .unwrap_or_else(|| format!("{}-p{page}", slugify(doc_stem)));
    let save_name = format!("{requested_stem}.{ext}");

    let rel_path = match app
        .save_page_media(
            target_page_id,
            MediaInput {
                name: save_name,
                mime,
                data: img_bytes,
            },
        )
        .await
    {
        Ok(p) => p,
        Err(e) => return err_json(e.to_string()),
    };

    let saved_file_name = rel_path.trim_start_matches("./assets/").to_string();
    let default_alt = format!("{} — Trang {page}", meta.file_name);
    let clean_alt = req_str(args, "alt")
        .unwrap_or(&default_alt)
        .replace([']', '\r', '\n'], " ")
        .trim()
        .to_string();
    let markdown = format!("![{clean_alt}]({rel_path})");

    if append_to_page {
        let prev_body = target_detail.body;
        let new_body = if prev_body.trim_end().is_empty() {
            format!("{markdown}\n")
        } else {
            format!("{}\n\n{markdown}\n", prev_body.trim_end())
        };
        return match app.update_body(target_page_id, &new_body).await {
            Ok(updated_meta) => json!({
                "pageId": target_page_id,
                "fileName": saved_file_name,
                "relPath": rel_path,
                "markdown": markdown,
                "sourcePage": page,
                "width": width,
                "height": height,
                "appended": true,
                "meta": updated_meta,
                "body": new_body,
                "prevBody": prev_body,
            }),
            Err(e) => err_json(e.to_string()),
        };
    }

    json!({
        "pageId": target_page_id,
        "fileName": saved_file_name,
        "relPath": rel_path,
        "markdown": markdown,
        "sourcePage": page,
        "width": width,
        "height": height,
        "appended": false,
    })
}
