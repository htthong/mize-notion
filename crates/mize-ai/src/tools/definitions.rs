use serde_json::{json, Value};

pub fn tool_definitions() -> Vec<Value> {
    let mut defs = Vec::with_capacity(25);
    defs.extend(page_tool_schemas());
    defs.extend(media_tool_schemas());
    defs.extend(task_tool_schemas());
    defs
}

fn page_tool_schemas() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "getPage",
                "description": "Đọc đầy đủ một trang: trả về {meta, body} (toàn văn main.md). BẮT BUỘC gọi trước khi updateContent khi sửa trang khác hoặc khi nội dung trang hiện tại trong ngữ cảnh bị cắt ở 8.000 ký tự.",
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
                "description": "Tìm kiếm toàn văn trên cả tiêu đề và nội dung các trang (không phân biệt dấu), trả về đoạn trích snippet. Chủ động dùng để tra cứu và tổng hợp thông tin xuyên nhiều trang.",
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
                "description": "Ghi toàn bộ nội dung mới (main.md) cho trang. Nếu nội dung trang trong ngữ cảnh bị cắt ở 8.000 ký tự, BẮT BUỘC gọi getPage(id) đọc đủ toàn văn trước để không làm mất phần cuối. BẮT BUỘC giữ nguyên mọi dòng [[page:id|...]] và ảnh nhúng ./assets/... đang có, trừ khi user yêu cầu gỡ/xóa rõ ràng (allowDropCards:true / allowDropAssets:true). Không lặp tiêu đề bằng # ở đầu body và không chèn lời mở đầu/kết luận hội thoại. baseUpdated = EXACTLY giá trị updated mới nhất; nếu lỗi stale, rebase lên currentBody rồi gọi lại.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pageId": { "type": "string" },
                        "newBody": { "type": "string", "description": "Toàn bộ body mới (giữ nguyên các dòng [[page:]] và ảnh ./assets/... trừ khi được phép gỡ)" },
                        "baseUpdated": { "type": "string", "description": "Giá trị updated mới nhất của trang lúc đọc ngữ cảnh hoặc từ getPage" },
                        "allowDropCards": { "type": "boolean", "description": "Chỉ true khi user yêu cầu gỡ thẻ trang con rõ ràng hoặc sau unlink/xóa cùng lượt" },
                        "allowDropAssets": { "type": "boolean", "description": "Chỉ true khi user yêu cầu xóa/gỡ ảnh ./assets/... đang nhúng rõ ràng" }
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
    ]
}

fn media_tool_schemas() -> Vec<Value> {
    vec![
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

fn task_tool_schemas() -> Vec<Value> {
    vec![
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
