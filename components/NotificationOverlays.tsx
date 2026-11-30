"use client";

import { useEffect } from "react";
import { Bell, Check, Clock, X } from "lucide-react";
import { computeSnoozeIso, formatReminderRelative } from "@/lib/notifications/sound";
import { useNotifications } from "@/store/useNotifications";
import { usePages } from "@/store/usePages";
import { useTasks } from "@/store/useTasks";
import {
  ReminderTargetChip,
  formatReminderLocalTime,
  resolveReminderTargetLabel,
} from "./NotificationBell";

export function handleMissedPopupEscapeKey(
  key: string,
  closeMissedPopup: () => Promise<void> | void
): boolean {
  if (key !== "Escape") return false;
  void closeMissedPopup();
  return true;
}

export function NotificationOverlays() {
  const liveToasts = useNotifications((s) => s.liveToasts);
  const missedPopup = useNotifications((s) => s.missedPopup);
  const dismissToast = useNotifications((s) => s.dismissToast);
  const snooze = useNotifications((s) => s.snooze);
  const dismiss = useNotifications((s) => s.dismiss);
  const dismissAll = useNotifications((s) => s.dismissAll);
  const closeMissedPopup = useNotifications((s) => s.closeMissedPopup);
  const openTarget = useNotifications((s) => s.openTarget);
  const pages = usePages((s) => s.pages);
  const tasks = useTasks((s) => s.tasks);

  useEffect(() => {
    if (missedPopup.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (handleMissedPopupEscapeKey(e.key, closeMissedPopup)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [missedPopup.length, closeMissedPopup]);

  if (liveToasts.length === 0 && missedPopup.length === 0) {
    return null;
  }

  return (
    <>
      {liveToasts.length > 0 && (
        <div
          aria-live="polite"
          aria-label="Thông báo nhắc hẹn"
          className="fixed top-14 right-4 z-30 flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2"
        >
          {liveToasts.map((item) => {
            const localTime = formatReminderLocalTime(item.fireAt);
            const targetLabel = resolveReminderTargetLabel(item, pages, tasks);

            return (
              <div
                key={item.id}
                role="status"
                className="animate-pop-in rounded-xl border border-zinc-200/90 bg-white/95 p-3 shadow-popover backdrop-blur-md dark:border-white/[0.1] dark:bg-[#18181b]/95"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                    <Bell className="h-3.5 w-3.5 shrink-0 text-amber-500" strokeWidth={1.75} />
                    <span>{localTime ? `Đến giờ nhắc · ${localTime}` : "Đến giờ nhắc"}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => dismissToast(item.id)}
                    aria-label="Đóng thông báo"
                    title="Ẩn thông báo"
                    className="flex h-5 w-5 items-center justify-center rounded text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-white/[0.08] dark:hover:text-zinc-200"
                  >
                    <X className="h-3.5 w-3.5" strokeWidth={1.75} />
                  </button>
                </div>

                <p className="mt-1.5 text-[13px] font-semibold leading-snug text-zinc-900 dark:text-zinc-100">
                  {item.title}
                </p>
                {item.body && (
                  <p className="mt-0.5 line-clamp-2 text-xs text-zinc-500 dark:text-zinc-400">
                    {item.body}
                  </p>
                )}

                {targetLabel && (
                  <ReminderTargetChip
                    item={item}
                    label={targetLabel}
                    onOpen={openTarget}
                  />
                )}

                <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void snooze(item.id, computeSnoozeIso("15m"))}
                    className="rounded-md border border-zinc-200/90 bg-white px-2 py-1 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-100 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
                  >
                    +15p
                  </button>
                  <button
                    type="button"
                    onClick={() => void snooze(item.id, computeSnoozeIso("60m"))}
                    className="rounded-md border border-zinc-200/90 bg-white px-2 py-1 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-100 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
                  >
                    +1 giờ
                  </button>
                  <button
                    type="button"
                    onClick={() => void snooze(item.id, computeSnoozeIso("tomorrow9am"))}
                    className="rounded-md border border-zinc-200/90 bg-white px-2 py-1 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-100 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
                  >
                    Ngày mai
                  </button>
                  <button
                    type="button"
                    onClick={() => void dismiss(item.id)}
                    className="ml-auto inline-flex items-center gap-1 rounded-md bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-zinc-800 dark:bg-indigo-500 dark:hover:bg-indigo-400"
                  >
                    <Check className="h-3 w-3" strokeWidth={2.25} />
                    <span>Đã xem</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {missedPopup.length > 0 && (
        <div
          className="fixed inset-0 z-40 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
          onClick={() => void closeMissedPopup()}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Nhắc hẹn đã qua giờ"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (handleMissedPopupEscapeKey(e.key, closeMissedPopup)) {
                e.preventDefault();
                e.stopPropagation();
              }
            }}
            className="flex max-h-[82vh] w-full max-w-md animate-pop-in flex-col rounded-2xl border border-zinc-200/90 bg-white p-5 shadow-popover dark:border-white/[0.1] dark:bg-[#18181b]"
          >
            <div className="flex items-center justify-between border-b border-zinc-100 pb-3 dark:border-white/[0.08]">
              <div className="flex items-center gap-2">
                <Bell className="h-4 w-4 shrink-0 text-amber-500" strokeWidth={1.75} />
                <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                  Bạn có {missedPopup.length} nhắc hẹn đã qua giờ
                </h2>
              </div>
              <button
                type="button"
                onClick={() => void closeMissedPopup()}
                aria-label="Đóng"
                title="Đóng"
                className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-white/[0.08] dark:hover:text-zinc-200"
              >
                <X className="h-4 w-4" strokeWidth={1.75} />
              </button>
            </div>

            <ul className="mt-3 flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-1">
              {missedPopup.map((item) => {
                const localTime = formatReminderLocalTime(item.fireAt);
                const relative = formatReminderRelative(item.fireAt);
                const timeMeta = [localTime, relative].filter(Boolean).join(" · ");
                const targetLabel = resolveReminderTargetLabel(item, pages, tasks);

                return (
                  <li
                    key={item.id}
                    className="rounded-xl border border-amber-200/80 bg-amber-50/40 p-3 dark:border-amber-900/50 dark:bg-amber-950/20"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">
                          {item.title}
                        </p>
                        {item.body && (
                          <p className="mt-0.5 line-clamp-2 text-xs text-zinc-500 dark:text-zinc-400">
                            {item.body}
                          </p>
                        )}
                        {timeMeta && (
                          <p className="mt-1 flex items-center gap-1 text-[11px] text-amber-700 dark:text-amber-300">
                            <Clock className="h-3 w-3 shrink-0" strokeWidth={1.75} />
                            <span>{timeMeta}</span>
                          </p>
                        )}
                        {targetLabel && (
                          <ReminderTargetChip
                            item={item}
                            label={targetLabel}
                            onOpen={openTarget}
                          />
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={() => void snooze(item.id, computeSnoozeIso("15m"))}
                          className="rounded-md border border-zinc-200/90 bg-white px-2 py-1 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-100 dark:border-white/[0.1] dark:bg-white/[0.05] dark:text-zinc-200 dark:hover:bg-white/[0.09]"
                        >
                          +15p
                        </button>
                        <button
                          type="button"
                          onClick={() => void dismiss(item.id)}
                          aria-label="Đã xem"
                          title="Đã xem"
                          className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-zinc-200/90 bg-white text-emerald-600 transition hover:bg-emerald-50 dark:border-white/[0.1] dark:bg-white/[0.05] dark:text-emerald-400 dark:hover:bg-emerald-950/50"
                        >
                          <Check className="h-3.5 w-3.5" strokeWidth={2.25} />
                        </button>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>

            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-zinc-100 pt-3 dark:border-white/[0.08]">
              <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                Đóng (✕) vẫn giữ chưa đọc trong hộp chuông
              </span>
              <button
                type="button"
                onClick={() => void dismissAll()}
                className="rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-zinc-800 dark:bg-indigo-500 dark:hover:bg-indigo-400"
              >
                Đã xem tất cả
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
