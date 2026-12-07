"use client";

import { useEffect, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  Bell,
  Calendar,
  Check,
  Clock,
  FileText,
  ListChecks,
  Repeat,
  RotateCcw,
  X,
} from "lucide-react";
import {
  formatReminderLocalDateTime,
  formatReminderLocalTooltip,
} from "@/lib/notifications/format";
import type { PageMeta } from "@/lib/pages/types";
import {
  formatShortDateLabel,
  formatTaskRepeatLabel,
  todayYmd,
} from "@/lib/tasks/selectors";
import type {
  ChatToolInvocation,
  CreateTaskInput,
  TaskItem,
  TaskRepeat,
  UpdateTaskInput,
} from "@/src/client/MizeClient";
import {
  useChatRuntime,
  type AppliedPlanRecord,
  type ProposalDecision,
} from "@/store/useChatRuntime";
import { useNotifications } from "@/store/useNotifications";
import { useTasks } from "@/store/useTasks";
import { buildTaskRestorePatch, type TaskUndoApi } from "./ChatTaskCard";

export type TaskPlanOp = "create" | "update" | "complete" | "delete";

export interface TaskPlanProposalItem {
  itemId: string;
  op: TaskPlanOp;
  taskId?: string;
  title?: string;
  dueDate?: string | null;
  dueTime?: string | null;
  reminderAt?: string | null;
  repeat?: TaskRepeat | null;
  pageId?: string | null;
  pageTitle?: string | null;
  notes?: string;
  done?: boolean;
  reason?: string;
  patch?: UpdateTaskInput;
  prevTask?: TaskItem;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
}

function asTaskItem(v: unknown): TaskItem | null {
  const rec = asRecord(v);
  if (!rec || typeof rec.id !== "string" || typeof rec.title !== "string") {
    return null;
  }
  return rec as unknown as TaskItem;
}

function asTaskRepeat(v: unknown): TaskRepeat | null | undefined {
  if (v === null) return null;
  if (v === "daily" || v === "weekdays" || v === "weekly") return v;
  return undefined;
}

function parsePlanItems(raw: unknown): TaskPlanProposalItem[] {
  if (!Array.isArray(raw)) return [];
  const out: TaskPlanProposalItem[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const rec = asRecord(raw[i]);
    if (!rec) continue;
    const op = rec.op;
    if (op !== "create" && op !== "update" && op !== "complete" && op !== "delete") {
      continue;
    }
    const prevTask = asTaskItem(rec.prevTask) ?? undefined;
    out.push({
      itemId: typeof rec.itemId === "string" && rec.itemId ? rec.itemId : `p_${i}`,
      op,
      taskId: typeof rec.taskId === "string" ? rec.taskId : undefined,
      title: typeof rec.title === "string" ? rec.title : prevTask?.title,
      dueDate:
        typeof rec.dueDate === "string" || rec.dueDate === null
          ? rec.dueDate
          : undefined,
      dueTime:
        typeof rec.dueTime === "string" || rec.dueTime === null
          ? rec.dueTime
          : undefined,
      reminderAt:
        typeof rec.reminderAt === "string" || rec.reminderAt === null
          ? rec.reminderAt
          : undefined,
      repeat: asTaskRepeat(rec.repeat),
      pageId:
        typeof rec.pageId === "string" || rec.pageId === null
          ? rec.pageId
          : undefined,
      pageTitle:
        typeof rec.pageTitle === "string" || rec.pageTitle === null
          ? rec.pageTitle
          : undefined,
      notes: typeof rec.notes === "string" ? rec.notes : undefined,
      done: typeof rec.done === "boolean" ? rec.done : undefined,
      reason: typeof rec.reason === "string" ? rec.reason : undefined,
      patch: asRecord(rec.patch) as UpdateTaskInput | undefined,
      prevTask,
    });
  }
  return out;
}

