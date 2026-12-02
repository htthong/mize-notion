"use client";

import { Sparkles, X } from "lucide-react";
import { formatReminderPreviewLine } from "@/lib/notifications/format";
import type { AiLauncherPreview } from "@/store/useNotifications";
import type { WorkspaceViewKind } from "@/store/useWorkspaceView";
import { Chat } from "../Chat";
import {
  dismissAiLauncherPreview,
  shouldHideChatForCapture,
} from "./shellLifecycle";

export function ShellFloatingAi({
  rightOpen,
  aiExpanded,
  captureActive,
  workspaceView,
  aiBackgroundBusy,
  aiLauncherPreview,
  unreadBadge,
  onOpenAiToNotifications,
  onToggleRight,
  onCloseAi,
  onToggleExpand,
}: {
  rightOpen: boolean;
  aiExpanded: boolean;
  captureActive: boolean;
  workspaceView: WorkspaceViewKind;
  aiBackgroundBusy: boolean;
  aiLauncherPreview: AiLauncherPreview;
  unreadBadge: string | null;
  onOpenAiToNotifications: () => void;
  onToggleRight: () => void;
  onCloseAi: () => void;
  onToggleExpand: () => void;
}) {
  if (!rightOpen) {
    const previewText = aiLauncherPreview.latest
      ? formatReminderPreviewLine(aiLauncherPreview.latest)
      : "";
    const extraCount =
      aiLauncherPreview.unreadCount > 1 ? aiLauncherPreview.unreadCount - 1 : 0;

    return (
      <div className="fixed bottom-5 right-6 z-20 flex items-center gap-2">
        {aiLauncherPreview.showBubble && aiLauncherPreview.latest && (
          <div className="flex max-w-[260px] items-center gap-1.5 rounded-full border border-red-200/90 bg-white/95 py-1.5 pl-2.5 pr-1.5 text-xs shadow-[0_10px_30px_-8px_rgba(239,68,68,0.35)] backdrop-blur-md dark:border-red-500/35 dark:bg-[#1c1c21]/95">
            <button
              type="button"
              onClick={onOpenAiToNotifications}
              title={previewText}
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left font-medium text-zinc-800 transition hover:text-red-600 dark:text-zinc-100 dark:hover:text-red-300"
            >
              <span className="h-2 w-2 shrink-0 rounded-full bg-red-500" />
              <span className="truncate">{previewText}</span>
              {extraCount > 0 && (
                <span className="shrink-0 rounded-full bg-red-50 px-1.5 py-0.5 text-[10px] font-semibold text-red-600 dark:bg-red-500/20 dark:text-red-300">
                  +{extraCount}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={dismissAiLauncherPreview}
              aria-label="Ẩn xem trước thông báo"
              title="Ẩn xem trước"
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-white/[0.1] dark:hover:text-zinc-200"
            >
              <X className="h-3 w-3" strokeWidth={2} />
            </button>
          </div>
        )}

        <button
          type="button"
          onClick={() => {
            if (aiLauncherPreview.unreadCount > 0) {
              onOpenAiToNotifications();
            } else {
              onToggleRight();
            }
          }}
          aria-label={
            unreadBadge
              ? `Mở Thông báo nhắc hẹn (${aiLauncherPreview.unreadCount} chưa đọc)`
              : aiBackgroundBusy
                ? "Mở Trợ lý AI (đang trả lời nền)"
                : "Mở Trợ lý AI"
          }
          title={
            unreadBadge
              ? `Có ${aiLauncherPreview.unreadCount} nhắc hẹn mới — bấm để mở trong Mize AI`
              : aiBackgroundBusy
                ? "Mize AI đang trả lời… (Ctrl/Cmd+J)"
                : "Trợ lý AI (Ctrl/Cmd+J)"
          }
          className="group relative flex h-11 w-11 items-center justify-center rounded-full bg-gradient-to-br from-indigo-500 via-violet-500 to-purple-600 text-white shadow-[0_8px_24px_-4px_rgba(99,102,241,0.5)] ring-1 ring-white/25 transition-all duration-200 hover:scale-105 hover:shadow-[0_12px_28px_-4px_rgba(99,102,241,0.65)] active:scale-95 dark:ring-white/15"
        >
          <Sparkles className="h-5 w-5" strokeWidth={1.85} />
          {unreadBadge ? (
            <span
              data-testid="ai-unread-badge"
              className="absolute -right-1 -top-1 flex h-5 min-w-[20px] items-center justify-center rounded-full bg-red-500 px-1 text-[10px] font-bold leading-none text-white ring-2 ring-white dark:ring-[#141416]"
            >
              {unreadBadge}
            </span>
          ) : (
            aiBackgroundBusy && (
              <span
                aria-hidden="true"
                className="absolute right-0.5 top-0.5 flex h-3 w-3 items-center justify-center"
              >
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-300 opacity-75" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-400 ring-2 ring-white dark:ring-[#16161a]" />
              </span>
            )
          )}
          {!aiLauncherPreview.showBubble && (
            <span className="pointer-events-none absolute right-14 whitespace-nowrap rounded-lg border border-zinc-200/80 bg-white/95 px-2.5 py-1 text-[11.5px] font-medium text-zinc-700 opacity-0 shadow-soft backdrop-blur-md transition-opacity duration-150 group-hover:opacity-100 dark:border-white/[0.1] dark:bg-[#1c1c21]/95 dark:text-zinc-200">
              {unreadBadge
                ? `${aiLauncherPreview.unreadCount} nhắc hẹn mới`
                : aiBackgroundBusy
                  ? "Mize AI đang trả lời… · Ctrl+J"
                  : "Mize AI · Ctrl+J"}
            </span>
          )}
        </button>
      </div>
    );
  }

  const captureOverlayActive = shouldHideChatForCapture(captureActive, workspaceView);
  return (
    <section
      aria-label="Trợ lý AI"
      aria-hidden={captureOverlayActive}
      className={`fixed bottom-5 right-6 z-20 flex animate-pop-in flex-col overflow-hidden rounded-2xl border border-zinc-200/90 bg-white/95 shadow-[0_20px_60px_-12px_rgba(0,0,0,0.22)] backdrop-blur-xl transition-[width] duration-200 dark:border-white/[0.1] dark:bg-[#16161a]/95 dark:shadow-[0_24px_64px_-12px_rgba(0,0,0,0.65)] ${
        aiExpanded
          ? "h-[min(740px,calc(100vh-4.5rem))] w-[560px] max-w-[calc(100vw-2rem)]"
          : "h-[min(600px,calc(100vh-5rem))] w-[410px] max-w-[calc(100vw-2rem)]"
      } ${captureOverlayActive ? "pointer-events-none invisible opacity-0" : ""}`}
    >
      <Chat onClose={onCloseAi} expanded={aiExpanded} onToggleExpand={onToggleExpand} />
    </section>
  );
}
