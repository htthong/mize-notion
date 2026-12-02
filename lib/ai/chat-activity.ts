import type {
  AiChatMessageInput,
  ChatMessagePart,
  ChatToolInvocation,
  ChatUiMessage,
} from "@/src/client";

export type ActionGroupKey =
  | "render_document"
  | "read_document"
  | "save_document_image"
  | "inspect_page_image"
  | "read_notes"
  | "edit_notes"
  | "read_tasks"
  | "edit_tasks"
  | "compact_context"
  | "other";

export type ToolInvocationPart = Extract<ChatMessagePart, { type: "tool-invocation" }>;

export interface ActivityItem {
  key: string;
  invocation: ChatToolInvocation;
  runningLabel: string;
  doneLabel: string;
  detail?: string;
  error?: string;
  interrupted?: boolean;
  thumbTarget?: { pageId: string; fileName: string };
}

export interface ActivityStepGroup {
  key: string;
  groupKey: ActionGroupKey;
  title: string;
  activeTitle: string;
  thoughts: string[];
  items: ActivityItem[];
  hasRunning: boolean;
  hasInterrupted: boolean;
  errorCount: number;
}

export interface AnalyzedAssistantMessage {
  hasActivity: boolean;
  groups: ActivityStepGroup[];
  totalActions: number;
  errorCount: number;
  hasInterrupted: boolean;
  isActivityRunning: boolean;
  latestActionLabel: string;
  confirmParts: ToolInvocationPart[];
  mutationCards: ToolInvocationPart[];
  taskCards: ToolInvocationPart[];
  proposalCards: ToolInvocationPart[];
  finalTextParts: { key: string; text: string }[];
}

const MAX_TOOL_SUMMARIES_PER_MESSAGE = 25;

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
}