function buildUpdatePatch(item: TaskPlanProposalItem): UpdateTaskInput {
  if (item.patch) {
    return item.patch;
  }
  const patch: UpdateTaskInput = {};
  if (item.title !== undefined) patch.title = item.title;
  if (item.dueDate !== undefined) patch.dueDate = item.dueDate;
  if (item.dueTime !== undefined) patch.dueTime = item.dueTime;
  if (item.reminderAt !== undefined) patch.reminderAt = item.reminderAt;
  if (item.repeat !== undefined) patch.repeat = item.repeat;
  if (item.pageId !== undefined) patch.pageId = item.pageId;
  if (item.notes !== undefined) patch.notes = item.notes;
  return patch;
}

async function restoreDeletedTaskWithId(
  prev: TaskItem,
  api: TaskUndoApi
): Promise<string | null> {
  const input: CreateTaskInput = {
    title: prev.title,
    dueDate: prev.dueDate,
    dueTime: prev.dueTime,
    reminderAt: prev.reminderAt,
    ...(prev.repeat ? { repeat: prev.repeat } : {}),
    pageId: prev.pageId,
    notes: prev.notes,
  };
  const restored = await api.createTask(input);
  if (!restored) return null;
  if (prev.status === "done") {
    await api.updateTask(restored.id, { status: "done" });
  }
  return restored.id;
}

export interface TaskPlanUndoDetailResult {
  ok: boolean;
  recreatedByRecordIndex: Record<number, string>;
  succeededRecordIndices: number[];
  skippedCount: number;
}

/** Reverses previously applied task-plan operations in LIFO order, returning recreated & succeeded indices for redo. */
export async function undoAppliedTaskPlanDetailed(
  records: AppliedPlanRecord[],
  api: TaskUndoApi,
  opts?: { continueOnMissing?: boolean }
): Promise<TaskPlanUndoDetailResult> {
  const continueOnMissing = opts?.continueOnMissing === true;
  const recreatedByRecordIndex: Record<number, string> = {};
  const succeededRecordIndices: number[] = [];
  let skippedCount = 0;

  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i];
    if (rec.op === "create") {
      if (rec.createdTask) {
        const ok = await api.deleteTask(rec.createdTask.id);
        if (!ok) {
          skippedCount += 1;
          if (!continueOnMissing) {
            return { ok: false, recreatedByRecordIndex, succeededRecordIndices, skippedCount };
          }
          continue;
        }
        succeededRecordIndices.push(i);
      }
      continue;
    }
    if (rec.op === "update") {
      if (rec.prevTask) {
        const updated = await api.updateTask(
          rec.prevTask.id,
          buildTaskRestorePatch(rec.prevTask)
        );
        if (!updated) {
          skippedCount += 1;
          if (!continueOnMissing) {
            return { ok: false, recreatedByRecordIndex, succeededRecordIndices, skippedCount };
          }
          continue;
        }
        succeededRecordIndices.push(i);
      }
      continue;
    }
    if (rec.op === "complete") {
      let toggledOk = true;
      if (rec.prevTask) {
        const toggled = await api.toggleTask(
          rec.prevTask.id,
          rec.prevTask.status === "done"
        );
        if (!toggled) {
          toggledOk = false;
          skippedCount += 1;
          if (!continueOnMissing) {
            return { ok: false, recreatedByRecordIndex, succeededRecordIndices, skippedCount };
          }
        } else {
          succeededRecordIndices.push(i);
        }
      }
      if (rec.spawnedTaskId) {
        const deletedSpawn = await api.deleteTask(rec.spawnedTaskId);
        if (!deletedSpawn) {
          skippedCount += 1;
          if (!continueOnMissing) {
            return { ok: false, recreatedByRecordIndex, succeededRecordIndices, skippedCount };
          }
        } else if (!rec.prevTask && toggledOk) {
          succeededRecordIndices.push(i);
        }
      }
      continue;
    }
    if (rec.op === "delete" && rec.prevTask) {
      const recreatedId = await restoreDeletedTaskWithId(rec.prevTask, api);
      if (!recreatedId) {
        skippedCount += 1;
        if (!continueOnMissing) {
          return { ok: false, recreatedByRecordIndex, succeededRecordIndices, skippedCount };
        }
        continue;
      }
      recreatedByRecordIndex[i] = recreatedId;
      succeededRecordIndices.push(i);
    }
  }
  return {
    ok: skippedCount === 0,
    recreatedByRecordIndex,
    succeededRecordIndices,
    skippedCount,
  };
}

