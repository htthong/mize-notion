use std::collections::{BTreeMap, HashMap, HashSet};

use chrono::{Duration, FixedOffset, NaiveDate, NaiveDateTime, NaiveTime, SecondsFormat, TimeZone, Utc};
use serde_json::{json, Value};
use uuid::Uuid;

use mize_domain::templates::find_builtin_template;
use mize_domain::text::{extract_links, fold_vi, make_snippet, page_folder, slugify};
use mize_domain::{
    canonicalize_utc_iso, AiWorkspacePort, CreateFromTemplateInput, CreateTaskInput,
    DocumentRenderRequest, MediaInput, NormalizedCrop, PageMeta, TaskFilter, TaskItem, TaskRepeat,
    TaskStatus, TemplateSourceKind, UpdateTaskInput,
};

use crate::extract::{extract_office_image_by_index, list_office_images_summary, AttachmentKind};
use crate::prompt::ResolvedTimeContext;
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
                "name": "listTemplates",
                "description": "Liệt kê toàn bộ mẫu trang hiện có: gồm 6 mẫu dựng sẵn của Mize và các mẫu tự tạo (Mẫu của tôi). Dùng khi user hỏi về mẫu trang hoặc trước khi gọi createPageFromTemplate.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "includeBody": {
                            "type": "boolean",
                            "description": "Mặc định false; đặt true khi cần đọc chi tiết nội dung/cấu trúc của từng mẫu."
                        }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "createPageFromTemplate",
                "description": "Tạo trang ghi chú mới từ mẫu dựng sẵn (kind='builtin') hoặc mẫu tự tạo (kind='custom'). Tự động điền {{date}}, {{week}}, {{title}} và sao chép ảnh ./assets/ của mẫu. Nếu parentId khác 'root', client tự chèn thẻ [[page:]] vào trang cha.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "templateId": {
                            "type": "string",
                            "description": "ID mẫu dựng sẵn (paper-reading, experiment-log, meeting-notes, weekly-plan, tech-spec, project-hub) hoặc ID trang mẫu tự tạo."
                        },
                        "kind": {
                            "type": "string",
                            "enum": ["builtin", "custom"],
                            "description": "Loại mẫu; có thể bỏ trống để tự suy luận theo templateId."
                        },
                        "parentId": {
                            "type": "string",
                            "description": "ID trang cha (mặc định \"root\"; không được là trang mẫu)."
                        },
                        "title": {
                            "type": "string",
                            "description": "Tiêu đề tùy chọn; bỏ trống để tự sinh theo tiêu đề mặc định của mẫu."
                        }
                    },
                    "required": ["templateId"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "savePageAsTemplate",
                "description": "Lưu một bản sao của trang thành mẫu mới trong Mẫu của tôi (isTemplate: true, sao chép ảnh ./assets/), giữ nguyên trang gốc và toàn bộ trang con.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pageId": {
                            "type": "string",
                            "description": "ID trang nguồn muốn lưu thành mẫu."
                        }
                    },
                    "required": ["pageId"]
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
        json!({
            "type": "function",
            "function": {
                "name": "listTasks",
                "description": "Tra cứu danh sách công việc & lịch hẹn trong tasks/ kèm pageTitle. Dùng trước khi sửa/xóa nếu chưa rõ id task.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "status": { "type": "string", "enum": ["todo", "done", "all"], "description": "Mặc định todo" },
                        "pageId": { "type": "string", "description": "Lọc việc gắn với một trang ghi chú" },
                        "fromDate": { "type": "string", "description": "Ngày bắt đầu YYYY-MM-DD" },
                        "toDate": { "type": "string", "description": "Ngày kết thúc YYYY-MM-DD" },
                        "overdueOnly": { "type": "boolean", "description": "true để chỉ lấy việc todo quá hạn trước hôm nay" },
                        "includeUndated": { "type": "boolean", "description": "Có gồm việc chưa đặt ngày hay không" },
                        "q": { "type": "string", "description": "Từ khóa tìm kiếm (không phân biệt dấu) theo tiêu đề hoặc ghi chú" },
                        "limit": { "type": "integer", "description": "Số lượng tối đa (mặc định 50, tối đa 100)" }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "createTask",
                "description": "Tạo công việc hoặc lịch hẹn mới trong tasks/. Quy đổi dueDate (YYYY-MM-DD) & dueTime (HH:MM) theo [THỜI GIAN HIỆN TẠI]. Dùng reminderMinutesBefore (vd 15) hoặc reminderAt nếu cần nhắc hẹn.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "title": { "type": "string", "description": "Tiêu đề công việc" },
                        "dueDate": { "type": "string", "description": "Ngày hạn cục bộ YYYY-MM-DD" },
                        "dueTime": { "type": "string", "description": "Giờ cục bộ HH:MM" },
                        "reminderAt": { "type": "string", "description": "Mốc nhắc hẹn (ISO RFC3339 hoặc YYYY-MM-DDTHH:MM theo giờ cục bộ)" },
                        "reminderMinutesBefore": { "type": "integer", "description": "Nhắc trước N phút so với dueDate + dueTime (0..=10080)" },
                        "repeat": { "type": "string", "enum": ["daily", "weekdays", "weekly"], "description": "Chu kỳ lặp lại định kỳ (tùy chọn)" },
                        "pageId": { "type": "string", "description": "ID trang ghi chú liên kết (nếu có)" },
                        "notes": { "type": "string", "description": "Ghi chú thêm cho task" }
                    },
                    "required": ["title"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "updateTask",
                "description": "Cập nhật công việc sẵn có. Trường không truyền giữ nguyên; truyền null để xóa dueDate/dueTime/reminderAt/repeat/pageId.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "description": "ID công việc cần cập nhật" },
                        "title": { "type": "string" },
                        "dueDate": { "type": ["string", "null"] },
                        "dueTime": { "type": ["string", "null"] },
                        "reminderAt": { "type": ["string", "null"] },
                        "reminderMinutesBefore": { "type": ["integer", "null"] },
                        "repeat": { "type": ["string", "null"], "enum": ["daily", "weekdays", "weekly", null] },
                        "pageId": { "type": ["string", "null"] },
                        "notes": { "type": "string" },
                        "status": { "type": "string", "enum": ["todo", "done"] }
                    },
                    "required": ["id"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "completeTask",
                "description": "Đánh dấu hoàn thành (done=true, mặc định) hoặc mở lại (done=false) một công việc.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string" },
                        "done": { "type": "boolean" }
                    },
                    "required": ["id"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "rescheduleTasks",
                "description": "Dời lịch nhiều công việc sang ngày mới. Thay đổi hàng loạt — lần đầu gọi KHÔNG kèm confirm để lấy preview {needsConfirm:true}; chờ user xác nhận rồi gọi lại với confirm:true.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "mode": { "type": "string", "enum": ["overdue", "ids"], "description": "overdue: toàn bộ việc todo quá hạn; ids: theo danh sách taskIds" },
                        "taskIds": { "type": "array", "items": { "type": "string" } },
                        "targetDate": { "type": "string", "description": "Ngày đích YYYY-MM-DD" },
                        "targetTime": { "type": "string", "description": "Giờ đích HH:MM (tùy chọn)" },
                        "clearPastReminders": { "type": "boolean", "description": "Tự xóa reminder đã qua giờ (mặc định true)" },
                        "confirm": { "type": "boolean" }
                    },
                    "required": ["mode", "targetDate"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "deleteTask",
                "description": "Xóa hẳn công việc khỏi tasks/ — destructive. Lần đầu gọi KHÔNG kèm confirm để lấy preview {needsConfirm:true}; chờ user xác nhận rồi gọi lại với confirm:true.",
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
                "name": "proposeTaskPlan",
                "description": "Đề xuất gói thay đổi/sắp xếp công việc để user duyệt bằng checkbox và nút Chấp nhận / Từ chối trước khi ghi xuống đĩa. Dùng khi: (1) thêm hoặc dời việc trùng khung giờ trong ngày, (2) sắp xếp/lập lịch nhiều việc (lập lịch hôm nay, dọn việc cuối ngày), hoặc (3) tách nhiều công việc từ trang/đoạn ghi chú.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "summary": { "type": "string", "description": "Tóm tắt ngắn gọn kế hoạch đề xuất (1 câu)" },
                        "items": {
                            "type": "array",
                            "description": "Danh sách 1..20 thao tác đề xuất",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "op": { "type": "string", "enum": ["create", "update", "complete", "delete"] },
                                    "taskId": { "type": "string", "description": "Bắt buộc với update/complete/delete" },
                                    "title": { "type": "string" },
                                    "dueDate": { "type": ["string", "null"] },
                                    "dueTime": { "type": ["string", "null"] },
                                    "reminderAt": { "type": ["string", "null"] },
                                    "reminderMinutesBefore": { "type": ["integer", "null"] },
                                    "repeat": { "type": ["string", "null"], "enum": ["daily", "weekdays", "weekly", null] },
                                    "pageId": { "type": ["string", "null"] },
                                    "notes": { "type": "string" },
                                    "done": { "type": "boolean", "description": "Dùng cho complete (mặc định true)" },
                                    "reason": { "type": "string", "description": "Lý do ngắn gọn (tùy chọn)" }
                                },
                                "required": ["op"]
                            }
                        }
                    },
                    "required": ["summary", "items"]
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
        "getPage" => ok_out(exec_get_page(app, &args).await),
        "searchPages" => ok_out(exec_search_pages(app, &args).await),
        "searchContent" => ok_out(exec_search_content(app, &args).await),
        "updateContent" => ok_out(exec_update_content(app, &args, review_edits_before_apply).await),
        "createSubPage" => ok_out(exec_create_sub_page(app, &args).await),
        "renamePage" => ok_out(exec_rename_page(app, &args).await),
        "movePage" => ok_out(exec_move_page(app, &args).await),
        "moveToTrash" => ok_out(exec_move_to_trash(app, &args).await),
        "restorePage" => ok_out(exec_restore_page(app, &args).await),
        "listTemplates" => ok_out(exec_list_templates(app, &args).await),
        "createPageFromTemplate" => {
            ok_out(exec_create_page_from_template(app, &args, time_ctx).await)
        }
        "savePageAsTemplate" => ok_out(exec_save_page_as_template(app, &args).await),
        "listPageImages" => ok_out(exec_list_page_images(app, &args).await),
        "readPageImage" => exec_read_page_image(app, &args).await,
        "searchDocument" => ok_out(exec_search_document(app, &args).await),
        "readDocumentPages" => ok_out(exec_read_document_pages(app, &args).await),
        "renderDocumentPage" => exec_render_document_page(app, &args).await,
        "saveDocumentImageToPage" => {
            ok_out(exec_save_document_image_to_page(app, &args, review_edits_before_apply).await)
        }
        "listTasks" => ok_out(exec_list_tasks(app, &args, time_ctx).await),
        "createTask" => ok_out(exec_create_task(app, &args, time_ctx).await),
        "updateTask" => ok_out(exec_update_task(app, &args, time_ctx).await),
        "completeTask" => ok_out(exec_complete_task(app, &args, time_ctx).await),
        "rescheduleTasks" => ok_out(exec_reschedule_tasks(app, &args, time_ctx).await),
        "deleteTask" => ok_out(exec_delete_task(app, &args).await),
        "proposeTaskPlan" => ok_out(exec_propose_task_plan(app, &args, time_ctx).await),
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

