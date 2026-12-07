"use client";

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import {
  CalendarDays,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  PanelLeft,
} from "lucide-react";
import {
  addDaysYmd,
  addMonthsYmd,
  buildMonthGrid,
  buildWeekDates,
  defaultReminderTimeForDate,
  diffDaysYmd,
  formatMonthHeading,
  formatVietnameseDateHeading,
  localDateTimeToUtcIso,
  parseYmd,
  setYearMonthYmd,
  syncReminderOnDueDateChange,
  tasksForDate,
  todayYmd,
  toggleReminderFieldState,
  utcIsoToLocalDateAndTime,
  type QuickReminderState,
} from "@/lib/tasks/selectors";
import {
  BACK_PRIORITY,
  ESCAPE_PRIORITY,
  registerBackHandler,
  registerEscapeHandler,
} from "@/lib/mobile/backStack";
import { getPlatformCapabilities } from "@/src/client";
import type { TaskItem, UpdateTaskInput } from "@/src/client/MizeClient";
import { usePages } from "@/store/usePages";
import { useTasks } from "@/store/useTasks";
import { useWorkspaceView } from "@/store/useWorkspaceView";
import { CalendarDayAgenda } from "./CalendarDayAgenda";
import {
  CalendarPickerPopover,
  computeCalendarPickerPosition,
} from "./CalendarPickerPopover";
import { resolveReminderUtcIso } from "./TaskDetailStrip";
import { TaskErrorBanner } from "./TaskRow";

export { buildYearGrid, computeCalendarPickerPosition } from "./CalendarPickerPopover";

const WEEKDAY_HEADERS = ["T2", "T3", "T4", "T5", "T6", "T7", "CN"] as const;
const CALENDAR_TASK_DND_MIME = "text/x-mize-task-id";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

function formatWeekRangeHeading(anchorYmd: string): string {
  const week = buildWeekDates(anchorYmd);
  if (week.length < 7) return anchorYmd;
  const first = week[0].ymd;
  const last = week[6].ymd;
  const fmt = (ymd: string) => `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}`;
  return `${fmt(first)} – ${fmt(last)}/${last.slice(0, 4)}`;
}

export function buildCalendarReschedulePatch(
  task: TaskItem,
  targetYmd: string
): UpdateTaskInput {
  const patch: UpdateTaskInput = { dueDate: targetYmd };
  if (task.reminderAt) {
    const local = utcIsoToLocalDateAndTime(task.reminderAt);
    if (local) {
      const leadDays = task.dueDate
        ? diffDaysYmd(local.ymd, task.dueDate)
        : null;
      const nextReminderYmd =
        leadDays !== null
          ? addDaysYmd(targetYmd, -leadDays) || targetYmd
          : targetYmd;
      const nextIso = localDateTimeToUtcIso(nextReminderYmd, local.timeHm);
      if (nextIso) {
        patch.reminderAt = nextIso;
      }
    }
  }
  return patch;
}

export interface CalendarViewProps {
  leftCollapsed?: boolean;
  onOpenLeft?: () => void;
  initialMode?: "month" | "week";
  initialPickerOpen?: boolean;
  windowControls?: ReactNode;
}