/** Reverses previously applied task-plan operations in LIFO order. */
export async function undoAppliedTaskPlan(
  records: AppliedPlanRecord[],
  api: TaskUndoApi
): Promise<boolean> {
  const res = await undoAppliedTaskPlanDetailed(records, api);
  return res.ok;
}

/** Applies the checked items of a proposed task plan locally without an extra LLM turn. */
export async function applyTaskPlanItems(
  items: TaskPlanProposalItem[],
  selectedIds: ReadonlySet<string>,
  api: TaskUndoApi
): Promise<AppliedPlanRecord[]> {
  const records: AppliedPlanRecord[] = [];
  for (const item of items) {
    if (!selectedIds.has(item.itemId)) continue;
    try {
      if (item.op === "create") {
        const created = await api.createTask({
          title: item.title?.trim() || "Công việc mới",
          dueDate: item.dueDate ?? undefined,
          dueTime: item.dueTime ?? undefined,
          reminderAt: item.reminderAt ?? undefined,
          ...(item.repeat ? { repeat: item.repeat } : {}),
          pageId: item.pageId ?? undefined,
          notes: item.notes,
        });
        if (!created) {
          throw new Error(`Không thể tạo việc "${item.title ?? ""}".`);
        }
        records.push({ op: "create", createdTask: created });
      } else if (item.op === "update") {
        if (!item.taskId) {
          throw new Error("Thiếu mã công việc cần cập nhật.");
        }
        const updated = await api.updateTask(item.taskId, buildUpdatePatch(item));
        if (!updated) {
          throw new Error(`Không thể cập nhật việc "${item.title ?? item.taskId}".`);
        }
        records.push({ op: "update", taskId: item.taskId, prevTask: item.prevTask });
      } else if (item.op === "complete") {
        if (!item.taskId) {
          throw new Error("Thiếu mã công việc cần hoàn thành.");
        }
        const trackSpawn =
          item.done !== false &&
          item.prevTask?.repeat &&
          item.prevTask.status === "todo" &&
          typeof api.getTasks === "function";
        const beforeIds = trackSpawn ? new Set(api.getTasks!().map((t) => t.id)) : null;
        const toggled = await api.toggleTask(item.taskId, item.done !== false);
        if (!toggled) {
          throw new Error(`Không thể cập nhật trạng thái "${item.title ?? item.taskId}".`);
        }
        let spawnedTaskId: string | undefined;
        if (beforeIds && item.prevTask && api.getTasks) {
          const spawned = api.getTasks().find(
            (t) =>
              !beforeIds.has(t.id) &&
              t.id !== toggled.id &&
              t.status === "todo" &&
              t.title === item.prevTask!.title &&
              t.repeat === item.prevTask!.repeat
          );
          spawnedTaskId = spawned?.id;
        }
        records.push({
          op: "complete",
          taskId: item.taskId,
          prevTask: item.prevTask,
          ...(spawnedTaskId ? { spawnedTaskId } : {}),
        });
      } else if (item.op === "delete") {
        if (!item.taskId) {
          throw new Error("Thiếu mã công việc cần xóa.");
        }
        const deleted = await api.deleteTask(item.taskId);
        if (!deleted) {
          throw new Error(`Không thể xóa việc "${item.title ?? item.taskId}".`);
        }
        records.push({ op: "delete", taskId: item.taskId, prevTask: item.prevTask });
      }
    } catch (e) {
      if (records.length > 0) {
        await undoAppliedTaskPlan(records, api).catch(() => false);
      }
      throw e;
    }
  }
  return records;
}

export interface TaskPlanExecutionResult {
  ok: boolean;
  error?: string;
}

const inFlightTaskPlans = new Set<string>();