function formatStreamingBytes(args: Record<string, unknown>): string | null {
  if (args._streaming !== true || typeof args._streamingBytes !== "number" || !Number.isFinite(args._streamingBytes)) {
    return null;
  }
  const bytes = Math.max(0, args._streamingBytes);
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${Math.round(bytes)} B`;
}

function withStreamingProgress(
  baseRunningLabel: string,
  args: Record<string, unknown>,
  streamingPrefix?: string
): string {
  const sizeHint = formatStreamingBytes(args);
  if (!sizeHint) return baseRunningLabel;
  if (streamingPrefix) {
    return `${streamingPrefix} (${sizeHint})…`;
  }
  if ((args._streamingBytes as number) < 512) {
    return baseRunningLabel;
  }
  return baseRunningLabel.endsWith("…")
    ? `${baseRunningLabel.slice(0, -1)} (${sizeHint})…`
    : `${baseRunningLabel} (${sizeHint})`;
}

const GROUP_META: Record<ActionGroupKey, { title: string; activeTitle: string }> = {
  render_document: {
    title: "Xem trực quan trang tài liệu",
    activeTitle: "Đang xem trang tài liệu…",
  },
  read_document: {
    title: "Tìm & đọc nội dung tài liệu",
    activeTitle: "Đang đọc nội dung tài liệu…",
  },
  save_document_image: {
    title: "Cắt & lưu ảnh từ tài liệu",
    activeTitle: "Đang cắt & lưu ảnh…",
  },
  inspect_page_image: {
    title: "Kiểm tra ảnh trong trang",
    activeTitle: "Đang kiểm tra ảnh trong trang…",
  },
  read_notes: {
    title: "Đọc & tìm kiếm ghi chú",
    activeTitle: "Đang đọc ghi chú…",
  },
  edit_notes: {
    title: "Cập nhật ghi chú",
    activeTitle: "Đang cập nhật ghi chú…",
  },
  read_tasks: {
    title: "Tra cứu lịch & công việc",
    activeTitle: "Đang tra cứu công việc…",
  },
  edit_tasks: {
    title: "Cập nhật lịch & công việc",
    activeTitle: "Đang cập nhật công việc…",
  },
  compact_context: {
    title: "Tự động nén ngữ cảnh",
    activeTitle: "Đang nén ngữ cảnh để tiếp tục…",
  },
  other: {
    title: "Thực hiện công cụ",
    activeTitle: "Đang xử lý công cụ…",
  },
};

export function toolActionGroup(toolName: string): ActionGroupKey {
  switch (toolName) {
    case "renderDocumentPage":
      return "render_document";
    case "searchDocument":
    case "readDocumentPages":
      return "read_document";
    case "saveDocumentImageToPage":
      return "save_document_image";
    case "listPageImages":
    case "readPageImage":
      return "inspect_page_image";
    case "getPage":
    case "searchPages":
    case "searchContent":
    case "listTemplates":
      return "read_notes";
    case "updateContent":
    case "createSubPage":
    case "createPageFromTemplate":
    case "savePageAsTemplate":
    case "renamePage":
    case "movePage":
    case "moveToTrash":
    case "restorePage":
      return "edit_notes";
    case "listTasks":
      return "read_tasks";
    case "createTask":
    case "updateTask":
    case "completeTask":
    case "rescheduleTasks":
    case "deleteTask":
    case "proposeTaskPlan":
      return "edit_tasks";
    case "compactContext":
      return "compact_context";
    default:
      return "other";
  }
}

export function describeToolAction(inv: ChatToolInvocation): Omit<ActivityItem, "key" | "invocation"> {
  const args = asRecord(inv.args) ?? {};
  const r = inv.state === "result" ? asRecord(inv.result) : null;
  const err = r && typeof r.error === "string" ? r.error : undefined;
  const finish = (
    item: Omit<ActivityItem, "key" | "invocation">,
    streamingPrefix?: string
  ): Omit<ActivityItem, "key" | "invocation"> => ({
    ...item,
    runningLabel: withStreamingProgress(item.runningLabel, args, streamingPrefix),
  });

  switch (inv.toolName) {
    case "renderDocumentPage": {
      const page = r?.page ?? args.page ?? "?";
      const total = r?.totalPages;
      const file = typeof r?.fileName === "string" ? r.fileName : "tài liệu";
      const cropped = Boolean(r?.cropped ?? args.crop);
      const runningLabel = `Đang xem trang ${String(page)}${cropped ? " (cắt vùng)" : ""} của ${file}…`;
      const doneLabel = `Trang ${String(page)}${total ? `/${String(total)}` : ""}${cropped ? " (crop)" : ""} · ${file}`;
      const detail =
        r && typeof r.width === "number" && typeof r.height === "number"
          ? `${r.width}×${r.height} px`
          : undefined;
      return finish({ runningLabel, doneLabel, detail, error: err });
    }
    case "saveDocumentImageToPage": {
      const page = r?.sourcePage ?? args.page ?? "?";
      const fileName =
        typeof r?.fileName === "string"
          ? r.fileName
          : typeof args.fileName === "string"
            ? args.fileName
            : "ảnh";
      const pageId = typeof r?.pageId === "string" ? r.pageId : typeof args.targetPageId === "string" ? args.targetPageId : undefined;
      const appended = r?.appended === true;
      const isDiffProposal = r?.proposal === true && r?.kind === "contentDiff";
      const runningLabel =
        page === "?"
          ? "Đang chuẩn bị cắt & lưu ảnh tài liệu…"
          : `Đang cắt & lưu ảnh trang ${String(page)}…`;
      const doneLabel = `Trang ${String(page)} → ${fileName}${
        isDiffProposal ? " (chờ duyệt chèn)" : appended ? " (đã chèn vào note)" : ""
      }`;
      const detail =
        r && typeof r.width === "number" && typeof r.height === "number"
          ? `${r.width}×${r.height} px`
          : undefined;
      const thumbTarget =
        !err && pageId && typeof r?.fileName === "string" ? { pageId, fileName: r.fileName } : undefined;
      return finish({ runningLabel, doneLabel, detail, error: err, thumbTarget });
    }
    case "readPageImage": {
      const asset =
        typeof r?.fileName === "string"
          ? r.fileName
          : typeof args.assetName === "string"
            ? args.assetName
            : "ảnh";
      const pageId =
        typeof r?.pageId === "string"
          ? r.pageId
          : typeof args.pageId === "string"
            ? args.pageId
            : undefined;
      const detail =
        r && typeof r.width === "number" && typeof r.height === "number"
          ? `${r.width}×${r.height} px`
          : undefined;
      const thumbTarget =
        !err && pageId && typeof r?.fileName === "string" ? { pageId, fileName: r.fileName } : undefined;
      return finish({
        runningLabel: `Đang đọc ảnh ${asset}…`,
        doneLabel: `Đã đọc ảnh ${asset}`,
        detail,
        error: err,
        thumbTarget,
      });
    }
    case "listPageImages":
      return finish({
        runningLabel: "Đang liệt kê ảnh trong trang…",
        doneLabel: `Đã liệt kê ${String(r?.count ?? 0)} ảnh trong trang`,
        error: err,
      });
    case "searchDocument": {
      const q = typeof args.query === "string" ? args.query : "";
      const file = typeof r?.fileName === "string" ? r.fileName : "tài liệu";
      const count = Array.isArray(r?.matches) ? r.matches.length : 0;
      return finish({
        runningLabel: `Đang tìm “${q || "từ khóa"}” trong tài liệu…`,
        doneLabel: `Tìm trong ${file} · ${count} trang khớp`,
        error: err,
      });
    }
    case "readDocumentPages": {
      const from = args.fromPage ?? "?";
      const to = args.toPage ?? from;
      const file = typeof r?.fileName === "string" ? r.fileName : "tài liệu";
      const range = from === to ? `trang ${String(from)}` : `trang ${String(from)}–${String(to)}`;
      return finish({
        runningLabel: `Đang đọc nội dung ${range}…`,
        doneLabel: `Đọc ${file} (${range})`,
        error: err,
      });
    }
    case "getPage": {
      const target = String((asRecord(r?.meta)?.title as string | undefined) ?? args.id ?? "").trim();
      return finish({
        runningLabel: "Đang đọc nội dung trang…",
        doneLabel: target ? `Đã đọc trang ${target}` : "Đọc nội dung trang",
        error: err,
      });
    }
    case "searchPages":
    case "searchContent":
      return finish({
        runningLabel: "Đang tìm kiếm ghi chú…",
        doneLabel: `Tìm kiếm ghi chú (${inv.toolName})`,
        error: err,
      });
    case "listTemplates": {
      const total = typeof r?.total === "number" ? r.total : null;
      return finish({
        runningLabel: "Đang xem danh sách mẫu trang…",
        doneLabel: total !== null ? `Xem ${total} mẫu trang` : "Xem danh sách mẫu trang",
        error: err,
      });
    }
    case "updateContent": {
      const target = String(
        r?.title ?? (asRecord(r?.meta)?.title as string | undefined) ?? args.pageId ?? ""
      ).trim();
      const isProposal = r?.proposal === true;
      return finish(
        {
          runningLabel: "Đang ghi nội dung vào trang…",
          doneLabel: isProposal
            ? target
              ? `Đề xuất sửa “${target}” (chờ duyệt)`
              : "Đề xuất sửa nội dung (chờ duyệt)"
            : target
              ? `Cập nhật trang ${target}`
              : "Cập nhật nội dung trang",
          error: err,
        },
        "Đang soạn nội dung cập nhật trang"
      );
    }
    case "createSubPage": {
      const title = String(r?.title ?? args.title ?? "").trim();
      return finish({
        runningLabel: title ? `Đang tạo trang con “${title}”…` : "Đang tạo trang con…",
        doneLabel: title ? `Tạo trang con “${title}”` : "Tạo trang con",
        error: err,
      });
    }
    case "createPageFromTemplate": {
      const title = String(r?.title ?? args.title ?? "").trim();
      return finish({
        runningLabel: title ? `Đang tạo trang “${title}” từ mẫu…` : "Đang tạo trang từ mẫu…",
        doneLabel: title ? `Tạo trang “${title}” từ mẫu` : "Tạo trang từ mẫu",
        error: err,
      });
    }
    case "savePageAsTemplate": {
      const title = String(r?.title ?? "").trim();
      return finish({
        runningLabel: "Đang lưu bản sao thành mẫu…",
        doneLabel: title ? `Lưu mẫu “${title}”` : "Lưu bản sao thành mẫu",
        error: err,
      });
    }
    case "renamePage": {
      const title = String(r?.title ?? args.title ?? "").trim();
      return finish({
        runningLabel: title ? `Đang đổi tên trang thành “${title}”…` : "Đang đổi tên trang…",
        doneLabel: title ? `Đổi tên thành “${title}”` : "Đổi tên trang",
        error: err,
      });
    }
    case "movePage": {
      const title = String(r?.title ?? args.id ?? "").trim();
      return finish({
        runningLabel: "Đang di chuyển trang…",
        doneLabel: title ? `Di chuyển trang “${title}”` : "Di chuyển trang",
        error: err,
      });
    }
    case "moveToTrash": {
      const id = String(r?.id ?? args.id ?? "").trim();
      return finish({
        runningLabel: "Đang chuyển trang vào thùng rác…",
        doneLabel: id ? `Xóa trang ${id} vào thùng rác` : "Xóa trang vào thùng rác",
        error: err,
      });
    }
    case "restorePage": {
      const id = String(r?.id ?? args.id ?? "").trim();
      return finish({
        runningLabel: "Đang khôi phục trang…",
        doneLabel: id ? `Khôi phục trang ${id}` : "Khôi phục trang",
        error: err,
      });
    }
    case "compactContext": {
      const attempt = r?.attempt ?? args.attempt ?? 1;
      const maxAttempts = r?.maxAttempts ?? args.maxAttempts ?? 2;
      const saved = typeof r?.savedImagesCount === "number" ? r.savedImagesCount : 0;
      return {
        runningLabel: `Đang tự động nén ngữ cảnh để tiếp tục (lần ${String(attempt)}/${String(maxAttempts)})…`,
        doneLabel: `Đã nén ngữ cảnh & tiếp tục (lần ${String(attempt)}/${String(maxAttempts)})`,
        detail: saved > 0 ? `${saved} ảnh đã lưu` : undefined,
        error: err,
      };
    }
    case "listTasks": {
      const count = typeof r?.total === "number" ? r.total : Array.isArray(r?.tasks) ? r.tasks.length : 0;
      return finish({
        runningLabel: "Đang tra cứu công việc…",
        doneLabel: `Tìm thấy ${count} công việc`,
        error: err,
      });
    }
    case "createTask": {
      const task = asRecord(r?.task);
      const title = String(task?.title ?? args.title ?? "").trim();
      return finish({
        runningLabel: title ? `Đang tạo việc “${title}”…` : "Đang tạo công việc…",
        doneLabel: title ? `Tạo việc “${title}”` : "Tạo công việc",
        error: err,
      });
    }
    case "updateTask": {
      const task = asRecord(r?.task);
      const title = String(task?.title ?? args.title ?? args.id ?? "").trim();
      return finish({
        runningLabel: title ? `Đang cập nhật việc “${title}”…` : "Đang cập nhật công việc…",
        doneLabel: title ? `Cập nhật việc “${title}”` : "Cập nhật công việc",
        error: err,
      });
    }
    case "completeTask": {
      const task = asRecord(r?.task);
      const title = String(task?.title ?? args.id ?? "").trim();
      const done = r?.done !== false && args.done !== false;
      return finish({
        runningLabel: done ? "Đang đánh dấu hoàn thành…" : "Đang mở lại công việc…",
        doneLabel: title
          ? `${done ? "Hoàn thành" : "Mở lại"} “${title}”`
          : done
            ? "Hoàn thành công việc"
            : "Mở lại công việc",
        error: err,
      });
    }
    case "rescheduleTasks": {
      const count = typeof r?.count === "number" ? r.count : 0;
      const target = String(r?.targetDate ?? args.targetDate ?? "").trim();
      return finish({
        runningLabel: "Đang dời lịch công việc…",
        doneLabel:
          r?.needsConfirm === true
            ? "Chờ xác nhận dời lịch hàng loạt"
            : `Dời ${count} việc${target ? ` sang ${target}` : ""}`,
        error: err,
      });
    }
    case "deleteTask": {
      const prev = asRecord(r?.prevTask);
      const preview = asRecord(r?.preview);
      const title = String(prev?.title ?? preview?.title ?? args.id ?? "").trim();
      return finish({
        runningLabel: "Đang xóa công việc…",
        doneLabel:
          r?.needsConfirm === true
            ? `Chờ xác nhận xóa “${title || String(args.id ?? "")}”`
            : title
              ? `Xóa việc “${title}”`
              : "Xóa công việc",
        error: err,
      });
    }
    case "proposeTaskPlan": {
      const summary = String(r?.summary ?? args.summary ?? "").trim();
      const count = Array.isArray(r?.items)
        ? r.items.length
        : Array.isArray(args.items)
          ? args.items.length
          : 0;
      return finish({
        runningLabel: "Đang lập đề xuất kế hoạch…",
        doneLabel: summary
          ? `Đề xuất ${count} thay đổi · ${summary}`
          : "Đề xuất kế hoạch công việc",
        error: err,
      });
    }
    default:
      return finish({
        runningLabel: `Đang thực thi ${inv.toolName}…`,
        doneLabel: `${inv.toolName}: xong`,
        error: err,
      });
  }
}

export function analyzeAssistantMessage(
  msg: ChatUiMessage,
  isStreaming: boolean
): AnalyzedAssistantMessage {
  const parts = msg.parts ?? [];
  let lastToolIdx = -1;
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i]?.type === "tool-invocation") {
      lastToolIdx = i;
      break;
    }
  }

  if (lastToolIdx < 0) {
    const finalTextParts: { key: string; text: string }[] = [];
    parts.forEach((p, idx) => {
      if (p.type === "text" && p.text.trim().length > 0) {
        finalTextParts.push({ key: `${msg.id}-${idx}`, text: p.text });
      }
    });
    if (finalTextParts.length === 0 && msg.content.trim().length > 0) {
      finalTextParts.push({ key: `${msg.id}-content`, text: msg.content });
    }
    return {
      hasActivity: false,
      groups: [],
      totalActions: 0,
      errorCount: 0,
      hasInterrupted: false,
      isActivityRunning: false,
      latestActionLabel: "",
      confirmParts: [],
      mutationCards: [],
      taskCards: [],
      proposalCards: [],
      finalTextParts,
    };
  }

  const groups: ActivityStepGroup[] = [];
  const confirmParts: ToolInvocationPart[] = [];
  const mutationCards: ToolInvocationPart[] = [];
  const taskCards: ToolInvocationPart[] = [];
  const proposalCards: ToolInvocationPart[] = [];
  const finalTextParts: { key: string; text: string }[] = [];
  let pendingThoughts: string[] = [];
  let totalActions = 0;
  let errorCount = 0;
  let interruptedCount = 0;
  let latestItem: ActivityItem | null = null;
  let hasRunningItem = false;

  for (let idx = 0; idx < parts.length; idx++) {
    const part = parts[idx];
    if (part.type === "text") {
      const trimmed = part.text.trim();
      if (!trimmed) continue;
      if (idx > lastToolIdx) {
        finalTextParts.push({ key: `${msg.id}-${idx}`, text: part.text });
      } else {
        pendingThoughts.push(trimmed);
      }
      continue;
    }

    if (part.type !== "tool-invocation") continue;
    const inv = part.toolInvocation;
    const groupKey = toolActionGroup(inv.toolName);
    const meta = GROUP_META[groupKey];
    const described = describeToolAction(inv);
    const rawRunning = inv.state === "call" || inv.state === "partial-call";
    const isRunningItem = isStreaming && rawRunning;
    const isInterrupted = !isStreaming && rawRunning;
    if (isRunningItem) hasRunningItem = true;
    if (isInterrupted) interruptedCount += 1;

    const item: ActivityItem = {
      key: `${inv.toolCallId}-${idx}`,
      invocation: inv,
      ...described,
      ...(isInterrupted ? { interrupted: true } : {}),
    };
    totalActions += 1;
    if (item.error) errorCount += 1;
    latestItem = item;

    const lastGroup = groups[groups.length - 1];
    if (lastGroup && lastGroup.groupKey === groupKey) {
      if (pendingThoughts.length > 0) {
        lastGroup.thoughts.push(...pendingThoughts);
        pendingThoughts = [];
      }
      lastGroup.items.push(item);
      if (isRunningItem) lastGroup.hasRunning = true;
      if (isInterrupted) lastGroup.hasInterrupted = true;
      if (item.error) lastGroup.errorCount += 1;
    } else {
      groups.push({
        key: `${groupKey}-${groups.length}`,
        groupKey,
        title: meta.title,
        activeTitle: meta.activeTitle,
        thoughts: pendingThoughts,
        items: [item],
        hasRunning: isRunningItem,
        hasInterrupted: isInterrupted,
        errorCount: item.error ? 1 : 0,
      });
      pendingThoughts = [];
    }

    const r = inv.state === "result" ? asRecord(inv.result) : null;
    if (!r || typeof r.error === "string") continue;

    if (r.proposal === true && (r.kind === "taskPlan" || r.kind === "contentDiff")) {
      proposalCards.push(part);
      continue;
    }

    if (r.needsConfirm === true) {
      confirmParts.push(part);
      continue;
    }

    const isMutationCard =
      (inv.toolName === "updateContent" && typeof r.body === "string") ||
      (inv.toolName === "saveDocumentImageToPage" &&
        r.appended === true &&
        typeof r.body === "string" &&
        typeof r.pageId === "string" &&
        typeof r.fileName === "string");
    if (isMutationCard) {
      mutationCards.push(part);
      continue;
    }

    const isTaskCard =
      ((inv.toolName === "createTask" ||
        inv.toolName === "updateTask" ||
        inv.toolName === "completeTask") &&
        asRecord(r.task) !== null) ||
      (inv.toolName === "deleteTask" && r.deleted === true && asRecord(r.prevTask) !== null) ||
      (inv.toolName === "rescheduleTasks" &&
        ((typeof r.count === "number" && r.count > 0) ||
          (Array.isArray(r.updated) && r.updated.length > 0)));
    if (isTaskCard) {
      taskCards.push(part);
    }
  }

  const hasInterrupted = interruptedCount > 0;
  const isActivityRunning = isStreaming && (hasRunningItem || finalTextParts.length === 0);
  let latestActionLabel: string;
  if (isActivityRunning) {
    if (hasRunningItem && latestItem) {
      latestActionLabel = latestItem.runningLabel;
    } else if (latestItem) {
      latestActionLabel = `${latestItem.doneLabel} · Đang xử lý tiếp…`;
    } else {
      latestActionLabel = "Đang xử lý…";
    }
  } else {
    const statusNotes = [
      errorCount > 0 ? `${errorCount} lỗi` : "",
      hasInterrupted ? "chưa hoàn tất" : "",
    ]
      .filter(Boolean)
      .join(", ");
    latestActionLabel = `Hoàn tất ${totalActions} thao tác${statusNotes ? ` · ${statusNotes}` : ""}`;
  }

  return {
    hasActivity: true,
    groups,
    totalActions,
    errorCount,
    hasInterrupted,
    isActivityRunning,
    latestActionLabel,
    confirmParts,
    mutationCards,
    taskCards,
    proposalCards,
    finalTextParts,
  };
}

export interface ConfirmCardDisplay {
  summary: string;
  rows: string[];
}

export function formatConfirmCard(inv: ChatToolInvocation): ConfirmCardDisplay {
  const r = inv.state === "result" ? asRecord(inv.result) : null;
  const preview = asRecord(r?.preview) ?? {};

  if (inv.toolName === "moveToTrash") {
    return {
      summary: `xóa trang “${String(preview.title ?? preview.id ?? "")}”`,
      rows: Object.entries(preview).map(([k, v]) => `${k}: ${String(v)}`),
    };
  }
  if (inv.toolName === "movePage") {
    return {
      summary: `di chuyển trang “${String(preview.title ?? preview.id ?? "")}” sang “${String(
        preview.toParentTitle ?? preview.toParentId ?? ""
      )}”`,
      rows: Object.entries(preview).map(([k, v]) => `${k}: ${String(v)}`),
    };
  }
  if (inv.toolName === "renamePage") {
    return {
      summary: `đổi tên “${String(preview.id ?? "")}” kèm folder`,
      rows: Object.entries(preview).map(([k, v]) => `${k}: ${String(v)}`),
    };
  }
  if (inv.toolName === "deleteTask") {
    const title = String(preview.title ?? preview.id ?? "").trim();
    const rows: string[] = [];
    if (preview.id) rows.push(`Mã: ${String(preview.id)}`);
    if (preview.dueDate || preview.dueTime) {
      rows.push(
        `Hạn: ${[preview.dueDate, preview.dueTime].filter(Boolean).map(String).join(" ")}`
      );
    }
    if (preview.status) {
      rows.push(`Trạng thái: ${preview.status === "done" ? "Đã xong" : "Chưa xong"}`);
    }
    if (preview.pageTitle) {
      rows.push(`Trang liên kết: ${String(preview.pageTitle)}`);
    } else if (preview.pageId) {
      rows.push(`Trang liên kết: ${String(preview.pageId)}`);
    }
    return {
      summary: `xóa công việc “${title}”`,
      rows,
    };
  }
  if (inv.toolName === "rescheduleTasks") {
    const count = typeof preview.count === "number" ? preview.count : 0;
    const targetDate = String(preview.targetDate ?? "").trim();
    const targetTime = typeof preview.targetTime === "string" && preview.targetTime ? ` (${preview.targetTime})` : "";
    const tasks = Array.isArray(preview.tasks) ? preview.tasks : [];
    const maxPreview = 8;
    const rows = tasks.slice(0, maxPreview).map((item) => {
      const t = asRecord(item);
      if (!t) return "• Công việc";
      const title = String(t.title ?? t.id ?? "Công việc");
      const from = typeof t.fromDate === "string" && t.fromDate ? t.fromDate : "chưa xếp";
      const to = typeof t.toDate === "string" && t.toDate ? t.toDate : targetDate;
      return `• ${title} (${from} → ${to})`;
    });
    if (tasks.length > maxPreview) {
      rows.push(`…và ${tasks.length - maxPreview} công việc khác`);
    }
    return {
      summary: `dời ${count} công việc sang ${targetDate}${targetTime}`,
      rows,
    };
  }

  return {
    summary: inv.toolName,
    rows: Object.entries(preview).map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`),
  };
}

