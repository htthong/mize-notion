"use client";

import {
  Calendar,
  CheckSquare,
  Clock,
  FileCode,
  FileSpreadsheet,
  FileText,
  GitBranch,
  Image as ImageIcon,
  Wand2,
} from "lucide-react";
import type { AttachmentKind } from "@/lib/ai/attachments";
import type { RevertPlan } from "@/lib/ai/chat-revert";
import type { ChatUiMessage } from "@/src/client";

export const QUICK_PROMPTS = [
  {
    label: "Tóm tắt trang",
    hint: "Rút gọn ý chính",
    prompt: "Tóm tắt ngắn gọn các ý chính của trang hiện tại.",
    Icon: FileText,
    tint: "bg-indigo-500/10 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-400",
  },
  {
    label: "Tạo checklist",
    hint: "Các đầu việc cụ thể",
    prompt: "Dựa trên nội dung trang hiện tại, đề xuất và thêm một checklist các việc cần làm cụ thể.",
    Icon: CheckSquare,
    tint: "bg-emerald-500/10 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-400",
  },
  {
    label: "Chuẩn hóa văn phong",
    hint: "Rõ ràng & mạch lạc hơn",
    prompt: "Biên tập lại nội dung trang hiện tại cho rõ ràng, mạch lạc hơn nhưng giữ nguyên ý và các thẻ trang con.",
    Icon: Wand2,
    tint: "bg-violet-500/10 text-violet-600 dark:bg-violet-500/15 dark:text-violet-400",
  },
  {
    label: "Tách trang con",
    hint: "Gợi ý cấu trúc cây",
    prompt: "Đề xuất các phần trong trang hiện tại nên tách thành trang con để dễ quản lý hơn.",
    Icon: GitBranch,
    tint: "bg-amber-500/10 text-amber-600 dark:bg-amber-500/15 dark:text-amber-400",
  },
];

export const TASK_QUICK_PROMPTS = [
  {
    label: "Lên lịch hôm nay",
    hint: "Chia khung giờ trống hợp lý",
    prompt:
      "Xem toàn bộ công việc quá hạn, hôm nay và chưa xếp ngày, rồi dùng proposeTaskPlan sắp xếp khung giờ hợp lý cho hôm nay.",
    Icon: Calendar,
    tint: "bg-indigo-500/10 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-400",
  },
  {
    label: "Dọn việc cuối ngày",
    hint: "Dời các việc chưa xong",
    prompt:
      "Kiểm tra các công việc còn tồn hôm nay và quá hạn, dùng proposeTaskPlan đề xuất dời sang ngày mai hoặc tuần này cho gọn.",
    Icon: Clock,
    tint: "bg-emerald-500/10 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-400",
  },
];

export const SELECTION_QUOTE_ACTIONS = [
  { label: "Giải thích", prompt: "Giải thích ngắn gọn và dễ hiểu đoạn nội dung này." },
  { label: "Tóm tắt", prompt: "Tóm tắt các ý chính của đoạn nội dung này." },
  { label: "Viết lại", prompt: "Viết lại đoạn này cho rõ ràng, mạch lạc hơn." },
  {
    label: "Tách thành việc",
    prompt:
      "Tách đoạn trên thành danh sách công việc gắn với trang hiện tại và đề xuất lịch bằng proposeTaskPlan.",
  },
];

export function AttachmentIcon({ kind, className }: { kind: AttachmentKind; className?: string }) {
  if (kind === "image") return <ImageIcon className={className} strokeWidth={1.75} />;
  if (kind === "xlsx") return <FileSpreadsheet className={className} strokeWidth={1.75} />;
  if (kind === "text") return <FileCode className={className} strokeWidth={1.75} />;
  return <FileText className={className} strokeWidth={1.75} />;
}

export const EMPTY_MESSAGES: ChatUiMessage[] = [];

export type ToolResult = Record<string, unknown>;

export function asResult(v: unknown): ToolResult | null {
  return v && typeof v === "object" ? (v as ToolResult) : null;
}

export function messageText(m: ChatUiMessage): string {
  if (m.content) return m.content;
  return (m.parts ?? [])
    .filter((p) => p.type === "text")
    .map((p) => (p.type === "text" ? p.text : ""))
    .join("");
}

export function revertRestoreSignature(plan: RevertPlan): string {
  return plan.pageRestores.map((r) => `${r.pageId}:${r.toolCallIds.join(",")}`).join("|");
}
