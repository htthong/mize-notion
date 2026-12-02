import { parsePageLinkLine } from "@/lib/pages/pagecard";
import type { ChatUiMessage, TaskItem } from "@/src/client/MizeClient";
import type { TaskMutationToolName } from "./types";

export function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
}

export function asTaskItem(v: unknown): TaskItem | null {
  const rec = asRecord(v);
  if (!rec || typeof rec.id !== "string" || typeof rec.title !== "string") {
    return null;
  }
  return rec as unknown as TaskItem;
}

export function isMissingResourceError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /not found|missing|không tìm thấy|không tồn tại/i.test(msg);
}

export function extractUserMessageText(msg: ChatUiMessage): string {
  if (typeof msg.content === "string" && msg.content.length > 0) {
    return msg.content;
  }
  return (msg.parts ?? [])
    .filter((p) => p.type === "text")
    .map((p) => (p.type === "text" ? p.text : ""))
    .join("");
}

export function stripCardLineCleanly(
  body: string,
  childId: string
): { nextBody: string; removed: boolean } {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  let idx = lines.findIndex((l) => parsePageLinkLine(l)?.id === childId);
  const fullCard = idx >= 0;
  if (idx < 0) {
    const needle = `[[page:${childId}|`;
    idx = lines.findIndex((l) => l.includes(needle));
  }
  if (idx < 0) {
    return { nextBody: body, removed: false };
  }
  lines.splice(idx, 1);
  if (fullCard) {
    if (
      idx > 0 &&
      lines[idx - 1] === "" &&
      (idx >= lines.length || lines[idx] === "")
    ) {
      lines.splice(idx - 1, 1);
    }
  }
  const nextBody =
    lines.length === 1 && lines[0] === "" ? "" : lines.join("\n");
  return { nextBody, removed: true };
}

export function describeTaskMutationAction(
  toolName: TaskMutationToolName,
  r: Record<string, unknown>
): { valid: boolean; label: string; count: number } {
  if (toolName === "createTask") {
    const task = asTaskItem(r.task);
    return {
      valid: task !== null,
      label: task ? `Xóa việc vừa tạo “${task.title}”` : "",
      count: task ? 1 : 0,
    };
  }
  if (toolName === "updateTask") {
    const prev = asTaskItem(r.prevTask);
    return {
      valid: prev !== null,
      label: prev ? `Khôi phục việc “${prev.title}”` : "",
      count: prev ? 1 : 0,
    };
  }
  if (toolName === "completeTask") {
    const prev = asTaskItem(r.prevTask);
    return {
      valid: prev !== null,
      label: prev
        ? prev.status === "todo"
          ? `Mở lại việc “${prev.title}”`
          : `Đánh dấu xong lại “${prev.title}”`
        : "",
      count: prev ? 1 : 0,
    };
  }
  if (toolName === "rescheduleTasks") {
    const prevList = Array.isArray(r.prevTasks)
      ? r.prevTasks.map(asTaskItem).filter((t): t is TaskItem => t !== null)
      : [];
    return {
      valid: prevList.length > 0,
      label: `Khôi phục lịch ${prevList.length} việc`,
      count: prevList.length,
    };
  }
  if (toolName === "deleteTask") {
    const prev = asTaskItem(r.prevTask);
    const valid = r.deleted === true && prev !== null;
    return {
      valid,
      label: prev ? `Tạo lại việc đã xóa “${prev.title}”` : "",
      count: valid ? 1 : 0,
    };
  }
  return { valid: false, label: "", count: 0 };
}