async fn exec_update_content(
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
        Ok(updated) => match serde_json::to_value(&updated) {
            Ok(Value::Object(mut obj)) => {
                let folder_changed = rename_folder && updated.folder != meta.folder;
                obj.insert("prevTitle".to_string(), Value::String(meta.title));
                obj.insert("prevFolder".to_string(), Value::String(meta.folder));
                obj.insert("renameFolder".to_string(), Value::Bool(folder_changed));
                Value::Object(obj)
            }
            Ok(other) => other,
            Err(e) => err_json(e.to_string()),
        },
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
        Ok(updated) => match serde_json::to_value(&updated) {
            Ok(Value::Object(mut obj)) => {
                obj.insert("prevParentId".to_string(), Value::String(prev_parent_id));
                Value::Object(obj)
            }
            Ok(other) => other,
            Err(e) => err_json(e.to_string()),
        },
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

async fn exec_list_templates(app: &dyn AiWorkspacePort, args: &Value) -> Value {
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

async fn exec_create_page_from_template(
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

async fn exec_save_page_as_template(app: &dyn AiWorkspacePort, args: &Value) -> Value {
    let Some(page_id) = req_str(args, "pageId") else {
        return err_json("savePageAsTemplate: pageId is required");
    };
    match app.save_page_as_template(page_id).await {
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

async fn exec_save_document_image_to_page(
    app: &dyn AiWorkspacePort,
    args: &Value,
    review_edits_before_apply: bool,
) -> Value {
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
        if review_edits_before_apply {
            return json!({
                "proposal": true,
                "kind": "contentDiff",
                "pageId": target_page_id,
                "title": target_detail.meta.title,
                "baseUpdated": target_detail.meta.updated,
                "prevBody": prev_body,
                "newBody": new_body,
                "allowDropCards": false,
                "fileName": saved_file_name,
                "relPath": rel_path,
                "markdown": markdown,
                "sourcePage": page,
                "width": width,
                "height": height,
                "appended": false,
            });
        }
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

fn validate_ymd(raw: &str, field: &str) -> Result<String, String> {
    let s = raw.trim();
    let ok_shape = s.len() == 10
        && s.bytes().enumerate().all(|(i, b)| match i {
            4 | 7 => b == b'-',
            _ => b.is_ascii_digit(),
        })
        && NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok();
    if !ok_shape {
        return Err(format!("{field} phải có định dạng YYYY-MM-DD: {s}"));
    }
    Ok(s.to_string())
}

fn validate_hm(raw: &str, field: &str) -> Result<String, String> {
    let s = raw.trim();
    let ok_shape = s.len() == 5
        && s.bytes().enumerate().all(|(i, b)| match i {
            2 => b == b':',
            _ => b.is_ascii_digit(),
        })
        && NaiveTime::parse_from_str(s, "%H:%M").is_ok();
    if !ok_shape {
        return Err(format!("{field} phải có định dạng HH:MM: {s}"));
    }
    Ok(s.to_string())
}

fn parse_naive_local_datetime(raw: &str) -> Option<NaiveDateTime> {
    for fmt in [
        "%Y-%m-%dT%H:%M:%S",
        "%Y-%m-%dT%H:%M",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%d %H:%M",
    ] {
        if let Ok(dt) = NaiveDateTime::parse_from_str(raw, fmt) {
            return Some(dt);
        }
    }
    None
}

fn local_dt_to_utc_iso(dt: NaiveDateTime, utc_offset_minutes: i32) -> Result<String, String> {
    if !(-720..=840).contains(&utc_offset_minutes) {
        return Err(format!("utcOffsetMinutes không hợp lệ: {utc_offset_minutes}"));
    }
    let offset = FixedOffset::east_opt(utc_offset_minutes * 60)
        .ok_or_else(|| format!("utcOffsetMinutes không hợp lệ: {utc_offset_minutes}"))?;
    let local_dt = offset
        .from_local_datetime(&dt)
        .single()
        .ok_or_else(|| "Không thể quy đổi mốc giờ địa phương sang UTC".to_string())?;
    Ok(local_dt
        .with_timezone(&Utc)
        .to_rfc3339_opts(SecondsFormat::Millis, true))
}

fn time_ctx_to_utc_iso(time_ctx: &ResolvedTimeContext) -> String {
    let d = NaiveDate::parse_from_str(&time_ctx.local_date, "%Y-%m-%d")
        .unwrap_or_else(|_| Utc::now().date_naive());
    let t = NaiveTime::parse_from_str(&time_ctx.local_time, "%H:%M")
        .unwrap_or_else(|_| NaiveTime::from_hms_opt(0, 0, 0).expect("00:00"));
    local_dt_to_utc_iso(d.and_time(t), time_ctx.utc_offset_minutes)
        .unwrap_or_else(|_| Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true))
}

fn parse_minutes_before(val: Option<&Value>) -> Result<Option<i64>, String> {
    match val {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) if n.as_i64().is_some() => Ok(n.as_i64()),
        Some(_) => Err("reminderMinutesBefore phải là số nguyên hoặc null".to_string()),
    }
}

pub fn resolve_reminder_input(
    reminder_at: Option<&Value>,
    minutes_before: Option<i64>,
    due_date: Option<&str>,
    due_time: Option<&str>,
    utc_offset_minutes: i32,
) -> Result<Option<String>, String> {
    if let Some(val) = reminder_at {
        match val {
            Value::Null => {}
            Value::String(raw) => {
                let trimmed = raw.trim();
                if !trimmed.is_empty() {
                    if let Ok(canon) = canonicalize_utc_iso(trimmed) {
                        return Ok(Some(canon));
                    }
                    if let Some(naive) = parse_naive_local_datetime(trimmed) {
                        return local_dt_to_utc_iso(naive, utc_offset_minutes).map(Some);
                    }
                    return Err(format!(
                        "reminderAt không hợp lệ (dùng ISO RFC3339 hoặc YYYY-MM-DDTHH:MM): {trimmed}"
                    ));
                }
            }
            _ => {
                return Err("reminderAt phải là chuỗi thời gian hoặc null".to_string());
            }
        }
    }

    if let Some(mins) = minutes_before {
        if !(0..=10080).contains(&mins) {
            return Err("reminderMinutesBefore phải nằm trong khoảng 0..=10080".to_string());
        }
        let date_str = due_date
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Cần có dueDate để tính reminderMinutesBefore".to_string())?;
        let d = NaiveDate::parse_from_str(date_str, "%Y-%m-%d")
            .map_err(|_| format!("dueDate không hợp lệ: {date_str}"))?;
        let time_str = due_time
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("09:00");
        let t = NaiveTime::parse_from_str(time_str, "%H:%M")
            .map_err(|_| format!("dueTime không hợp lệ: {time_str}"))?;
        let fire_local = d.and_time(t) - Duration::minutes(mins);
        return local_dt_to_utc_iso(fire_local, utc_offset_minutes).map(Some);
    }

    Ok(None)
}

async fn resolve_page_title(app: &dyn AiWorkspacePort, page_id: Option<&str>) -> Option<String> {
    let pid = page_id.map(str::trim).filter(|s| !s.is_empty())?;
    app.get_page(pid).await.ok().flatten().map(|d| d.meta.title)
}

async fn verify_page_exists(app: &dyn AiWorkspacePort, page_id: &str) -> Result<String, String> {
    let clean = page_id.trim();
    if clean.is_empty() {
        return Err("pageId không được rỗng".to_string());
    }
    match app.get_page(clean).await {
        Ok(Some(detail)) => Ok(detail.meta.title),
        Ok(None) => Err(format!("Không tìm thấy trang với pageId: {clean}")),
        Err(e) => Err(e.to_string()),
    }
}

fn parse_double_opt_str(
    obj: Option<&serde_json::Map<String, Value>>,
    key: &str,
) -> Result<Option<Option<String>>, String> {
    let Some(map) = obj else {
        return Ok(None);
    };
    let Some(val) = map.get(key) else {
        return Ok(None);
    };
    match val {
        Value::Null => Ok(Some(None)),
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                Ok(Some(None))
            } else {
                Ok(Some(Some(trimmed.to_string())))
            }
        }
        _ => Err(format!("{key} phải là chuỗi hoặc null")),
    }
}

fn parse_hm_minutes(hm: &str) -> Option<i32> {
    let trimmed = hm.trim();
    if trimmed.len() != 5 || trimmed.as_bytes().get(2) != Some(&b':') {
        return None;
    }
    let h: i32 = trimmed[..2].parse().ok()?;
    let m: i32 = trimmed[3..].parse().ok()?;
    if !(0..=23).contains(&h) || !(0..=59).contains(&m) {
        return None;
    }
    Some(h * 60 + m)
}

fn format_minutes_hm(mins: i32) -> String {
    format!("{:02}:{:02}", mins / 60, mins % 60)
}

struct DayScheduleAnalysis {
    busy_times: Vec<Value>,
    suggested_free_slots: Vec<String>,
    conflicts: Vec<String>,
}

fn analyze_day_schedule(
    tasks: &[TaskItem],
    target_date: &str,
    excluded_ids: &HashSet<&str>,
    proposed_times: &[(&str, &str)],
    time_ctx: &ResolvedTimeContext,
) -> DayScheduleAnalysis {
    let mut existing_timed: Vec<(i32, &TaskItem)> = tasks
        .iter()
        .filter(|t| {
            t.status == TaskStatus::Todo
                && !excluded_ids.contains(t.id.as_str())
                && t.due_date.as_deref() == Some(target_date)
        })
        .filter_map(|t| {
            t.due_time
                .as_deref()
                .and_then(parse_hm_minutes)
                .map(|m| (m, t))
        })
        .collect();
    existing_timed.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.id.cmp(&b.1.id)));

    let busy_times: Vec<Value> = existing_timed
        .iter()
        .map(|(_, t)| {
            json!({
                "id": t.id,
                "title": t.title,
                "dueTime": t.due_time.as_deref().unwrap_or(""),
            })
        })
        .collect();

    let mut occupied: Vec<(i32, String, String)> = existing_timed
        .iter()
        .map(|(m, t)| {
            (
                *m,
                t.due_time.clone().unwrap_or_default(),
                t.title.clone(),
            )
        })
        .collect();

    let mut conflicts = Vec::new();
    for (prop_title, prop_hm) in proposed_times {
        if let Some(prop_mins) = parse_hm_minutes(prop_hm) {
            for (occ_mins, occ_hm, occ_title) in &occupied {
                if (prop_mins - occ_mins).abs() < 45 {
                    conflicts.push(format!(
                        "{target_date} {prop_hm}: “{prop_title}” gần sát/trùng với “{occ_title}” lúc {occ_hm}"
                    ));
                }
            }
            occupied.push((prop_mins, (*prop_hm).to_string(), (*prop_title).to_string()));
        }
    }

    let now_mins = if target_date == time_ctx.local_date {
        parse_hm_minutes(&time_ctx.local_time).unwrap_or(-1)
    } else {
        -1
    };

    let mut suggested_free_slots = Vec::new();
    let mut slot_mins = 8 * 60;
    while slot_mins <= 21 * 60 && suggested_free_slots.len() < 4 {
        if slot_mins > now_mins
            && occupied
                .iter()
                .all(|(occ_mins, _, _)| (slot_mins - occ_mins).abs() >= 60)
        {
            suggested_free_slots.push(format_minutes_hm(slot_mins));
        }
        slot_mins += 30;
    }

    DayScheduleAnalysis {
        busy_times,
        suggested_free_slots,
        conflicts,
    }
}

