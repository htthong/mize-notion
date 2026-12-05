export interface OpenAiToolSchema {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

function fn(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[] = []
): OpenAiToolSchema {
  return {
    type: "function",
    function: {
      name,
      description,
      parameters: {
        type: "object",
        properties,
        ...(required.length > 0 ? { required } : {}),
      },
    },
  };
}

export const WEB_AI_TOOL_DEFINITIONS: OpenAiToolSchema[] = [
  // Pages (9)
  fn("getPage", "Đọc một trang trả về {meta, body}. Dùng trước khi sửa.", { id: { type: "string" } }, ["id"]),
  fn("searchPages", "Tìm trang theo tiêu đề (bỏ dấu tiếng Việt).", { q: { type: "string" } }, ["q"]),
  fn("searchContent", "Tìm kiếm toàn văn trên tiêu đề và nội dung các trang.", { q: { type: "string" } }, ["q"]),
  fn(
    "updateContent",
    "Ghi nội dung mới cho trang. Giữ nguyên mọi dòng [[page:id|...]] đang có trừ khi allowDropCards=true.",
    {
      pageId: { type: "string" },
      newBody: { type: "string" },
      baseUpdated: { type: "string" },
      allowDropCards: { type: "boolean" },
    },
    ["pageId", "newBody"]
  ),
  fn(
    "createSubPage",
    "Tạo trang mới (hoặc trang con dưới parentId).",
    { title: { type: "string" }, parentId: { type: "string" }, body: { type: "string" } },
    ["title"]
  ),
  fn(
    "renamePage",
    "Đổi tiêu đề trang (hỏi xác nhận trước nếu renameFolder=true).",
    {
      id: { type: "string" },
      title: { type: "string" },
      renameFolder: { type: "boolean" },
      confirm: { type: "boolean" },
    },
    ["id", "title"]
  ),
  fn(
    "movePage",
    "Di chuyển trang sang newParentId mới (hỏi xác nhận trước).",
    { id: { type: "string" }, newParentId: { type: "string" }, confirm: { type: "boolean" } },
    ["id", "newParentId"]
  ),
  fn(
    "moveToTrash",
    "Chuyển trang vào thùng rác (hỏi xác nhận trước).",
    { id: { type: "string" }, confirm: { type: "boolean" } },
    ["id"]
  ),
  fn("restorePage", "Khôi phục trang từ thùng rác.", { id: { type: "string" } }, ["id"]),
  // Templates (3)
  fn("listTemplates", "Liệt kê mẫu trang dựng sẵn và mẫu tùy chỉnh.", {}),
  fn(
    "createPageFromTemplate",
    "Tạo trang mới từ mẫu.",
    {
      kind: { type: "string", enum: ["builtin", "custom"] },
      templateId: { type: "string" },
      parentId: { type: "string" },
      title: { type: "string" },
    },
    ["kind", "templateId"]
  ),
  fn("savePageAsTemplate", "Lưu một trang thành mẫu dùng lại.", { pageId: { type: "string" } }, ["pageId"]),
  // Media & Docs (6)
  fn("listPageImages", "Liệt kê ảnh trong thư mục assets của trang.", { pageId: { type: "string" } }, ["pageId"]),
  fn(
    "readPageImage",
    "Xem trực tiếp một ảnh trong assets của trang.",
    { pageId: { type: "string" }, assetName: { type: "string" } },
    ["pageId", "assetName"]
  ),
  fn("searchDocument", "Tìm từ khóa trong tài liệu đã cache.", { fileId: { type: "string" }, query: { type: "string" } }, ["fileId", "query"]),
  fn(
    "readDocumentPages",
    "Đọc văn bản theo khoảng trang từ tài liệu đã cache.",
    { fileId: { type: "string" }, fromPage: { type: "number" }, toPage: { type: "number" } },
    ["fileId", "fromPage"]
  ),
  fn(
    "renderDocumentPage",
    "Render một trang PDF (có thể cắt crop) thành ảnh để quan sát biểu đồ/bảng.",
    {
      fileId: { type: "string" },
      page: { type: "number" },
      crop: { type: "object" },
      showGrid: { type: "boolean" },
      autoTrim: { type: "boolean" },
    },
    ["fileId", "page"]
  ),
  fn(
    "saveDocumentImageToPage",
    "Lưu ảnh cắt từ tài liệu vào assets của trang và tùy chọn chèn vào main.md.",
    {
      fileId: { type: "string" },
      page: { type: "number" },
      targetPageId: { type: "string" },
      fileName: { type: "string" },
      crop: { type: "object" },
      autoTrim: { type: "boolean" },
      alt: { type: "string" },
      appendToPage: { type: "boolean" },
    },
    ["fileId", "page", "targetPageId"]
  ),
  // Tasks (7)
  fn(
    "listTasks",
    "Liệt kê danh sách việc theo bộ lọc.",
    { status: { type: "string" }, pageId: { type: "string" }, fromDate: { type: "string" }, toDate: { type: "string" } }
  ),
  fn(
    "createTask",
    "Tạo một việc mới.",
    {
      title: { type: "string" },
      dueDate: { type: "string" },
      dueTime: { type: "string" },
      reminderAt: { type: "string" },
      repeat: { type: "string" },
      pageId: { type: "string" },
      notes: { type: "string" },
    },
    ["title"]
  ),
  fn(
    "updateTask",
    "Cập nhật thông tin một việc.",
    {
      id: { type: "string" },
      title: { type: "string" },
      dueDate: { type: ["string", "null"] },
      dueTime: { type: ["string", "null"] },
      reminderAt: { type: ["string", "null"] },
      repeat: { type: ["string", "null"] },
      pageId: { type: ["string", "null"] },
      notes: { type: "string" },
      status: { type: "string" },
    },
    ["id"]
  ),
  fn("completeTask", "Đánh dấu hoàn thành hoặc mở lại một việc.", { id: { type: "string" }, done: { type: "boolean" } }, ["id"]),
  fn(
    "rescheduleTasks",
    "Dời ngày hàng loạt cho các việc (hỏi xác nhận trước).",
    {
      taskIds: { type: "array", items: { type: "string" } },
      targetDate: { type: "string" },
      targetTime: { type: "string" },
      mode: { type: "string", enum: ["selected", "overdue", "today"] },
      confirm: { type: "boolean" },
    },
    ["targetDate"]
  ),
  fn(
    "deleteTask",
    "Xóa một việc (hỏi xác nhận trước).",
    { id: { type: "string" }, confirm: { type: "boolean" } },
    ["id"]
  ),
  fn(
    "proposeTaskPlan",
    "Đề xuất kế hoạch nhiều việc để người dùng duyệt trước khi tạo/sửa/xóa.",
    {
      summary: { type: "string" },
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            op: { type: "string", enum: ["create", "update", "complete", "delete"] },
            taskId: { type: "string" },
            title: { type: "string" },
            dueDate: { type: ["string", "null"] },
            dueTime: { type: ["string", "null"] },
            reminderAt: { type: ["string", "null"] },
            repeat: { type: ["string", "null"] },
            pageId: { type: ["string", "null"] },
            notes: { type: "string" },
            done: { type: "boolean" },
            reason: { type: "string" },
          },
          required: ["op"],
        },
      },
    },
    ["items"]
  ),
];
