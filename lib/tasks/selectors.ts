import type { ClientTimeContext, TaskItem, TaskRepeat } from "@/src/client/MizeClient";

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_HM_RE = /^(\d{2}):(\d{2})$/;
const WEEKDAY_BY_GET_DAY = ["CN", "T2", "T3", "T4", "T5", "T6", "T7"] as const;
const MONDAY_FIRST_LABELS = ["T2", "T3", "T4", "T5", "T6", "T7", "CN"] as const;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function compareTimestampDesc(aIso: string, bIso: string): number {
  const aMs = Date.parse(aIso);
  const bMs = Date.parse(bIso);
  if (!Number.isNaN(aMs) && !Number.isNaN(bMs) && aMs !== bMs) {
    return bMs - aMs;
  }
  return bIso.localeCompare(aIso);
}

function compareTodoTasks(a: TaskItem, b: TaskItem): number {
  const aHasDate = Boolean(a.dueDate);
  const bHasDate = Boolean(b.dueDate);
  if (aHasDate !== bHasDate) return aHasDate ? -1 : 1;

  if (a.dueDate && b.dueDate && a.dueDate !== b.dueDate) {
    return a.dueDate.localeCompare(b.dueDate);
  }

  const aHasTime = Boolean(a.dueTime);
  const bHasTime = Boolean(b.dueTime);
  if (aHasTime !== bHasTime) return aHasTime ? -1 : 1;

  if (a.dueTime && b.dueTime && a.dueTime !== b.dueTime) {
    return a.dueTime.localeCompare(b.dueTime);
  }

  return a.created.localeCompare(b.created) || a.id.localeCompare(b.id);
}

function compareDoneTasks(a: TaskItem, b: TaskItem): number {
  const aKey = a.completedAt ?? a.updated;
  const bKey = b.completedAt ?? b.updated;
  const primary = compareTimestampDesc(aKey, bKey);
  if (primary !== 0) return primary;
  return compareTimestampDesc(a.updated, b.updated) || a.id.localeCompare(b.id);
}