fn parse_task_repeat(raw: &str) -> Result<TaskRepeat, String> {
    TaskRepeat::parse(raw).ok_or_else(|| {
        format!(
            "repeat không hợp lệ (chọn daily, weekdays hoặc weekly): {}",
            raw.trim()
        )
    })
}

async fn exec_list_tasks(
    app: &dyn AiWorkspacePort,
    args: &Value,
    time_ctx: &ResolvedTimeContext,
) -> Value {
    let overdue_only = args
        .get("overdueOnly")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let status = if overdue_only {
        Some(TaskStatus::Todo)
    } else {
        match args.get("status").and_then(Value::as_str).map(str::trim) {
            None | Some("") | Some("todo") => Some(TaskStatus::Todo),
            Some("done") => Some(TaskStatus::Done),
            Some("all") => None,
            Some(other) => return err_json(format!("listTasks: status không hợp lệ: {other}")),
        }
    };

    let from_date = match req_str(args, "fromDate") {
        Some(s) => match validate_ymd(s, "fromDate") {
            Ok(v) => Some(v),
            Err(e) => return err_json(e),
        },
        None => None,
    };
    let to_date = match req_str(args, "toDate") {
        Some(s) => match validate_ymd(s, "toDate") {
            Ok(v) => Some(v),
            Err(e) => return err_json(e),
        },
        None => None,
    };
    let single_day = match (&from_date, &to_date) {
        (Some(a), Some(b)) if a == b => Some(a.clone()),
        _ => None,
    };

    let filter = TaskFilter {
        status,
        page_id: req_str(args, "pageId").map(str::to_string),
        from_date,
        to_date,
        include_undated: args.get("includeUndated").and_then(Value::as_bool),
    };

    let mut tasks = match app.list_tasks(filter).await {
        Ok(list) => list,
        Err(e) => return err_json(e.to_string()),
    };

    let day_schedule = single_day
        .as_deref()
        .map(|day| analyze_day_schedule(&tasks, day, &HashSet::new(), &[], time_ctx));

    if overdue_only {
        let today = time_ctx.local_date.as_str();
        tasks.retain(|t| t.due_date.as_deref().is_some_and(|d| d < today));
    }

    if let Some(q) = req_str(args, "q") {
        let fq = fold_vi(q).trim().to_string();
        if !fq.is_empty() {
            tasks.retain(|t| {
                fold_vi(&t.title).contains(&fq) || fold_vi(&t.notes).contains(&fq)
            });
        }
    }

    let total = tasks.len();
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .map(|n| n.clamp(1, 100) as usize)
        .unwrap_or(50);
    let truncated = total > limit;
    tasks.truncate(limit);

    let page_titles: HashMap<String, String> = app
        .list_pages(None)
        .await
        .map(|v| v.pages.into_iter().map(|p| (p.id, p.title)).collect())
        .unwrap_or_default();

    let rows: Vec<Value> = tasks
        .into_iter()
        .map(|task| {
            let page_title = task
                .page_id
                .as_deref()
                .and_then(|pid| page_titles.get(pid))
                .cloned();
            let mut val = serde_json::to_value(&task).unwrap_or(Value::Null);
            if let Some(obj) = val.as_object_mut() {
                if let Some(pt) = page_title {
                    obj.insert("pageTitle".to_string(), Value::String(pt));
                }
            }
            val
        })
        .collect();

    let mut out = json!({
        "today": time_ctx.local_date,
        "total": total,
        "truncated": truncated,
        "tasks": rows,
    });
    if let (Some(sched), Some(obj)) = (day_schedule, out.as_object_mut()) {
        obj.insert("busyTimes".to_string(), Value::Array(sched.busy_times));
        obj.insert(
            "suggestedFreeSlots".to_string(),
            json!(sched.suggested_free_slots),
        );
    }
    out
}

