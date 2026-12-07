import type { ClientTimeContext, TaskItem } from "@/src/client/MizeClient";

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
