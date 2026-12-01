"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Bell, Check, Clock, ExternalLink, FileText } from "lucide-react";
import { computeSnoozeIso, formatReminderRelative } from "@/lib/notifications/sound";
import type { PageMeta } from "@/lib/pages/types";
import type { ReminderItem, TaskItem } from "@/src/client/MizeClient";
import { useNotifications } from "@/store/useNotifications";
import { usePages } from "@/store/usePages";
import { useTasks } from "@/store/useTasks";

export function formatUnreadBadgeCount(count: number): string | null {
  if (count <= 0) return null;
  return count > 9 ? "9+" : String(count);
}

export function formatReminderLocalTime(fireAtIso: string): string {
  const ms = Date.parse(fireAtIso);
  if (Number.isNaN(ms)) return "";
  return new Date(ms).toLocaleTimeString("vi-VN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function resolveReminderTargetLabel(
  item: ReminderItem,
  pages: Record<string, PageMeta>,
  tasks?: TaskItem[]
): string | null {
  if (!item.targetKind || !item.targetId) return null;
  if (item.targetKind === "page") {
    return pages[item.targetId]?.title || "Mở trang";
  }
  const task = tasks?.find((t) => t.id === item.targetId);
  return task?.title.trim() || "Mở công việc";
}

export interface BellAnchorRect {
  bottom: number;
  right: number;
}

export interface BellPopoverPosition {
  top: number;
  right: number;
}

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

export function computeBellPopoverPosition(
  anchor: BellAnchorRect,
  viewport: { width: number; height: number },
  gap = 8,
  margin = 12
): BellPopoverPosition {
  const maxTop = Math.max(margin, viewport.height - margin - 120);
  const top = Math.min(maxTop, Math.max(margin, Math.round(anchor.bottom + gap)));
  const maxRight = Math.max(margin, viewport.width - margin);
  const right = Math.min(
    maxRight,
    Math.max(margin, Math.round(viewport.width - anchor.right))
  );
  return { top, right };
}

export function shouldCloseBellOnMouseDown(
  target: Node | null,
  container: { contains: (node: Node | null) => boolean } | null,
  popover: { contains: (node: Node | null) => boolean } | null
): boolean {
  if (!target) return false;
  return !container?.contains(target) && !popover?.contains(target);
}

export function handleBellEscapeKey(key: string, close: () => void): boolean {
  if (key !== "Escape") return false;
  close();
  return true;
}

export function ReminderTargetChip({
  item,
  label,
  onOpen,
}: {
  item: ReminderItem;
  label: string;
  onOpen: (item: ReminderItem) => void;
}) {
  const isPage = item.targetKind === "page";
  return (
    <button
      type="button"
      onClick={() => onOpen(item)}
      className="mt-1.5 inline-flex max-w-full items-center gap-1 rounded-md border border-zinc-200/80 bg-zinc-50 px-1.5 py-0.5 text-[11px] font-medium text-zinc-700 transition hover:border-indigo-300 hover:bg-indigo-50/70 hover:text-indigo-700 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:border-indigo-500/40 dark:hover:bg-indigo-500/15 dark:hover:text-indigo-300"
    >
      {isPage ? (
        <FileText className="h-3 w-3 shrink-0 text-zinc-400" strokeWidth={1.75} />
      ) : (
        <ExternalLink className="h-3 w-3 shrink-0 text-zinc-400" strokeWidth={1.75} />
      )}
      <span className="truncate">{label}</span>
    </button>
  );
}

export function NotificationBell({ size = "sm" }: { size?: "sm" | "md" }) {
  const unread = useNotifications((s) => s.unread);
  const scheduled = useNotifications((s) => s.scheduled);
  const bellOpen = useNotifications((s) => s.bellOpen);
  const setBellOpen = useNotifications((s) => s.setBellOpen);
  const snooze = useNotifications((s) => s.snooze);
  const dismiss = useNotifications((s) => s.dismiss);
  const dismissAll = useNotifications((s) => s.dismissAll);
  const openTarget = useNotifications((s) => s.openTarget);
  const pages = usePages((s) => s.pages);
  const tasks = useTasks((s) => s.tasks);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [mounted, setMounted] = useState(false);
  const [popoverPos, setPopoverPos] = useState<BellPopoverPosition>({
    top: 44,
    right: 16,
  });
  const badgeLabel = formatUnreadBadgeCount(unread.length);

  useEffect(() => {
    setMounted(true);
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (!bellOpen || typeof window === "undefined") return;
    const updatePosition = () => {
      const triggerEl = triggerRef.current;
      if (!triggerEl) return;
      const rect = triggerEl.getBoundingClientRect();
      setPopoverPos(
        computeBellPopoverPosition(
          { bottom: rect.bottom, right: rect.right },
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
  }, [bellOpen]);

  useEffect(() => {
    if (!bellOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (
        shouldCloseBellOnMouseDown(
          e.target as Node | null,
          containerRef.current,
          popoverRef.current
        )
      ) {
        setBellOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (useNotifications.getState().missedPopup.length > 0) return;
      if (handleBellEscapeKey(e.key, () => setBellOpen(false))) {
        e.stopPropagation();
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [bellOpen, setBellOpen]);

  const sizeCls = size === "md" ? "h-8 w-8" : "h-7 w-7";

  const popoverOverlay = bellOpen ? (
    <>
      <div
        className="fixed inset-0 z-30"
        aria-hidden="true"
        onClick={() => setBellOpen(false)}
      />
      <div
        ref={popoverRef}
        role="dialog"
        aria-label="Thông báo nhắc hẹn"
        style={{ top: `${popoverPos.top}px`, right: `${popoverPos.right}px` }}
        className="fixed z-40 w-80 max-w-[calc(100vw-2rem)] animate-pop-in overflow-hidden rounded-xl border border-zinc-200/90 bg-white shadow-popover dark:border-white/[0.1] dark:bg-[#18181b]"
      >
            <div className="flex items-center justify-between border-b border-zinc-100 px-3.5 py-2.5 dark:border-white/[0.07]">
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                  Nhắc hẹn
                </span>
                {unread.length > 0 && (
                  <span className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:bg-amber-500/20 dark:text-amber-300">
                    {unread.length}
                  </span>
                )}
              </div>
              {unread.length > 0 && (
                <button
                  type="button"
                  onClick={() => void dismissAll()}
                  className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-indigo-600 transition hover:bg-indigo-50 dark:text-indigo-400 dark:hover:bg-indigo-950/50"
                >
                  Đã xem hết
                </button>
              )}
            </div>

            {unread.length === 0 ? (
              <div className="px-4 py-6 text-center">
                <Bell
                  className="mx-auto h-5 w-5 text-zinc-300 dark:text-zinc-600"
                  strokeWidth={1.5}
                />
                <p className="mt-1.5 text-xs font-medium text-zinc-600 dark:text-zinc-300">
                  Không có nhắc hẹn chưa đọc
                </p>
                {scheduled.length > 0 && (
                  <p className="mt-1 text-[11px] text-zinc-400 dark:text-zinc-500">
                    Có {scheduled.length} nhắc hẹn sắp tới
                  </p>
                )}
              </div>
            ) : (
              <ul className="max-h-80 divide-y divide-zinc-100 overflow-y-auto dark:divide-white/[0.06]">
                {unread.map((item) => {
                  const localTime = formatReminderLocalTime(item.fireAt);
                  const relative = formatReminderRelative(item.fireAt);
                  const timeMeta = [relative, localTime].filter(Boolean).join(" · ");
                  const targetLabel = resolveReminderTargetLabel(item, pages, tasks);

                  return (
                    <li
                      key={item.id}
                      className="px-3.5 py-2.5 transition hover:bg-zinc-50/70 dark:hover:bg-white/[0.03]"
                    >
                      <p className="text-[12.5px] font-medium leading-snug text-zinc-900 dark:text-zinc-100">
                        {item.title}
                      </p>
                      {item.body && (
                        <p className="mt-0.5 truncate text-[11.5px] text-zinc-500 dark:text-zinc-400">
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
                      <div className="mt-2 flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => void snooze(item.id, computeSnoozeIso("15m"))}
                          className="rounded-md border border-zinc-200/90 bg-white px-2 py-0.5 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-100 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
                        >
                          +15p
                        </button>
                        <button
                          type="button"
                          onClick={() => void snooze(item.id, computeSnoozeIso("60m"))}
                          className="rounded-md border border-zinc-200/90 bg-white px-2 py-0.5 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-100 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
                        >
                          +1h
                        </button>
                        <button
                          type="button"
                          onClick={() => void dismiss(item.id)}
                          aria-label="Đã xem"
                          title="Đã xem"
                          className="ml-auto inline-flex h-6 w-6 items-center justify-center rounded-md border border-zinc-200/90 bg-white text-emerald-600 transition hover:bg-emerald-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-emerald-400 dark:hover:bg-emerald-950/50"
                        >
                          <Check className="h-3 w-3" strokeWidth={2.25} />
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </>
  ) : null;

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setBellOpen(!bellOpen)}
        aria-label={
          unread.length > 0
            ? `Thông báo nhắc hẹn (${unread.length} chưa đọc)`
            : "Thông báo nhắc hẹn"
        }
        aria-expanded={bellOpen}
        title="Thông báo nhắc hẹn"
        className={`relative flex ${sizeCls} items-center justify-center rounded-md transition ${
          bellOpen
            ? "bg-zinc-100 text-zinc-900 dark:bg-white/[0.08] dark:text-zinc-100"
            : unread.length > 0
              ? "text-zinc-700 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-200 dark:hover:bg-white/[0.06] dark:hover:text-zinc-100"
              : "text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-zinc-100"
        }`}
      >
        <Bell className="h-3.5 w-3.5" strokeWidth={1.75} />
        {badgeLabel !== null && (
          <span
            data-testid="notification-unread-badge"
            className="absolute -right-0.5 -top-0.5 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-amber-500 px-1 text-[10px] font-semibold leading-none text-white ring-2 ring-white dark:ring-[#141416]"
          >
            {badgeLabel}
          </span>
        )}
      </button>
      {popoverOverlay &&
        (mounted && typeof document !== "undefined"
          ? createPortal(popoverOverlay, document.body)
          : popoverOverlay)}
    </div>
  );
}