async fn exec_create_task(
    app: &dyn AiWorkspacePort,
    args: &Value,
    time_ctx: &ResolvedTimeContext,
) -> Value {
    let Some(title) = req_str(args, "title") else {
        return err_json("createTask: title is required");
    };
    let due_date = match req_str(args, "dueDate") {
        Some(raw) => match validate_ymd(raw, "dueDate") {
            Ok(v) => Some(v),
            Err(e) => return err_json(e),
        },
        None => None,
    };
    let due_time = match req_str(args, "dueTime") {
        Some(raw) => match validate_hm(raw, "dueTime") {
            Ok(v) => Some(v),
            Err(e) => return err_json(e),
        },
        None => None,
    };

    let page_id = req_str(args, "pageId").map(str::to_string);
    let page_title = if let Some(ref pid) = page_id {
        match verify_page_exists(app, pid).await {
            Ok(pt) => Some(pt),
            Err(e) => return err_json(e),
        }
    } else {
        None
    };

    let minutes_before = match parse_minutes_before(args.get("reminderMinutesBefore")) {
        Ok(v) => v,
        Err(e) => return err_json(e),
    };
    let reminder_at = match resolve_reminder_input(
        args.get("reminderAt"),
        minutes_before,
        due_date.as_deref(),
        due_time.as_deref(),
        time_ctx.utc_offset_minutes,
    ) {
        Ok(v) => v,
        Err(e) => return err_json(e),
    };

    let repeat = match parse_double_opt_str(args.as_object(), "repeat") {
        Ok(Some(Some(raw))) => match parse_task_repeat(&raw) {
            Ok(v) => Some(v),
            Err(e) => return err_json(e),
        },
        Ok(_) => None,
        Err(e) => return err_json(e),
    };

    let notes = args
        .get("notes")
        .and_then(Value::as_str)
        .map(str::to_string);

    match app
        .create_task(CreateTaskInput {
            title: title.to_string(),
            due_date,
            due_time,
            reminder_at,
            repeat,
            page_id,
            notes,
        })
        .await
    {
        Ok(task) => json!({
            "action": "create",
            "task": task,
            "pageTitle": page_title,
        }),
        Err(e) => err_json(e.to_string()),
    }
}

