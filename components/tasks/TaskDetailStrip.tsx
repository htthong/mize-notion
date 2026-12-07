"use client";

import { useEffect, useMemo, useState } from "react";
import { ExternalLink, Repeat, Trash2, X } from "lucide-react";
import type { PageMeta } from "@/lib/pages/types";
import {
  addDaysYmd,
  defaultReminderTimeForDate,
  formatShortDayMonth,
  localDateTimeToUtcIso,
  syncReminderOnDueDateChange,
  todayYmd,
  toggleReminderFieldState,
  utcIsoToLocalDateAndTime,
} from "@/lib/tasks/selectors";
import type { TaskItem, TaskRepeat, UpdateTaskInput } from "@/src/client/MizeClient";
import { usePages } from "@/store/usePages";
import { useTasks } from "@/store/useTasks";
import { useWorkspaceView } from "@/store/useWorkspaceView";
import { ReminderDateTimeFields } from "./ReminderDateTimeFields";

export function sortedPagesList(pages: Record<string, PageMeta>): PageMeta[] {
  return Object.values(pages).sort((a, b) => a.title.localeCompare(b.title, "vi"));
}

export function resolveReminderUtcIso(
  reminderDate: string | undefined,
  dueDate: string | undefined,
  enabled: boolean,
  timeHm: string,
  fallbackYmd: string = todayYmd()
): string | undefined {
  if (!enabled) return undefined;
  const targetYmd = reminderDate?.trim() || dueDate?.trim() || fallbackYmd;
  return localDateTimeToUtcIso(targetYmd, timeHm.trim()) ?? undefined;
}

export interface TaskDetailDraft {
  title: string;
  dueDate: string;
  dueTime: string;
  reminderEnabled: boolean;
  reminderDate: string;
  reminderTime: string;
  repeat?: TaskRepeat | "";
  pageId: string;
  notes: string;
}

export function buildTaskDetailSavePatch(
  draft: TaskDetailDraft,
  fallbackToday: string = todayYmd()
): UpdateTaskInput {
  const cleanDate = draft.dueDate.trim();
  const cleanTime = draft.dueTime.trim();
  const cleanPage = draft.pageId.trim();
  const cleanReminderDate = draft.reminderDate.trim();
  const reminderIso = resolveReminderUtcIso(
    cleanReminderDate || undefined,
    cleanDate || undefined,
    draft.reminderEnabled,
    draft.reminderTime,
    fallbackToday
  );

  return {
    title: draft.title.trim(),
    dueDate: cleanDate ? cleanDate : null,
    dueTime: cleanTime ? cleanTime : null,
    reminderAt: reminderIso ?? null,
    ...(draft.repeat !== undefined ? { repeat: draft.repeat ? draft.repeat : null } : {}),
    pageId: cleanPage ? cleanPage : null,
    notes: draft.notes,
  };
}

export function draftFromTask(task: TaskItem, today: string): TaskDetailDraft {
  const reminderLocal = task.reminderAt
    ? utcIsoToLocalDateAndTime(task.reminderAt)
    : null;
  const reminderDate = reminderLocal?.ymd ?? task.dueDate ?? today;
  return {
    title: task.title,
    dueDate: task.dueDate ?? "",
    dueTime: task.dueTime ?? "",
    reminderEnabled: Boolean(task.reminderAt),
    reminderDate,
    reminderTime: reminderLocal?.timeHm ?? defaultReminderTimeForDate(reminderDate),
    repeat: task.repeat ?? "",
    pageId: task.pageId ?? "",
    notes: task.notes ?? "",
  };
}

export interface VirtualOccurrenceStripContext {
  occurrenceDate: string;
  sourceDueDate?: string;
  onJumpToSourceDate?: () => void;
}

export interface TaskDetailStripProps {
  task: TaskItem;
  virtualOccurrenceContext?: VirtualOccurrenceStripContext;
  onClose: () => void;
  onDeleted?: () => void;
}