/** Formats a local `Date` as `YYYY-MM-DD` using local calendar getters only. */
export function formatYmd(d: Date): string {
  if (Number.isNaN(d.getTime())) return "";
  const year = String(d.getFullYear()).padStart(4, "0");
  return `${year}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** Parses exact `YYYY-MM-DD` into local noon (`12:00:00`), rejecting rollover dates. */
export function parseYmd(ymd: string): Date | null {
  const match = YMD_RE.exec(ymd);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const d = new Date(year, month - 1, day, 12, 0, 0, 0);
  if (
    d.getFullYear() !== year ||
    d.getMonth() !== month - 1 ||
    d.getDate() !== day
  ) {
    return null;
  }
  return d;
}

/** Returns today's local `YYYY-MM-DD` string. */
export function todayYmd(now: Date = new Date()): string {
  return formatYmd(now);
}

/** Adds `deltaDays` to a `YYYY-MM-DD` date in local calendar arithmetic. */
export function addDaysYmd(ymd: string, deltaDays: number): string {
  const d = parseYmd(ymd);
  if (!d || !Number.isFinite(deltaDays)) return "";
  return formatYmd(
    new Date(d.getFullYear(), d.getMonth(), d.getDate() + Math.trunc(deltaDays), 12, 0, 0, 0)
  );
}

/**
 * Computes signed calendar day difference (`toYmd - fromYmd`) via UTC midnight arithmetic
 * so DST transitions never skew the result. Returns `null` if either date is invalid.
 */
export function diffDaysYmd(fromYmd: string, toYmd: string): number | null {
  const from = parseYmd(fromYmd);
  const to = parseYmd(toYmd);
  if (!from || !to) return null;
  const fromUtc = Date.UTC(from.getFullYear(), from.getMonth(), from.getDate());
  const toUtc = Date.UTC(to.getFullYear(), to.getMonth(), to.getDate());
  const diff = Math.round((toUtc - fromUtc) / 86_400_000);
  return diff === 0 ? 0 : diff;
}

function formatClampedYmd(
  targetYear: number,
  targetMonthIndex0: number,
  preferredDay: number
): string {
  const daysInTarget = new Date(
    targetYear,
    targetMonthIndex0 + 1,
    0,
    12,
    0,
    0,
    0
  ).getDate();
  const clampedDay = Math.min(Math.max(1, preferredDay), daysInTarget);
  return formatYmd(new Date(targetYear, targetMonthIndex0, clampedDay, 12, 0, 0, 0));
}

/** Jumps to `targetYear` + `targetMonthIndex0` (`0..11`), keeping `baseYmd` day clamped safely. */
export function setYearMonthYmd(
  baseYmd: string,
  targetYear: number,
  targetMonthIndex0: number
): string {
  if (
    !Number.isInteger(targetYear) ||
    !Number.isInteger(targetMonthIndex0) ||
    targetYear < 1 ||
    targetYear > 9999 ||
    targetMonthIndex0 < 0 ||
    targetMonthIndex0 > 11
  ) {
    return "";
  }
  const preferredDay = parseYmd(baseYmd)?.getDate() ?? 1;
  return formatClampedYmd(targetYear, targetMonthIndex0, preferredDay);
}

/** Adds `deltaMonths` to a `YYYY-MM-DD` date, clamping day to shorter target months. */
export function addMonthsYmd(ymd: string, deltaMonths: number): string {
  const d = parseYmd(ymd);
  if (!d || !Number.isFinite(deltaMonths)) return "";

  const firstOfTarget = new Date(
    d.getFullYear(),
    d.getMonth() + Math.trunc(deltaMonths),
    1,
    12,
    0,
    0,
    0
  );
  return formatClampedYmd(
    firstOfTarget.getFullYear(),
    firstOfTarget.getMonth(),
    d.getDate()
  );
}

/** Converts valid local `YYYY-MM-DD` + `HH:MM` into a UTC ISO-8601 string. */
export function localDateTimeToUtcIso(ymd: string, timeHm: string): string | null {
  const d = parseYmd(ymd);
  if (!d) return null;

  const match = TIME_HM_RE.exec(timeHm);
  if (!match) return null;

  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;

  const local = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hours, minutes, 0, 0);
  if (Number.isNaN(local.getTime())) return null;
  return local.toISOString();
}

/** Converts an ISO timestamp into local `{ ymd, timeHm }`. */
export function utcIsoToLocalDateAndTime(
  iso: string
): { ymd: string; timeHm: string } | null {
  if (!iso || !iso.trim()) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return {
    ymd: formatYmd(d),
    timeHm: `${pad2(d.getHours())}:${pad2(d.getMinutes())}`,
  };
}

/** Computes default reminder `HH:MM`: `"09:00"` for future dates, or >= `now + 15m` capped at `"23:55"` today. */
export function defaultReminderTimeForDate(
  ymd: string,
  now: Date = new Date()
): string {
  if (ymd !== todayYmd(now)) return "09:00";

  const minTotal = now.getHours() * 60 + now.getMinutes() + 15;
  const rounded = Math.ceil(minTotal / 30) * 30;
  const capped = Math.min(rounded, 23 * 60 + 55);
  return `${pad2(Math.floor(capped / 60))}:${pad2(capped % 60)}`;
}

/** Formats a `YYYY-MM-DD` heading in natural Vietnamese (`Hôm nay · T2, 30/11`, `Ngày mai · T3, 01/12`, `T4, 02/12/2026`). */
export function formatVietnameseDateHeading(
  ymd: string,
  now: Date = new Date()
): string {
  const d = parseYmd(ymd);
  if (!d) return ymd;

  const today = todayYmd(now);
  const tomorrow = addDaysYmd(today, 1);
  const weekday = WEEKDAY_BY_GET_DAY[d.getDay()];
  const ddMm = `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}`;

  if (ymd === today) return `Hôm nay · ${weekday}, ${ddMm}`;
  if (ymd === tomorrow) return `Ngày mai · ${weekday}, ${ddMm}`;
  return `${weekday}, ${ddMm}/${String(d.getFullYear()).padStart(4, "0")}`;
}

/** Formats concise relative date labels (`Hôm nay`, `Hôm qua`, `Ngày mai`, or `DD/MM`). */
export function formatShortDateLabel(ymd: string, today: string): string {
  if (ymd === today) return "Hôm nay";
  if (ymd === addDaysYmd(today, -1)) return "Hôm qua";
  if (ymd === addDaysYmd(today, 1)) return "Ngày mai";
  const d = parseYmd(ymd);
  if (!d) return ymd;
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}`;
}

