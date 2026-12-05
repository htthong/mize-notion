export interface ToolRoundSummaryEntry {
  name: string;
  args: Record<string, unknown>;
  result: unknown;
}

export class ProgressLedger {
  renderedPages = new Map<string, number[]>();
  savedImages: string[] = [];
  mutations: string[] = [];
  lastNote: string | null = null;

  recordRound(stepText: string, calls: ToolRoundSummaryEntry[]): void {
    const trimmed = stepText.trim();
    if (trimmed) {
      this.lastNote = trimmed.length > 240 ? `${trimmed.slice(0, 240)}…` : trimmed;
    }
    for (const call of calls) {
      const obj =
        call.result && typeof call.result === "object"
          ? (call.result as Record<string, unknown>)
          : null;
      if (obj && (typeof obj.error === "string" || obj.needsConfirm === true)) continue;

      if (call.name === "renderDocumentPage") {
        const file = String(obj?.fileName ?? "tài liệu");
        const page = Number(obj?.page ?? call.args.page ?? 0);
        if (page > 0) {
          const cur = this.renderedPages.get(file) ?? [];
          if (!cur.includes(page)) {
            cur.push(page);
            cur.sort((a, b) => a - b);
            this.renderedPages.set(file, cur);
          }
        }
      } else if (call.name === "saveDocumentImageToPage" && obj) {
        const page = Number(obj.sourcePage ?? 0);
        const rel = String(obj.relPath ?? obj.fileName ?? "");
        if (rel) {
          const state =
            obj.proposal === true
              ? "chờ user duyệt chèn"
              : obj.appended === true
                ? "đã chèn vào note"
                : "chưa chèn vào main.md";
          this.savedImages.push(`trang ${page} -> ${rel} (${state})`);
        }
      } else if (
        call.name === "updateContent" ||
        call.name === "createSubPage" ||
        call.name === "renamePage" ||
        call.name === "movePage" ||
        call.name === "moveToTrash" ||
        call.name === "restorePage" ||
        call.name === "createTask" ||
        call.name === "updateTask" ||
        call.name === "completeTask" ||
        call.name === "rescheduleTasks" ||
        call.name === "deleteTask" ||
        call.name === "proposeTaskPlan"
      ) {
        const taskObj =
          obj?.task && typeof obj.task === "object"
            ? (obj.task as Record<string, unknown>)
            : null;
        const label = String(
          obj?.title ??
            obj?.summary ??
            taskObj?.title ??
            obj?.id ??
            taskObj?.id ??
            call.args.title ??
            call.args.pageId ??
            ""
        );
        const tag = obj?.proposal === true ? `propose(${call.name})` : call.name;
        this.mutations.push(label ? `${tag}: ${label}` : tag);
      }
    }
  }
}

export function buildCompactedContinuation(
  ledger: ProgressLedger,
  originalUserRequest: string
): string {
  const lines: string[] = [
    "[Ngữ cảnh đã được nén tự động để tiếp tục xử lý mà không làm lại bước cũ]",
    `Yêu cầu gốc của người dùng: ${originalUserRequest.trim() || "(không rõ)"}`,
  ];
  if (ledger.renderedPages.size > 0) {
    const items: string[] = [];
    ledger.renderedPages.forEach((pages, file) => {
      items.push(`${file}: trang ${pages.join(", ")}`);
    });
    lines.push(`Trang tài liệu đã xem: ${items.join(" · ")}`);
  }
  if (ledger.savedImages.length > 0) {
    lines.push(`Ảnh đã lưu: ${ledger.savedImages.slice(-10).join("; ")}`);
  }
  if (ledger.mutations.length > 0) {
    lines.push(`Thay đổi đã thực hiện: ${ledger.mutations.slice(-15).join("; ")}`);
  }
  if (ledger.lastNote) {
    lines.push(`Ghi chú bước gần nhất: ${ledger.lastNote}`);
  }
  lines.push("Hãy tiếp tục hoàn thành phần việc còn lại và trả lời rõ ràng cho người dùng.");
  return lines.join("\n");
}