export function TaskDetailStrip({
  task,
  virtualOccurrenceContext,
  onClose,
  onDeleted,
}: TaskDetailStripProps) {
  const pages = usePages((s) => s.pages);
  const updateTask = useTasks((s) => s.updateTask);
  const deleteTask = useTasks((s) => s.deleteTask);

  const today = todayYmd();
  const tomorrow = addDaysYmd(today, 1);

  const [draft, setDraft] = useState<TaskDetailDraft>(() => draftFromTask(task, today));
  const [reminderDateManuallyEdited, setReminderDateManuallyEdited] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setDraft(draftFromTask(task, todayYmd()));
    setReminderDateManuallyEdited(false);
  }, [task.id, task.updated]);

  const pageOptions = useMemo(() => sortedPagesList(pages), [pages]);
  const hasMissingPage = Boolean(draft.pageId && !pages[draft.pageId]);

  const handleSave = async () => {
    if (!draft.title.trim() || busy) return;
    setBusy(true);
    try {
      const existingReminderYmd = task.reminderAt
        ? utcIsoToLocalDateAndTime(task.reminderAt)?.ymd
        : undefined;
      await updateTask(
        task.id,
        buildTaskDetailSavePatch(draft, existingReminderYmd ?? todayYmd())
      );
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const ok = await deleteTask(task.id);
      if (ok) {
        onDeleted?.();
        onClose();
      }
    } finally {
      setBusy(false);
    }
  };

  const setDraftDate = (nextDate: string) => {
    const currentToday = todayYmd();
    const synced = syncReminderOnDueDateChange(
      {
        enabled: draft.reminderEnabled,
        reminderDate: draft.reminderDate,
        reminderTime: draft.reminderTime,
        dueDate: draft.dueDate,
      },
      nextDate,
      {
        today: currentToday,
        reminderDateManuallyEdited,
        preserveWhenUndated: true,
      }
    );
    setDraft((d) => ({
      ...d,
      dueDate: nextDate,
      reminderDate: synced.reminderDate,
      reminderTime: synced.reminderTime,
    }));
    if (!draft.reminderEnabled) {
      setReminderDateManuallyEdited(false);
    }
  };

  const handleToggleReminder = () => {
    const toggled = toggleReminderFieldState(
      {
        enabled: draft.reminderEnabled,
        reminderDate: draft.reminderDate,
        reminderTime: draft.reminderTime,
        customized: reminderDateManuallyEdited,
      },
      draft.dueDate,
      todayYmd()
    );
    setDraft((d) => ({
      ...d,
      reminderEnabled: toggled.enabled,
      reminderDate: toggled.reminderDate,
      reminderTime: toggled.reminderTime,
    }));
    setReminderDateManuallyEdited(toggled.customized);
  };

  const openLinkedPage = () => {
    if (!draft.pageId) return;
    usePages.getState().select(draft.pageId);
    useWorkspaceView.getState().openPage();
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("mize:open-main-view"));
    }
  };

  const fieldCls =
    "rounded-md border border-zinc-200/90 bg-white px-2 py-1 text-xs text-zinc-800 outline-none transition focus:border-zinc-400 focus:ring-2 focus:ring-zinc-900/10 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-100 dark:focus:border-white/30 dark:focus:ring-white/10";

  const presetCls = (active: boolean) =>
    `rounded-md border px-2 py-1 text-[11px] font-medium transition ${
      active
        ? "border-zinc-400 bg-zinc-200/70 text-zinc-900 dark:border-white/25 dark:bg-white/[0.12] dark:text-zinc-100"
        : "border-zinc-200/80 bg-white text-zinc-600 hover:bg-zinc-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
    }`;

  return (
    <div
      role="region"
      aria-label={`Chi tiết việc: ${task.title}`}
      className="mt-1.5 rounded-xl border border-zinc-200/90 bg-zinc-50/70 p-3 dark:border-white/[0.08] dark:bg-white/[0.03]"
    >
      {virtualOccurrenceContext && (
        <div className="mb-2.5 flex flex-col gap-1.5 rounded-lg border border-dashed border-zinc-300/90 bg-white/80 px-2.5 py-2 text-[11px] text-zinc-600 dark:border-white/[0.12] dark:bg-white/[0.04] dark:text-zinc-300">
          <div className="flex items-start gap-1.5 leading-snug">
            <Repeat className="mt-0.5 h-3 w-3 shrink-0 text-zinc-400" strokeWidth={1.85} />
            <span>Kỳ lặp dự kiến — chỉnh sửa sẽ áp dụng cho chuỗi lặp gốc.</span>
          </div>
          {virtualOccurrenceContext.sourceDueDate &&
            virtualOccurrenceContext.onJumpToSourceDate && (
              <button
                type="button"
                onClick={virtualOccurrenceContext.onJumpToSourceDate}
                className="self-start rounded-md border border-zinc-300/90 bg-white px-2 py-1 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-100 dark:border-white/[0.14] dark:bg-white/[0.06] dark:text-zinc-200 dark:hover:bg-white/[0.1]"
              >
                Về kỳ hiện tại ({formatShortDayMonth(virtualOccurrenceContext.sourceDueDate)})
              </button>
            )}
        </div>
      )}

      <div className="flex items-center gap-2">
        <input
          value={draft.title}
          onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void handleSave();
            }
          }}
          placeholder="Tên công việc"
          aria-label="Tiêu đề công việc"
          className={`min-w-0 flex-1 font-medium ${fieldCls}`}
        />
        <button
          type="button"
          onClick={onClose}
          aria-label="Đóng chi tiết"
          title="Đóng"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-200/70 hover:text-zinc-700 dark:hover:bg-white/[0.08] dark:hover:text-zinc-200"
        >
          <X className="h-3.5 w-3.5" strokeWidth={1.75} />
        </button>
      </div>

      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => setDraftDate(today)}
          className={presetCls(draft.dueDate === today)}
        >
          Hôm nay
        </button>
        <button
          type="button"
          onClick={() => setDraftDate(tomorrow)}
          className={presetCls(draft.dueDate === tomorrow)}
        >
          Ngày mai
        </button>
        <input
          type="date"
          aria-label="Ngày hạn"
          value={draft.dueDate}
          onChange={(e) => setDraftDate(e.target.value)}
          className={fieldCls}
        />
        <button
          type="button"
          onClick={() => setDraftDate("")}
          className="rounded-md px-2 py-1 text-[11px] font-medium text-zinc-500 transition hover:bg-zinc-200/60 hover:text-zinc-800 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-200"
        >
          Xóa ngày
        </button>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-2">
        <label className="inline-flex items-center gap-1.5 text-[11px] text-zinc-500 dark:text-zinc-400">
          <span>Giờ</span>
          <input
            type="time"
            aria-label="Giờ dự kiến"
            value={draft.dueTime}
            onChange={(e) => setDraft((d) => ({ ...d, dueTime: e.target.value }))}
            className={fieldCls}
          />
        </label>
        {draft.dueTime && (
          <button
            type="button"
            onClick={() => setDraft((d) => ({ ...d, dueTime: "" }))}
            aria-label="Xóa giờ"
            className="rounded px-1.5 py-0.5 text-[11px] text-zinc-500 transition hover:bg-zinc-200/60 dark:text-zinc-400 dark:hover:bg-white/[0.08]"
          >
            Xóa giờ
          </button>
        )}

        <label className="inline-flex items-center gap-1 text-[11px] text-zinc-500 dark:text-zinc-400">
          <Repeat className="h-3 w-3 shrink-0" strokeWidth={1.75} />
          <select
            aria-label="Lặp lại"
            value={draft.repeat ?? ""}
            onChange={(e) =>
              setDraft((d) => ({
                ...d,
                repeat: (e.target.value as TaskRepeat | "") || "",
              }))
            }
            className={fieldCls}
          >
            <option value="">Không lặp</option>
            <option value="daily">Hằng ngày</option>
            <option value="weekdays">Ngày làm việc (T2–T6)</option>
            <option value="weekly">Hằng tuần</option>
          </select>
        </label>
      </div>

      <div className="mt-2">
        <ReminderDateTimeFields
          enabled={draft.reminderEnabled}
          reminderDate={draft.reminderDate}
          reminderTime={draft.reminderTime}
          dueDate={draft.dueDate || undefined}
          today={today}
          toggleLabelOn="Tắt nhắc hẹn"
          toggleLabelOff="Bật nhắc hẹn"
          showPastWarning={task.status === "todo"}
          onToggle={handleToggleReminder}
          onChangeDate={(nextYmd) => {
            setDraft((d) => ({ ...d, reminderDate: nextYmd }));
            setReminderDateManuallyEdited(true);
          }}
          onChangeTime={(nextTime) =>
            setDraft((d) => ({ ...d, reminderTime: nextTime }))
          }
          onSelectPreset={(nextYmd) => {
            setDraft((d) => ({ ...d, reminderDate: nextYmd }));
            setReminderDateManuallyEdited(false);
          }}
        />
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <select
          aria-label="Trang liên kết"
          value={draft.pageId}
          onChange={(e) => setDraft((d) => ({ ...d, pageId: e.target.value }))}
          className={`min-w-0 flex-1 ${fieldCls}`}
        >
          <option value="">Không gắn trang</option>
          {hasMissingPage && (
            <option value={draft.pageId}>
              Trang không còn tồn tại ({draft.pageId})
            </option>
          )}
          {pageOptions.map((p) => (
            <option key={p.id} value={p.id}>
              {p.title}
            </option>
          ))}
        </select>
        {draft.pageId && pages[draft.pageId] && (
          <button
            type="button"
            onClick={openLinkedPage}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-zinc-200/80 bg-white px-2 py-1 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
          >
            <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
            <span>Mở trang</span>
          </button>
        )}
      </div>

      <textarea
        rows={2}
        aria-label="Ghi chú công việc"
        value={draft.notes}
        onChange={(e) => setDraft((d) => ({ ...d, notes: e.target.value }))}
        placeholder="Ghi chú thêm…"
        className={`mt-2 w-full resize-y ${fieldCls}`}
      />

      <div className="mt-2.5 flex items-center justify-between gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleDelete()}
          className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-red-600 transition hover:bg-red-50 disabled:opacity-50 dark:text-red-400 dark:hover:bg-red-950/50"
        >
          <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
          <span>Xóa việc</span>
        </button>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-zinc-200/80 bg-white px-2.5 py-1 text-xs font-medium text-zinc-600 transition hover:bg-zinc-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
          >
            Đóng
          </button>
          <button
            type="button"
            disabled={busy || !draft.title.trim()}
            onClick={() => void handleSave()}
            className="rounded-md bg-zinc-900 px-3 py-1 text-xs font-medium text-white transition hover:bg-zinc-800 disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
          >
            Lưu
          </button>
        </div>
      </div>
    </div>
  );
}
