import {
  BarChart2,
  BookMarked,
  BookOpen,
  Bookmark,
  CalendarDays,
  CheckCircle2,
  Compass,
  FileCode2,
  FileText,
  FlaskConical,
  Folder,
  Layers,
  LayoutTemplate,
  Lightbulb,
  ListTodo,
  MessageSquareText,
  PenLine,
  Search,
  Sun,
  Target,
  type LucideIcon,
} from "lucide-react";

export const LUCIDE_ICON_PREFIX = "lucide:";

export const LUCIDE_ICON_ITEMS = [
  { key: "book-open", label: "Sách / Tài liệu", component: BookOpen },
  { key: "flask-conical", label: "Thí nghiệm", component: FlaskConical },
  { key: "message-square-text", label: "Trao đổi / Họp", component: MessageSquareText },
  { key: "calendar-days", label: "Lịch / Kế hoạch", component: CalendarDays },
  { key: "file-code-2", label: "Kỹ thuật / Code", component: FileCode2 },
  { key: "layers", label: "Dự án / Hub", component: Layers },
  { key: "book-marked", label: "Đọc sách", component: BookMarked },
  { key: "target", label: "Mục tiêu", component: Target },
  { key: "search", label: "Nghiên cứu", component: Search },
  { key: "bar-chart-2", label: "Số liệu / Benchmark", component: BarChart2 },
  { key: "bookmark", label: "Đánh dấu", component: Bookmark },
  { key: "layout-template", label: "Mẫu trang", component: LayoutTemplate },
  { key: "pen-line", label: "Ghi chép", component: PenLine },
  { key: "check-circle-2", label: "Hoàn thành", component: CheckCircle2 },
  { key: "sun", label: "Hôm nay", component: Sun },
  { key: "file-text", label: "Trang", component: FileText },
  { key: "compass", label: "Định hướng", component: Compass },
  { key: "folder", label: "Thư mục", component: Folder },
  { key: "lightbulb", label: "Ý tưởng", component: Lightbulb },
  { key: "list-todo", label: "Việc cần làm", component: ListTodo },
] as const;

export type LucideIconKey = (typeof LUCIDE_ICON_ITEMS)[number]["key"];

const LUCIDE_ICON_MAP: Record<string, LucideIcon> = Object.fromEntries(
  LUCIDE_ICON_ITEMS.map((item) => [item.key, item.component])
);

export function formatLucideIconValue(key: LucideIconKey): string {
  return `${LUCIDE_ICON_PREFIX}${key}`;
}

export function parseLucideIconKey(icon?: string | null): LucideIconKey | null {
  if (!icon) return null;
  const trimmed = icon.trim();
  if (!trimmed.startsWith(LUCIDE_ICON_PREFIX)) return null;
  const key = trimmed.slice(LUCIDE_ICON_PREFIX.length);
  return key in LUCIDE_ICON_MAP ? (key as LucideIconKey) : null;
}

export function getLucideIconComponent(icon?: string | null): LucideIcon | null {
  const key = parseLucideIconKey(icon);
  return key ? LUCIDE_ICON_MAP[key] : null;
}