function summarizeToolForPrompt(
  inv: ChatToolInvocation
): { summary: string; priority: boolean } | null {
  if (inv.state !== "result") return null;
  if (inv.toolName === "compactContext") return null;
  const r = asRecord(inv.result);
  if (!r || typeof r.error === "string") return null;

  if (r.needsConfirm === true) {
    const preview = asRecord(r.preview) ?? {};
    const id = String(preview.id ?? "");
    if (inv.toolName === "moveToTrash") {
      return {
        priority: true,
        summary: `moveToTrash (chờ xác nhận): targetId=${id}, title=“${String(preview.title ?? id)}”`,
      };
    }
    if (inv.toolName === "movePage") {
      return {
        priority: true,
        summary: `movePage (chờ xác nhận): id=${id}, toParentId=${String(preview.toParentId ?? "")}`,
      };
    }
    if (inv.toolName === "renamePage") {
      return {
        priority: true,
        summary: `renamePage (chờ xác nhận renameFolder): id=${id}, newTitle=“${String(preview.newTitle ?? preview.title ?? "")}”`,
      };
    }
    if (inv.toolName === "deleteTask") {
      return {
        priority: true,
        summary: `deleteTask (chờ xác nhận): id=${id}, title=“${String(preview.title ?? id)}”`,
      };
    }
    if (inv.toolName === "rescheduleTasks") {
      const mode = String(preview.mode ?? "");
      const targetDate = String(preview.targetDate ?? "");
      const targetTime =
        typeof preview.targetTime === "string" && preview.targetTime.trim()
          ? `, targetTime=${preview.targetTime.trim()}`
          : "";
      const count = String(preview.count ?? 0);
      const taskIds = Array.isArray(preview.tasks)
        ? preview.tasks
            .map((x) => asRecord(x)?.id)
            .filter((tid): tid is string => typeof tid === "string" && tid.length > 0)
            .join(",")
        : "";
      return {
        priority: true,
        summary: `rescheduleTasks (chờ xác nhận): mode=${mode}, targetDate=${targetDate}${targetTime}, count=${count}, taskIds=[${taskIds}]`,
      };
    }
    return {
      priority: true,
      summary: `${inv.toolName} (chờ xác nhận): id=${id}`,
    };
  }

  switch (inv.toolName) {
    case "saveDocumentImageToPage": {
      const rel = typeof r.relPath === "string" ? r.relPath : String(r.fileName ?? "");
      if (!rel) return null;
      const src = r.sourcePage ?? "?";
      const pageId = typeof r.pageId === "string" ? ` của trang ${r.pageId}` : "";
      const stateLabel =
        r.proposal === true
          ? "đề xuất chèn vào main.md, chờ người dùng duyệt diff"
          : r.appended === true
            ? "đã chèn vào main.md"
            : "appendToPage=false, CHƯA chèn vào main.md";
      return {
        priority: true,
        summary: `saveDocumentImageToPage: đã lưu ảnh tài liệu trang ${String(src)} vào ${rel}${pageId} (${stateLabel})`,
      };
    }
    case "updateContent": {
      if (r.proposal === true) {
        const pid = typeof r.pageId === "string" ? r.pageId : "";
        return {
          priority: true,
          summary: `updateContent (chờ người dùng duyệt diff): pageId=${pid}`.trim(),
        };
      }
      const meta = asRecord(r.meta);
      const pid = typeof meta?.id === "string" ? meta.id : "";
      return {
        priority: true,
        summary: `updateContent: đã cập nhật nội dung trang ${pid}`.trim(),
      };
    }
    case "listTemplates":
      return {
        priority: false,
        summary: `listTemplates: có ${String(r.total ?? 0)} mẫu (${String(r.builtinCount ?? 0)} dựng sẵn, ${String(r.customCount ?? 0)} mẫu của tôi)`,
      };
    case "createSubPage":
      return {
        priority: true,
        summary: `createSubPage: đã tạo trang con “${String(r.title ?? "")}” (id=${String(r.id ?? "")})`,
      };
    case "createPageFromTemplate":
      return {
        priority: true,
        summary: `createPageFromTemplate: đã tạo trang “${String(r.title ?? "")}” (id=${String(r.id ?? "")}) từ mẫu`,
      };
    case "savePageAsTemplate":
      return {
        priority: true,
        summary: `savePageAsTemplate: đã lưu mẫu “${String(r.title ?? "")}” (id=${String(r.id ?? "")})`,
      };
    case "renamePage":
      return {
        priority: true,
        summary: `renamePage: đã đổi tên trang ${String(r.id ?? "")} thành “${String(r.title ?? "")}”`,
      };
    case "movePage":
      return {
        priority: true,
        summary: `movePage: đã di chuyển trang ${String(r.id ?? "")}`,
      };
    case "moveToTrash":
      return {
        priority: true,
        summary: `moveToTrash: đã chuyển trang ${String(r.id ?? "")} vào thùng rác`,
      };
    case "listPageImages":
      return {
        priority: false,
        summary: `listPageImages: trang ${String(r.pageId ?? "")} hiện có ${String(r.count ?? 0)} ảnh trong assets/`,
      };
    case "readPageImage":
      return {
        priority: false,
        summary: `readPageImage: đã xem ${String(r.fileName ?? "")}`,
      };
    case "renderDocumentPage":
      return {
        priority: false,
        summary: `renderDocumentPage: đã xem ${String(r.fileName ?? "")} trang ${String(r.page ?? "?")}${r.cropped ? " (crop)" : ""}`,
      };
    case "listTasks":
      return {
        priority: false,
        summary: `listTasks: tìm thấy ${String(r.total ?? 0)} công việc (today=${String(r.today ?? "")})`,
      };
    case "createTask":
    case "updateTask":
    case "completeTask": {
      const task = asRecord(r.task);
      return {
        priority: true,
        summary: `${inv.toolName}: id=${String(task?.id ?? "")}, title=“${String(task?.title ?? "")}”, status=${String(task?.status ?? "")}`,
      };
    }
    case "rescheduleTasks":
      return {
        priority: true,
        summary: `rescheduleTasks: đã dời ${String(r.count ?? 0)} công việc sang ${String(r.targetDate ?? "")}`,
      };
    case "deleteTask":
      return {
        priority: true,
        summary: `deleteTask: đã xóa công việc ${String(r.id ?? "")}`,
      };
    case "proposeTaskPlan": {
      const count = Array.isArray(r.items) ? r.items.length : 0;
      const summary = String(r.summary ?? "");
      return {
        priority: true,
        summary: `proposeTaskPlan (đề xuất ${count} thao tác): ${summary}`,
      };
    }
    default:
      return null;
  }
}