async fn exec_update_task(
    app: &dyn AiWorkspacePort,
    args: &Value,
    time_ctx: &ResolvedTimeContext,
) -> Value {
    let Some(id) = req_str(args, "id") else {
        return err_json("updateTask: id is required");
    };
    let prev_task = match app.get_task(id).await {
        Ok(Some(t)) => t,
        Ok(None) => return err_json(format!("Không tìm thấy công việc: {id}")),
        Err(e) => return err_json(e.to_string()),
    };

    let obj = args.as_object();
    let title = match obj.and_then(|m| m.get("title")) {
        None => None,
        Some(Value::String(s)) => {
            let clean = s.trim();
            if clean.is_empty() {
                return err_json("updateTask: title không được rỗng");
            }
            Some(clean.to_string())
        }
        Some(_) => return err_json("updateTask: title phải là chuỗi"),
    };

    let due_date_patch = match parse_double_opt_str(obj, "dueDate") {
        Ok(Some(Some(raw))) => match validate_ymd(&raw, "dueDate") {
            Ok(v) => Some(Some(v)),
            Err(e) => return err_json(e),
        },
        Ok(other) => other,
        Err(e) => return err_json(e),
    };
    let due_time_patch = match parse_double_opt_str(obj, "dueTime") {
        Ok(Some(Some(raw))) => match validate_hm(&raw, "dueTime") {
            Ok(v) => Some(Some(v)),
            Err(e) => return err_json(e),
        },
        Ok(other) => other,
        Err(e) => return err_json(e),
    };
    let page_id_patch = match parse_double_opt_str(obj, "pageId") {
        Ok(Some(Some(pid))) => match verify_page_exists(app, &pid).await {
            Ok(_) => Some(Some(pid)),
            Err(e) => return err_json(e),
        },
        Ok(other) => other,
        Err(e) => return err_json(e),
    };

    let eff_due_date = match &due_date_patch {
        None => prev_task.due_date.as_deref(),
        Some(opt) => opt.as_deref(),
    };
    let eff_due_time = match &due_time_patch {
        None => prev_task.due_time.as_deref(),
        Some(opt) => opt.as_deref(),
    };

    let rem_at_val = obj.and_then(|m| m.get("reminderAt"));
    let mins_val = obj.and_then(|m| m.get("reminderMinutesBefore"));
    let minutes_before = match parse_minutes_before(mins_val) {
        Ok(v) => v,
        Err(e) => return err_json(e),
    };
    let reminder_patch: Option<Option<String>> = if rem_at_val.is_some() || mins_val.is_some() {
        match resolve_reminder_input(
            rem_at_val,
            minutes_before,
            eff_due_date,
            eff_due_time,
            time_ctx.utc_offset_minutes,
        ) {
            Ok(opt) => Some(opt),
            Err(e) => return err_json(e),
        }
    } else {
        None
    };

    let repeat_patch: Option<Option<TaskRepeat>> = match parse_double_opt_str(obj, "repeat") {
        Ok(None) => None,
        Ok(Some(None)) => Some(None),
        Ok(Some(Some(raw))) => match parse_task_repeat(&raw) {
            Ok(v) => Some(Some(v)),
            Err(e) => return err_json(e),
        },
        Err(e) => return err_json(e),
    };

    let status_patch = match obj.and_then(|m| m.get("status")) {
        None => None,
        Some(Value::String(s)) => match TaskStatus::parse(s) {
            Some(st) => Some(st),
            None => return err_json(format!("status không hợp lệ: {s}")),
        },
        Some(_) => return err_json("status phải là todo hoặc done"),
    };

    let notes_patch = match obj.and_then(|m| m.get("notes")) {
        None => None,
        Some(Value::Null) => Some(String::new()),
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => return err_json("notes phải là chuỗi"),
    };

    let completing_recurring = status_patch == Some(TaskStatus::Done)
        && prev_task.status == TaskStatus::Todo;
    let has_other_fields = title.is_some()
        || due_date_patch.is_some()
        || due_time_patch.is_some()
        || reminder_patch.is_some()
        || repeat_patch.is_some()
        || page_id_patch.is_some()
        || notes_patch.is_some();

    if completing_recurring {
        if has_other_fields {
            if let Err(e) = app
                .update_task(
                    id,
                    UpdateTaskInput {
                        title,
                        due_date: due_date_patch,
                        due_time: due_time_patch,
                        reminder_at: reminder_patch,
                        repeat: repeat_patch,
                        page_id: page_id_patch,
                        notes: notes_patch,
                        status: None,
                    },
                )
                .await
            {
                return err_json(e.to_string());
            }
        }
        return match app
            .toggle_task_with_next(id, true, Some(time_ctx.utc_offset_minutes))
            .await
        {
            Ok((task, spawned)) => {
                let page_title = resolve_page_title(app, task.page_id.as_deref()).await;
                let mut out = json!({
                    "action": "update",
                    "task": task,
                    "prevTask": prev_task,
                    "pageTitle": page_title,
                });
                if let (Some(obj), Some(sp)) = (out.as_object_mut(), spawned) {
                    obj.insert("spawnedTask".to_string(), json!(sp));
                }
                out
            }
            Err(e) => err_json(e.to_string()),
        };
    }

    match app
        .update_task(
            id,
            UpdateTaskInput {
                title,
                due_date: due_date_patch,
                due_time: due_time_patch,
                reminder_at: reminder_patch,
                repeat: repeat_patch,
                page_id: page_id_patch,
                notes: notes_patch,
                status: status_patch,
            },
        )
        .await
    {
        Ok(task) => {
            let page_title = resolve_page_title(app, task.page_id.as_deref()).await;
            json!({
                "action": "update",
                "task": task,
                "prevTask": prev_task,
                "pageTitle": page_title,
            })
        }
        Err(e) => err_json(e.to_string()),
    }
}

