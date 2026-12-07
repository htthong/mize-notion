"use client";

import { useState } from "react";
import { Bell, CalendarDays, Check, Clock, FileText, Repeat } from "lucide-react";
import type { PageMeta } from "@/lib/pages/types";
import {
  addDaysYmd,
  formatReminderDateTimeLabel,
  formatReminderTooltipLabel,
  formatShortDateLabel,
  formatShortDayMonth,
  formatTaskRepeatLabel,
  todayYmd,
} from "@/lib/tasks/selectors";
import type { TaskItem } from "@/src/client/MizeClient";
import { MobileActionSheet } from "../ui/MobileActionSheet";

export function TaskErrorBanner({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <div
      role="alert"
      className="rounded-lg border border-red-200 bg-red-50/80 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
    >
      {error}
    </div>
  );
}

export interface TaskRowProps {
  task: TaskItem;
  selected?: boolean;
  showDate?: boolean;
  isVirtual?: boolean;
  pageMeta?: PageMeta;
  onToggle?: (done: boolean) => void;
  onSelect: () => void;
  onOpenPage?: (pageId: string) => void;
  onReschedule?: (targetYmd: string) => void;
}

export function TaskRow({
  task,
  selected = false,
  showDate = false,
  isVirtual = false,
  pageMeta,
  onToggle,
  onSelect,
  onOpenPage,
  onReschedule,
}: TaskRowProps) {
  const [rescheduleOpen, setRescheduleOpen] = useState(false);
  const done = !isVirtual && task.status === "done";
  const today = todayYmd();
  const tomorrow = addDaysYmd(today, 1);
  const nextWeek = addDaysYmd(today, 7);
  const reminderLabel =
    !isVirtual && task.reminderAt
      ? formatReminderDateTimeLabel(task.reminderAt, {
          todayYmd: today,
          alwaysShowDate: true,
        }) || null
      : null;
  const reminderTooltip =
    !isVirtual && task.reminderAt
      ? formatReminderTooltipLabel(task.reminderAt)
      : "";
  const dueTimeLabel = task.dueTime?.trim() || null;
  const isOverdue = !isVirtual && !done && Boolean(task.dueDate && task.dueDate < today);
  const dateLabel =
    !isVirtual && showDate && task.dueDate
      ? formatShortDateLabel(task.dueDate, today)
      : null;
  const sourceDueShort =
    isVirtual && task.dueDate ? formatShortDayMonth(task.dueDate) : null;
  const repeatLabel = formatTaskRepeatLabel(task.repeat);
  const hasMeta = Boolean(
    isVirtual ||
      dateLabel ||
      dueTimeLabel ||
      reminderLabel ||
      repeatLabel ||
      (pageMeta && task.pageId)
  );

  return (
    <div
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      data-virtual-occurrence={isVirtual ? "true" : undefined}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      }}
      className={`group flex min-h-[44px] w-full cursor-pointer ${
        hasMeta ? "items-start" : "items-center"
      } gap-2 rounded-lg px-2.5 py-2 text-left transition outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/20 dark:focus-visible:ring-white/25 sm:min-h-0 sm:gap-2.5 ${
        isVirtual
          ? selected
            ? "border border-dashed border-zinc-400 bg-zinc-100/80 dark:border-white/25 dark:bg-white/[0.08]"
            : "border border-dashed border-zinc-200/90 hover:border-zinc-300 hover:bg-zinc-50/70 dark:border-white/[0.1] dark:hover:border-white/[0.18] dark:hover:bg-white/[0.04]"
          : selected
            ? "bg-zinc-100/90 ring-1 ring-zinc-300/90 dark:bg-white/[0.08] dark:ring-white/[0.16]"
            : "hover:bg-zinc-50 dark:hover:bg-white/[0.04]"
      }`}
    >
      {isVirtual ? (
        <span
          aria-hidden="true"
          className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center text-zinc-400 dark:text-zinc-500"
        >
          <Repeat className="h-3.5 w-3.5" strokeWidth={1.75} />
        </span>
      ) : (
        <button
          type="button"
          role="checkbox"
          aria-checked={done}
          aria-label={done ? `Mở lại ${task.title}` : `Hoàn thành ${task.title}`}
          onClick={(e) => {
            e.stopPropagation();
            onToggle?.(!done);
          }}
          className={`-m-2 flex h-10 w-10 shrink-0 items-center justify-center rounded-md sm:m-0 sm:h-4 sm:w-4 ${
            hasMeta ? "sm:mt-0.5" : ""
          }`}
        >
          <span
            className={`flex h-4 w-4 items-center justify-center rounded border transition ${
              done
                ? "border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900"
                : "border-zinc-300 bg-white text-transparent group-hover:border-zinc-500 dark:border-zinc-600 dark:bg-transparent dark:group-hover:border-zinc-400"
            }`}
          >
            <Check className="h-3 w-3" strokeWidth={2.5} />
          </span>
        </button>
      )}

      <div className="min-w-0 flex-1">
        <span
          title={task.title}
          className={`block truncate text-[13.5px] leading-snug ${
            done
              ? "line-through text-zinc-400 dark:text-zinc-500"
              : isVirtual
                ? "text-zinc-600 dark:text-zinc-300"
                : "text-zinc-800 dark:text-zinc-100"
          }`}
        >
          {task.title}
        </span>

        {hasMeta && (
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            {isVirtual && (
              <span className="rounded border border-dashed border-zinc-300/90 px-1.5 py-0.5 text-[10.5px] font-medium text-zinc-500 dark:border-white/[0.14] dark:text-zinc-400">
                Lặp dự kiến
              </span>
            )}

            {sourceDueShort && (
              <span className="rounded px-1.5 py-0.5 text-[10.5px] font-medium text-zinc-500 dark:text-zinc-400">
                Kỳ gốc: {sourceDueShort}
              </span>
            )}

            {dateLabel && (
              <span
                className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
                  isOverdue
                    ? "bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300"
                    : "text-zinc-500 dark:text-zinc-400"
                }`}
              >
                {dateLabel}
              </span>
            )}

            {dueTimeLabel && (
              <span
                title={`Giờ hạn: ${dueTimeLabel}`}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-zinc-500 dark:text-zinc-400"
              >
                <Clock className="h-3 w-3 shrink-0" strokeWidth={1.75} />
                <span className="tabular-nums">{dueTimeLabel}</span>
              </span>
            )}

            {reminderLabel && (
              <span
                title={
                  reminderTooltip
                    ? `Nhắc hẹn: ${reminderTooltip}`
                    : `Nhắc hẹn: ${reminderLabel}`
                }
                className="inline-flex items-center gap-1 rounded bg-amber-500/10 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:bg-amber-500/15 dark:text-amber-300"
              >
                <Bell className="h-3 w-3 shrink-0" strokeWidth={1.75} />
                <span className="tabular-nums">{reminderLabel}</span>
              </span>
            )}

            {repeatLabel && (
              <span
                title={`Lặp lại: ${repeatLabel}`}
                className="inline-flex items-center gap-0.5 rounded bg-zinc-100 px-1.5 py-0.5 text-[10.5px] font-medium text-zinc-700 dark:bg-white/[0.08] dark:text-zinc-300"
              >
                <Repeat className="h-2.5 w-2.5 shrink-0" strokeWidth={1.9} />
                <span>{repeatLabel}</span>
              </span>
            )}

            {pageMeta && task.pageId && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenPage?.(task.pageId!);
                }}
                title={`Mở trang ${pageMeta.title}`}
                className="inline-flex max-w-[140px] items-center gap-1 rounded-md border border-zinc-200/80 bg-zinc-50 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600 transition hover:border-zinc-300 hover:bg-zinc-100 hover:text-zinc-900 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:border-white/[0.18] dark:hover:bg-white/[0.08] dark:hover:text-zinc-100"
              >
                <FileText className="h-3 w-3 shrink-0 text-zinc-400" strokeWidth={1.75} />
                <span className="truncate">{pageMeta.title}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {!isVirtual && onReschedule && !done && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setRescheduleOpen(true);
          }}
          aria-label={`Dời lịch ${task.title}`}
          title="Dời lịch nhanh"
          className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-white/[0.08] dark:hover:text-zinc-200 sm:hidden ${
            hasMeta ? "self-start" : ""
          }`}
        >
          <CalendarDays className="h-3.5 w-3.5" strokeWidth={1.75} />
        </button>
      )}

      {!isVirtual && onReschedule && rescheduleOpen && (
        <div onClick={(e) => e.stopPropagation()}>
          <MobileActionSheet
            open
            title="Dời lịch nhanh"
            subtitle={task.title}
            actions={[
              {
                id: "today",
                label: "Hôm nay",
                icon: <CalendarDays className="h-4 w-4 text-zinc-500" strokeWidth={1.75} />,
                onSelect: () => onReschedule(today),
              },
              {
                id: "tomorrow",
                label: "Ngày mai",
                icon: <CalendarDays className="h-4 w-4 text-zinc-500" strokeWidth={1.75} />,
                onSelect: () => onReschedule(tomorrow),
              },
              {
                id: "next-week",
                label: "Tuần sau (+7 ngày)",
                icon: <CalendarDays className="h-4 w-4 text-zinc-500" strokeWidth={1.75} />,
                onSelect: () => onReschedule(nextWeek),
              },
            ]}
            onClose={() => setRescheduleOpen(false)}
          />
        </div>
      )}
    </div>
  );
}
