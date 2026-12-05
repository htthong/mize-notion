import type { PageMeta } from "@/lib/pages/types";
import type { AiChatRequest, PageDetail, TaskItem } from "@/src/client/MizeClient";

const BODY_CONTEXT_LIMIT = 14_000;
const TREE_SNAPSHOT_LIMIT = 120;

export function buildStaticSystemPrompt(): string {
  return [
    "Bạn là trợ lý AI của Mize-Notion — sổ tay Markdown cá nhân local-first.",
    "Trả lời ngắn gọn, chính xác, tự nhiên theo ngôn ngữ của người dùng (mặc định tiếng Việt).",
    "Luôn dùng công cụ để đọc trang trước khi sửa nội dung (`getPage`), giữ nguyên mọi dòng liên kết trang con `[[page:id|title]]` đang có trừ khi người dùng yêu cầu gỡ rõ ràng.",
    "Hỏi xác nhận trước khi thực hiện hành động mang tính phá hủy hoặc diện rộng (`moveToTrash`, `movePage`, `renamePage` kèm `renameFolder=true`, `deleteTask`, `rescheduleTasks`).",
    "Không tự bịa thông tin từ tài liệu đính kèm; dùng `searchDocument`, `readDocumentPages`, `renderDocumentPage` để kiểm tra chính xác.",
  ].join("\n");
}

export function buildContextPrompt(deps: {
  req: AiChatRequest;
  currentPage: PageDetail | null;
  allPages: PageMeta[];
  tasks: TaskItem[];
}): string {
  const parts: string[] = [];

  if (deps.req.clientTime) {
    const t = deps.req.clientTime;
    parts.push(
      `Thời gian hiện tại: ${t.localDate} ${t.localTime} (UTC offset ${t.utcOffsetMinutes} phút${t.timeZone ? `, ${t.timeZone}` : ""}).`
    );
  }

  if (deps.currentPage) {
    const m = deps.currentPage.meta;
    const rawBody = deps.currentPage.body;
    const truncated =
      rawBody.length > BODY_CONTEXT_LIMIT
        ? `${rawBody.slice(0, BODY_CONTEXT_LIMIT)}\n…[đã rút gọn]`
        : rawBody;
    parts.push(
      [
        `## Trang đang mở`,
        `- id: ${m.id}`,
        `- title: ${m.title}`,
        `- parentId: ${m.parentId}`,
        `- updated: ${m.updated}`,
        "```markdown",
        truncated,
        "```",
      ].join("\n")
    );
  }

  if (deps.req.includeTree && deps.allPages.length > 0) {
    const lines = deps.allPages
      .slice(0, TREE_SNAPSHOT_LIMIT)
      .map((p) => `- [${p.id}] ${p.title} (parent: ${p.parentId}${p.isTemplate ? ", template" : ""})`);
    parts.push(`## Cây trang (${deps.allPages.length} trang)\n${lines.join("\n")}`);
  }

  const openTasks = deps.tasks.filter((t) => t.status === "todo").slice(0, 30);
  if (openTasks.length > 0) {
    const taskLines = openTasks.map(
      (t) =>
        `- [${t.id}] ${t.title}${t.dueDate ? ` (hạn ${t.dueDate}${t.dueTime ? ` ${t.dueTime}` : ""})` : ""}${t.pageId ? ` [page:${t.pageId}]` : ""}`
    );
    parts.push(`## Việc đang mở (${openTasks.length})\n${taskLines.join("\n")}`);
  }

  return parts.join("\n\n");
}
