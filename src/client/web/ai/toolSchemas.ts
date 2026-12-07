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
  fn(
    "getPage",
    "Đọc đầy đủ một trang: trả về {meta, body} (toàn văn main.md). BẮT BUỘC gọi trước khi updateContent khi sửa trang khác hoặc khi nội dung trang hiện tại trong ngữ cảnh bị cắt ở 8.000 ký tự.",
    { id: { type: "string", description: "ID trang cần đọc" } },
    ["id"]
  ),
  fn(
    "searchPages",
    "Tìm trang theo tiêu đề (không phân biệt dấu/hoa-thường). Dùng thay vì đoán id.",
    { q: { type: "string", description: "Từ khóa tìm kiếm" } },
    ["q"]
  ),
  fn(
    "searchContent",
    "Tìm kiếm toàn văn trên cả tiêu đề và nội dung các trang (không phân biệt dấu), trả về đoạn trích snippet. Chủ động dùng để tra cứu và tổng hợp thông tin xuyên nhiều trang.",
    { q: { type: "string", description: "Từ khóa cần tìm trong nội dung" } },
    ["q"]
  ),
  fn(
    "updateContent",
    "Ghi toàn bộ nội dung mới (main.md) cho trang. Nếu nội dung trang trong ngữ cảnh bị cắt ở 8.000 ký tự, BẮT BUỘC gọi getPage(id) đọc đủ toàn văn trước để không làm mất phần cuối. BẮT BUỘC giữ nguyên mọi dòng [[page:id|...]] và ảnh nhúng ./assets/... đang có, trừ khi user yêu cầu gỡ/xóa rõ ràng (allowDropCards:true / allowDropAssets:true). Không lặp tiêu đề bằng # ở đầu body và không chèn lời mở đầu/kết luận hội thoại. baseUpdated = EXACTLY giá trị updated mới nhất; nếu lỗi stale, rebase lên currentBody rồi gọi lại.",
    {
      pageId: { type: "string" },
      newBody: {
        type: "string",
        description: "Toàn bộ body mới (giữ nguyên các dòng [[page:]] và ảnh ./assets/... trừ khi được phép gỡ)",
      },
      baseUpdated: {
        type: "string",
        description: "Giá trị updated mới nhất của trang lúc đọc ngữ cảnh hoặc từ getPage",
      },
      allowDropCards: {
        type: "boolean",
        description: "Chỉ true khi user yêu cầu gỡ thẻ trang con rõ ràng hoặc sau unlink/xóa cùng lượt",
      },
      allowDropAssets: {
        type: "boolean",
        description: "Chỉ true khi user yêu cầu xóa/gỡ ảnh ./assets/... đang nhúng rõ ràng",
      },
    },
    ["pageId", "newBody", "baseUpdated"]
  ),
  fn(
    "createSubPage",
    "Tạo trang con (folder + index). KHÔNG tự chèn dòng [[page:]] vào trang cha — client tự chèn sau khi tool 200.",
    {
      parentId: { type: "string", description: 'ID trang cha ("root" nếu tạo ở gốc)' },
      title: { type: "string", description: "Tiêu đề trang con" },
    },
    ["parentId", "title"]
  ),
  fn(
    "renamePage",
    "Đổi tiêu đề trang (giữ folder). renameFolder=true đổi cả folder — destructive, lần đầu gọi KHÔNG kèm confirm để lấy preview, chờ user xác nhận rồi gọi lại với confirm:true.",
    {
      id: { type: "string" },
      title: { type: "string", description: "Tiêu đề mới" },
      renameFolder: { type: "boolean" },
      confirm: { type: "boolean" },
    },
    ["id", "title"]
  ),
  fn(
    "movePage",
    'Di chuyển trang sang trang cha mới (hoặc "root"). Thay đổi cấu trúc — lần đầu gọi KHÔNG kèm confirm để lấy preview {needsConfirm:true}; chờ user xác nhận rồi gọi lại với confirm:true.',
    {
      id: { type: "string", description: "ID trang cần di chuyển" },
      newParentId: { type: "string", description: 'ID trang cha mới hoặc "root"' },
      confirm: { type: "boolean" },
    },
    ["id", "newParentId"]
  ),
  fn(
    "moveToTrash",
    "Xóa trang vào thùng rác — destructive. Lần đầu gọi KHÔNG kèm confirm để lấy preview {needsConfirm:true}; trình bày cho user và CHỜ xác nhận; khi user xác nhận, gọi lại với confirm:true.",
    { id: { type: "string" }, confirm: { type: "boolean" } },
    ["id"]
  ),
  fn(
    "restorePage",
    "Khôi phục trang từ thùng rác (undo an toàn, không cần confirm).",
    { id: { type: "string" } },
    ["id"]
  ),
  // Templates (3)
  fn(
    "listTemplates",
    "Liệt kê toàn bộ mẫu trang hiện có: gồm 6 mẫu dựng sẵn của Mize và các mẫu tự tạo (Mẫu của tôi). Dùng khi user hỏi về mẫu trang hoặc trước khi gọi createPageFromTemplate.",
    {
      includeBody: {
        type: "boolean",
        description: "Mặc định false; đặt true khi cần đọc chi tiết nội dung/cấu trúc của từng mẫu.",
      },
    }
  ),
  fn(
    "createPageFromTemplate",
    "Tạo trang ghi chú mới từ mẫu dựng sẵn (kind='builtin') hoặc mẫu tự tạo (kind='custom'). Tự động điền {{date}}, {{week}}, {{title}} và sao chép ảnh ./assets/ của mẫu. Nếu parentId khác 'root', client tự chèn thẻ [[page:]] vào trang cha.",
    {
      templateId: {
        type: "string",
        description:
          "ID mẫu dựng sẵn (paper-reading, experiment-log, meeting-notes, weekly-plan, tech-spec, project-hub) hoặc ID trang mẫu tự tạo.",
      },
      kind: {
        type: "string",
        enum: ["builtin", "custom"],
        description: "Loại mẫu; có thể bỏ trống để tự suy luận theo templateId.",
      },
      parentId: {
        type: "string",
        description: 'ID trang cha (mặc định "root"; không được là trang mẫu).',
      },
      title: {
        type: "string",
        description: "Tiêu đề tùy chọn; bỏ trống để tự sinh theo tiêu đề mặc định của mẫu.",
      },
    },
    ["templateId"]
  ),
  fn(
    "savePageAsTemplate",
    "Lưu một bản sao của trang thành mẫu mới trong Mẫu của tôi (isTemplate: true, sao chép ảnh ./assets/), giữ nguyên trang gốc và toàn bộ trang con.",
    { pageId: { type: "string", description: "ID trang nguồn muốn lưu thành mẫu." } },
    ["pageId"]
  ),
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