async fn exec_complete_task(
    app: &dyn AiWorkspacePort,
    args: &Value,
    time_ctx: &ResolvedTimeContext,
) -> Value {
    let Some(id) = req_str(args, "id") else {
        return err_json("completeTask: id is required");
    };
    let done = args.get("done").and_then(Value::as_bool).unwrap_or(true);
    let prev_task = match app.get_task(id).await {
        Ok(Some(t)) => t,
        Ok(None) => return err_json(format!("Không tìm thấy công việc: {id}")),
        Err(e) => return err_json(e.to_string()),
    };

    match app
        .toggle_task_with_next(id, done, Some(time_ctx.utc_offset_minutes))
        .await
    {
        Ok((task, spawned)) => {
            let page_title = resolve_page_title(app, task.page_id.as_deref()).await;
            let mut out = json!({
                "action": "complete",
                "done": done,
                "task": task,
                "prevTask": prev_task,
                "pageTitle": page_title,
            });
            if let (Some(obj), Some(sp)) = (out.as_object_mut(), spawned) {
                obj.insert("spawnedTask".to_string(), json!(sp));
            }
            out
        }
        Err(e) => err_json(e.to_string()),
    }
}

async fn exec_reschedule_tasks(
    app: &dyn AiWorkspacePort,
    args: &Value,
    time_ctx: &ResolvedTimeContext,
) -> Value {
    let Some(mode) = req_str(args, "mode") else {
        return err_json("rescheduleTasks: mode is required (overdue | ids)");
    };
    if mode != "overdue" && mode != "ids" {
        return err_json(format!("rescheduleTasks: mode không hợp lệ: {mode}"));
    }
    let Some(raw_target_date) = req_str(args, "targetDate") else {
        return err_json("rescheduleTasks: targetDate is required");
    };
    let target_date = match validate_ymd(raw_target_date, "targetDate") {
        Ok(v) => v,
        Err(e) => return err_json(e),
    };
    let target_time = match req_str(args, "targetTime") {
        Some(raw) => match validate_hm(raw, "targetTime") {
            Ok(v) => Some(v),
            Err(e) => return err_json(e),
        },
        None => None,
    };
    let clear_past_reminders = args
        .get("clearPastReminders")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let confirm = args
        .get("confirm")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let open_tasks = match app
        .list_tasks(TaskFilter {
            status: Some(TaskStatus::Todo),
            ..Default::default()
        })
        .await
    {
        Ok(list) => list,
        Err(e) => return err_json(e.to_string()),
    };

    let targets: Vec<TaskItem> = if mode == "overdue" {
        let today = time_ctx.local_date.as_str();
        open_tasks
            .into_iter()
            .filter(|t| t.due_date.as_deref().is_some_and(|d| d < today))
            .collect()
    } else {
        let Some(arr) = args.get("taskIds").and_then(Value::as_array) else {
            return err_json("rescheduleTasks: taskIds array is required when mode=ids");
        };
        let wanted: HashSet<String> = arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect();
        if wanted.is_empty() {
            return err_json("rescheduleTasks: taskIds không được rỗng");
        }
        open_tasks
            .into_iter()
            .filter(|t| wanted.contains(&t.id))
            .collect()
    };

    if targets.is_empty() {
        return json!({
            "action": "reschedule",
            "targetDate": target_date,
            "count": 0,
            "updated": [],
            "prevTasks": [],
            "message": "Không có công việc chưa xong nào khớp điều kiện cần dời."
        });
    }

    if !confirm {
        let preview_tasks: Vec<Value> = targets
            .iter()
            .map(|t| {
                json!({
                    "id": t.id,
                    "title": t.title,
                    "fromDate": t.due_date,
                    "toDate": target_date,
                })
            })
            .collect();
        return json!({
            "needsConfirm": true,
            "preview": {
                "mode": mode,
                "targetDate": target_date,
                "targetTime": target_time,
                "count": targets.len(),
                "tasks": preview_tasks,
            }
        });
    }

    let now_utc_iso = time_ctx_to_utc_iso(time_ctx);
    let mut updated = Vec::with_capacity(targets.len());
    let mut prev_tasks = Vec::with_capacity(targets.len());

    for prev in targets {
        let clear_rem = clear_past_reminders
            && prev
                .reminder_at
                .as_deref()
                .is_some_and(|rem| {
                    canonicalize_utc_iso(rem)
                        .map(|c| c < now_utc_iso)
                        .unwrap_or(true)
                });
        let patch = UpdateTaskInput {
            due_date: Some(Some(target_date.clone())),
            due_time: target_time.as_ref().map(|tm| Some(tm.clone())),
            reminder_at: if clear_rem { Some(None) } else { None },
            ..Default::default()
        };
        match app.update_task(&prev.id, patch).await {
            Ok(next) => {
                prev_tasks.push(prev);
                updated.push(next);
            }
            Err(e) => return err_json(e.to_string()),
        }
    }

    json!({
        "action": "reschedule",
        "targetDate": target_date,
        "targetTime": target_time,
        "count": updated.len(),
        "updated": updated,
        "prevTasks": prev_tasks,
    })
}

async fn exec_delete_task(app: &dyn AiWorkspacePort, args: &Value) -> Value {
    let Some(id) = req_str(args, "id") else {
        return err_json("deleteTask: id is required");
    };
    let confirm = args
        .get("confirm")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let prev_task = match app.get_task(id).await {
        Ok(Some(t)) => t,
        Ok(None) => return err_json(format!("Không tìm thấy công việc: {id}")),
        Err(e) => return err_json(e.to_string()),
    };
    let page_title = resolve_page_title(app, prev_task.page_id.as_deref()).await;

    if !confirm {
        return json!({
            "needsConfirm": true,
            "preview": {
                "id": prev_task.id,
                "title": prev_task.title,
                "status": prev_task.status,
                "dueDate": prev_task.due_date,
                "dueTime": prev_task.due_time,
                "pageId": prev_task.page_id,
                "pageTitle": page_title,
            }
        });
    }

    match app.delete_task(id).await {
        Ok(deleted) => json!({
            "action": "delete",
            "deleted": deleted,
            "id": id,
            "prevTask": prev_task,
            "pageTitle": page_title,
        }),
        Err(e) => err_json(e.to_string()),
    }
}

