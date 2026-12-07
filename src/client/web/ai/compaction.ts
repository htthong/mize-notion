import { extractPageImageRefs, normalizeAssetFilename } from "./prompt";

export interface ToolRoundSummaryEntry {
  name: string;
  args: Record<string, unknown>;
  result: unknown;
}

export class ProgressLedger {
  renderedPages = new Map<string, number[]>();
  savedImages: string[] = [];
  pendingImagePaths = new Set<string>();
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
        const isProposal = obj.proposal === true;
        if (isProposal) {
          const pageId = String(obj.pageId ?? call.args.targetPageId ?? "");
          this.mutations.push(`propose(contentDiff): trang ${pageId}`);
        }
        if (rel) {
          const appended = obj.appended === true;
          const normFile = normalizeAssetFilename(rel) ?? rel;
          const state = isProposal
            ? "chờ user duyệt chèn"
            : appended
              ? "đã chèn vào note"
              : "chưa chèn vào main.md";
          this.savedImages.push(`trang ${page} -> ${rel} (${state})`);
          if (appended || isProposal) {
            this.pendingImagePaths.delete(normFile);
          } else {
            this.pendingImagePaths.add(normFile);
          }
        }
      } else if (call.name === "updateContent") {
        if (obj?.proposal === true) {
          const pageId = String(obj.pageId ?? call.args.pageId ?? "");
          this.mutations.push(`propose(contentDiff): trang ${pageId}`);
        } else {
          const metaObj =
            obj?.meta && typeof obj.meta === "object"
              ? (obj.meta as Record<string, unknown>)
              : null;
          const pageId = String(metaObj?.id ?? obj?.pageId ?? call.args.pageId ?? "");
          this.mutations.push(pageId ? `updateContent: trang ${pageId}` : "updateContent");
          const writtenBody =
            typeof call.args.newBody === "string"
              ? call.args.newBody
              : typeof obj?.body === "string"
                ? obj.body
                : "";
          if (writtenBody && this.pendingImagePaths.size > 0) {
            const embedded = new Set(extractPageImageRefs(writtenBody).map((img) => img.fileName));
            for (const pending of Array.from(this.pendingImagePaths)) {
              if (embedded.has(pending) || writtenBody.includes(pending)) {
                this.pendingImagePaths.delete(pending);
              }
            }
          }
        }
      } else if (call.name === "proposeTaskPlan") {
        const summary = String(obj?.summary ?? "");
        const count = Array.isArray(obj?.items) ? obj.items.length : 0;
        this.mutations.push(`proposeTaskPlan (${count} mục): ${summary}`);
      } else if (
        call.name === "createSubPage" ||
        call.name === "createPageFromTemplate" ||
        call.name === "savePageAsTemplate" ||
        call.name === "renamePage" ||
        call.name === "movePage" ||
        call.name === "moveToTrash" ||
        call.name === "restorePage"
      ) {
        const label = String(obj?.title ?? obj?.id ?? call.args.title ?? "");
        this.mutations.push(label ? `${call.name}: ${label}` : call.name);
      } else if (
        call.name === "createTask" ||
        call.name === "updateTask" ||
        call.name === "completeTask"
      ) {
        const taskObj =
          obj?.task && typeof obj.task === "object"
            ? (obj.task as Record<string, unknown>)
            : null;
        const title = String(taskObj?.title ?? obj?.title ?? call.args.title ?? "");
        const id = String(taskObj?.id ?? obj?.id ?? call.args.id ?? "");
        const suffix = title && id ? `${title} (${id})` : title || id;
        this.mutations.push(suffix ? `${call.name}: ${suffix}` : call.name);
      } else if (call.name === "rescheduleTasks") {
        const count = Number(obj?.count ?? 0);
        const target = String(obj?.targetDate ?? call.args.targetDate ?? "");
        this.mutations.push(`rescheduleTasks: ${count} việc -> ${target}`);
      } else if (call.name === "deleteTask") {
        const id = String(obj?.id ?? call.args.id ?? "");
        this.mutations.push(id ? `deleteTask: ${id}` : "deleteTask");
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

  const hasContentDiffProposal = ledger.mutations.some((m) =>
    m.startsWith("propose(contentDiff):")
  );
  const hasTaskPlanProposal = ledger.mutations.some((m) => m.startsWith("proposeTaskPlan"));
  const hasDocOrImages = ledger.renderedPages.size > 0 || ledger.savedImages.length > 0;
  const hasPendingUninsertedImages = ledger.pendingImagePaths.size > 0;

  const skipRepeatClause = hasDocOrImages
    ? "KHÔNG lặp lại các thao tác đã hoàn tất, trang tài liệu đã xem hoặc cắt trùng ảnh đã lưu ở trên"
    : "KHÔNG lặp lại các bước tra cứu hoặc thay đổi đã hoàn tất ở trên";

  let followUpAction: string;
  if (hasContentDiffProposal) {
    followUpAction =
      "đã có đề xuất contentDiff chờ người dùng duyệt — KHÔNG gọi lại updateContent trừ khi còn thiếu nội dung hoặc trang khác cần cập nhật.";
  } else if (hasTaskPlanProposal) {
    followUpAction =
      "đã có đề xuất proposeTaskPlan chờ người dùng duyệt — KHÔNG tạo/sửa trùng các việc đó, chỉ hoàn tất phần còn thiếu (nếu có) rồi báo ngắn gọn.";
  } else if (hasPendingUninsertedImages) {
    followUpAction =
      "nếu ngữ cảnh trang mới nhất vẫn còn ảnh trong assets/ chưa chèn vào main.md thì gọi updateContent với baseUpdated mới nhất (gọi getPage trước nếu nội dung bị cắt) để chèn đúng vị trí rồi báo kết quả ngắn gọn.";
  } else {
    followUpAction =
      "nếu yêu cầu còn phần cần ghi/cập nhật trang hoặc công việc thì thực hiện nốt với baseUpdated mới nhất (gọi getPage trước nếu nội dung trang bị cắt), ngược lại tổng hợp kết quả ngắn gọn, đúng trọng tâm.";
  }

  lines.push(`Hãy tiếp tục hoàn tất phần còn lại của yêu cầu ban đầu; ${skipRepeatClause}; ${followUpAction}`);
  return lines.join("\n");
}
