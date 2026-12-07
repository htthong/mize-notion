"use client";

import type { DragEvent } from "react";
import { Repeat } from "lucide-react";
import type { CalendarTaskOccurrence } from "@/lib/tasks/selectors";
import type { TaskItem } from "@/src/client/MizeClient";

export interface CalendarOccurrencePillProps {
  occurrence: CalendarTaskOccurrence;
  variant: "month" | "week";
  today: string;
  isSelected: boolean;
  isMobile: boolean;
  onSelect: (ymd: string, taskId: string) => void;
  onDragStart: (e: DragEvent<HTMLButtonElement>, task: TaskItem) => void;
  onDragEnd: () => void;
}

export function CalendarOccurrencePill({
  occurrence,
  variant,
  today,
  isSelected,
  isMobile,
  onSelect,
  onDragStart,
  onDragEnd,
}: CalendarOccurrencePillProps) {
  const { sourceTask: task, occurrenceDate, isVirtual } = occurrence;
  const isDone = !isVirtual && task.status === "done";
  const isOverdue =
    !isVirtual && task.status === "todo" && Boolean(task.dueDate && task.dueDate < today);
  const canDrag = !isMobile && !isVirtual && task.status === "todo";

  const tooltip = isVirtual
    ? "Kỳ lặp dự kiến — bấm để xem việc gốc"
    : variant === "month"
      ? "Bấm để sửa hoặc kéo sang ngày khác"
      : "Bấm để mở chi tiết";

  const selectedRing = isSelected
    ? "ring-1 ring-zinc-900/40 dark:ring-white/40"
    : "";

  const toneCls = isVirtual
    ? "border border-dashed border-zinc-300/90 bg-transparent text-zinc-600 hover:bg-zinc-100/60 dark:border-white/[0.16] dark:bg-transparent dark:text-zinc-400 dark:hover:bg-white/[0.05]"
    : isDone
      ? "bg-zinc-100 text-zinc-400 line-through dark:bg-white/[0.05] dark:text-zinc-500"
      : isOverdue
        ? "bg-amber-500/15 text-amber-800 dark:text-amber-300"
        : "bg-zinc-100 text-zinc-800 dark:bg-white/[0.08] dark:text-zinc-200";

  const layoutCls =
    variant === "month"
      ? "flex w-full items-center gap-1 rounded px-1 py-0.5 text-left text-[10px] font-medium transition hover:brightness-95"
      : "inline-flex max-w-full items-center gap-1 rounded-md px-2 py-0.5 text-xs transition hover:brightness-95";

  return (
    <button
      type="button"
      draggable={canDrag}
      data-virtual-occurrence={isVirtual ? "true" : undefined}
      onDragStart={canDrag ? (e) => onDragStart(e, task) : undefined}
      onDragEnd={canDrag ? onDragEnd : undefined}
      onClick={(e) => {
        e.stopPropagation();
        onSelect(occurrenceDate, task.id);
      }}
      title={tooltip}
      className={`${layoutCls} ${selectedRing} ${toneCls}`}
    >
      {isVirtual && (
        <Repeat
          className="h-2.5 w-2.5 shrink-0 opacity-75"
          strokeWidth={1.85}
          aria-hidden="true"
        />
      )}
      <span className="truncate">{task.title}</span>
    </button>
  );
}