export function CalendarView({
  leftCollapsed = false,
  onOpenLeft,
  initialMode = "month",
  initialPickerOpen = false,
  windowControls,
}: CalendarViewProps) {
  const tasks = useTasks((s) => s.tasks);
  const error = useTasks((s) => s.error);
  const createTask = useTasks((s) => s.createTask);
  const updateTask = useTasks((s) => s.updateTask);
  const toggleTask = useTasks((s) => s.toggleTask);
  const pages = usePages((s) => s.pages);
  const calendarDate = useWorkspaceView((s) => s.calendarDate);
  const setCalendarDate = useWorkspaceView((s) => s.setCalendarDate);

  const [mode, setMode] = useState<"month" | "week">(initialMode);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [newTitle, setNewTitle] = useState("");
  const [quickReminder, setQuickReminder] = useState<QuickReminderState>(() => ({
    enabled: false,
    reminderDate: calendarDate,
    reminderTime: defaultReminderTimeForDate(calendarDate),
    customized: false,
  }));
  const prevCalendarDateRef = useRef(calendarDate);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    const prev = prevCalendarDateRef.current;
    if (prev === calendarDate) return;
    prevCalendarDateRef.current = calendarDate;
    const currentToday = todayYmd();
    setQuickReminder((cur) => {
      const synced = syncReminderOnDueDateChange(
        {
          enabled: cur.enabled,
          reminderDate: cur.reminderDate,
          reminderTime: cur.reminderTime,
          dueDate: prev,
        },
        calendarDate,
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
  }, [calendarDate]);

  const today = todayYmd();
  const parsed = parseYmd(calendarDate) ?? parseYmd(today) ?? new Date();
  const year = parsed.getFullYear();
  const monthIndex0 = parsed.getMonth();
  const todayParsed = parseYmd(today);
  const todayYear = todayParsed?.getFullYear() ?? new Date().getFullYear();
  const todayMonth0 = todayParsed?.getMonth() ?? new Date().getMonth();

  const [pickerOpen, setPickerOpen] = useState(initialPickerOpen);
  const [pickerView, setPickerView] = useState<"months" | "years">("months");
  const [pickerYear, setPickerYear] = useState(year);
  const [mounted, setMounted] = useState(false);
  const [pickerPos, setPickerPos] = useState({ top: 44, left: 16 });
  const pickerAnchorRef = useRef<HTMLDivElement | null>(null);
  const pickerTriggerRef = useRef<HTMLButtonElement | null>(null);
  const pickerPopoverRef = useRef<HTMLDivElement | null>(null);

  const draggingTaskIdRef = useRef<string | null>(null);
  const [dragOverYmd, setDragOverYmd] = useState<string | null>(null);

  useEffect(() => {
    setMounted(true);
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (!pickerOpen || typeof window === "undefined") return;
    const updatePosition = () => {
      const triggerEl = pickerTriggerRef.current;
      if (!triggerEl) return;
      const rect = triggerEl.getBoundingClientRect();
      setPickerPos(
        computeCalendarPickerPosition(
          { bottom: rect.bottom, left: rect.left },
          { width: window.innerWidth, height: window.innerHeight }
        )
      );
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [pickerOpen]);

  useEffect(() => {
    if (!pickerOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        !pickerAnchorRef.current?.contains(target) &&
        !pickerPopoverRef.current?.contains(target)
      ) {
        setPickerOpen(false);
      }
    };
    const unregEsc = registerEscapeHandler(ESCAPE_PRIORITY.POPOVER, () => {
      setPickerOpen(false);
      return true;
    });
    const unregBack = registerBackHandler(BACK_PRIORITY.PALETTE, () => {
      setPickerOpen(false);
      return true;
    });
    document.addEventListener("mousedown", onMouseDown);
    return () => {
      unregEsc();
      unregBack();
      document.removeEventListener("mousedown", onMouseDown);
    };
  }, [pickerOpen]);

  const monthCells = useMemo(
    () => buildMonthGrid(year, monthIndex0),
    [year, monthIndex0]
  );
  const weekDates = useMemo(
    () => buildWeekDates(calendarDate),
    [calendarDate]
  );

  const tasksByDate = useMemo(() => {
    const map = new Map<string, TaskItem[]>();
    for (const task of tasks) {
      if (!task.dueDate) continue;
      const list = map.get(task.dueDate);
      if (list) list.push(task);
      else map.set(task.dueDate, [task]);
    }
    return map;
  }, [tasks]);

  const dayTasks = useMemo(
    () => tasksForDate(tasks, calendarDate),
    [tasks, calendarDate]
  );

  const selectedTask = selectedTaskId
    ? dayTasks.find((t) => t.id === selectedTaskId) ?? null
    : null;

  const selectDay = (ymd: string) => {
    setCalendarDate(ymd);
    setSelectedTaskId(null);
  };

  const togglePicker = () => {
    setPickerOpen((prev) => {
      const next = !prev;
      if (next) {
        setPickerYear(year);
        setPickerView("months");
      }
      return next;
    });
  };

  const jumpToMonth = (targetMonth0: number) => {
    const nextYmd = setYearMonthYmd(calendarDate, pickerYear, targetMonth0);
    if (nextYmd) selectDay(nextYmd);
    setPickerOpen(false);
  };

  const stepPeriod = (dir: -1 | 1) => {
    const next =
      mode === "month"
        ? addMonthsYmd(calendarDate, dir)
        : addDaysYmd(calendarDate, dir * 7);
    if (next) selectDay(next);
  };

  const handleQuickAdd = async (e: FormEvent) => {
    e.preventDefault();
    const title = newTitle.trim();
    if (!title || submitting) return;
    setSubmitting(true);
    try {
      const reminderAt = resolveReminderUtcIso(
        quickReminder.reminderDate || undefined,
        calendarDate,
        quickReminder.enabled,
        quickReminder.reminderTime,
        today
      );
      const created = await createTask({
        title,
        dueDate: calendarDate,
        reminderAt,
      });
      if (created) {
        setNewTitle("");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const openTaskOnCalendar = (ymd: string, taskId: string) => {
    setCalendarDate(ymd);
    setSelectedTaskId(taskId);
  };

  const handlePillDragStart = (e: DragEvent<HTMLButtonElement>, task: TaskItem) => {
    draggingTaskIdRef.current = task.id;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData(CALENDAR_TASK_DND_MIME, task.id);
    e.dataTransfer.setData("text/plain", task.title);
  };

  const handlePillDragEnd = () => {
    draggingTaskIdRef.current = null;
    setDragOverYmd(null);
  };

  const extractDraggedTaskId = (dt: DataTransfer | null): string | null => {
    const fromTransfer = dt?.getData(CALENDAR_TASK_DND_MIME).trim();
    return fromTransfer || draggingTaskIdRef.current;
  };

  const handleDayDragOver = (e: DragEvent<HTMLDivElement>, targetYmd: string) => {
    const taskId = extractDraggedTaskId(e.dataTransfer);
    if (!taskId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    setDragOverYmd((cur) => (cur === targetYmd ? cur : targetYmd));
  };

  const handleDayDragLeave = (e: DragEvent<HTMLDivElement>, targetYmd: string) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setDragOverYmd((cur) => (cur === targetYmd ? null : cur));
  };

  const handleDayDrop = (e: DragEvent<HTMLDivElement>, targetYmd: string) => {
    const taskId = extractDraggedTaskId(e.dataTransfer);
    draggingTaskIdRef.current = null;
    setDragOverYmd(null);
    if (!taskId) return;
    e.preventDefault();
    e.stopPropagation();

    const task = tasks.find((item) => item.id === taskId);
    if (!task || task.dueDate === targetYmd) return;

    void updateTask(task.id, buildCalendarReschedulePatch(task, targetYmd));
    openTaskOnCalendar(targetYmd, task.id);
  };

  const handleDayCellKeyDown = (
    e: ReactKeyboardEvent<HTMLDivElement>,
    ymd: string
  ) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      selectDay(ymd);
    }
  };

  const openPage = (pid: string) => {
    usePages.getState().select(pid);
    useWorkspaceView.getState().openPage();
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("mize:open-main-view"));
    }
  };

  const headingText =
    mode === "month"
      ? formatMonthHeading(calendarDate)
      : formatWeekRangeHeading(calendarDate);
  const isMobile = getPlatformCapabilities().isMobile;
  const dragAttr = !isMobile ? { "data-tauri-drag-region": true as const } : {};

  return (
    <div className="flex min-h-full flex-col lg:h-full">
      <header
        {...dragAttr}
        className={`sticky top-0 z-10 flex h-11 shrink-0 select-none items-center gap-1.5 border-b border-zinc-200/70 bg-white ${windowControls ? "pl-4 pr-0" : "px-2.5 sm:px-4"} text-xs text-zinc-500 dark:border-white/[0.07] dark:bg-[#141416] dark:text-zinc-400 sm:gap-2`}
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

        <div className="flex min-w-0 items-center gap-1">
          <button
            type="button"
            onClick={() => stepPeriod(-1)}
            aria-label={mode === "month" ? "Tháng trước" : "Tuần trước"}
            title={mode === "month" ? "Tháng trước" : "Tuần trước"}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-zinc-200/80 bg-white text-zinc-600 transition hover:bg-zinc-50 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.08] sm:h-7 sm:w-7"
          >
            <ChevronLeft className="h-3.5 w-3.5" strokeWidth={1.75} />
          </button>

          <div ref={pickerAnchorRef} className="relative flex min-w-0 items-center">
            <button
              ref={pickerTriggerRef}
              type="button"
              onClick={togglePicker}
              aria-haspopup="dialog"
              aria-expanded={pickerOpen}
              aria-label="Chọn tháng và năm"
              title="Bấm để đổi tháng, năm hoặc nhảy tới ngày"
              className={`inline-flex h-8 max-w-full items-center gap-1 rounded-md border px-1.5 text-xs font-semibold transition sm:h-7 sm:gap-1.5 sm:px-2 ${
                pickerOpen
                  ? "border-zinc-300 bg-zinc-100 text-zinc-900 dark:border-white/[0.18] dark:bg-white/[0.1] dark:text-zinc-100"
                  : "border-transparent text-zinc-800 hover:border-zinc-200/80 hover:bg-zinc-100/80 dark:text-zinc-100 dark:hover:border-white/[0.1] dark:hover:bg-white/[0.06]"
              }`}
            >
              <CalendarDays
                className="h-3.5 w-3.5 shrink-0 text-zinc-500 dark:text-zinc-400"
                strokeWidth={1.75}
              />
              <span className="truncate">{headingText}</span>
              <ChevronDown
                className={`h-3 w-3 shrink-0 text-zinc-400 transition-transform duration-150 ${
                  pickerOpen ? "rotate-180 text-zinc-700 dark:text-zinc-200" : ""
                }`}
                strokeWidth={2}
              />
            </button>
          </div>

          <button
            type="button"
            onClick={() => stepPeriod(1)}
            aria-label={mode === "month" ? "Tháng sau" : "Tuần sau"}
            title={mode === "month" ? "Tháng sau" : "Tuần sau"}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-zinc-200/80 bg-white text-zinc-600 transition hover:bg-zinc-50 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.08] sm:h-7 sm:w-7"
          >
            <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.75} />
          </button>

          <button
            type="button"
            onClick={() => selectDay(today)}
            className="ml-0.5 inline-flex h-8 shrink-0 items-center rounded-md border border-zinc-200/80 bg-white px-1.5 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08] sm:h-7 sm:px-2.5 sm:text-[11.5px]"
          >
            Hôm nay
          </button>
        </div>

        <div {...dragAttr} className="min-w-0 flex-1 self-stretch" />

        <div
          role="group"
          aria-label="Chế độ xem lịch"
          className="flex shrink-0 items-center rounded-lg border border-zinc-200/80 bg-zinc-100/70 p-0.5 dark:border-white/[0.08] dark:bg-white/[0.04]"
        >
          <button
            type="button"
            aria-pressed={mode === "month"}
            onClick={() => setMode("month")}
            className={`rounded-md border px-1.5 py-0.5 text-[11px] font-medium transition sm:px-2 ${
              mode === "month"
                ? "border-zinc-200/80 bg-white text-zinc-900 dark:border-white/[0.1] dark:bg-white/[0.12] dark:text-zinc-100"
                : "border-transparent text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
            }`}
          >
            Tháng
          </button>
          <button
            type="button"
            aria-pressed={mode === "week"}
            onClick={() => setMode("week")}
            className={`rounded-md border px-1.5 py-0.5 text-[11px] font-medium transition sm:px-2 ${
              mode === "week"
                ? "border-zinc-200/80 bg-white text-zinc-900 dark:border-white/[0.1] dark:bg-white/[0.12] dark:text-zinc-100"
                : "border-transparent text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
            }`}
          >
            Tuần
          </button>
        </div>
        {windowControls}
      </header>

      <CalendarPickerPopover
        open={pickerOpen}
        mounted={mounted}
        popoverRef={pickerPopoverRef}
        pickerPos={pickerPos}
        pickerView={pickerView}
        pickerYear={pickerYear}
        year={year}
        monthIndex0={monthIndex0}
        today={today}
        todayYear={todayYear}
        todayMonth0={todayMonth0}
        calendarDate={calendarDate}
        onClose={() => setPickerOpen(false)}
        onStepYear={(delta) =>
          setPickerYear((y) => Math.max(1900, Math.min(2100, y + delta)))
        }
        onToggleView={() => setPickerView((v) => (v === "months" ? "years" : "months"))}
        onSelectMonth={jumpToMonth}
        onSelectYear={(targetYear) => {
          setPickerYear(targetYear);
          setPickerView("months");
        }}
        onSelectDate={selectDay}
      />

      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(0,1fr)_280px] lg:grid-rows-[minmax(0,1fr)]">
        <div className="flex min-h-0 flex-col p-3 sm:p-6 lg:overflow-y-auto">
          {error && (
            <div className="mb-4">
              <TaskErrorBanner error={error} />
            </div>
          )}
          {mode === "month" ? (
            <>
              <div className="grid shrink-0 grid-cols-7 gap-1 pb-2 text-center text-[11px] font-semibold uppercase tracking-wider text-zinc-400 dark:text-zinc-500">
                {WEEKDAY_HEADERS.map((label) => (
                  <div key={label} className="py-1">
                    {label}
                  </div>
                ))}
              </div>
              <div className="grid flex-1 auto-rows-[minmax(48px,auto)] grid-cols-7 gap-1 sm:auto-rows-[minmax(76px,1fr)]">
                {monthCells.map((cell) => {
                  const cellTasks = tasksByDate.get(cell.ymd) ?? [];
                  const openTasks = cellTasks.filter((t) => t.status === "todo");
                  const hasOverdue = openTasks.some(
                    (t) => Boolean(t.dueDate && t.dueDate < today)
                  );
                  const hasScheduled = openTasks.some(
                    (t) => Boolean(t.dueDate && t.dueDate >= today)
                  );
                  const isToday = cell.ymd === today;
                  const isSelected = cell.ymd === calendarDate;
                  const isDragOver = dragOverYmd === cell.ymd;

                  return (
                    <div
                      key={cell.ymd}
                      role="button"
                      tabIndex={0}
                      onClick={() => selectDay(cell.ymd)}
                      onKeyDown={(e) => handleDayCellKeyDown(e, cell.ymd)}
                      onDragOver={(e) => handleDayDragOver(e, cell.ymd)}
                      onDragLeave={(e) => handleDayDragLeave(e, cell.ymd)}
                      onDrop={(e) => handleDayDrop(e, cell.ymd)}
                      aria-label={formatVietnameseDateHeading(cell.ymd)}
                      aria-pressed={isSelected}
                      className={`flex min-h-[48px] cursor-pointer flex-col items-stretch rounded-lg border p-1.5 text-left transition outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/20 dark:focus-visible:ring-white/25 sm:min-h-[76px] ${
                        isDragOver
                          ? "border-dashed border-zinc-800 bg-zinc-100/90 dark:border-zinc-300 dark:bg-white/[0.1]"
                          : isSelected
                            ? "border-zinc-400 bg-zinc-50 ring-1 ring-zinc-900/10 dark:border-white/30 dark:bg-white/[0.06] dark:ring-white/15"
                            : "border-zinc-200/70 bg-white hover:border-zinc-300 hover:bg-zinc-50/70 dark:border-white/[0.06] dark:bg-white/[0.02] dark:hover:border-white/[0.14] dark:hover:bg-white/[0.04]"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span
                          className={`inline-flex h-5 min-w-[20px] items-center justify-center rounded-full px-1 text-[11.5px] font-medium ${
                            isToday
                              ? "bg-zinc-900 font-semibold text-white dark:bg-zinc-100 dark:text-zinc-900"
                              : cell.inMonth
                                ? "text-zinc-700 dark:text-zinc-200"
                                : "text-zinc-400 dark:text-zinc-600"
                          }`}
                        >
                          {cell.day}
                        </span>

                        {(hasOverdue || hasScheduled) && (
                          <span className="flex items-center gap-1">
                            {hasOverdue && (
                              <span
                                aria-label="Có việc quá hạn"
                                className="h-1.5 w-1.5 rounded-full bg-amber-500"
                              />
                            )}
                            {hasScheduled && (
                              <span
                                aria-label="Có việc đã lên lịch"
                                className="h-1.5 w-1.5 rounded-full bg-zinc-700 dark:bg-zinc-300"
                              />
                            )}
                          </span>
                        )}
                      </div>

                      {openTasks.length > 0 && (
                        <div className="mt-1 hidden space-y-0.5 sm:block">
                          {openTasks.slice(0, 2).map((t) => (
                            <button
                              key={t.id}
                              type="button"
                              draggable={!isMobile}
                              onDragStart={(e) => handlePillDragStart(e, t)}
                              onDragEnd={handlePillDragEnd}
                              onClick={(e) => {
                                e.stopPropagation();
                                openTaskOnCalendar(cell.ymd, t.id);
                              }}
                              title="Bấm để sửa hoặc kéo sang ngày khác"
                              className={`block w-full truncate rounded px-1 py-0.5 text-left text-[10px] font-medium transition hover:brightness-95 ${
                                selectedTaskId === t.id
                                  ? "ring-1 ring-zinc-900/40 dark:ring-white/40"
                                  : ""
                              } ${
                                t.dueDate && t.dueDate < today
                                  ? "bg-amber-500/15 text-amber-800 dark:text-amber-300"
                                  : "bg-zinc-100 text-zinc-800 dark:bg-white/[0.08] dark:text-zinc-200"
                              }`}
                            >
                              {t.title}
                            </button>
                          ))}
                          {openTasks.length > 2 && (
                            <div className="px-1 text-[10px] text-zinc-400">
                              +{openTasks.length - 2}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          ) : (
            <div className="flex flex-1 flex-col gap-2">
              {weekDates.map((d) => {
                const items = tasksForDate(tasks, d.ymd);
                const isToday = d.ymd === today;
                const isSelected = d.ymd === calendarDate;
                const isDragOver = dragOverYmd === d.ymd;

                return (
                  <div
                    key={d.ymd}
                    role="button"
                    tabIndex={0}
                    onClick={() => selectDay(d.ymd)}
                    onKeyDown={(e) => handleDayCellKeyDown(e, d.ymd)}
                    onDragOver={(e) => handleDayDragOver(e, d.ymd)}
                    onDragLeave={(e) => handleDayDragLeave(e, d.ymd)}
                    onDrop={(e) => handleDayDrop(e, d.ymd)}
                    aria-label={formatVietnameseDateHeading(d.ymd)}
                    aria-pressed={isSelected}
                    className={`flex min-h-[68px] w-full flex-1 cursor-pointer items-start gap-3 rounded-xl border p-3 text-left transition outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/20 dark:focus-visible:ring-white/25 ${
                      isDragOver
                        ? "border-dashed border-zinc-800 bg-zinc-100/90 dark:border-zinc-300 dark:bg-white/[0.1]"
                        : isSelected
                          ? "border-zinc-400 bg-zinc-50 ring-1 ring-zinc-900/10 dark:border-white/30 dark:bg-white/[0.06] dark:ring-white/15"
                          : "border-zinc-200/70 bg-white hover:border-zinc-300 hover:bg-zinc-50/70 dark:border-white/[0.06] dark:bg-white/[0.02] dark:hover:border-white/[0.14] dark:hover:bg-white/[0.04]"
                    }`}
                  >
                    <div className="flex w-14 shrink-0 flex-col items-center rounded-lg bg-zinc-100/80 py-1.5 dark:bg-white/[0.05]">
                      <span className="text-[10px] font-semibold uppercase text-zinc-400">
                        {d.weekdayLabel}
                      </span>
                      <span
                        className={`mt-0.5 inline-flex h-6 w-6 items-center justify-center rounded-full text-xs font-semibold ${
                          isToday
                            ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                            : "text-zinc-800 dark:text-zinc-100"
                        }`}
                      >
                        {d.day}
                      </span>
                    </div>

                    <div className="min-w-0 flex-1">
                      {items.length === 0 ? (
                        <span className="text-xs text-zinc-400 dark:text-zinc-500">
                          Không có việc
                        </span>
                      ) : (
                        <div className="flex flex-wrap gap-1.5">
                          {items.map((t) => (
                            <button
                              key={t.id}
                              type="button"
                              draggable={!isMobile && t.status === "todo"}
                              onDragStart={(e) => handlePillDragStart(e, t)}
                              onDragEnd={handlePillDragEnd}
                              onClick={(e) => {
                                e.stopPropagation();
                                openTaskOnCalendar(d.ymd, t.id);
                              }}
                              title="Bấm để mở chi tiết"
                              className={`inline-flex max-w-full items-center gap-1 rounded-md px-2 py-0.5 text-xs transition hover:brightness-95 ${
                                selectedTaskId === t.id
                                  ? "ring-1 ring-zinc-900/40 dark:ring-white/40"
                                  : ""
                              } ${
                                t.status === "done"
                                  ? "bg-zinc-100 text-zinc-400 line-through dark:bg-white/[0.05] dark:text-zinc-500"
                                  : t.dueDate && t.dueDate < today
                                    ? "bg-amber-500/15 text-amber-800 dark:text-amber-300"
                                    : "bg-zinc-100 text-zinc-800 dark:bg-white/[0.08] dark:text-zinc-200"
                              }`}
                            >
                              <span className="truncate">{t.title}</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <CalendarDayAgenda
          calendarDate={calendarDate}
          newTitle={newTitle}
          reminderEnabled={quickReminder.enabled}
          reminderDate={quickReminder.reminderDate}
          reminderTime={quickReminder.reminderTime}
          submitting={submitting}
          dayTasks={dayTasks}
          selectedTaskId={selectedTask?.id ?? null}
          pages={pages}
          onChangeTitle={setNewTitle}
          onToggleReminder={() =>
            setQuickReminder((cur) =>
              toggleReminderFieldState(cur, calendarDate, todayYmd())
            )
          }
          onChangeReminderDate={(value) =>
            setQuickReminder((cur) => ({
              ...cur,
              reminderDate: value,
              customized: true,
            }))
          }
          onSelectReminderPreset={(value) =>
            setQuickReminder((cur) => ({
              ...cur,
              reminderDate: value,
              customized: false,
            }))
          }
          onChangeReminderTime={(value) =>
            setQuickReminder((cur) => ({ ...cur, reminderTime: value }))
          }
          onQuickAdd={(e) => void handleQuickAdd(e)}
          onToggleTask={(taskId, nextDone) => void toggleTask(taskId, nextDone)}
          onSelectTask={setSelectedTaskId}
          onOpenPage={openPage}
          onRescheduleTask={(task, targetYmd) => {
            if (task.dueDate === targetYmd) return;
            void updateTask(task.id, buildCalendarReschedulePatch(task, targetYmd));
            openTaskOnCalendar(targetYmd, task.id);
          }}
        />
      </div>
    </div>
  );
}
