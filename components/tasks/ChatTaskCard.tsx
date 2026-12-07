"use client";

import { ArrowUpRight, Bell, Calendar, FileText, Repeat, RotateCcw } from "lucide-react";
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
  UpdateTaskInput,
} from "@/src/client/MizeClient";

export interface TaskUndoApi {
  createTask: (input: CreateTaskInput) => Promise<TaskItem | null>;
  updateTask: (id: string, patch: UpdateTaskInput) => Promise<TaskItem | null>;
  toggleTask: (id: string, done: boolean) => Promise<TaskItem | null>;
  deleteTask: (id: string) => Promise<boolean>;
  getTasks?: () => TaskItem[];
  getLastError?: () => string | null;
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

/** Builds an `UpdateTaskInput` patch restoring all optional fields with explicit `null`. */
export function buildTaskRestorePatch(prevTask: TaskItem): UpdateTaskInput {
  return {
    title: prevTask.title,
    notes: prevTask.notes ?? "",
    status: prevTask.status,
    dueDate: prevTask.dueDate ?? null,
    dueTime: prevTask.dueTime ?? null,
    reminderAt: prevTask.reminderAt ?? null,
    repeat: prevTask.repeat ?? null,
    pageId: prevTask.pageId ?? null,
  };
}

export interface TaskUndoDetailResult {
  ok: boolean;
  recreatedTaskId?: string;
  succeededTaskIds?: string[];
  skippedCount?: number;
}

/** Reverses a single task mutation tool result using `TaskUndoApi`, returning recreated/succeeded IDs for redo. */
export async function undoTaskToolResultDetailed(
  toolName: string,
  result: Record<string, unknown>,
  api: TaskUndoApi,
  opts?: { continueOnMissing?: boolean }
): Promise<TaskUndoDetailResult> {
  const continueOnMissing = opts?.continueOnMissing === true;

  if (toolName === "createTask") {
    const task = asTaskItem(result.task);
    if (!task) return { ok: false };
    const ok = await api.deleteTask(task.id);
    return ok ? { ok: true, succeededTaskIds: [task.id] } : { ok: false, skippedCount: 1 };
  }

  if (toolName === "updateTask") {
    const prev = asTaskItem(result.prevTask);
    if (!prev) return { ok: false };
    const restored = await api.updateTask(prev.id, buildTaskRestorePatch(prev));
    if (!restored) return { ok: false, skippedCount: 1 };
    let skippedCount = 0;
    const spawned = asTaskItem(result.spawnedTask);
    if (spawned) {
      const deletedSpawn = await api.deleteTask(spawned.id);
      if (!deletedSpawn) {
        if (!continueOnMissing) {
          return { ok: false, succeededTaskIds: [prev.id], skippedCount: 1 };
        }
        skippedCount += 1;
      }
    }
    return {
      ok: true,
      succeededTaskIds: [prev.id],
      ...(skippedCount > 0 ? { skippedCount } : {}),
    };
  }

  if (toolName === "completeTask") {
    const prev = asTaskItem(result.prevTask);
    if (!prev) return { ok: false };
    const toggled = await api.toggleTask(prev.id, prev.status === "done");
    if (!toggled) return { ok: false, skippedCount: 1 };
    let skippedCount = 0;
    const spawned = asTaskItem(result.spawnedTask);
    if (spawned) {
      const deletedSpawn = await api.deleteTask(spawned.id);
      if (!deletedSpawn) {
        if (!continueOnMissing) {
          return { ok: false, succeededTaskIds: [prev.id], skippedCount: 1 };
        }
        skippedCount += 1;
      }
    }
    return {
      ok: true,
      succeededTaskIds: [prev.id],
      ...(skippedCount > 0 ? { skippedCount } : {}),
    };
  }

  if (toolName === "rescheduleTasks") {
    const list = Array.isArray(result.prevTasks) ? result.prevTasks : [];
    const prevItems = list.map(asTaskItem).filter((t): t is TaskItem => t !== null);
    if (prevItems.length === 0) return { ok: false };
    const succeededTaskIds: string[] = [];
    let skippedCount = 0;
    for (const prev of prevItems) {
      const updated = await api.updateTask(prev.id, buildTaskRestorePatch(prev));
      if (updated) {
        succeededTaskIds.push(prev.id);
      } else {
        skippedCount += 1;
        if (!continueOnMissing) {
          return { ok: false, succeededTaskIds, skippedCount };
        }
      }
    }
    return {
      ok: skippedCount === 0 && succeededTaskIds.length > 0,
      succeededTaskIds,
      ...(skippedCount > 0 ? { skippedCount } : {}),
    };
  }

  if (toolName === "deleteTask") {
    const prev = asTaskItem(result.prevTask);
    if (!prev) return { ok: false };
    const restored = await api.createTask({
      title: prev.title,
      dueDate: prev.dueDate,
      dueTime: prev.dueTime,
      reminderAt: prev.reminderAt,
      ...(prev.repeat ? { repeat: prev.repeat } : {}),
      pageId: prev.pageId,
      notes: prev.notes,
    });
    if (!restored) return { ok: false, skippedCount: 1 };
    if (prev.status === "done") {
      await api.updateTask(restored.id, { status: "done" });
    }
    return { ok: true, recreatedTaskId: restored.id, succeededTaskIds: [prev.id] };
  }

  return { ok: false };
}

/** Reverses a single task mutation tool result using `TaskUndoApi`. */
export async function undoTaskToolResult(
  toolName: string,
  result: Record<string, unknown>,
  api: TaskUndoApi
): Promise<boolean> {
  const res = await undoTaskToolResultDetailed(toolName, result, api);
  return res.ok;
}

export interface ChatTaskCardProps {
  invocation: ChatToolInvocation;
  pages: Record<string, PageMeta>;
  undone: boolean;
  busy: boolean;
  onOpenTask: (taskId: string) => void;
  onOpenPage: (pageId: string) => void;
  onUndo: (invocation: ChatToolInvocation) => void;
}

export function ChatTaskCard({
  invocation,
  pages,
  undone,
  busy,
  onOpenTask,
  onOpenPage,
  onUndo,
}: ChatTaskCardProps) {
  if (invocation.state !== "result") return null;
  const r = asRecord(invocation.result);
  if (!r || typeof r.error === "string" || r.needsConfirm === true) return null;

  const today = todayYmd();

  if (invocation.toolName === "rescheduleTasks") {
    const updatedList = (Array.isArray(r.updated) ? r.updated : [])
      .map(asTaskItem)
      .filter((t): t is TaskItem => t !== null);
    const prevList = Array.isArray(r.prevTasks) ? r.prevTasks : [];
    const count = typeof r.count === "number" ? r.count : updatedList.length;
    if (count === 0) return null;
    const targetDate = typeof r.targetDate === "string" ? r.targetDate : "";
    const targetLabel = targetDate ? formatShortDateLabel(targetDate, today) : "";
    const targetTime = typeof r.targetTime === "string" ? r.targetTime : "";
    const maxVisible = 5;
    const canUndo = !undone && prevList.length > 0;

    return (
      <div
        role="group"
        aria-label="Kết quả dời lịch công việc"
        className="rounded-lg border border-zinc-200/90 bg-[#fafaf8] px-3 py-2 text-xs dark:border-white/[0.09] dark:bg-[#19191d]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 rounded bg-zinc-200/75 px-1.5 py-0.5 text-[11px] font-medium text-zinc-800 dark:bg-white/[0.08] dark:text-zinc-200">
              Đã dời {count} việc
            </span>
            {(targetLabel || targetTime) && (
              <span className="truncate font-medium text-zinc-800 dark:text-zinc-100">
                → {[targetLabel, targetTime].filter(Boolean).join(" · ")}
              </span>
            )}
          </div>
          {undone ? (
            <span className="shrink-0 text-[11px] text-zinc-400">Đã hoàn tác</span>
          ) : (
            canUndo && (
              <button
                type="button"
                disabled={busy}
                onClick={() => onUndo(invocation)}
                className="inline-flex shrink-0 items-center gap-1 text-zinc-500 underline hover:text-zinc-800 disabled:opacity-45 dark:text-zinc-400 dark:hover:text-zinc-200"
              >
                <RotateCcw className="h-3 w-3" strokeWidth={1.75} />
                <span>Hoàn tác</span>
              </button>
            )
          )}
        </div>

        {updatedList.length > 0 && (
          <ul className="mt-1.5 space-y-1 text-[11.5px] text-zinc-600 dark:text-zinc-300">
            {updatedList.slice(0, maxVisible).map((task) => (
              <li key={task.id} className="truncate">
                <button
                  type="button"
                  disabled={undone}
                  onClick={() => onOpenTask(task.id)}
                  className="inline-flex max-w-full items-center gap-1 truncate text-left hover:text-zinc-950 hover:underline disabled:no-underline dark:hover:text-white"
                >
                  <span>•</span>
                  <span className="truncate">{task.title}</span>
                </button>
              </li>
            ))}
            {updatedList.length > maxVisible && (
              <li className="text-[11px] text-zinc-400">
                …và {updatedList.length - maxVisible} việc khác
              </li>
            )}
          </ul>
        )}
      </div>
    );
  }

  const isDelete = invocation.toolName === "deleteTask";
  const task = isDelete ? asTaskItem(r.prevTask) : asTaskItem(r.task);
  if (!task) return null;

  let badgeLabel = "Đã cập nhật";
  let badgeClass =
    "bg-zinc-200/75 text-zinc-800 dark:bg-white/[0.08] dark:text-zinc-200";
  if (invocation.toolName === "createTask") {
    badgeLabel = "Đã tạo việc";
    badgeClass =
      "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300";
  } else if (invocation.toolName === "completeTask") {
    badgeLabel = task.status === "done" ? "Đã hoàn thành" : "Đã mở lại";
    badgeClass =
      task.status === "done"
        ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300"
        : "bg-zinc-200/75 text-zinc-700 dark:bg-white/[0.08] dark:text-zinc-300";
  } else if (isDelete) {
    badgeLabel = "Đã xóa việc";
    badgeClass = "bg-red-50 text-red-700 dark:bg-red-950/50 dark:text-red-300";
  }

  const dateText = task.dueDate ? formatShortDateLabel(task.dueDate, today) : "";
  const dateTimeText = [dateText, task.dueTime].filter(Boolean).join(" · ");
  const reminderText = task.reminderAt
    ? formatReminderLocalDateTime(task.reminderAt)
    : "";
  const reminderTooltip = task.reminderAt
    ? formatReminderLocalTooltip(task.reminderAt)
    : "";
  const repeatLabel = formatTaskRepeatLabel(task.repeat);
  const pageTitle =
    (typeof r.pageTitle === "string" && r.pageTitle.trim()) ||
    (task.pageId ? pages[task.pageId]?.title : "") ||
    "";
  const canOpenTask = !isDelete;
  const hasUndoPayload =
    invocation.toolName === "createTask" || asTaskItem(r.prevTask) !== null;

  return (
    <div
      role="group"
      aria-label="Kết quả thao tác công việc"
      className="rounded-lg border border-zinc-200/90 bg-[#fafaf8] px-3 py-2 text-xs dark:border-white/[0.09] dark:bg-[#19191d]"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium ${badgeClass}`}>
            {badgeLabel}
          </span>
          {canOpenTask ? (
            <button
              type="button"
              onClick={() => onOpenTask(task.id)}
              className="inline-flex min-w-0 items-center gap-1 truncate font-semibold text-zinc-800 hover:text-zinc-950 hover:underline dark:text-zinc-100 dark:hover:text-white"
            >
              <span className="truncate">{task.title}</span>
              <ArrowUpRight className="h-3 w-3 shrink-0 opacity-70" />
            </button>
          ) : (
            <span
              className={
                undone
                  ? "truncate font-semibold text-zinc-700 dark:text-zinc-200"
                  : "truncate font-semibold text-zinc-400 line-through"
              }
            >
              {task.title}
            </span>
          )}
        </div>
        {undone ? (
          <span className="shrink-0 text-[11px] text-zinc-400">Đã hoàn tác</span>
        ) : (
          hasUndoPayload && (
            <button
              type="button"
              disabled={busy}
              onClick={() => onUndo(invocation)}
              className="inline-flex shrink-0 items-center gap-1 text-zinc-500 underline hover:text-zinc-800 disabled:opacity-45 dark:text-zinc-400 dark:hover:text-zinc-200"
            >
              <RotateCcw className="h-3 w-3" strokeWidth={1.75} />
              <span>Hoàn tác</span>
            </button>
          )
        )}
      </div>

      {(dateTimeText || reminderText || repeatLabel || (task.pageId && pageTitle)) && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-500 dark:text-zinc-400">
          {dateTimeText && (
            <span className="inline-flex items-center gap-1 rounded border border-zinc-200/80 bg-white px-1.5 py-0.5 dark:border-white/[0.08] dark:bg-white/[0.04]">
              <Calendar className="h-3 w-3 shrink-0" strokeWidth={1.75} />
              <span>{dateTimeText}</span>
            </span>
          )}
          {reminderText && (
            <span
              title={reminderTooltip ? `Nhắc hẹn: ${reminderTooltip}` : undefined}
              className="inline-flex items-center gap-1 rounded border border-zinc-200/80 bg-white px-1.5 py-0.5 dark:border-white/[0.08] dark:bg-white/[0.04]"
            >
              <Bell className="h-3 w-3 shrink-0" strokeWidth={1.75} />
              <span className="tabular-nums">Nhắc {reminderText}</span>
            </span>
          )}
          {repeatLabel && (
            <span className="inline-flex items-center gap-1 rounded border border-zinc-200/80 bg-white px-1.5 py-0.5 text-zinc-600 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-300">
              <Repeat className="h-3 w-3 shrink-0" strokeWidth={1.75} />
              <span>{repeatLabel}</span>
            </span>
          )}
          {task.pageId && pageTitle && (
            <button
              type="button"
              onClick={() => onOpenPage(task.pageId as string)}
              className="inline-flex max-w-full items-center gap-1 rounded border border-zinc-200/80 bg-white px-1.5 py-0.5 text-zinc-700 transition hover:border-zinc-300 hover:bg-zinc-50 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
            >
              <FileText className="h-3 w-3 shrink-0 text-zinc-500 dark:text-zinc-400" strokeWidth={1.75} />
              <span className="truncate">{pageTitle}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
