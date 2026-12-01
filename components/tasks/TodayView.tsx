"use client";

import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Bell, ChevronRight, PanelLeft, Plus, Sun } from "lucide-react";
import {
  addDaysYmd,
  defaultReminderTimeForDate,
  formatVietnameseDateHeading,
  partitionTodayTasks,
  todayYmd,
} from "@/lib/tasks/selectors";
import { usePages } from "@/store/usePages";
import { useTasks } from "@/store/useTasks";
import { useWorkspaceView } from "@/store/useWorkspaceView";
import {
  TaskDetailStrip,
  resolveReminderUtcIso,
  sortedPagesList,
} from "./TaskDetailStrip";
import { TaskErrorBanner, TaskRow } from "./TaskRow";

export interface TodayViewProps {
  leftCollapsed?: boolean;
  onOpenLeft?: () => void;
  windowControls?: ReactNode;
}

export function TodayView({
  leftCollapsed = false,
  onOpenLeft,
  windowControls,
}: TodayViewProps) {
  const tasks = useTasks((s) => s.tasks);
  const error = useTasks((s) => s.error);
  const createTask = useTasks((s) => s.createTask);
  const toggleTask = useTasks((s) => s.toggleTask);
  const rescheduleOverdue = useTasks((s) => s.rescheduleOverdue);
  const pages = usePages((s) => s.pages);
  const focusedTaskId = useWorkspaceView((s) => s.focusedTaskId);
  const setFocusedTask = useWorkspaceView((s) => s.setFocusedTask);

  const today = todayYmd();
  const tomorrow = addDaysYmd(today, 1);

  const [newTitle, setNewTitle] = useState("");
  const [dueDate, setDueDate] = useState(today);
  const [reminderEnabled, setReminderEnabled] = useState(false);
  const [reminderTime, setReminderTime] = useState(() =>
    defaultReminderTimeForDate(today)
  );
  const [pageId, setPageId] = useState("");
  const [doneOpen, setDoneOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [rescheduling, setRescheduling] = useState(false);

  const pageOptions = useMemo(() => sortedPagesList(pages), [pages]);

  const { overdue, today: todayTasks, upcoming, done } = useMemo(
    () => partitionTodayTasks(tasks, today),
    [tasks, today]
  );

  const focusedInDone = Boolean(
    focusedTaskId && done.some((t) => t.id === focusedTaskId)
  );
  const isDoneExpanded = doneOpen || focusedInDone;

  const setQuickDate = (nextDate: string) => {
    setDueDate(nextDate);
    if (!reminderEnabled) {
      setReminderTime(defaultReminderTimeForDate(nextDate || today));
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const title = newTitle.trim();
    if (!title || submitting) return;
    setSubmitting(true);
    try {
      const reminderAt = resolveReminderUtcIso(
        dueDate || undefined,
        reminderEnabled,
        reminderTime,
        today
      );
      const created = await createTask({
        title,
        dueDate: dueDate || undefined,
        reminderAt,
        pageId: pageId || undefined,
      });
      if (created) {
        setNewTitle("");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleRescheduleOverdue = async () => {
    if (rescheduling) return;
    setRescheduling(true);
    try {
      await rescheduleOverdue(today);
    } finally {
      setRescheduling(false);
    }
  };

  const openPage = (pid: string) => {
    usePages.getState().select(pid);
    useWorkspaceView.getState().openPage();
  };

  const renderTaskList = (items: typeof tasks, showDate: boolean) => (
    <div className="space-y-1">
      {items.map((task) => {
        const isSelected = focusedTaskId === task.id;
        return (
          <div key={task.id}>
            <TaskRow
              task={task}
              selected={isSelected}
              showDate={showDate}
              pageMeta={task.pageId ? pages[task.pageId] : undefined}
              onToggle={(nextDone) => void toggleTask(task.id, nextDone)}
              onSelect={() => setFocusedTask(isSelected ? null : task.id)}
              onOpenPage={openPage}
            />
            {isSelected && (
              <TaskDetailStrip
                task={task}
                onClose={() => setFocusedTask(null)}
                onDeleted={() => setFocusedTask(null)}
              />
            )}
          </div>
        );
      })}
    </div>
  );

  const dateBtnCls = (active: boolean) =>
    `rounded-md border px-2 py-1 text-[11px] font-medium transition ${
      active
        ? "border-indigo-300 bg-indigo-50 text-indigo-700 dark:border-indigo-500/40 dark:bg-indigo-500/15 dark:text-indigo-300"
        : "border-zinc-200/80 bg-white text-zinc-600 hover:bg-zinc-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
    }`;

  return (
    <div className="flex min-h-full flex-col">
      <header
        data-tauri-drag-region
        className={`sticky top-0 z-10 flex h-11 shrink-0 select-none items-center gap-2 border-b border-zinc-200/60 bg-white/95 ${windowControls ? "pl-4 pr-0" : "px-4"} text-xs text-zinc-500 backdrop-blur-md dark:border-white/[0.06] dark:bg-[#141416]/95 dark:text-zinc-400`}
      >
        {leftCollapsed && onOpenLeft && (
          <button
            type="button"
            onClick={onOpenLeft}
            aria-label="Mở cây trang"
            title="Mở cây trang (Ctrl/Cmd+B)"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-zinc-100"
          >
            <PanelLeft className="h-4 w-4" strokeWidth={1.75} />
          </button>
        )}
        <div
          data-tauri-drag-region
          className="flex min-w-0 flex-1 items-center gap-1.5 self-stretch overflow-hidden"
        >
          <Sun className="pointer-events-none h-3.5 w-3.5 shrink-0 text-amber-500" strokeWidth={1.75} />
          <span className="pointer-events-none truncate font-medium text-zinc-800 dark:text-zinc-200">
            Lịch &amp; Việc › {formatVietnameseDateHeading(today)}
          </span>
        </div>
        {windowControls}
      </header>

      <div className="mx-auto w-full max-w-3xl flex-1 px-4 py-6 sm:px-8">
        {error && (
          <div className="mb-4">
            <TaskErrorBanner error={error} />
          </div>
        )}
        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="rounded-xl border border-zinc-200/80 bg-zinc-50/60 p-3 shadow-soft dark:border-white/[0.08] dark:bg-white/[0.03]"
        >
          <div className="flex items-center gap-2">
            <input
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              placeholder="+ Thêm việc mới…"
              aria-label="Thêm việc mới"
              className="min-w-0 flex-1 rounded-lg border border-zinc-200/90 bg-white px-3 py-1.5 text-[13.5px] text-zinc-900 outline-none transition placeholder:text-zinc-400 focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/15 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:border-indigo-500/60"
            />
            <button
              type="submit"
              disabled={submitting || !newTitle.trim()}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-zinc-800 disabled:opacity-40 dark:bg-indigo-500 dark:hover:bg-indigo-400"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={2} />
              <span>Thêm</span>
            </button>
          </div>

          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setQuickDate(today)}
              className={dateBtnCls(dueDate === today)}
            >
              Hôm nay
            </button>
            <button
              type="button"
              onClick={() => setQuickDate(tomorrow)}
              className={dateBtnCls(dueDate === tomorrow)}
            >
              Ngày mai
            </button>
            <button
              type="button"
              onClick={() => setQuickDate("")}
              className={dateBtnCls(dueDate === "")}
            >
              Không ngày
            </button>
            <input
              type="date"
              aria-label="Chọn ngày hạn"
              value={dueDate}
              onChange={(e) => setQuickDate(e.target.value)}
              className="rounded-md border border-zinc-200/90 bg-white px-2 py-1 text-[11px] text-zinc-700 outline-none focus:border-indigo-400 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200"
            />

            <button
              type="button"
              aria-pressed={reminderEnabled}
              title={
                reminderEnabled
                  ? "Bấm để tắt nhắc hẹn"
                  : "Bấm để bật nhắc hẹn"
              }
              onClick={() => setReminderEnabled((v) => !v)}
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
                onChange={(e) => setReminderTime(e.target.value)}
                className="rounded-md border border-zinc-200/90 bg-white px-2 py-1 text-[11px] text-zinc-700 outline-none focus:border-indigo-400 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200"
              />
            )}

            <select
              aria-label="Gắn với trang"
              value={pageId}
              onChange={(e) => setPageId(e.target.value)}
              className="min-w-[140px] max-w-[200px] rounded-md border border-zinc-200/90 bg-white px-2 py-1 text-[11px] text-zinc-700 outline-none focus:border-indigo-400 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200"
            >
              <option value="">Không gắn trang</option>
              {pageOptions.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title}
                </option>
              ))}
            </select>
          </div>
        </form>

        <div className="mt-6 space-y-6">
          {overdue.length > 0 && (
            <section aria-label="Việc quá hạn">
              <div className="mb-2 flex items-center justify-between gap-2">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-amber-600 dark:text-amber-400">
                  Quá hạn ({overdue.length})
                </h2>
                <button
                  type="button"
                  disabled={rescheduling}
                  onClick={() => void handleRescheduleOverdue()}
                  className="rounded-md border border-amber-300/90 bg-amber-50/80 px-2.5 py-1 text-[11px] font-medium text-amber-800 transition hover:bg-amber-100 disabled:opacity-50 dark:border-amber-800/70 dark:bg-amber-950/50 dark:text-amber-300 dark:hover:bg-amber-900/60"
                >
                  Dời hết sang hôm nay
                </button>
              </div>
              {renderTaskList(overdue, true)}
            </section>
          )}

          <section aria-label="Việc hôm nay">
            <h2 className="mb-2 text-xs font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
              Hôm nay ({todayTasks.length})
            </h2>
            {todayTasks.length === 0 ? (
              <p className="rounded-lg border border-dashed border-zinc-200/80 px-3 py-4 text-center text-xs text-zinc-400 dark:border-white/[0.08] dark:text-zinc-500">
                Chưa có việc nào hôm nay.
              </p>
            ) : (
              renderTaskList(todayTasks, false)
            )}
          </section>

          {upcoming.length > 0 && (
            <section aria-label="Việc sắp tới">
              <h2 className="mb-2 text-xs font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                Sắp tới ({upcoming.length})
              </h2>
              {renderTaskList(upcoming, true)}
            </section>
          )}

          {done.length > 0 && (
            <section
              aria-label="Việc đã xong"
              className="border-t border-zinc-200/70 pt-4 dark:border-white/[0.07]"
            >
              <button
                type="button"
                aria-expanded={isDoneExpanded}
                onClick={() => {
                  if (isDoneExpanded && focusedInDone) {
                    setFocusedTask(null);
                    setDoneOpen(false);
                  } else {
                    setDoneOpen((v) => !v);
                  }
                }}
                className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-zinc-400 transition hover:text-zinc-700 dark:text-zinc-500 dark:hover:text-zinc-200"
              >
                <ChevronRight
                  className={`h-3.5 w-3.5 transition-transform duration-150 ${
                    isDoneExpanded ? "rotate-90" : ""
                  }`}
                  strokeWidth={2}
                />
                <span>Đã xong ({done.length})</span>
              </button>
              {isDoneExpanded && (
                <div className="mt-2">{renderTaskList(done, true)}</div>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
