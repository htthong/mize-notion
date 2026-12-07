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
import type { ChatUiMessage } from "@/src/client";

export const QUICK_PROMPTS = [
  {
    label: "Tóm tắt trang",
    hint: "Rút gọn ý chính",
    prompt: "Tóm tắt ngắn gọn các ý chính của trang hiện tại trong chat (không chỉnh sửa trang).",
    Icon: FileText,
  },
  {
    label: "Tạo checklist",
    hint: "Các đầu việc cụ thể",
    prompt:
      "Dựa trên nội dung trang hiện tại, tạo một mục checklist Markdown (- [ ] ...) cụ thể và thêm vào trang bằng updateContent (giữ nguyên nội dung, ảnh và các thẻ trang con hiện có).",
    Icon: CheckSquare,
  },
  {
    label: "Chuẩn hóa văn phong",
    hint: "Rõ ràng & mạch lạc hơn",
    prompt:
      "Biên tập lại nội dung trang hiện tại cho rõ ràng, mạch lạc hơn rồi cập nhật bằng updateContent; giữ nguyên ý chính, ngôn ngữ gốc, ảnh ./assets/..., checklist đã xong và các thẻ trang con.",
    Icon: Wand2,
  },
  {
    label: "Tách trang con",
    hint: "Gợi ý cấu trúc cây",
    prompt:
      "Đề xuất trong chat các mục trong trang hiện tại nên tách thành trang con (nêu tiêu đề dự kiến và phạm vi từng mục), chưa tạo trang hay sửa nội dung cho đến khi mình xác nhận.",
    Icon: GitBranch,
  },
];

export const TASK_QUICK_PROMPTS = [
  {
    label: "Lên lịch hôm nay",
    hint: "Chia khung giờ trống hợp lý",
    prompt:
      "Xem toàn bộ công việc quá hạn, hôm nay và chưa xếp ngày, rồi dùng proposeTaskPlan sắp xếp khung giờ hợp lý cho hôm nay.",
    Icon: Calendar,
  },
  {
    label: "Dọn việc cuối ngày",
    hint: "Dời các việc chưa xong",
    prompt:
      "Kiểm tra các công việc còn tồn hôm nay và quá hạn, dùng proposeTaskPlan đề xuất dời sang ngày mai hoặc tuần này cho gọn.",
    Icon: Clock,
  },
];

export const SELECTION_QUOTE_ACTIONS = [
  {
    label: "Giải thích",
    prompt: "Giải thích ngắn gọn và dễ hiểu đoạn nội dung này trong chat (không sửa trang).",
  },
  {
    label: "Tóm tắt",
    prompt: "Tóm tắt các ý chính của đoạn nội dung này trong chat (không sửa trang).",
  },
  {
    label: "Viết lại",
    prompt:
      "Viết lại đoạn này cho rõ ràng, mạch lạc hơn (giữ nguyên ý chính và ngôn ngữ gốc); chỉ đề xuất bản viết lại trong chat để mình xem trước, chưa tự gọi updateContent cho đến khi mình yêu cầu áp dụng vào trang.",
  },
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
