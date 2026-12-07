"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { CheckSquare, ChevronRight, Plus } from "lucide-react";
import {
  defaultReminderTimeForDate,
  syncReminderOnDueDateChange,
  tasksForPage,
  todayYmd,
  toggleReminderFieldState,
  type QuickReminderState,
} from "@/lib/tasks/selectors";
import { useTasks } from "@/store/useTasks";
import { ReminderDateTimeFields } from "./ReminderDateTimeFields";
import { TaskDetailStrip, resolveReminderUtcIso } from "./TaskDetailStrip";
import { TaskErrorBanner, TaskRow } from "./TaskRow";

export interface PageTasksSectionProps {
  pageId: string;
  initialAddOpen?: boolean;
  initialReminderEnabled?: boolean;
}

export function PageTasksSection({
  pageId,
  initialAddOpen = false,
  initialReminderEnabled = false,
}: PageTasksSectionProps) {
  const tasks = useTasks((s) => s.tasks);
  const error = useTasks((s) => s.error);
  const createTask = useTasks((s) => s.createTask);
  const toggleTask = useTasks((s) => s.toggleTask);

  const today = todayYmd();
  const { open, done } = useMemo(
    () => tasksForPage(tasks, pageId),
    [tasks, pageId]
  );

  const [sectionOpen, setSectionOpen] = useState(true);
  const [addOpen, setAddOpen] = useState(initialAddOpen);
  const [doneOpen, setDoneOpen] = useState(false);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [newTitle, setNewTitle] = useState("");
  const [addDate, setAddDate] = useState(today);
  const [quickReminder, setQuickReminder] = useState<QuickReminderState>(() => ({
    enabled: initialReminderEnabled,
    reminderDate: today,
    reminderTime: defaultReminderTimeForDate(today),
    customized: false,
  }));
  const [submitting, setSubmitting] = useState(false);

  const sectionRef = useRef<HTMLElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const onFocusTasks = (ev: Event) => {
      const detail = (ev as CustomEvent<{ pageId?: string }>).detail;
      if (detail?.pageId !== pageId) return;
      setSectionOpen(true);
      setAddOpen(true);
      requestAnimationFrame(() => {
        sectionRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        inputRef.current?.focus();
      });
    };
    window.addEventListener("mize:focus-page-tasks", onFocusTasks);
    return () => window.removeEventListener("mize:focus-page-tasks", onFocusTasks);
  }, [pageId]);

  const setQuickAddDate = (nextDate: string) => {
    const prevDueDate = addDate;
    const currentToday = todayYmd();
    setAddDate(nextDate);
    setQuickReminder((cur) => {
      const synced = syncReminderOnDueDateChange(
        {
          enabled: cur.enabled,
          reminderDate: cur.reminderDate,
          reminderTime: cur.reminderTime,
          dueDate: prevDueDate,
        },
        nextDate,
        {
          today: currentToday,
          reminderDateManuallyEdited: cur.customized,
          preserveWhenUndated: false,
        }
      );
      return {
        ...cur,
        reminderDate: synced.reminderDate,
        reminderTime: synced.reminderTime,
        customized: cur.enabled ? cur.customized : false,
      };
    });
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const title = newTitle.trim();
    if (!title || submitting) return;
    setSubmitting(true);
    try {
      const reminderAt = resolveReminderUtcIso(
        quickReminder.reminderDate || undefined,
        addDate || undefined,
        quickReminder.enabled,
        quickReminder.reminderTime,
        today
      );
      const created = await createTask({
        title,
        pageId,
        dueDate: addDate || undefined,
        reminderAt,
      });
      if (created) {
        setNewTitle("");
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (open.length === 0 && done.length === 0 && !addOpen && !error) {
    return (
      <section
        ref={sectionRef}
        aria-label="Việc của trang này"
        className="mt-10 border-t border-zinc-200/70 pt-4 dark:border-white/[0.07]"
      >
        <button
          type="button"
          onClick={() => {
            setSectionOpen(true);
            setAddOpen(true);
            requestAnimationFrame(() => inputRef.current?.focus());
          }}
          className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 dark:text-zinc-500 dark:hover:bg-white/[0.06] dark:hover:text-zinc-200"
        >
          + Thêm việc cho trang này
        </button>
      </section>
    );
  }

  return (
    <section
      ref={sectionRef}
      aria-label="Việc của trang này"
      className="mt-10 border-t border-zinc-200/70 pt-5 dark:border-white/[0.07]"
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setSectionOpen((v) => !v)}
          aria-expanded={sectionOpen}
          className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400 transition hover:text-zinc-700 dark:text-zinc-500 dark:hover:text-zinc-200"
        >
          <ChevronRight
            className={`h-3 w-3 transition-transform duration-150 ${
              sectionOpen ? "rotate-90" : ""
            }`}
            strokeWidth={2}
          />
          <CheckSquare className="h-3 w-3" strokeWidth={1.75} />
          <span>Việc của trang này ({open.length})</span>
        </button>

        <button
          type="button"
          onClick={() => {
            if (!sectionOpen) {
              setSectionOpen(true);
              setAddOpen(true);
              requestAnimationFrame(() => inputRef.current?.focus());
            } else {
              setAddOpen((v) => {
                const next = !v;
                if (next) requestAnimationFrame(() => inputRef.current?.focus());
                return next;
              });
            }
          }}
          className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-800 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-zinc-200"
        >
          <Plus className="h-3 w-3" strokeWidth={1.75} />
          <span>Thêm</span>
        </button>
      </div>

      {sectionOpen && (
        <div className="mt-2.5 space-y-2">
          <TaskErrorBanner error={error} />
          {addOpen && (
            <form
              onSubmit={(e) => void handleSubmit(e)}
              className="rounded-lg border border-zinc-200/80 bg-zinc-50/70 p-2.5 dark:border-white/[0.08] dark:bg-white/[0.03]"
            >
              <div className="flex items-center gap-2">
                <input
                  ref={inputRef}
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder="Tên công việc gắn trang này…"
                  aria-label="Tên công việc cho trang này"
                  className="min-w-0 flex-1 rounded-md border border-zinc-200/90 bg-white px-2.5 py-1 text-xs text-zinc-900 outline-none focus:border-zinc-400 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-100 dark:focus:border-white/30"
                />
                <button
                  type="submit"
                  disabled={submitting || !newTitle.trim()}
                  className="rounded-md bg-zinc-900 px-2.5 py-1 text-xs font-medium text-white transition hover:bg-zinc-800 disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
                >
                  Thêm
                </button>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <input
                  type="date"
                  aria-label="Ngày hạn"
                  value={addDate}
                  onChange={(e) => setQuickAddDate(e.target.value)}
                  className="rounded-md border border-zinc-200/90 bg-white px-2 py-0.5 text-[11px] text-zinc-700 outline-none focus:border-zinc-400 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:focus:border-white/30"
                />
                {addDate && (
                  <button
                    type="button"
                    onClick={() => setQuickAddDate("")}
                    className="rounded px-1.5 py-0.5 text-[11px] text-zinc-500 hover:bg-zinc-200/60 dark:text-zinc-400 dark:hover:bg-white/[0.08]"
                  >
                    Không ngày
                  </button>
                )}
                <ReminderDateTimeFields
                  enabled={quickReminder.enabled}
                  reminderDate={quickReminder.reminderDate}
                  reminderTime={quickReminder.reminderTime}
                  dueDate={addDate || undefined}
                  today={today}
                  compact
                  toggleLabelOn="Nhắc hẹn"
                  toggleLabelOff="Nhắc hẹn"
                  onToggle={() =>
                    setQuickReminder((cur) =>
                      toggleReminderFieldState(cur, addDate, todayYmd())
                    )
                  }
                  onChangeDate={(value) =>
                    setQuickReminder((cur) => ({
                      ...cur,
                      reminderDate: value,
                      customized: true,
                    }))
                  }
                  onSelectPreset={(value) =>
                    setQuickReminder((cur) => ({
                      ...cur,
                      reminderDate: value,
                      customized: false,
                    }))
                  }
                  onChangeTime={(value) =>
                    setQuickReminder((cur) => ({ ...cur, reminderTime: value }))
                  }
                />
              </div>
            </form>
          )}

          {open.length > 0 && (
            <div className="space-y-1">
              {open.map((task) => {
                const isSelected = selectedTaskId === task.id;
                return (
                  <div key={task.id}>
                    <TaskRow
                      task={task}
                      selected={isSelected}
                      showDate
                      onToggle={(nextDone) => void toggleTask(task.id, nextDone)}
                      onSelect={() =>
                        setSelectedTaskId(isSelected ? null : task.id)
                      }
                    />
                    {isSelected && (
                      <TaskDetailStrip
                        task={task}
                        onClose={() => setSelectedTaskId(null)}
                        onDeleted={() => setSelectedTaskId(null)}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {done.length > 0 && (
            <div className="pt-1">
              <button
                type="button"
                aria-expanded={doneOpen}
                onClick={() => setDoneOpen((v) => !v)}
                className="flex items-center gap-1 text-[11px] font-medium text-zinc-400 transition hover:text-zinc-700 dark:text-zinc-500 dark:hover:text-zinc-200"
              >
                <ChevronRight
                  className={`h-3 w-3 transition-transform duration-150 ${
                    doneOpen ? "rotate-90" : ""
                  }`}
                  strokeWidth={2}
                />
                <span>Đã xong ({done.length})</span>
              </button>
              {doneOpen && (
                <div className="mt-1 space-y-1">
                  {done.map((task) => {
                    const isSelected = selectedTaskId === task.id;
                    return (
                      <div key={task.id}>
                        <TaskRow
                          task={task}
                          selected={isSelected}
                          showDate
                          onToggle={(nextDone) =>
                            void toggleTask(task.id, nextDone)
                          }
                          onSelect={() =>
                            setSelectedTaskId(isSelected ? null : task.id)
                          }
                        />
                        {isSelected && (
                          <TaskDetailStrip
                            task={task}
                            onClose={() => setSelectedTaskId(null)}
                            onDeleted={() => setSelectedTaskId(null)}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
