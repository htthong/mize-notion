"use client";

import type { FormEvent } from "react";
import { Bell, Plus } from "lucide-react";
import type { PageMeta } from "@/lib/pages/types";
import { formatVietnameseDateHeading } from "@/lib/tasks/selectors";
import type { TaskItem } from "@/src/client/MizeClient";
import { TaskDetailStrip } from "./TaskDetailStrip";
import { TaskRow } from "./TaskRow";

export function CalendarDayAgenda({
  calendarDate,
  newTitle,
  reminderEnabled,
  reminderTime,
  submitting,
  dayTasks,
  selectedTaskId,
  pages,
  onChangeTitle,
  onToggleReminder,
  onChangeReminderTime,
  onQuickAdd,
  onToggleTask,
  onSelectTask,
  onOpenPage,
  onRescheduleTask,
}: {
  calendarDate: string;
  newTitle: string;
  reminderEnabled: boolean;
  reminderTime: string;
  submitting: boolean;
  dayTasks: TaskItem[];
  selectedTaskId: string | null;
  pages: Record<string, PageMeta>;
  onChangeTitle: (value: string) => void;
  onToggleReminder: () => void;
  onChangeReminderTime: (value: string) => void;
  onQuickAdd: (e: FormEvent) => void;
  onToggleTask: (taskId: string, nextDone: boolean) => void;
  onSelectTask: (taskId: string | null) => void;
  onOpenPage: (pageId: string) => void;
  onRescheduleTask: (task: TaskItem, targetYmd: string) => void;
}) {
  return (
    <aside
      aria-label="Chi tiết ngày đang chọn"
      className="border-t border-zinc-200/70 bg-zinc-50/50 p-4 dark:border-white/[0.07] dark:bg-[#101012]/60 lg:overflow-y-auto lg:border-l lg:border-t-0"
    >
      <h2 className="text-xs font-semibold text-zinc-800 dark:text-zinc-100">
        {formatVietnameseDateHeading(calendarDate)}
      </h2>

      <form onSubmit={onQuickAdd} className="mt-3 space-y-2">
        <div className="flex items-center gap-1.5">
          <input
            value={newTitle}
            onChange={(e) => onChangeTitle(e.target.value)}
            placeholder="+ Thêm việc trong ngày…"
            aria-label="Thêm việc cho ngày đang chọn"
            className="min-w-0 flex-1 rounded-lg border border-zinc-200/90 bg-white px-2.5 py-1.5 text-base text-zinc-900 outline-none transition placeholder:text-zinc-400 focus:border-zinc-400 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-100 dark:focus:border-white/30 sm:text-xs"
          />
          <button
            type="submit"
            disabled={submitting || !newTitle.trim()}
            aria-label="Thêm"
            className="flex min-h-[40px] w-10 shrink-0 items-center justify-center rounded-lg bg-zinc-900 text-white transition hover:bg-zinc-800 disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200 sm:h-7 sm:min-h-0 sm:w-7"
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={2} />
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            aria-pressed={reminderEnabled}
            onClick={onToggleReminder}
            className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition ${
              reminderEnabled
                ? "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-300"
                : "border-zinc-200/80 bg-white text-zinc-600 hover:bg-zinc-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
            }`}
          >
            <Bell className="h-3 w-3 shrink-0" strokeWidth={1.75} />
            <span>{reminderEnabled ? "Nhắc lúc" : "Nhắc giờ"}</span>
          </button>
          {reminderEnabled && (
            <input
              type="time"
              aria-label="Giờ nhắc hẹn"
              value={reminderTime}
              onChange={(e) => onChangeReminderTime(e.target.value)}
              className="rounded-md border border-zinc-200/90 bg-white px-2 py-1 text-base text-zinc-700 outline-none focus:border-zinc-400 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:focus:border-white/30 sm:text-[11px]"
            />
          )}
        </div>
      </form>

      <div className="mt-4 space-y-1">
        {dayTasks.length === 0 ? (
          <p className="py-4 text-center text-xs text-zinc-400 dark:text-zinc-500">
            Không có việc nào trong ngày này.
          </p>
        ) : (
          dayTasks.map((task) => {
            const isSelected = selectedTaskId === task.id;
            return (
              <div key={task.id}>
                <TaskRow
                  task={task}
                  selected={isSelected}
                  pageMeta={task.pageId ? pages[task.pageId] : undefined}
                  onToggle={(nextDone) => onToggleTask(task.id, nextDone)}
                  onSelect={() => onSelectTask(isSelected ? null : task.id)}
                  onOpenPage={onOpenPage}
                  onReschedule={(targetYmd) => onRescheduleTask(task, targetYmd)}
                />
                {isSelected && (
                  <TaskDetailStrip
                    task={task}
                    onClose={() => onSelectTask(null)}
                    onDeleted={() => onSelectTask(null)}
                  />
                )}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