/** Formats a month heading such as `"Tháng 11 / 2026"`. */
export function formatMonthHeading(ymd: string): string {
  const d = parseYmd(ymd);
  if (!d) return ymd;
  return `Tháng ${d.getMonth() + 1} / ${d.getFullYear()}`;
}

/** Partitions tasks into `overdue`, `today`, `upcoming`, and newest-first `done`. */
export function partitionTodayTasks(
  tasks: TaskItem[],
  today: string
): {
  overdue: TaskItem[];
  today: TaskItem[];
  upcoming: TaskItem[];
  done: TaskItem[];
} {
  const overdue: TaskItem[] = [];
  const todayList: TaskItem[] = [];
  const upcoming: TaskItem[] = [];
  const done: TaskItem[] = [];

  for (const task of tasks) {
    if (task.status === "done") {
      done.push(task);
      continue;
    }
    if (!task.dueDate || task.dueDate > today) {
      upcoming.push(task);
    } else if (task.dueDate < today) {
      overdue.push(task);
    } else {
      todayList.push(task);
    }
  }

  overdue.sort(compareTodoTasks);
  todayList.sort(compareTodoTasks);
  upcoming.sort(compareTodoTasks);
  done.sort(compareDoneTasks);

  return { overdue, today: todayList, upcoming, done };
}

/** Counts open (`todo`) tasks that are overdue or due today. */
export function countTodayBadge(tasks: TaskItem[], today: string): number {
  let count = 0;
  for (const task of tasks) {
    if (task.status === "todo" && task.dueDate && task.dueDate <= today) {
      count += 1;
    }
  }
  return count;
}

/** Returns tasks due on `ymd`, ordered with open tasks before done tasks. */
export function tasksForDate(tasks: TaskItem[], ymd: string): TaskItem[] {
  const open: TaskItem[] = [];
  const done: TaskItem[] = [];
  for (const task of tasks) {
    if (task.dueDate !== ymd) continue;
    if (task.status === "done") done.push(task);
    else open.push(task);
  }
  open.sort(compareTodoTasks);
  done.sort(compareDoneTasks);
  return [...open, ...done];
}

/** Returns `{ open, done }` tasks linked to `pageId`. */
export function tasksForPage(
  tasks: TaskItem[],
  pageId: string
): { open: TaskItem[]; done: TaskItem[] } {
  if (!pageId) return { open: [], done: [] };
  const open: TaskItem[] = [];
  const done: TaskItem[] = [];
  for (const task of tasks) {
    if (task.pageId !== pageId) continue;
    if (task.status === "done") done.push(task);
    else open.push(task);
  }
  open.sort(compareTodoTasks);
  done.sort(compareDoneTasks);
  return { open, done };
}

/** Builds a Monday-first 35- or 42-cell calendar grid for `(year, monthIndex0)`. */
export function buildMonthGrid(
  year: number,
  monthIndex0: number
): Array<{ ymd: string; day: number; inMonth: boolean }> {
  if (!Number.isFinite(year) || !Number.isFinite(monthIndex0)) return [];

  const first = new Date(year, monthIndex0, 1, 12, 0, 0, 0);
  const targetYear = first.getFullYear();
  const targetMonth = first.getMonth();
  const leadingDays = (first.getDay() + 6) % 7;
  const daysInMonth = new Date(targetYear, targetMonth + 1, 0, 12, 0, 0, 0).getDate();
  const cellCount = Math.max(35, Math.ceil((leadingDays + daysInMonth) / 7) * 7);

  const cells: Array<{ ymd: string; day: number; inMonth: boolean }> = [];
  for (let i = 0; i < cellCount; i += 1) {
    const d = new Date(targetYear, targetMonth, 1 - leadingDays + i, 12, 0, 0, 0);
    cells.push({
      ymd: formatYmd(d),
      day: d.getDate(),
      inMonth: d.getFullYear() === targetYear && d.getMonth() === targetMonth,
    });
  }
  return cells;
}

