"use client";

import type { FormEvent } from "react";
import { Plus } from "lucide-react";
import type { PageMeta } from "@/lib/pages/types";
import {
  formatVietnameseDateHeading,
  type CalendarTaskOccurrence,
} from "@/lib/tasks/selectors";
import type { TaskItem } from "@/src/client/MizeClient";
import { ReminderDateTimeFields } from "./ReminderDateTimeFields";
import { TaskDetailStrip } from "./TaskDetailStrip";
import { TaskRow } from "./TaskRow";

export function CalendarDayAgenda({
  calendarDate,
  newTitle,
  reminderEnabled,
  reminderDate,
  reminderTime,
  submitting,
  dayTasks,
  dayOccurrences,
  selectedTaskId,
  pages,
  onChangeTitle,
  onToggleReminder,
  onChangeReminderDate,
  onSelectReminderPreset,
  onChangeReminderTime,
  onQuickAdd,
  onToggleTask,
  onSelectTask,
  onOpenPage,
  onRescheduleTask,
  onJumpToSourceDate,
}: {
  calendarDate: string;
  newTitle: string;
  reminderEnabled: boolean;
  reminderDate: string;
  reminderTime: string;
  submitting: boolean;
  dayTasks?: TaskItem[];
  dayOccurrences?: CalendarTaskOccurrence[];
  selectedTaskId: string | null;
  pages: Record<string, PageMeta>;
  onChangeTitle: (value: string) => void;
  onToggleReminder: () => void;
  onChangeReminderDate: (value: string) => void;
  onSelectReminderPreset?: (value: string) => void;
  onChangeReminderTime: (value: string) => void;
  onQuickAdd: (e: FormEvent) => void;
  onToggleTask: (taskId: string, nextDone: boolean) => void;
  onSelectTask: (taskId: string | null) => void;
  onOpenPage: (pageId: string) => void;
  onRescheduleTask: (task: TaskItem, targetYmd: string) => void;
  onJumpToSourceDate?: (ymd: string, taskId: string) => void;
}) {
  const occurrences: CalendarTaskOccurrence[] =
    dayOccurrences ??
    (dayTasks ?? []).map((task) => ({
      key: `${task.id}::${task.dueDate ?? calendarDate}`,
      sourceTask: task,
      occurrenceDate: task.dueDate ?? calendarDate,
      isVirtual: false,
    }));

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

        <div className="flex flex-wrap items-center gap-1.5">
          <ReminderDateTimeFields
            enabled={reminderEnabled}
            reminderDate={reminderDate}
            reminderTime={reminderTime}
            dueDate={calendarDate}
            compact
            toggleLabelOn="Nhắc hẹn"
            toggleLabelOff="Nhắc hẹn"
            onToggle={onToggleReminder}
            onChangeDate={onChangeReminderDate}
            onSelectPreset={onSelectReminderPreset}
            onChangeTime={onChangeReminderTime}
          />
        </div>
      </form>

      <div className="mt-4 space-y-1">
        {occurrences.length === 0 ? (
          <p className="py-4 text-center text-xs text-zinc-400 dark:text-zinc-500">
            Không có việc nào trong ngày này.
          </p>
        ) : (
          occurrences.map((occ) => {
            const task = occ.sourceTask;
            const isSelected = selectedTaskId === task.id;
            const sourceDueDate = task.dueDate;
            return (
              <div key={occ.key}>
                <TaskRow
                  task={task}
                  isVirtual={occ.isVirtual}
                  selected={isSelected}
                  pageMeta={task.pageId ? pages[task.pageId] : undefined}
                  onToggle={
                    occ.isVirtual
                      ? undefined
                      : (nextDone) => onToggleTask(task.id, nextDone)
                  }
                  onSelect={() => onSelectTask(isSelected ? null : task.id)}
                  onOpenPage={onOpenPage}
                  onReschedule={
                    occ.isVirtual
                      ? undefined
                      : (targetYmd) => onRescheduleTask(task, targetYmd)
                  }
                />
                {isSelected && (
                  <TaskDetailStrip
                    task={task}
                    virtualOccurrenceContext={
                      occ.isVirtual
                        ? {
                            occurrenceDate: occ.occurrenceDate,
                            sourceDueDate,
                            onJumpToSourceDate:
                              sourceDueDate && onJumpToSourceDate
                                ? () => onJumpToSourceDate(sourceDueDate, task.id)
                                : undefined,
                          }
                        : undefined
                    }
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