export function serializeMessagesForAi(history: ChatUiMessage[]): AiChatMessageInput[] {
  return history.map((m) => {
    const parts: NonNullable<AiChatMessageInput["parts"]> = [];
    const candidates: Array<{
      idx: number;
      priority: boolean;
      part: { type: "tool-summary"; toolName: string; summary: string };
    }> = [];

    (m.parts ?? []).forEach((p, idx) => {
      if (p.type === "text") {
        parts.push({ type: "text", text: p.text });
      } else if (p.type === "tool-invocation") {
        parts.push({ type: p.type });
        if (m.role === "assistant") {
          const info = summarizeToolForPrompt(p.toolInvocation);
          if (info) {
            candidates.push({
              idx,
              priority: info.priority,
              part: {
                type: "tool-summary",
                toolName: p.toolInvocation.toolName,
                summary: info.summary,
              },
            });
          }
        }
      } else {
        parts.push({ type: (p as { type: string }).type });
      }
    });

    const priorityEntries = candidates
      .filter((c) => c.priority)
      .slice(-MAX_TOOL_SUMMARIES_PER_MESSAGE);
    const remainingSlots = Math.max(0, MAX_TOOL_SUMMARIES_PER_MESSAGE - priorityEntries.length);
    const otherEntries =
      remainingSlots > 0 ? candidates.filter((c) => !c.priority).slice(-remainingSlots) : [];
    const selected = [...priorityEntries, ...otherEntries]
      .sort((a, b) => a.idx - b.idx)
      .map((c) => c.part);

    return {
      role: m.role,
      content: m.content,
      parts: [...parts, ...selected],
      experimental_attachments: m.experimental_attachments,
    };
  });
}

export type QueuedSelectionAction = "noop" | "wait" | "send_extract_tasks" | "quote";

/** Decides whether a queued editor selection must wait for session load, auto-extract tasks, or quote. */
export function decideQueuedSelectionAction(opts: {
  hasSelection: boolean;
  selectionIntent?: string;
  loadingSession: boolean;
  hasKey: boolean | null;
  sessionBusy: boolean;
}): QueuedSelectionAction {
  if (!opts.hasSelection) return "noop";
  if (opts.loadingSession) return "wait";
  if (opts.selectionIntent === "extract_tasks") {
    if (opts.hasKey === null) return "wait";
    if (opts.hasKey && !opts.sessionBusy) return "send_extract_tasks";
    return "quote";
  }
  return "quote";
}