/** Builds the Monday (`T2`) .. Sunday (`CN`) week containing `anchorYmd`. */
export function buildWeekDates(
  anchorYmd: string
): Array<{ ymd: string; day: number; weekdayLabel: string }> {
  const anchor = parseYmd(anchorYmd);
  if (!anchor) return [];

  const offsetFromMonday = (anchor.getDay() + 6) % 7;
  const mondayDay = anchor.getDate() - offsetFromMonday;
  return MONDAY_FIRST_LABELS.map((weekdayLabel, i) => {
    const d = new Date(anchor.getFullYear(), anchor.getMonth(), mondayDay + i, 12, 0, 0, 0);
    return {
      ymd: formatYmd(d),
      day: d.getDate(),
      weekdayLabel,
    };
  });
}

/** Builds local time context for AI chat with east-positive `utcOffsetMinutes` (never `-0`). */
export function buildClientTimeContext(now: Date = new Date()): ClientTimeContext {
  const rawOffset = -now.getTimezoneOffset();
  const utcOffsetMinutes = rawOffset === 0 ? 0 : rawOffset;
  let timeZone: string | undefined;
  try {
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    timeZone = undefined;
  }
  return {
    localDate: formatYmd(now),
    localTime: `${pad2(now.getHours())}:${pad2(now.getMinutes())}`,
    utcOffsetMinutes,
    ...(timeZone ? { timeZone } : {}),
  };
}

/** Formats concise Vietnamese label for recurring task schedules. */
export function formatTaskRepeatLabel(repeat?: string | null): string | null {
  switch (repeat) {
    case "daily":
      return "Hằng ngày";
    case "weekdays":
      return "T2–T6";
    case "weekly":
      return "Hằng tuần";
    default:
      return null;
  }
}

export interface FormatReminderDateTimeOptions {
  todayYmd?: string;
  alwaysShowDate?: boolean;
}

/**
 * Formats a UTC ISO reminder timestamp into a concise Vietnamese local date + time label,
 * e.g. `"16/12 · 09:00"`, `"Hôm nay · 09:00"`, `"Ngày mai · 09:00"`, or `"16/12/2027 · 09:00"`.
 * When `alwaysShowDate` is `false` and the reminder falls on `todayYmd`, returns `"HH:MM"` only.
 */
export function formatReminderDateTimeLabel(
  iso: string,
  opts?: FormatReminderDateTimeOptions
): string {
  const local = utcIsoToLocalDateAndTime(iso);
  if (!local) return "";
  const localDate = parseYmd(local.ymd);
  if (!localDate) return "";

  const resolvedToday =
    opts?.todayYmd && parseYmd(opts.todayYmd) ? opts.todayYmd : todayYmd();
  const alwaysShowDate = opts?.alwaysShowDate ?? true;

  if (!alwaysShowDate && local.ymd === resolvedToday) {
    return local.timeHm;
  }

  let dateLabel: string;
  if (local.ymd === resolvedToday) {
    dateLabel = "Hôm nay";
  } else if (local.ymd === addDaysYmd(resolvedToday, -1)) {
    dateLabel = "Hôm qua";
  } else if (local.ymd === addDaysYmd(resolvedToday, 1)) {
    dateLabel = "Ngày mai";
  } else {
    const todayDate = parseYmd(resolvedToday);
    const ddMm = `${pad2(localDate.getDate())}/${pad2(localDate.getMonth() + 1)}`;
    dateLabel =
      todayDate && localDate.getFullYear() !== todayDate.getFullYear()
        ? `${ddMm}/${String(localDate.getFullYear()).padStart(4, "0")}`
        : ddMm;
  }

  return `${dateLabel} · ${local.timeHm}`;
}

/** Formats a full local reminder timestamp for tooltips, e.g. `"T4, 16/12/2026 · 09:00"`. */
export function formatReminderTooltipLabel(iso: string): string {
  const local = utcIsoToLocalDateAndTime(iso);
  if (!local) return "";
  const d = parseYmd(local.ymd);
  if (!d) return "";
  const weekday = WEEKDAY_BY_GET_DAY[d.getDay()];
  const ddMmYyyy = `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${String(
    d.getFullYear()
  ).padStart(4, "0")}`;
  return `${weekday}, ${ddMmYyyy} · ${local.timeHm}`;
}

