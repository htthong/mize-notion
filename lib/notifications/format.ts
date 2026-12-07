import type { PageMeta } from "@/lib/pages/types";
import {
  formatReminderDateTimeLabel,
  formatReminderTooltipLabel,
  todayYmd,
} from "@/lib/tasks/selectors";
import type { ReminderItem, TaskItem } from "@/src/client/MizeClient";

export function formatUnreadBadgeCount(count: number): string | null {
  if (count <= 0) return null;
  return count > 9 ? "9+" : String(count);
}

export function formatReminderLocalTime(fireAtIso: string): string {
  const ms = Date.parse(fireAtIso);
  if (Number.isNaN(ms)) return "";
  return new Date(ms).toLocaleTimeString("vi-VN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function formatReminderLocalDateTime(
  fireAtIso: string,
  now: Date = new Date(),
  opts?: { alwaysShowDate?: boolean }
): string {
  return formatReminderDateTimeLabel(fireAtIso, {
    todayYmd: todayYmd(now),
    alwaysShowDate: opts?.alwaysShowDate ?? true,
  });
}

export function formatReminderLocalTooltip(fireAtIso: string): string {
  return formatReminderTooltipLabel(fireAtIso);
}

export function resolveReminderTargetLabel(
  item: ReminderItem,
  pages: Record<string, PageMeta>,
  tasks?: TaskItem[]
): string | null {
  if (!item.targetKind || !item.targetId) return null;
  if (item.targetKind === "page") {
    return pages[item.targetId]?.title || "Mở trang";
  }
  const task = tasks?.find((t) => t.id === item.targetId);
  return task?.title.trim() || "Mở công việc";
}

export function formatReminderPreviewLine(item: ReminderItem): string {
  const localTime = formatReminderLocalTime(item.fireAt);
  return localTime ? `${localTime} · ${item.title}` : item.title;
}
