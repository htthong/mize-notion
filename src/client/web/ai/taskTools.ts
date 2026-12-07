import {
  addDaysYmd,
  expandRecurringTasksInRange,
  formatYmd,
  parseYmd,
  type CalendarTaskOccurrence,
} from "@/lib/tasks/selectors";
import type {
  ClientTimeContext,
  TaskItem,
  TaskStatus,
} from "@/src/client/MizeClient";
import { foldVi } from "../domain/text";
import type { WorkspaceStore } from "../storage/workspaceStore";

const MAX_AI_PROJECTION_DAYS = 90;
const TIME_HM_RE = /^(\d{2}):(\d{2})$/;

function asStr(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function parseHmMinutes(hm?: string | null): number | null {
  if (!hm) return null;
  const trimmed = hm.trim();
  const match = TIME_HM_RE.exec(trimmed);
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

function formatMinutesHm(mins: number): string {
  const h = String(Math.floor(mins / 60)).padStart(2, "0");
  const m = String(mins % 60).padStart(2, "0");
  return `${h}:${m}`;
}

function resolveNowContext(timeContext?: ClientTimeContext): {
  localDate: string;
  localTime: string;
} {
  const now = new Date();
  const localDate =
    timeContext?.localDate && parseYmd(timeContext.localDate)
      ? timeContext.localDate
      : formatYmd(now);
  const localTime =
    timeContext?.localTime && parseHmMinutes(timeContext.localTime) !== null
      ? timeContext.localTime.trim()
      : `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  return { localDate, localTime };
}

function clampProjectionEnd(fromYmd: string, toYmd: string, todayYmd: string): string | null {
  if (!parseYmd(fromYmd) || !parseYmd(toYmd) || !parseYmd(todayYmd)) return null;
  if (fromYmd > toYmd) return null;
  const anchor = fromYmd > todayYmd ? fromYmd : todayYmd;
  const capEnd = addDaysYmd(anchor, MAX_AI_PROJECTION_DAYS);
  if (!capEnd) return null;
  const clamped = toYmd < capEnd ? toYmd : capEnd;
  return fromYmd <= clamped ? clamped : null;
}

export interface WebDayScheduleAnalysis {
  busyTimes: Array<Record<string, unknown>>;
  suggestedFreeSlots: string[];
  conflicts: string[];
}

export function analyzeWebDaySchedule(
  tasks: TaskItem[],
  targetDate: string,
  excludedIds: Set<string>,
  proposedTimes: Array<{ title: string; hm: string }>,
  timeCtx: { localDate: string; localTime: string }
): WebDayScheduleAnalysis {
  const candidates = tasks.filter((t) => !excludedIds.has(t.id));
  const dayOccurrences =
    expandRecurringTasksInRange(candidates, targetDate, targetDate, timeCtx.localDate).get(
      targetDate
    ) ?? [];

  const timed: Array<{ mins: number; isVirtual: boolean; task: TaskItem }> = [];
  for (const occ of dayOccurrences) {
    if (occ.sourceTask.status !== "todo") continue;
    const mins = parseHmMinutes(occ.sourceTask.dueTime);
    if (mins === null) continue;
    timed.push({ mins, isVirtual: occ.isVirtual, task: occ.sourceTask });
  }
  timed.sort(
    (a, b) =>
      a.mins - b.mins ||
      (a.isVirtual ? 1 : 0) - (b.isVirtual ? 1 : 0) ||
      a.task.id.localeCompare(b.task.id)
  );

  const busyTimes = timed.map(({ isVirtual, task }) =>
    isVirtual
      ? {
          id: task.id,
          sourceTaskId: task.id,
          title: task.title,
          dueTime: task.dueTime ?? "",
          ...(task.repeat ? { repeat: task.repeat } : {}),
          isVirtualOccurrence: true,
        }
      : {
          id: task.id,
          title: task.title,
          dueTime: task.dueTime ?? "",
        }
  );

  const occupied: Array<{ mins: number; hm: string; title: string; isVirtual: boolean }> =
    timed.map(({ mins, isVirtual, task }) => ({
      mins,
      hm: task.dueTime ?? "",
      title: task.title,
      isVirtual,
    }));

  const conflicts: string[] = [];
  for (const prop of proposedTimes) {
    const propMins = parseHmMinutes(prop.hm);
    if (propMins === null) continue;
    for (const occ of occupied) {
      if (Math.abs(propMins - occ.mins) < 45) {
        const suffix = occ.isVirtual ? " (lặp dự kiến)" : "";
        conflicts.push(
          `${targetDate} ${prop.hm}: “${prop.title}” gần sát/trùng với “${occ.title}” lúc ${occ.hm}${suffix}`
        );
      }
    }
    occupied.push({ mins: propMins, hm: prop.hm, title: prop.title, isVirtual: false });
  }

  const nowMins =
    targetDate === timeCtx.localDate ? (parseHmMinutes(timeCtx.localTime) ?? -1) : -1;
  const suggestedFreeSlots: string[] = [];
  for (let slot = 8 * 60; slot <= 21 * 60 && suggestedFreeSlots.length < 4; slot += 30) {
    if (slot > nowMins && occupied.every((o) => Math.abs(slot - o.mins) >= 60)) {
      suggestedFreeSlots.push(formatMinutesHm(slot));
    }
  }

  return { busyTimes, suggestedFreeSlots, conflicts };
}

export async function execWebListTasks(
  store: WorkspaceStore,
  args: Record<string, unknown>,
  timeContext?: ClientTimeContext
): Promise<Record<string, unknown>> {
  const timeCtx = resolveNowContext(timeContext);
  const overdueOnly = args.overdueOnly === true;

  let status: TaskStatus | undefined;
  if (overdueOnly) {
    status = "todo";
  } else {
    const rawStatus = asStr(args.status);
    if (!rawStatus || rawStatus === "todo") status = "todo";
    else if (rawStatus === "done") status = "done";
    else if (rawStatus === "all") status = undefined;
    else return { error: `listTasks: status không hợp lệ: ${rawStatus}` };
  }

  const fromDate = asStr(args.fromDate) || undefined;
  if (fromDate && !parseYmd(fromDate)) {
    return { error: `fromDate phải có định dạng YYYY-MM-DD: ${fromDate}` };
  }
  const toDate = asStr(args.toDate) || undefined;
  if (toDate && !parseYmd(toDate)) {
    return { error: `toDate phải có định dạng YYYY-MM-DD: ${toDate}` };
  }
  const singleDay = fromDate && toDate && fromDate === toDate ? fromDate : undefined;
  const pageId = asStr(args.pageId) || undefined;
  const includeUndated =
    typeof args.includeUndated === "boolean" ? args.includeUndated : undefined;

  let realTasks = await store.listTasks({
    status,
    pageId,
    fromDate,
    toDate,
    includeUndated,
  });

  const shouldProject = !overdueOnly && status !== "done" && Boolean(toDate);
  let daySchedule: WebDayScheduleAnalysis | undefined;
  let virtuals: CalendarTaskOccurrence[] = [];

  if (shouldProject && toDate) {
    const allForProj = await store.listTasks(pageId ? { pageId } : undefined);
    if (singleDay) {
      daySchedule = analyzeWebDaySchedule(allForProj, singleDay, new Set(), [], timeCtx);
    }
    const projFrom = fromDate ?? timeCtx.localDate;
    const clampedTo = clampProjectionEnd(projFrom, toDate, timeCtx.localDate);
    if (clampedTo) {
      const expanded = expandRecurringTasksInRange(
        allForProj,
        projFrom,
        clampedTo,
        timeCtx.localDate
      );
      expanded.forEach((list) => {
        for (const occ of list) {
          if (occ.isVirtual) virtuals.push(occ);
        }
      });
    }
  } else if (singleDay) {
    daySchedule = analyzeWebDaySchedule(realTasks, singleDay, new Set(), [], timeCtx);
  }

  if (overdueOnly) {
    realTasks = realTasks.filter((t) => Boolean(t.dueDate && t.dueDate < timeCtx.localDate));
  }

  type Entry =
    | { kind: "real"; task: TaskItem }
    | { kind: "virtual"; occ: CalendarTaskOccurrence };

  let entries: Entry[] = [
    ...realTasks.map((task): Entry => ({ kind: "real", task })),
    ...virtuals.map((occ): Entry => ({ kind: "virtual", occ })),
  ];

  const q = asStr(args.q);
  if (q) {
    const fq = foldVi(q).trim();
    if (fq) {
      entries = entries.filter((entry) => {
        const t = entry.kind === "real" ? entry.task : entry.occ.sourceTask;
        return foldVi(t.title).includes(fq) || foldVi(t.notes).includes(fq);
      });
    }
  }

  if (shouldProject) {
    entries.sort((a, b) => {
      const da = a.kind === "real" ? (a.task.dueDate ?? "9999-99-99") : a.occ.occurrenceDate;
      const db = b.kind === "real" ? (b.task.dueDate ?? "9999-99-99") : b.occ.occurrenceDate;
      if (da !== db) return da.localeCompare(db);
      const va = a.kind === "virtual" ? 1 : 0;
      const vb = b.kind === "virtual" ? 1 : 0;
      if (va !== vb) return va - vb;
      const ta = a.kind === "real" ? a.task : a.occ.sourceTask;
      const tb = b.kind === "real" ? b.task : b.occ.sourceTask;
      const ha = ta.dueTime ? 0 : 1;
      const hb = tb.dueTime ? 0 : 1;
      if (ha !== hb) return ha - hb;
      if ((ta.dueTime ?? "") !== (tb.dueTime ?? "")) {
        return (ta.dueTime ?? "").localeCompare(tb.dueTime ?? "");
      }
      return ta.created.localeCompare(tb.created) || ta.id.localeCompare(tb.id);
    });
  }

  const total = entries.length;
  const rawLimit =
    typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.floor(args.limit) : 50;
  const limit = Math.max(1, Math.min(100, rawLimit));
  const truncated = total > limit;
  entries = entries.slice(0, limit);

  const pageTitles = new Map<string, string>();
  try {
    const idx = await store.listPages();
    for (const p of idx.pages) pageTitles.set(p.id, p.title);
  } catch {
    // Non-fatal: omit page titles if page scan fails.
  }

  const rows = entries.map((entry) => {
    if (entry.kind === "real") {
      const pt = entry.task.pageId ? pageTitles.get(entry.task.pageId) : undefined;
      return {
        ...entry.task,
        ...(pt ? { pageTitle: pt } : {}),
      };
    }
    const src = entry.occ.sourceTask;
    const pt = src.pageId ? pageTitles.get(src.pageId) : undefined;
    return {
      id: `${src.id}::${entry.occ.occurrenceDate}`,
      sourceTaskId: src.id,
      ...(src.dueDate ? { sourceDueDate: src.dueDate } : {}),
      isVirtualOccurrence: true,
      fileName: src.fileName,
      title: src.title,
      status: "todo" as const,
      dueDate: entry.occ.occurrenceDate,
      ...(src.dueTime ? { dueTime: src.dueTime } : {}),
      ...(src.repeat ? { repeat: src.repeat } : {}),
      ...(src.pageId ? { pageId: src.pageId } : {}),
      ...(pt ? { pageTitle: pt } : {}),
      notes: src.notes,
      created: src.created,
      updated: src.updated,
    };
  });

  return {
    today: timeCtx.localDate,
    total,
    truncated,
    tasks: rows,
    ...(daySchedule
      ? {
          busyTimes: daySchedule.busyTimes,
          suggestedFreeSlots: daySchedule.suggestedFreeSlots,
        }
      : {}),
  };
}

export async function execWebProposeTaskPlan(
  store: WorkspaceStore,
  args: Record<string, unknown>,
  timeContext?: ClientTimeContext
): Promise<Record<string, unknown>> {
  const timeCtx = resolveNowContext(timeContext);
  const rawItems = Array.isArray(args.items)
    ? args.items
    : Array.isArray(args.tasks)
      ? args.tasks
      : [];
  const summary = asStr(args.summary) || asStr(args.title) || "Kế hoạch công việc đề xuất";

  const allTasks = await store.listTasks();
  const pageTitles = new Map<string, string>();
  try {
    const idx = await store.listPages();
    for (const p of idx.pages) pageTitles.set(p.id, p.title);
  } catch {
    // Non-fatal fallback.
  }

  const touchedIds = new Set<string>();
  const proposedByDate = new Map<string, Array<{ title: string; hm: string }>>();
  const items: Array<Record<string, unknown>> = [];

  for (let i = 0; i < rawItems.length; i += 1) {
    const entry = rawItems[i];
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const op =
      rec.op === "create" || rec.op === "update" || rec.op === "complete" || rec.op === "delete"
        ? rec.op
        : "create";
    const taskId = asStr(rec.taskId) || undefined;
    const prevTask = taskId ? (await store.getTask(taskId)) ?? undefined : undefined;
    if (taskId && op !== "create") {
      touchedIds.add(taskId);
    }

    const effTitle = asStr(rec.title) || prevTask?.title || "";
    const effDueDate =
      rec.dueDate === null
        ? undefined
        : asStr(rec.dueDate) || (op === "update" ? prevTask?.dueDate : undefined);
    const effDueTime =
      rec.dueTime === null
        ? undefined
        : asStr(rec.dueTime) || (op === "update" ? prevTask?.dueTime : undefined);
    if ((op === "create" || op === "update") && effDueDate && effDueTime && parseYmd(effDueDate)) {
      const list = proposedByDate.get(effDueDate) ?? [];
      list.push({ title: effTitle, hm: effDueTime });
      proposedByDate.set(effDueDate, list);
    }

    const pageId = typeof rec.pageId === "string" ? rec.pageId : prevTask?.pageId;
    const pageTitle =
      typeof rec.pageTitle === "string"
        ? rec.pageTitle
        : pageId
          ? pageTitles.get(pageId)
          : undefined;

    items.push({
      ...rec,
      itemId: asStr(rec.itemId) || `p_${i}`,
      op,
      ...(taskId ? { taskId } : {}),
      ...(prevTask ? { prevTask } : {}),
      ...(pageTitle ? { pageTitle } : {}),
    });
  }

  const sortedDates = Array.from(proposedByDate.keys()).sort();
  const conflicts: string[] = [];
  let suggestedFreeSlots: string[] = [];
  const suggestedFreeSlotsByDate: Array<{ date: string; slots: string[] }> = [];

  for (const date of sortedDates) {
    const sched = analyzeWebDaySchedule(
      allTasks,
      date,
      touchedIds,
      proposedByDate.get(date) ?? [],
      timeCtx
    );
    conflicts.push(...sched.conflicts);
    if (sched.suggestedFreeSlots.length > 0) {
      suggestedFreeSlotsByDate.push({ date, slots: sched.suggestedFreeSlots });
    }
    if (date === timeCtx.localDate || suggestedFreeSlots.length === 0) {
      suggestedFreeSlots = sched.suggestedFreeSlots;
    }
  }

  return {
    proposal: true,
    kind: "taskPlan",
    summary,
    conflicts,
    suggestedFreeSlots,
    suggestedFreeSlotsByDate,
    items,
  };
}
