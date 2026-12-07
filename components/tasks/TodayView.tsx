"use client";

import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import { ChevronRight, PanelLeft, Plus, RefreshCw, Sun } from "lucide-react";
import { usePullToRefresh } from "@/lib/mobile/usePullToRefresh";
import {
  addDaysYmd,
  defaultReminderTimeForDate,
  formatVietnameseDateHeading,
  partitionTodayTasks,
  syncReminderOnDueDateChange,
  todayYmd,
  toggleReminderFieldState,
  type QuickReminderState,
} from "@/lib/tasks/selectors";
import { getPlatformCapabilities } from "@/src/client";
import { usePages } from "@/store/usePages";
import { useSync } from "@/store/useSync";
import { useTasks } from "@/store/useTasks";
import { useWorkspaceView } from "@/store/useWorkspaceView";
import { buildCalendarReschedulePatch } from "./CalendarView";
import { ReminderDateTimeFields } from "./ReminderDateTimeFields";
import {
  TaskDetailStrip,
  resolveReminderUtcIso,
  sortedPagesList,
} from "./TaskDetailStrip";
import { TaskErrorBanner, TaskRow } from "./TaskRow";

export interface TodayViewProps {
  leftCollapsed?: boolean;
  onOpenLeft?: () => void;
  initialReminderEnabled?: boolean;
  windowControls?: ReactNode;
}

export function TodayView({
  leftCollapsed = false,
  onOpenLeft,
  initialReminderEnabled = false,
  windowControls,
}: TodayViewProps) {
  const tasks = useTasks((s) => s.tasks);
  const error = useTasks((s) => s.error);
  const createTask = useTasks((s) => s.createTask);
  const updateTask = useTasks((s) => s.updateTask);
  const toggleTask = useTasks((s) => s.toggleTask);
  const refreshTasks = useTasks((s) => s.refresh);
  const rescheduleOverdue = useTasks((s) => s.rescheduleOverdue);
  const pages = usePages((s) => s.pages);
  const focusedTaskId = useWorkspaceView((s) => s.focusedTaskId);
  const setFocusedTask = useWorkspaceView((s) => s.setFocusedTask);
  const isMobile = getPlatformCapabilities().isMobile;
  const dragAttr = !isMobile ? { "data-tauri-drag-region": true as const } : {};
  const pullToRefresh = usePullToRefresh(true, async () => {
    const syncSt = useSync.getState().state;
    if (syncSt && syncSt.status !== "unconfigured") {
      await useSync.getState().syncNow();
    }
    await refreshTasks();
  });

  const today = todayYmd();
  const tomorrow = addDaysYmd(today, 1);

  const [newTitle, setNewTitle] = useState("");
  const [dueDate, setDueDate] = useState(today);
  const [quickReminder, setQuickReminder] = useState<QuickReminderState>(() => ({
    enabled: initialReminderEnabled,
    reminderDate: today,
    reminderTime: defaultReminderTimeForDate(today),
    customized: false,
  }));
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
    const prevDueDate = dueDate;
    const currentToday = todayYmd();
    setDueDate(nextDate);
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
        dueDate || undefined,
        quickReminder.enabled,
        quickReminder.reminderTime,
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
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("mize:open-main-view"));
    }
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
              onReschedule={(targetYmd) =>
                void updateTask(task.id, buildCalendarReschedulePatch(task, targetYmd))
              }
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
        ? "border-zinc-400 bg-zinc-200/70 text-zinc-900 dark:border-white/25 dark:bg-white/[0.12] dark:text-zinc-100"
        : "border-zinc-200/80 bg-white text-zinc-600 hover:bg-zinc-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
    }`;

  return (
    <div {...pullToRefresh.bind} className="flex min-h-full flex-col">
      <header
        {...dragAttr}
        className={`sticky top-0 z-10 ${windowControls ? "flex" : "hidden md:flex"} h-11 shrink-0 select-none items-center gap-2 border-b border-zinc-200/60 bg-white/95 ${windowControls ? "pl-4 pr-0" : "px-4"} text-xs text-zinc-500 backdrop-blur-md dark:border-white/[0.06] dark:bg-[#141416]/95 dark:text-zinc-400`}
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
          {...dragAttr}
          className="flex min-w-0 flex-1 items-center gap-1.5 self-stretch overflow-hidden"
        >
          <Sun className="pointer-events-none h-3.5 w-3.5 shrink-0 text-amber-500" strokeWidth={1.75} />
          <span className="pointer-events-none truncate font-medium text-zinc-800 dark:text-zinc-200">
            Lịch &amp; Việc › {formatVietnameseDateHeading(today)}
          </span>
        </div>
        {windowControls}
      </header>

      {(pullToRefresh.pullDistance > 8 || pullToRefresh.isRefreshing) && (
        <div className="flex items-center justify-center gap-1.5 py-1.5 text-[11px] text-zinc-500 dark:text-zinc-400">
          <RefreshCw
            className={`h-3 w-3 ${pullToRefresh.isRefreshing ? "animate-spin" : ""}`}
            strokeWidth={1.85}
          />
          <span>
            {pullToRefresh.isRefreshing
              ? "Đang đồng bộ…"
              : pullToRefresh.readyToRefresh
                ? "Thả để làm mới"
                : "Kéo xuống để làm mới"}
          </span>
        </div>
      )}

      <div className="mx-auto w-full max-w-3xl flex-1 px-4 py-6 sm:px-8">
        {error && (
          <div className="mb-4">
            <TaskErrorBanner error={error} />
          </div>
        )}
        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="rounded-xl border border-zinc-200/80 bg-zinc-50/60 p-3 dark:border-white/[0.08] dark:bg-white/[0.03]"
        >
          <div className="flex items-center gap-2">
            <input
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              placeholder="+ Thêm việc mới…"
              aria-label="Thêm việc mới"
              className="min-w-0 flex-1 rounded-lg border border-zinc-200/90 bg-white px-3 py-1.5 text-base text-zinc-900 outline-none transition placeholder:text-zinc-400 focus:border-zinc-400 focus:ring-2 focus:ring-zinc-900/10 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:border-white/30 sm:text-[13.5px]"
            />
            <button
              type="submit"
              disabled={submitting || !newTitle.trim()}
              className="inline-flex min-h-[40px] shrink-0 items-center gap-1 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-zinc-800 disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white sm:min-h-0"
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
              className="rounded-md border border-zinc-200/90 bg-white px-2 py-1 text-[11px] text-zinc-700 outline-none focus:border-zinc-400 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:focus:border-white/30"
            />

            <select
              aria-label="Gắn với trang"
              value={pageId}
              onChange={(e) => setPageId(e.target.value)}
              className="min-w-[140px] max-w-[200px] rounded-md border border-zinc-200/90 bg-white px-2 py-1 text-[11px] text-zinc-700 outline-none focus:border-zinc-400 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:focus:border-white/30"
            >
              <option value="">Không gắn trang</option>
              {pageOptions.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title}
                </option>
              ))}
            </select>

            <ReminderDateTimeFields
              enabled={quickReminder.enabled}
              reminderDate={quickReminder.reminderDate}
              reminderTime={quickReminder.reminderTime}
              dueDate={dueDate || undefined}
              today={today}
              compact
              toggleLabelOn="Nhắc hẹn"
              toggleLabelOff="Nhắc hẹn"
              onToggle={() =>
                setQuickReminder((cur) =>
                  toggleReminderFieldState(cur, dueDate, todayYmd())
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