/** Shared runtime handler applying a `TaskPlanProposalCard` directly via `useTasks`. */
export async function executeTaskPlanAccept(
  toolCallId: string,
  selectedIds: string[],
  items: TaskPlanProposalItem[]
): Promise<TaskPlanExecutionResult> {
  if (selectedIds.length === 0) return { ok: false };
  if (inFlightTaskPlans.has(toolCallId)) return { ok: false };
  inFlightTaskPlans.add(toolCallId);
  const runtime = useChatRuntime.getState();
  try {
    const taskState = useTasks.getState();
    const records = await applyTaskPlanItems(items, new Set(selectedIds), {
      createTask: taskState.createTask,
      updateTask: taskState.updateTask,
      toggleTask: taskState.toggleTask,
      deleteTask: taskState.deleteTask,
      getTasks: () => useTasks.getState().tasks,
    });
    runtime.setProposalDecision(toolCallId, {
      status: "accepted",
      appliedCount: records.length,
      appliedRecords: records,
    });
    void useTasks.getState().refresh();
    void useNotifications.getState().refresh();
    return { ok: true };
  } catch (e) {
    const storeError = useTasks.getState().error;
    const msg =
      storeError ||
      (e instanceof Error ? e.message : "Không thể áp dụng kế hoạch công việc.");
    return { ok: false, error: msg };
  } finally {
    inFlightTaskPlans.delete(toolCallId);
  }
}