/** Formats concise Vietnamese day-offset between `reminderYmd` and `dueYmd`, or `null` when same day / invalid. */
export function formatReminderLeadOffsetLabel(
  reminderYmd: string,
  dueYmd?: string | null
): string | null {
  if (!dueYmd) return null;
  const lead = diffDaysYmd(reminderYmd, dueYmd);
  if (lead === null || lead === 0) return null;
  return lead > 0 ? `Trước ${lead} ngày` : `Sau ${Math.abs(lead)} ngày`;
}

/** Returns true if local `ymd` + `timeHm` is strictly in the past relative to `now`. */
export function isLocalDateTimeInPast(
  ymd: string,
  timeHm: string,
  now: Date = new Date()
): boolean {
  const iso = localDateTimeToUtcIso(ymd.trim(), timeHm.trim());
  if (!iso) return false;
  const ms = Date.parse(iso);
  return !Number.isNaN(ms) && ms < now.getTime();
}

export interface ReminderFieldSnapshot {
  enabled: boolean;
  reminderDate: string;
  reminderTime: string;
  dueDate: string;
}

export interface SyncReminderDueDateOptions {
  today: string;
  reminderDateManuallyEdited: boolean;
  preserveWhenUndated?: boolean;
  now?: Date;
}

/** Computes updated `{ reminderDate, reminderTime }` when a task's `dueDate` changes. */
export function syncReminderOnDueDateChange(
  current: ReminderFieldSnapshot,
  nextDueDate: string,
  opts: SyncReminderDueDateOptions
): { reminderDate: string; reminderTime: string } {
  const cleanNextDue = nextDueDate.trim();
  const cleanOldDue = current.dueDate.trim();
  const cleanRemDate = current.reminderDate.trim();

  if (!current.enabled) {
    const fallbackDate = cleanNextDue || opts.today;
    return {
      reminderDate: fallbackDate,
      reminderTime: defaultReminderTimeForDate(fallbackDate, opts.now),
    };
  }

  if (opts.reminderDateManuallyEdited) {
    return {
      reminderDate: current.reminderDate,
      reminderTime: current.reminderTime,
    };
  }

  if (cleanOldDue && cleanNextDue && cleanRemDate) {
    const leadDays = diffDaysYmd(cleanRemDate, cleanOldDue);
    if (leadDays !== null) {
      const shifted = addDaysYmd(cleanNextDue, -leadDays);
      return {
        reminderDate: shifted || cleanNextDue,
        reminderTime: current.reminderTime,
      };
    }
  }

  if (!cleanOldDue && cleanNextDue) {
    if (opts.preserveWhenUndated && cleanRemDate) {
      return {
        reminderDate: current.reminderDate,
        reminderTime: current.reminderTime,
      };
    }
    return {
      reminderDate: cleanNextDue,
      reminderTime: current.reminderTime,
    };
  }

  return {
    reminderDate: cleanRemDate || cleanNextDue || opts.today,
    reminderTime: current.reminderTime,
  };
}

export interface QuickReminderState {
  enabled: boolean;
  reminderDate: string;
  reminderTime: string;
  customized: boolean;
}

/** Safely toggles reminder enabled state, filling empty date/time on enable and resetting manual lock on disable. */
export function toggleReminderFieldState(
  current: QuickReminderState,
  dueDate: string,
  today: string,
  now?: Date
): QuickReminderState {
  if (current.enabled) {
    return {
      ...current,
      enabled: false,
      customized: false,
    };
  }
  const targetDate = current.reminderDate.trim() || dueDate.trim() || today;
  return {
    enabled: true,
    reminderDate: targetDate,
    reminderTime:
      current.reminderTime.trim() || defaultReminderTimeForDate(targetDate, now),
    customized: current.customized,
  };
}

export interface CalendarTaskOccurrence {
  /** Stable render key: `${sourceTask.id}::${occurrenceDate}`. */
  key: string;
  sourceTask: TaskItem;
  occurrenceDate: string;
  isVirtual: boolean;
}

