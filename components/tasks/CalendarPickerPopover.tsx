"use client";

import type { RefObject } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { parseYmd } from "@/lib/tasks/selectors";

const MONTH_SHORT_LABELS = [
  "Th1",
  "Th2",
  "Th3",
  "Th4",
  "Th5",
  "Th6",
  "Th7",
  "Th8",
  "Th9",
  "Th10",
  "Th11",
  "Th12",
] as const;

export function buildYearGrid(anchorYear: number): number[] {
  const safeYear = Number.isInteger(anchorYear) ? anchorYear : new Date().getFullYear();
  const start = Math.floor(safeYear / 12) * 12;
  return Array.from({ length: 12 }, (_, idx) => start + idx);
}

export function computeCalendarPickerPosition(
  anchor: { bottom: number; left: number },
  viewport: { width: number; height: number },
  popoverWidth = 272,
  gap = 8,
  margin = 12
): { top: number; left: number } {
  const maxTop = Math.max(margin, viewport.height - margin - 240);
  const top = Math.min(maxTop, Math.max(margin, Math.round(anchor.bottom + gap)));
  const maxLeft = Math.max(margin, viewport.width - popoverWidth - margin);
  const left = Math.min(maxLeft, Math.max(margin, Math.round(anchor.left)));
  return { top, left };
}