/** Shared runtime handler reverting an accepted `TaskPlanProposalCard` via `useTasks`. */
export async function executeTaskPlanUndo(
  toolCallId: string,
  records: AppliedPlanRecord[]
): Promise<TaskPlanExecutionResult> {
  if (records.length === 0) return { ok: false };
  if (inFlightTaskPlans.has(toolCallId)) return { ok: false };
  inFlightTaskPlans.add(toolCallId);
  const runtime = useChatRuntime.getState();
  try {
    const ok = await undoAppliedTaskPlan(records, useTasks.getState());
    if (ok) {
      runtime.setProposalDecision(toolCallId, {
        status: "undone",
        appliedCount: records.length,
      });
      void useTasks.getState().refresh();
      void useNotifications.getState().refresh();
      return { ok: true };
    } else {
      const msg = useTasks.getState().error ?? "Không thể hoàn tác kế hoạch.";
      runtime.setProposalDecision(toolCallId, {
        status: "accepted",
        appliedCount: records.length,
        appliedRecords: records,
        error: msg,
      });
      return { ok: false, error: msg };
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Không thể hoàn tác kế hoạch.";
    runtime.setProposalDecision(toolCallId, {
      status: "accepted",
      appliedCount: records.length,
      appliedRecords: records,
      error: msg,
    });
    return { ok: false, error: msg };
  } finally {
    inFlightTaskPlans.delete(toolCallId);
  }
}

const OP_BADGE: Record<TaskPlanOp, { label: string; cls: string }> = {
  create: {
    label: "+ Thêm",
    cls: "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300",
  },
  update: {
    label: "↻ Cập nhật",
    cls: "bg-zinc-200/75 text-zinc-800 dark:bg-white/[0.08] dark:text-zinc-200",
  },
  complete: {
    label: "✓ Hoàn thành",
    cls: "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300",
  },
  delete: {
    label: "✕ Xóa",
    cls: "bg-red-50 text-red-700 dark:bg-red-950/50 dark:text-red-300",
  },
};

function formatScheduleLabel(
  dueDate: string | null | undefined,
  dueTime: string | null | undefined,
  today: string
): string {
  const parts: string[] = [];
  if (dueDate) parts.push(formatShortDateLabel(dueDate, today));
  if (dueTime) parts.push(dueTime);
  return parts.join(" · ");
}

export interface FreeSlotsByDateEntry {
  date: string;
  slots: string[];
}

export interface TaskPlanProposalCardProps {
  invocation: ChatToolInvocation;
  pages: Record<string, PageMeta>;
  decision?: ProposalDecision;
  busy: boolean;
  onAccept: (
    selectedIds: string[],
    items: TaskPlanProposalItem[]
  ) => Promise<TaskPlanExecutionResult> | void;
  onReject: () => void;
  onUndo: (records: AppliedPlanRecord[]) => Promise<TaskPlanExecutionResult> | void;
  onOpenTask: (taskId: string) => void;
  onOpenPage: (pageId: string) => void;
}

export function TaskPlanProposalCard({
  invocation,
  pages,
  decision,
  busy,
  onAccept,
  onReject,
  onUndo,
  onOpenTask,
  onOpenPage,
}: TaskPlanProposalCardProps) {
  const r = invocation.state === "result" ? asRecord(invocation.result) : null;
  const isTaskPlan =
    r !== null &&
    typeof r.error !== "string" &&
    r.proposal === true &&
    r.kind === "taskPlan";
  const items = isTaskPlan ? parsePlanItems(r.items) : [];
  const itemSignature = items.map((item) => item.itemId).join(",");

  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    items.map((item) => item.itemId)
  );
  const [inFlight, setInFlight] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    setSelectedIds(items.map((item) => item.itemId));
    setInFlight(false);
    setLocalError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [invocation.toolCallId, itemSignature]);

  if (!isTaskPlan || items.length === 0) {
    return null;
  }

  const summary =
    typeof r.summary === "string" && r.summary.trim()
      ? r.summary.trim()
      : `Đề xuất ${items.length} thay đổi công việc`;
  const conflicts = Array.isArray(r.conflicts)
    ? r.conflicts.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
    : [];
  const freeSlots = Array.isArray(r.suggestedFreeSlots)
    ? r.suggestedFreeSlots.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : [];
  const freeSlotsByDate: FreeSlotsByDateEntry[] = Array.isArray(r.suggestedFreeSlotsByDate)
    ? r.suggestedFreeSlotsByDate
        .map((entry) => {
          const rec = asRecord(entry);
          if (!rec || typeof rec.date !== "string" || !Array.isArray(rec.slots)) return null;
          const slots = rec.slots.filter(
            (s): s is string => typeof s === "string" && s.trim().length > 0
          );
          return slots.length > 0 ? { date: rec.date, slots } : null;
        })
        .filter((e): e is FreeSlotsByDateEntry => e !== null)
    : [];

  const selectedSet = new Set(selectedIds);
  const selectedCount = items.filter((item) => selectedSet.has(item.itemId)).length;
  const today = todayYmd();
  const status = decision?.status;
  const locked = busy || inFlight || Boolean(status);
  const displayError = localError ?? decision?.error ?? null;

  const toggleItem = (itemId: string) => {
    if (locked) return;
    setSelectedIds((prev) =>
      prev.includes(itemId) ? prev.filter((id) => id !== itemId) : [...prev, itemId]
    );
  };

  const handleAcceptClick = async () => {
    if (locked || selectedCount === 0) return;
    setLocalError(null);
    setInFlight(true);
    try {
      const res = await onAccept(selectedIds, items);
      if (res && !res.ok && res.error) {
        setLocalError(res.error);
      }
    } finally {
      setInFlight(false);
    }
  };

  const handleUndoClick = async () => {
    if (busy || inFlight || !decision?.appliedRecords?.length) return;
    setLocalError(null);
    setInFlight(true);
    try {
      const res = await onUndo(decision.appliedRecords);
      if (res && !res.ok && res.error) {
        setLocalError(res.error);
      }
    } finally {
      setInFlight(false);
    }
  };

  return (
    <div
      role="group"
      aria-label="Đề xuất kế hoạch công việc"
      className="rounded-lg border border-zinc-200/90 bg-[#fafaf8] p-3 text-xs dark:border-white/[0.09] dark:bg-[#19191d]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 font-semibold text-zinc-900 dark:text-zinc-100">
          <ListChecks className="h-3.5 w-3.5 shrink-0 text-zinc-600 dark:text-zinc-300" strokeWidth={2} />
          <span className="truncate">{summary}</span>
        </div>
        {status === "accepted" && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">
            <Check className="h-3 w-3" strokeWidth={2.2} />
            Đã áp dụng {decision?.appliedCount ?? 0} thay đổi
          </span>
        )}
        {status === "rejected" && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-zinc-100 px-2 py-0.5 text-[10.5px] font-medium text-zinc-600 dark:bg-white/[0.08] dark:text-zinc-300">
            <X className="h-3 w-3" strokeWidth={2} />
            Đã từ chối đề xuất
          </span>
        )}
        {status === "undone" && (
          <span className="shrink-0 rounded-full bg-zinc-100 px-2 py-0.5 text-[10.5px] font-medium text-zinc-500 dark:bg-white/[0.08] dark:text-zinc-400">
            Đã hoàn tác
          </span>
        )}
      </div>

      {conflicts.length > 0 && (
        <div
          role="note"
          className="mt-2 rounded-md border border-zinc-200/90 border-l-2 border-l-amber-500 bg-white px-2.5 py-1.5 text-[11px] text-amber-900 dark:border-white/[0.08] dark:border-l-amber-500 dark:bg-white/[0.03] dark:text-amber-200"
        >
          <div className="flex items-center gap-1 font-medium">
            <AlertTriangle className="h-3 w-3 shrink-0" />
            <span>Cảnh báo trùng/sát giờ:</span>
          </div>
          <ul className="mt-0.5 space-y-0.5 pl-4 list-disc">
            {conflicts.map((c, idx) => (
              <li key={idx}>{c}</li>
            ))}
          </ul>
        </div>
      )}

      {freeSlotsByDate.length > 0 ? (
        <div className="mt-2 space-y-1 text-[11px] text-zinc-500 dark:text-zinc-400">
          {freeSlotsByDate.map((entry) => (
            <div key={entry.date} className="flex flex-wrap items-center gap-1">
              <Clock className="h-3 w-3 shrink-0 text-zinc-400 dark:text-zinc-500" strokeWidth={1.75} />
              <span>Khung giờ trống gợi ý ({formatShortDateLabel(entry.date, today)}):</span>
              {entry.slots.map((slot) => (
                <span
                  key={`${entry.date}-${slot}`}
                  className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-700 dark:bg-white/[0.08] dark:text-zinc-200"
                >
                  {slot}
                </span>
              ))}
            </div>
          ))}
        </div>
      ) : (
        freeSlots.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-1 text-[11px] text-zinc-500 dark:text-zinc-400">
            <Clock className="h-3 w-3 shrink-0 text-zinc-400 dark:text-zinc-500" strokeWidth={1.75} />
            <span>Khung giờ trống gợi ý:</span>
            {freeSlots.map((slot) => (
              <span
                key={slot}
                className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-700 dark:bg-white/[0.08] dark:text-zinc-200"
              >
                {slot}
              </span>
            ))}
          </div>
        )
      )}

      <ul className="mt-2.5 space-y-1.5">
        {items.map((item) => {
          const checked = selectedSet.has(item.itemId);
          const badge = OP_BADGE[item.op];
          const prevSchedule = item.prevTask
            ? formatScheduleLabel(item.prevTask.dueDate, item.prevTask.dueTime, today)
            : "";
          const nextSchedule = formatScheduleLabel(item.dueDate, item.dueTime, today);
          const reminderText = item.reminderAt
            ? formatReminderLocalDateTime(item.reminderAt)
            : "";
          const reminderTooltip = item.reminderAt
            ? formatReminderLocalTooltip(item.reminderAt)
            : "";
          const repeatLabel = formatTaskRepeatLabel(item.repeat);
          const pageTitle =
            (item.pageTitle && item.pageTitle.trim()) ||
            (item.pageId ? pages[item.pageId]?.title : "") ||
            "";
          const canOpenExisting = Boolean(item.taskId && item.op !== "delete");

          return (
            <li
              key={item.itemId}
              className={`rounded-md border px-2.5 py-1.5 transition ${
                checked
                  ? "border-zinc-200/80 bg-white dark:border-white/[0.08] dark:bg-white/[0.03]"
                  : "border-zinc-200/50 bg-transparent opacity-60 dark:border-white/[0.05]"
              }`}
            >
              <div className="flex items-start gap-2">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={locked}
                  onChange={() => toggleItem(item.itemId)}
                  aria-label={`Chọn thao tác ${item.title ?? item.itemId}`}
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded border-zinc-300 accent-zinc-900 disabled:opacity-50 dark:border-white/20 dark:accent-zinc-100"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10.5px] font-medium ${badge.cls}`}>
                      {item.op === "complete" && item.done === false ? "↺ Mở lại" : badge.label}
                    </span>
                    {canOpenExisting ? (
                      <button
                        type="button"
                        onClick={() => onOpenTask(item.taskId!)}
                        className="inline-flex min-w-0 items-center gap-0.5 truncate font-medium text-zinc-800 hover:text-zinc-950 hover:underline dark:text-zinc-100 dark:hover:text-white"
                      >
                        <span className="truncate">{item.title}</span>
                        <ArrowUpRight className="h-3 w-3 shrink-0 opacity-70" />
                      </button>
                    ) : (
                      <span
                        className={`truncate font-medium ${
                          item.op === "delete"
                            ? "text-zinc-500 line-through"
                            : "text-zinc-800 dark:text-zinc-100"
                        }`}
                      >
                        {item.title}
                      </span>
                    )}
                  </div>

                  {(prevSchedule || nextSchedule || reminderText || repeatLabel || pageTitle || item.reason) && (
                    <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-zinc-500 dark:text-zinc-400">
                      {(prevSchedule || nextSchedule) && (
                        <span className="inline-flex items-center gap-1">
                          <Calendar className="h-3 w-3 shrink-0" strokeWidth={1.75} />
                          {item.op === "update" && prevSchedule && nextSchedule && prevSchedule !== nextSchedule
                            ? `${prevSchedule} → ${nextSchedule}`
                            : nextSchedule || prevSchedule}
                        </span>
                      )}
                      {reminderText && (
                        <span
                          title={reminderTooltip ? `Nhắc hẹn: ${reminderTooltip}` : undefined}
                          className="inline-flex items-center gap-1 text-zinc-600 dark:text-zinc-300"
                        >
                          <Bell className="h-3 w-3 shrink-0" strokeWidth={1.75} />
                          <span className="tabular-nums">Nhắc {reminderText}</span>
                        </span>
                      )}
                      {repeatLabel && (
                        <span className="inline-flex items-center gap-1 text-zinc-600 dark:text-zinc-300">
                          <Repeat className="h-3 w-3 shrink-0" strokeWidth={1.75} />
                          {repeatLabel}
                        </span>
                      )}
                      {item.pageId && pageTitle && (
                        <button
                          type="button"
                          onClick={() => onOpenPage(item.pageId!)}
                          className="inline-flex max-w-[160px] items-center gap-1 rounded border border-zinc-200/80 bg-[#f7f7f5] px-1.5 py-0.5 text-[10.5px] font-medium text-zinc-700 transition hover:border-zinc-300 hover:bg-zinc-100 dark:border-white/[0.08] dark:bg-white/[0.05] dark:text-zinc-200 dark:hover:bg-white/[0.1]"
                        >
                          <FileText className="h-2.5 w-2.5 shrink-0 text-zinc-400" />
                          <span className="truncate">{pageTitle}</span>
                        </button>
                      )}
                      {item.reason && (
                        <span className="italic text-zinc-500 dark:text-zinc-400">
                          — {item.reason}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ul>

      {displayError && (
        <p role="alert" className="mt-2 text-[11px] text-red-600 dark:text-red-400">
          {displayError}
        </p>
      )}

      {!status && (
        <div className="mt-2.5 flex items-center gap-1.5">
          <button
            type="button"
            disabled={busy || inFlight || selectedCount === 0}
            onClick={() => void handleAcceptClick()}
            className="inline-flex items-center gap-1 rounded-md bg-zinc-900 px-3 py-1 text-xs font-medium text-white transition hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
          >
            <Check className="h-3.5 w-3.5" strokeWidth={2.2} />
            Chấp nhận ({selectedCount})
          </button>
          <button
            type="button"
            disabled={busy || inFlight}
            onClick={onReject}
            className="rounded-lg border border-zinc-200 bg-white px-3 py-1 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-transparent dark:text-zinc-300 dark:hover:bg-white/[0.06]"
          >
            Từ chối
          </button>
        </div>
      )}

      {status === "accepted" && (decision?.appliedRecords?.length ?? 0) > 0 && (
        <div className="mt-2 flex justify-end">
          <button
            type="button"
            disabled={busy || inFlight}
            onClick={() => void handleUndoClick()}
            className="inline-flex items-center gap-1 text-[11px] font-medium text-zinc-500 underline hover:text-zinc-800 disabled:opacity-50 dark:text-zinc-400 dark:hover:text-zinc-200"
          >
            <RotateCcw className="h-3 w-3" strokeWidth={1.85} />
            Hoàn tác
          </button>
        </div>
      )}
    </div>
  );
}