/** Formats concise `DD/MM` label for source/current period chips. */
export function formatShortDayMonth(ymd: string): string {
  const d = parseYmd(ymd);
  if (!d) return ymd;
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}`;
}

/** Computes the next recurring `YYYY-MM-DD` matching Rust `TaskRepeat::next_due_date` 1:1. */
export function nextRepeatDueDateYmd(ymd: string, repeat: TaskRepeat): string {
  const d = parseYmd(ymd);
  if (!d) return "";
  if (repeat === "daily") return addDaysYmd(ymd, 1);
  if (repeat === "weekly") return addDaysYmd(ymd, 7);
  const day = d.getDay();
  const step = day === 5 ? 3 : day === 6 ? 2 : 1;
  return addDaysYmd(ymd, step);
}

function compareSameDayTodo(a: TaskItem, b: TaskItem): number {
  const aHasTime = Boolean(a.dueTime);
  const bHasTime = Boolean(b.dueTime);
  if (aHasTime !== bHasTime) return aHasTime ? -1 : 1;

  if (a.dueTime && b.dueTime && a.dueTime !== b.dueTime) {
    return a.dueTime.localeCompare(b.dueTime);
  }

  return a.created.localeCompare(b.created) || a.id.localeCompare(b.id);
}

function isSupportedRepeat(repeat?: string | null): repeat is TaskRepeat {
  return repeat === "daily" || repeat === "weekdays" || repeat === "weekly";
}

function recurringSeriesKey(
  task: Pick<TaskItem, "title" | "repeat" | "dueTime">
): string | null {
  if (!isSupportedRepeat(task.repeat)) return null;
  return `${task.title.trim().toLocaleLowerCase()}::${task.repeat}::${(task.dueTime ?? "").trim()}`;
}

/**
 * Expands real tasks and virtual future recurring occurrences within `[fromYmd, toYmd]`.
 *
 * - Real tasks (`todo` & `done`) appear on their exact `dueDate`.
 * - Only open (`todo`) tasks with valid `dueDate` and `repeat` project virtual occurrences.
 * - Overdue recurring tasks (`dueDate < today`) start projecting from the first schedule hit
 *   `>= today` (never emitting past virtual occurrences).
 * - Deduplicates against real tasks (`todo` or `done`) and already-emitted virtuals on each date
 *   sharing `(normalizedTitle, repeat, dueTime)`, anchoring duplicates to the newest source task.
 */
export function expandRecurringTasksInRange(
  tasks: TaskItem[],
  fromYmd: string,
  toYmd: string,
  todayYmdVal?: string
): Map<string, CalendarTaskOccurrence[]> {
  const result = new Map<string, CalendarTaskOccurrence[]>();
  if (!parseYmd(fromYmd) || !parseYmd(toYmd) || fromYmd > toYmd) {
    return result;
  }

  const today =
    todayYmdVal && parseYmd(todayYmdVal) ? todayYmdVal : todayYmd();
  const occupiedSeriesByDate = new Map<string, Set<string>>();

  const addOccurrence = (ymd: string, occ: CalendarTaskOccurrence) => {
    const list = result.get(ymd);
    if (list) list.push(occ);
    else result.set(ymd, [occ]);
  };

  const markOccupied = (ymd: string, key: string | null) => {
    if (!key) return;
    const set = occupiedSeriesByDate.get(ymd);
    if (set) set.add(key);
    else occupiedSeriesByDate.set(ymd, new Set([key]));
  };

  // Pass 1: Real persisted occurrences within [fromYmd, toYmd]
  for (const task of tasks) {
    if (!task.dueDate || !parseYmd(task.dueDate)) continue;
    if (task.dueDate < fromYmd || task.dueDate > toYmd) continue;
    addOccurrence(task.dueDate, {
      key: `${task.id}::${task.dueDate}`,
      sourceTask: task,
      occurrenceDate: task.dueDate,
      isVirtual: false,
    });
    markOccupied(task.dueDate, recurringSeriesKey(task));
  }

  // Pass 2: Virtual recurring projections anchored to newest active source task first
  const recurringSources = tasks
    .filter(
      (t): t is TaskItem & { dueDate: string; repeat: TaskRepeat } =>
        t.status === "todo" &&
        Boolean(t.dueDate && parseYmd(t.dueDate)) &&
        isSupportedRepeat(t.repeat)
    )
    .sort(
      (a, b) =>
        b.dueDate.localeCompare(a.dueDate) ||
        b.created.localeCompare(a.created) ||
        a.id.localeCompare(b.id)
    );

  for (const task of recurringSources) {
    const afterSource = addDaysYmd(task.dueDate, 1);
    if (!afterSource) continue;
    let lowerBound = afterSource > today ? afterSource : today;
    if (fromYmd > lowerBound) lowerBound = fromYmd;
    if (lowerBound > toYmd) continue;

    let firstHit = "";
    if (task.repeat === "daily") {
      firstHit = lowerBound;
    } else if (task.repeat === "weekdays") {
      const lowerDate = parseYmd(lowerBound);
      if (!lowerDate) continue;
      const day = lowerDate.getDay();
      firstHit =
        day === 6
          ? addDaysYmd(lowerBound, 2)
          : day === 0
            ? addDaysYmd(lowerBound, 1)
            : lowerBound;
    } else {
      const diff = diffDaysYmd(task.dueDate, lowerBound);
      if (diff === null || diff < 1) continue;
      const rem = diff % 7;
      firstHit = addDaysYmd(lowerBound, rem === 0 ? 0 : 7 - rem);
    }

    const seriesKey = recurringSeriesKey(task);
    let cur = firstHit;
    while (cur && cur <= toYmd) {
      const taken = seriesKey ? occupiedSeriesByDate.get(cur)?.has(seriesKey) : false;
      if (!taken) {
        markOccupied(cur, seriesKey);
        addOccurrence(cur, {
          key: `${task.id}::${cur}`,
          sourceTask: task,
          occurrenceDate: cur,
          isVirtual: true,
        });
      }
      const next = nextRepeatDueDateYmd(cur, task.repeat);
      if (!next || next <= cur) break;
      cur = next;
    }
  }

  // Pass 3: Order each day: real open -> virtual (by dueTime) -> real done
  result.forEach((list, ymd) => {
    const realOpen: CalendarTaskOccurrence[] = [];
    const virtualOpen: CalendarTaskOccurrence[] = [];
    const realDone: CalendarTaskOccurrence[] = [];
    for (const occ of list) {
      if (occ.isVirtual) virtualOpen.push(occ);
      else if (occ.sourceTask.status === "done") realDone.push(occ);
      else realOpen.push(occ);
    }
    realOpen.sort((a, b) => compareSameDayTodo(a.sourceTask, b.sourceTask));
    virtualOpen.sort((a, b) => compareSameDayTodo(a.sourceTask, b.sourceTask));
    realDone.sort((a, b) => compareDoneTasks(a.sourceTask, b.sourceTask));
    result.set(ymd, [...realOpen, ...virtualOpen, ...realDone]);
  });

  return result;
}

/** Returns real and projected recurring occurrences on `ymd` (real open -> virtual -> real done). */
export function tasksForDateWithOccurrences(
  tasks: TaskItem[],
  ymd: string,
  todayYmdVal?: string
): CalendarTaskOccurrence[] {
  return expandRecurringTasksInRange(tasks, ymd, ymd, todayYmdVal).get(ymd) ?? [];
}

function clampLeadDays(days: number): number {
  return Math.max(0, Math.min(30, days));
}

/**
 * Shifts a task's reminder onto `nextDueDate`, preserving `leadDays` (`0..30`) and local clock
 * time with a fallback to `nextDueDate` itself when lead-shifted time has passed.
 */
export function shiftReminderForNextOccurrence(
  reminderAt: string | undefined,
  oldDueDate: string | undefined,
  nextDueDate: string,
  now: Date = new Date()
): string | undefined {
  if (!reminderAt || !parseYmd(nextDueDate)) return undefined;
  const local = utcIsoToLocalDateAndTime(reminderAt);
  if (!local) return undefined;

  const leadDays =
    oldDueDate && parseYmd(oldDueDate)
      ? clampLeadDays(diffDaysYmd(local.ymd, oldDueDate) ?? 0)
      : 0;
  const nowMs = now.getTime();
  const leadTarget = addDaysYmd(nextDueDate, -leadDays) || nextDueDate;
  const cand1 = localDateTimeToUtcIso(leadTarget, local.timeHm);
  if (cand1 && Date.parse(cand1) > nowMs) return cand1;

  const cand2 = localDateTimeToUtcIso(nextDueDate, local.timeHm);
  if (cand2 && Date.parse(cand2) > nowMs) return cand2;

  return undefined;
}

/**
 * Reschedule reminder parity helper: keeps reminders already in the future untouched; shifts past
 * reminders onto `targetYmd` (preserving `leadDays` + local time) if still future, else clears.
 */
export function shiftReminderOnReschedule(
  reminderAt: string | undefined,
  oldDueDate: string | undefined,
  targetYmd: string,
  now: Date = new Date()
): string | undefined {
  if (!reminderAt) return undefined;
  const parsedMs = Date.parse(reminderAt);
  if (Number.isNaN(parsedMs)) return undefined;
  if (parsedMs > now.getTime()) return new Date(parsedMs).toISOString();
  return shiftReminderForNextOccurrence(reminderAt, oldDueDate, targetYmd, now);
}

/**
 * Computes the next strictly-future UTC reminder ISO for an open recurring task,
 * matching Rust `compute_next_recurring_reminder_utc` 1:1.
 */
export function computeNextRecurringReminderIso(
  task: Pick<TaskItem, "status" | "dueDate" | "reminderAt" | "repeat">,
  now: Date = new Date()
): string | undefined {
  if (task.status !== "todo" || !isSupportedRepeat(task.repeat) || !task.reminderAt) {
    return undefined;
  }
  const local = utcIsoToLocalDateAndTime(task.reminderAt);
  if (!local) return undefined;

  const nowMs = now.getTime();
  const localToday = formatYmd(now);
  const floorDate = addDaysYmd(localToday, -1);
  if (!floorDate) return undefined;

  const hasValidDue = Boolean(task.dueDate && parseYmd(task.dueDate));
  const baseDate = hasValidDue ? task.dueDate! : local.ymd;
  const leadDays = hasValidDue
    ? clampLeadDays(diffDaysYmd(local.ymd, task.dueDate!) ?? 0)
    : 0;

  let occ: string;
  if (baseDate >= floorDate) {
    occ = baseDate;
  } else if (task.repeat === "weekly") {
    const diffDays = diffDaysYmd(baseDate, floorDate);
    if (diffDays === null || diffDays <= 0) {
      occ = baseDate;
    } else {
      const weeks = Math.floor(diffDays / 7);
      const anchor = addDaysYmd(baseDate, weeks * 7);
      occ = nextRepeatDueDateYmd(anchor, "weekly");
    }
  } else {
    occ = nextRepeatDueDateYmd(floorDate, task.repeat);
  }

  for (let step = 0; step < 64 && occ; step += 1) {
    const leadTarget = addDaysYmd(occ, -leadDays) || occ;
    const cand1 = localDateTimeToUtcIso(leadTarget, local.timeHm);
    if (cand1 && Date.parse(cand1) > nowMs) return cand1;

    const cand2 = localDateTimeToUtcIso(occ, local.timeHm);
    if (cand2 && Date.parse(cand2) > nowMs) return cand2;

    const next = nextRepeatDueDateYmd(occ, task.repeat);
    if (!next || next <= occ) break;
    occ = next;
  }

  return undefined;
}

/**
 * Resolves the effective UTC reminder ISO for a task at `now`:
 * rolls over past-day recurring reminders to their next future occurrence without mutating disk data.
 */
export function resolveEffectiveTaskReminderIso(
  task: Pick<TaskItem, "status" | "dueDate" | "reminderAt" | "repeat">,
  now: Date = new Date()
): string | undefined {
  if (task.status !== "todo" || !task.reminderAt) return undefined;
  const parsedMs = Date.parse(task.reminderAt);
  if (Number.isNaN(parsedMs)) return undefined;
  const canon = new Date(parsedMs).toISOString();
  if (!isSupportedRepeat(task.repeat) || parsedMs > now.getTime()) return canon;

  const local = utcIsoToLocalDateAndTime(canon);
  const localToday = formatYmd(now);
  if (local && local.ymd < localToday) {
    return computeNextRecurringReminderIso(task, now) ?? canon;
  }
  return canon;
}