async fn exec_propose_task_plan(
    app: &dyn AiWorkspacePort,
    args: &Value,
    time_ctx: &ResolvedTimeContext,
) -> Value {
    let Some(summary) = req_str(args, "summary").map(str::to_string) else {
        return err_json("proposeTaskPlan: summary is required");
    };
    let Some(raw_items) = args.get("items").and_then(Value::as_array) else {
        return err_json("proposeTaskPlan: items phải là một mảng");
    };
    if raw_items.is_empty() || raw_items.len() > 20 {
        return err_json("proposeTaskPlan: items phải có từ 1 đến 20 mục");
    }

    let all_todo_tasks = match app
        .list_tasks(TaskFilter {
            status: Some(TaskStatus::Todo),
            ..Default::default()
        })
        .await
    {
        Ok(list) => list,
        Err(e) => return err_json(e.to_string()),
    };

    let page_titles: HashMap<String, String> = app
        .list_pages(None)
        .await
        .map(|v| v.pages.into_iter().map(|p| (p.id, p.title)).collect())
        .unwrap_or_default();

    let mut seen_task_ids: HashSet<String> = HashSet::new();
    let mut touched_ids: HashSet<String> = HashSet::new();
    let mut proposed_by_date: BTreeMap<String, Vec<(String, String)>> = BTreeMap::new();
    let mut items_out: Vec<Value> = Vec::with_capacity(raw_items.len());

    for (idx, raw_item) in raw_items.iter().enumerate() {
        let Some(obj) = raw_item.as_object() else {
            return err_json(format!("proposeTaskPlan: items[{idx}] phải là object"));
        };
        let Some(op) = req_str(raw_item, "op") else {
            return err_json(format!("proposeTaskPlan: items[{idx}].op is required"));
        };
        let item_id = format!("p_{idx}");
        let reason = req_str(raw_item, "reason").map(str::to_string);

        match op {
            "create" => {
                let Some(title) = req_str(raw_item, "title").map(str::to_string) else {
                    return err_json(format!("proposeTaskPlan: items[{idx}].title is required"));
                };
                let due_date = match req_str(raw_item, "dueDate") {
                    Some(raw) => match validate_ymd(raw, "dueDate") {
                        Ok(v) => Some(v),
                        Err(e) => return err_json(e),
                    },
                    None => None,
                };
                let due_time = match req_str(raw_item, "dueTime") {
                    Some(raw) => match validate_hm(raw, "dueTime") {
                        Ok(v) => Some(v),
                        Err(e) => return err_json(e),
                    },
                    None => None,
                };
                let page_id = req_str(raw_item, "pageId").map(str::to_string);
                let page_title = if let Some(ref pid) = page_id {
                    match verify_page_exists(app, pid).await {
                        Ok(pt) => Some(pt),
                        Err(e) => return err_json(e),
                    }
                } else {
                    None
                };
                let minutes_before = match parse_minutes_before(obj.get("reminderMinutesBefore")) {
                    Ok(v) => v,
                    Err(e) => return err_json(e),
                };
                let reminder_at = match resolve_reminder_input(
                    obj.get("reminderAt"),
                    minutes_before,
                    due_date.as_deref(),
                    due_time.as_deref(),
                    time_ctx.utc_offset_minutes,
                ) {
                    Ok(v) => v,
                    Err(e) => return err_json(e),
                };
                let repeat = match parse_double_opt_str(Some(obj), "repeat") {
                    Ok(Some(Some(r))) => match parse_task_repeat(&r) {
                        Ok(valid) => Some(valid.as_str().to_string()),
                        Err(e) => return err_json(e),
                    },
                    Ok(_) => None,
                    Err(e) => return err_json(e),
                };
                let notes = obj
                    .get("notes")
                    .and_then(Value::as_str)
                    .map(str::to_string);

                if let (Some(d), Some(tm)) = (due_date.as_deref(), due_time.as_deref()) {
                    proposed_by_date
                        .entry(d.to_string())
                        .or_default()
                        .push((title.clone(), tm.to_string()));
                }

                items_out.push(json!({
                    "itemId": item_id,
                    "op": "create",
                    "title": title,
                    "dueDate": due_date,
                    "dueTime": due_time,
                    "reminderAt": reminder_at,
                    "repeat": repeat,
                    "pageId": page_id,
                    "pageTitle": page_title,
                    "notes": notes,
                    "reason": reason,
                }));
            }
            "update" => {
                let Some(task_id) = req_str(raw_item, "taskId").map(str::to_string) else {
                    return err_json(format!("proposeTaskPlan: items[{idx}].taskId is required"));
                };
                if !seen_task_ids.insert(task_id.clone()) {
                    return err_json(format!("proposeTaskPlan: taskId bị trùng trong kế hoạch: {task_id}"));
                }
                touched_ids.insert(task_id.clone());
                let prev_task = match app.get_task(&task_id).await {
                    Ok(Some(t)) => t,
                    Ok(None) => return err_json(format!("Không tìm thấy công việc: {task_id}")),
                    Err(e) => return err_json(e.to_string()),
                };

                let title_patch = match obj.get("title") {
                    None => None,
                    Some(Value::String(s)) => {
                        let clean = s.trim();
                        if clean.is_empty() {
                            return err_json("title không được rỗng");
                        }
                        Some(clean.to_string())
                    }
                    Some(_) => return err_json("title phải là chuỗi"),
                };
                let due_date_patch = match parse_double_opt_str(Some(obj), "dueDate") {
                    Ok(Some(Some(raw))) => match validate_ymd(&raw, "dueDate") {
                        Ok(v) => Some(Some(v)),
                        Err(e) => return err_json(e),
                    },
                    Ok(v) => v,
                    Err(e) => return err_json(e),
                };
                let due_time_patch = match parse_double_opt_str(Some(obj), "dueTime") {
                    Ok(Some(Some(raw))) => match validate_hm(&raw, "dueTime") {
                        Ok(v) => Some(Some(v)),
                        Err(e) => return err_json(e),
                    },
                    Ok(v) => v,
                    Err(e) => return err_json(e),
                };
                let page_id_patch = match parse_double_opt_str(Some(obj), "pageId") {
                    Ok(Some(Some(raw))) => match verify_page_exists(app, &raw).await {
                        Ok(_) => Some(Some(raw)),
                        Err(e) => return err_json(e),
                    },
                    Ok(v) => v,
                    Err(e) => return err_json(e),
                };
                let repeat_patch = match parse_double_opt_str(Some(obj), "repeat") {
                    Ok(Some(Some(raw))) => match parse_task_repeat(&raw) {
                        Ok(valid) => Some(Some(valid.as_str().to_string())),
                        Err(e) => return err_json(e),
                    },
                    Ok(v) => v,
                    Err(e) => return err_json(e),
                };
                let notes_patch = match obj.get("notes") {
                    None => None,
                    Some(Value::Null) => Some(String::new()),
                    Some(Value::String(s)) => Some(s.clone()),
                    Some(_) => return err_json("notes phải là chuỗi"),
                };

                let eff_title = title_patch
                    .as_deref()
                    .unwrap_or(&prev_task.title)
                    .to_string();
                let eff_due_date = match &due_date_patch {
                    None => prev_task.due_date.as_deref(),
                    Some(opt) => opt.as_deref(),
                };
                let eff_due_time = match &due_time_patch {
                    None => prev_task.due_time.as_deref(),
                    Some(opt) => opt.as_deref(),
                };
                let rem_at_val = obj.get("reminderAt");
                let mins_val = obj.get("reminderMinutesBefore");
                let minutes_before = match parse_minutes_before(mins_val) {
                    Ok(v) => v,
                    Err(e) => return err_json(e),
                };
                let reminder_patch: Option<Option<String>> = if rem_at_val.is_some() || mins_val.is_some() {
                    match resolve_reminder_input(
                        rem_at_val,
                        minutes_before,
                        eff_due_date,
                        eff_due_time,
                        time_ctx.utc_offset_minutes,
                    ) {
                        Ok(opt) => Some(opt),
                        Err(e) => return err_json(e),
                    }
                } else {
                    None
                };

                let eff_reminder_at = match &reminder_patch {
                    None => prev_task.reminder_at.as_deref(),
                    Some(opt) => opt.as_deref(),
                };
                let eff_page_id = match &page_id_patch {
                    None => prev_task.page_id.as_deref(),
                    Some(opt) => opt.as_deref(),
                };
                let eff_repeat: Option<String> = match &repeat_patch {
                    None => prev_task.repeat.map(|r| r.as_str().to_string()),
                    Some(opt) => opt.clone(),
                };
                let page_title = eff_page_id.and_then(|pid| page_titles.get(pid)).cloned();

                if let (Some(d), Some(tm)) = (eff_due_date, eff_due_time) {
                    proposed_by_date
                        .entry(d.to_string())
                        .or_default()
                        .push((eff_title.clone(), tm.to_string()));
                }

                let mut patch_map = serde_json::Map::new();
                if let Some(t) = title_patch {
                    patch_map.insert("title".to_string(), Value::String(t));
                }
                if let Some(dd) = &due_date_patch {
                    patch_map.insert(
                        "dueDate".to_string(),
                        dd.clone().map(Value::String).unwrap_or(Value::Null),
                    );
                }
                if let Some(dt) = &due_time_patch {
                    patch_map.insert(
                        "dueTime".to_string(),
                        dt.clone().map(Value::String).unwrap_or(Value::Null),
                    );
                }
                if let Some(ra) = &reminder_patch {
                    patch_map.insert(
                        "reminderAt".to_string(),
                        ra.clone().map(Value::String).unwrap_or(Value::Null),
                    );
                }
                if let Some(pi) = &page_id_patch {
                    patch_map.insert(
                        "pageId".to_string(),
                        pi.clone().map(Value::String).unwrap_or(Value::Null),
                    );
                }
                if let Some(rp) = &repeat_patch {
                    patch_map.insert(
                        "repeat".to_string(),
                        rp.clone().map(Value::String).unwrap_or(Value::Null),
                    );
                }
                if let Some(n) = &notes_patch {
                    patch_map.insert("notes".to_string(), Value::String(n.clone()));
                }

                items_out.push(json!({
                    "itemId": item_id,
                    "op": "update",
                    "taskId": task_id,
                    "title": eff_title,
                    "dueDate": eff_due_date,
                    "dueTime": eff_due_time,
                    "reminderAt": eff_reminder_at,
                    "pageId": eff_page_id,
                    "pageTitle": page_title,
                    "repeat": eff_repeat,
                    "notes": notes_patch,
                    "reason": reason,
                    "patch": Value::Object(patch_map),
                    "prevTask": prev_task,
                }));
            }
            "complete" | "delete" => {
                let Some(task_id) = req_str(raw_item, "taskId").map(str::to_string) else {
                    return err_json(format!("proposeTaskPlan: items[{idx}].taskId is required"));
                };
                if !seen_task_ids.insert(task_id.clone()) {
                    return err_json(format!("proposeTaskPlan: taskId bị trùng trong kế hoạch: {task_id}"));
                }
                touched_ids.insert(task_id.clone());
                let prev_task = match app.get_task(&task_id).await {
                    Ok(Some(t)) => t,
                    Ok(None) => return err_json(format!("Không tìm thấy công việc: {task_id}")),
                    Err(e) => return err_json(e.to_string()),
                };
                let page_title = prev_task
                    .page_id
                    .as_deref()
                    .and_then(|pid| page_titles.get(pid))
                    .cloned();

                if op == "complete" {
                    let done = match obj.get("done") {
                        None | Some(Value::Null) => true,
                        Some(Value::Bool(b)) => *b,
                        Some(_) => return err_json("done phải là boolean"),
                    };
                    items_out.push(json!({
                        "itemId": item_id,
                        "op": "complete",
                        "taskId": task_id,
                        "title": prev_task.title,
                        "done": done,
                        "pageId": prev_task.page_id,
                        "pageTitle": page_title,
                        "reason": reason,
                        "prevTask": prev_task,
                    }));
                } else {
                    items_out.push(json!({
                        "itemId": item_id,
                        "op": "delete",
                        "taskId": task_id,
                        "title": prev_task.title,
                        "pageId": prev_task.page_id,
                        "pageTitle": page_title,
                        "reason": reason,
                        "prevTask": prev_task,
                    }));
                }
            }
            other => {
                return err_json(format!(
                    "proposeTaskPlan: op không hợp lệ (create | update | complete | delete): {other}"
                ));
            }
        }
    }

    let excluded_refs: HashSet<&str> = touched_ids.iter().map(String::as_str).collect();
    let mut conflicts: Vec<String> = Vec::new();
    let mut free_slots: Vec<String> = Vec::new();
    let mut free_slots_by_date: Vec<Value> = Vec::new();

    for (date, slots) in &proposed_by_date {
        let slot_refs: Vec<(&str, &str)> = slots
            .iter()
            .map(|(title, hm)| (title.as_str(), hm.as_str()))
            .collect();
        let sched =
            analyze_day_schedule(&all_todo_tasks, date, &excluded_refs, &slot_refs, time_ctx);
        conflicts.extend(sched.conflicts);
        if !sched.suggested_free_slots.is_empty() {
            free_slots_by_date.push(json!({
                "date": date,
                "slots": sched.suggested_free_slots,
            }));
        }
        if date == &time_ctx.local_date || free_slots.is_empty() {
            free_slots = sched.suggested_free_slots;
        }
    }

    json!({
        "proposal": true,
        "kind": "taskPlan",
        "summary": summary,
        "conflicts": conflicts,
        "suggestedFreeSlots": free_slots,
        "suggestedFreeSlotsByDate": free_slots_by_date,
        "items": items_out,
    })
}