export function CalendarPickerPopover({
  open,
  mounted,
  popoverRef,
  pickerPos,
  pickerView,
  pickerYear,
  year,
  monthIndex0,
  today,
  todayYear,
  todayMonth0,
  calendarDate,
  onClose,
  onStepYear,
  onToggleView,
  onSelectMonth,
  onSelectYear,
  onSelectDate,
}: {
  open: boolean;
  mounted: boolean;
  popoverRef: RefObject<HTMLDivElement>;
  pickerPos: { top: number; left: number };
  pickerView: "months" | "years";
  pickerYear: number;
  year: number;
  monthIndex0: number;
  today: string;
  todayYear: number;
  todayMonth0: number;
  calendarDate: string;
  onClose: () => void;
  onStepYear: (delta: number) => void;
  onToggleView: () => void;
  onSelectMonth: (monthIndex0: number) => void;
  onSelectYear: (targetYear: number) => void;
  onSelectDate: (ymd: string) => void;
}) {
  if (!open) return null;

  const yearGrid = buildYearGrid(pickerYear);

  const overlay = (
    <>
      <div className="fixed inset-0 z-20" aria-hidden="true" onClick={onClose} />
      <div
        ref={popoverRef}
        role="dialog"
        aria-label="Chọn tháng và năm"
        style={{ top: `${pickerPos.top}px`, left: `${pickerPos.left}px` }}
        className="fixed z-20 w-[272px] max-w-[calc(100vw-2rem)] animate-pop-in rounded-xl border border-zinc-200/90 bg-white p-3 shadow-popover dark:border-white/[0.1] dark:bg-[#18181b]"
      >
        <div className="flex items-center justify-between gap-1 pb-2.5">
          <button
            type="button"
            aria-label={pickerView === "months" ? "Năm trước" : "12 năm trước"}
            onClick={() => onStepYear(pickerView === "months" ? -1 : -12)}
            className="flex h-8 w-8 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100 sm:h-7 sm:w-7"
          >
            <ChevronLeft className="h-3.5 w-3.5" strokeWidth={1.75} />
          </button>

          <button
            type="button"
            onClick={onToggleView}
            aria-label={
              pickerView === "months"
                ? `Chọn năm (${pickerYear})`
                : "Quay lại chọn tháng"
            }
            className="rounded-md px-2.5 py-1 text-xs font-semibold text-zinc-800 transition hover:bg-zinc-100 dark:text-zinc-100 dark:hover:bg-white/[0.08]"
          >
            {pickerView === "months"
              ? pickerYear
              : `${yearGrid[0]} – ${yearGrid[yearGrid.length - 1]}`}
          </button>

          <button
            type="button"
            aria-label={pickerView === "months" ? "Năm sau" : "12 năm sau"}
            onClick={() => onStepYear(pickerView === "months" ? 1 : 12)}
            className="flex h-8 w-8 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100 sm:h-7 sm:w-7"
          >
            <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.75} />
          </button>
        </div>

        {pickerView === "months" ? (
          <div className="grid grid-cols-3 gap-1.5">
            {MONTH_SHORT_LABELS.map((label, idx) => {
              const isSelectedMonth = pickerYear === year && idx === monthIndex0;
              const isCurrentMonth = pickerYear === todayYear && idx === todayMonth0;
              return (
                <button
                  key={label}
                  type="button"
                  aria-label={`Tháng ${idx + 1}`}
                  aria-pressed={isSelectedMonth}
                  onClick={() => onSelectMonth(idx)}
                  className={`relative flex h-9 items-center justify-center rounded-lg text-xs font-medium transition sm:h-8 ${
                    isSelectedMonth
                      ? "bg-zinc-900 font-semibold text-white dark:bg-zinc-100 dark:text-zinc-900"
                      : "border border-zinc-200/70 bg-white text-zinc-700 hover:border-zinc-300 hover:bg-zinc-50 dark:border-white/[0.08] dark:bg-white/[0.03] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
                  }`}
                >
                  <span>{label}</span>
                  {isCurrentMonth && !isSelectedMonth && (
                    <span
                      aria-hidden="true"
                      className="absolute bottom-1 h-1 w-1 rounded-full bg-zinc-700 dark:bg-zinc-300"
                    />
                  )}
                </button>
              );
            })}
          </div>
        ) : (
          <div className="grid grid-cols-3 gap-1.5">
            {yearGrid.map((y) => {
              const isSelectedYear = y === pickerYear;
              const isCurrentYear = y === todayYear;
              return (
                <button
                  key={y}
                  type="button"
                  aria-pressed={isSelectedYear}
                  onClick={() => onSelectYear(y)}
                  className={`relative flex h-9 items-center justify-center rounded-lg text-xs font-medium transition sm:h-8 ${
                    isSelectedYear
                      ? "bg-zinc-900 font-semibold text-white dark:bg-zinc-100 dark:text-zinc-900"
                      : "border border-zinc-200/70 bg-white text-zinc-700 hover:border-zinc-300 hover:bg-zinc-50 dark:border-white/[0.08] dark:bg-white/[0.03] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
                  }`}
                >
                  <span>{y}</span>
                  {isCurrentYear && !isSelectedYear && (
                    <span
                      aria-hidden="true"
                      className="absolute bottom-1 h-1 w-1 rounded-full bg-zinc-700 dark:bg-zinc-300"
                    />
                  )}
                </button>
              );
            })}
          </div>
        )}

        <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-zinc-100 pt-2.5 dark:border-white/[0.07]">
          <input
            type="date"
            aria-label="Nhảy tới ngày"
            value={calendarDate}
            onChange={(e) => {
              const nextYmd = e.target.value;
              if (parseYmd(nextYmd)) {
                onSelectDate(nextYmd);
                onClose();
              }
            }}
            className="min-w-0 flex-1 rounded-md border border-zinc-200/90 bg-white px-2 py-1 text-base text-zinc-700 outline-none focus:border-zinc-400 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:focus:border-white/30 sm:text-[11px]"
          />
          <button
            type="button"
            onClick={() => {
              onSelectDate(today);
              onClose();
            }}
            className="shrink-0 rounded-md border border-zinc-200/80 bg-zinc-50 px-2.5 py-1.5 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-100 dark:border-white/[0.1] dark:bg-white/[0.05] dark:text-zinc-200 dark:hover:bg-white/[0.1] sm:px-2 sm:py-1"
          >
            Hôm nay
          </button>
        </div>
      </div>
    </>
  );

  return mounted && typeof document !== "undefined" ? createPortal(overlay, document.body) : overlay;
}
