"use client";

import { Bell } from "lucide-react";
import {
  addDaysYmd,
  formatReminderLeadOffsetLabel,
  isLocalDateTimeInPast,
  parseYmd,
  todayYmd,
} from "@/lib/tasks/selectors";

export interface ReminderDateTimeFieldsProps {
  enabled: boolean;
  reminderDate: string;
  reminderTime: string;
  dueDate?: string;
  today?: string;
  compact?: boolean;
  toggleLabelOn?: string;
  toggleLabelOff?: string;
  showPastWarning?: boolean;
  now?: Date;
  onToggle: () => void;
  onChangeDate: (nextYmd: string) => void;
  onChangeTime: (nextTimeHm: string) => void;
  onSelectPreset?: (nextYmd: string) => void;
}

export function ReminderDateTimeFields({
  enabled,
  reminderDate,
  reminderTime,
  dueDate,
  today,
  compact = false,
  toggleLabelOn = "Nhắc hẹn",
  toggleLabelOff = "Nhắc hẹn",
  showPastWarning = true,
  now,
  onToggle,
  onChangeDate,
  onChangeTime,
  onSelectPreset,
}: ReminderDateTimeFieldsProps) {
  const toggleBtnCls = `inline-flex items-center gap-1 rounded-md border px-2 ${
    compact ? "py-1 sm:py-0.5" : "py-1"
  } text-[11px] font-medium transition ${
    enabled
      ? "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-300"
      : "border-zinc-200/80 bg-white text-zinc-600 hover:bg-zinc-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
  }`;

  if (!enabled) {
    return (
      <button
        type="button"
        aria-pressed={false}
        title="Bấm để bật nhắc hẹn"
        onClick={onToggle}
        className={toggleBtnCls}
      >
        <Bell className="h-3 w-3 shrink-0" strokeWidth={1.75} />
        <span>{toggleLabelOff}</span>
      </button>
    );
  }

  const effectiveNow = now ?? new Date();
  const resolvedToday =
    today && parseYmd(today) ? today : todayYmd(effectiveNow);
  const validDueDate = dueDate && parseYmd(dueDate) ? dueDate : "";
  const prevDay = validDueDate ? addDaysYmd(validDueDate, -1) : "";
  const showPrevDayPreset =
    Boolean(prevDay) && (prevDay >= resolvedToday || reminderDate === prevDay);
  const offsetLabel = validDueDate
    ? formatReminderLeadOffsetLabel(reminderDate, validDueDate)
    : null;
  const isPast =
    showPastWarning &&
    Boolean(reminderDate.trim() && reminderTime.trim()) &&
    isLocalDateTimeInPast(reminderDate, reminderTime, effectiveNow);

  const inputCls = `min-w-0 max-w-full rounded-md border border-zinc-200/90 bg-white px-2 py-1 text-base text-zinc-800 outline-none transition focus:border-zinc-400 focus:ring-2 focus:ring-zinc-900/10 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-100 dark:focus:border-white/30 dark:focus:ring-white/10 ${
    compact ? "sm:py-0.5 sm:text-[11px]" : "sm:text-xs"
  }`;

  const presetCls = (active: boolean) =>
    `rounded-md border px-2 py-0.5 text-[10.5px] font-medium transition ${
      active
        ? "border-zinc-400 bg-zinc-200/70 text-zinc-900 dark:border-white/25 dark:bg-white/[0.12] dark:text-zinc-100"
        : "border-zinc-200/80 bg-white text-zinc-600 hover:bg-zinc-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
    }`;

  const handlePreset = (targetYmd: string) => {
    if (onSelectPreset) {
      onSelectPreset(targetYmd);
    } else {
      onChangeDate(targetYmd);
    }
  };

  return (
    <div className="w-full basis-full rounded-lg border border-zinc-200/80 bg-white/80 p-2 dark:border-white/[0.08] dark:bg-white/[0.03]">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <button
          type="button"
          aria-pressed={true}
          title="Bấm để tắt nhắc hẹn"
          onClick={onToggle}
          className={toggleBtnCls}
        >
          <Bell className="h-3 w-3 shrink-0" strokeWidth={1.75} />
          <span>{toggleLabelOn}</span>
        </button>

        {offsetLabel && (
          <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-[10.5px] font-medium text-zinc-600 dark:bg-white/[0.08] dark:text-zinc-300">
            {offsetLabel}
          </span>
        )}
      </div>

      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        <input
          type="date"
          aria-label="Ngày nhắc hẹn"
          value={reminderDate}
          onChange={(e) => onChangeDate(e.target.value)}
          className={inputCls}
        />
        <input
          type="time"
          aria-label="Giờ nhắc hẹn"
          value={reminderTime}
          onChange={(e) => onChangeTime(e.target.value)}
          className={inputCls}
        />
      </div>

      {validDueDate && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1">
          <button
            type="button"
            onClick={() => handlePreset(validDueDate)}
            className={presetCls(reminderDate === validDueDate)}
          >
            Cùng ngày
          </button>
          {showPrevDayPreset && (
            <button
              type="button"
              onClick={() => handlePreset(prevDay)}
              className={presetCls(reminderDate === prevDay)}
            >
              Trước 1 ngày
            </button>
          )}
        </div>
      )}

      {isPast && (
        <p className="mt-1.5 text-[10.5px] font-medium text-amber-700 dark:text-amber-300">
          Mốc nhắc đã qua
        </p>
      )}
    </div>
  );
}
