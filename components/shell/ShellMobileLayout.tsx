"use client";

import type { ReactNode } from "react";
import { CalendarDays, CheckSquare, ChevronLeft, FileText, FolderTree, Search, Settings, Sparkles } from "lucide-react";
import { useEdgeSwipeBack } from "@/lib/mobile/useEdgeSwipeBack";
import { useKeyboardVisible } from "@/lib/mobile/useKeyboardVisible";
import { getPlatformCapabilities } from "@/src/client";
import { useMobileIntent } from "@/store/useMobileIntent";
import { hasValidBackHistory, usePages } from "@/store/usePages";
import type { WorkspaceViewKind } from "@/store/useWorkspaceView";
import { Chat } from "../Chat";
import type { SettingsTab } from "../SettingsDialog";
import type { TemplatePickerRequest } from "../TemplatePickerModal";
import { Tree } from "../Tree";
import { WindowControls } from "../WindowControls";
import {
  hasActiveBackOverlay,
  resetAiNotificationThreadOnClose,
  syncAiNotificationThreadOnOpen,
  triggerInAppBack,
  type MobileTab,
} from "./shellLifecycle";

export function ShellMobileLayout({
  mobileTab,
  workspaceView,
  hasCurrentPage,
  mainViewTitle,
  showWindowControls,
  forceWindowControls,
  unreadBadge,
  unreadCount,
  aiBackgroundBusy,
  mainContent,
  overlays,
  onSetMobileTab,
  onSelectTasksView,
  onOpenPalette,
  onOpenSettings,
  onOpenTemplatePicker,
}: {
  mobileTab: MobileTab;
  workspaceView: WorkspaceViewKind;
  hasCurrentPage: boolean;
  mainViewTitle: string;
  showWindowControls: boolean;
  forceWindowControls?: boolean;
  unreadBadge: string | null;
  unreadCount: number;
  aiBackgroundBusy: boolean;
  mainContent: ReactNode;
  overlays: ReactNode;
  onSetMobileTab: (tab: MobileTab) => void;
  onSelectTasksView: (view: "today" | "calendar") => void;
  onOpenPalette: () => void;
  onOpenSettings: (tab: SettingsTab) => void;
  onOpenTemplatePicker: (req?: TemplatePickerRequest) => void;
}) {
  const { keyboardOpen } = useKeyboardVisible(true);
  const backExitHintVisible = useMobileIntent((s) => s.backExitHintVisible);
  const isWeb = getPlatformCapabilities().isWeb;

  const edgeSwipe = useEdgeSwipeBack({
    enabled: true,
    canGoBack: () => {
      if (mobileTab !== "tree" || hasActiveBackOverlay()) return true;
      const st = usePages.getState();
      return hasValidBackHistory(st.pages, st.currentId, st.history);
    },
    onSwipeBack: () => {
      triggerInAppBack();
    },
  });

  // Merge Editor & AI headers when real mobile chrome is active (single 44px bar, zero stacked double headers).
  // Always keep outer header when: forceWindowControls/desktop test mode, Tree/Tasks/Welcome views, or legacy Today/Calendar under page tab.
  const showOuterHeader =
    showWindowControls ||
    (mobileTab !== "ai" &&
      (mobileTab === "tree" ||
        mobileTab === "tasks" ||
        workspaceView !== "page" ||
        !hasCurrentPage));

  const headerTitle =
    mobileTab === "tree"
      ? "Cây trang"
      : mobileTab === "ai"
        ? "Trợ lý AI"
        : mobileTab === "tasks"
          ? workspaceView === "calendar"
            ? "Lịch"
            : "Hôm nay"
          : mainViewTitle;

  return (
    <div className="safe-pt safe-px flex h-dvh w-full flex-col overflow-x-hidden bg-white dark:bg-[#141416]">
      {showOuterHeader && (
        <header
          data-tauri-drag-region={showWindowControls ? true : undefined}
          className={`flex h-11 shrink-0 select-none items-center justify-between border-b border-zinc-200/60 bg-white/95 ${showWindowControls ? "pl-3 pr-0" : "px-3"} dark:border-white/[0.06] dark:bg-[#141416]/95`}
        >
          <div
            data-tauri-drag-region={showWindowControls ? true : undefined}
            className="flex items-center gap-1.5"
          >
            <span className="pointer-events-none flex h-5 w-5 items-center justify-center rounded-md bg-zinc-900 text-[10px] font-semibold text-white dark:bg-zinc-100 dark:text-zinc-900">
              M
            </span>
            <span className="pointer-events-none text-xs font-semibold tracking-tight text-zinc-700 dark:text-zinc-200">
              Mize
            </span>
          </div>
          <span
            data-tauri-drag-region={showWindowControls ? true : undefined}
            className="min-w-0 flex-1 truncate px-2 text-center text-[13px] font-medium text-zinc-800 dark:text-zinc-100"
          >
            {headerTitle}
          </span>
          <div className="flex items-center gap-1">
            {mobileTab === "tasks" && (
              <div className="mr-1 inline-flex rounded-lg border border-zinc-200/80 bg-zinc-100/70 p-0.5 text-[11px] dark:border-white/[0.08] dark:bg-white/[0.05]">
                <button
                  type="button"
                  onClick={() => onSelectTasksView("today")}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium ${
                    workspaceView !== "calendar"
                      ? "bg-white text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100"
                      : "text-zinc-500 dark:text-zinc-400"
                  }`}
                >
                  <CheckSquare className="h-3 w-3" />
                  Hôm nay
                </button>
                <button
                  type="button"
                  onClick={() => onSelectTasksView("calendar")}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium ${
                    workspaceView === "calendar"
                      ? "bg-white text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100"
                      : "text-zinc-500 dark:text-zinc-400"
                  }`}
                >
                  <CalendarDays className="h-3 w-3" />
                  Lịch
                </button>
              </div>
            )}
            <button
              type="button"
              onClick={onOpenPalette}
              aria-label="Tìm nhanh"
              className="flex h-10 w-10 items-center justify-center rounded-md text-zinc-600 dark:text-zinc-300"
            >
              <Search className="h-4 w-4" strokeWidth={1.75} />
            </button>
            <button
              type="button"
              onClick={() => onOpenSettings("general")}
              aria-label="Cài đặt"
              className="flex h-10 w-10 items-center justify-center rounded-md text-zinc-600 dark:text-zinc-300"
            >
              <Settings className="h-4 w-4" strokeWidth={1.75} />
            </button>
          </div>
          {showWindowControls && <WindowControls showDivider forceShow={forceWindowControls} />}
        </header>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {mobileTab === "tree" && (
          <div className="flex h-full flex-col bg-[#f7f7f5] pt-2 dark:bg-[#101012]">
            <Tree
              onSelect={() => {
                usePages.getState().clearHistory();
                onSetMobileTab("page");
              }}
              onNavigateView={() => onSetMobileTab("tasks")}
              onOpenTemplatePicker={onOpenTemplatePicker}
            />
          </div>
        )}
        {(mobileTab === "page" || mobileTab === "tasks") && mainContent}
        {mobileTab === "ai" && (
          <div className="flex h-full flex-col bg-white dark:bg-[#141416]">
            <Chat onClose={() => onSetMobileTab("tree")} />
          </div>
        )}
      </div>

      {!keyboardOpen && (
        <nav
          aria-label="Điều hướng di động"
          className="safe-bottom-bar grid shrink-0 grid-cols-4 border-t border-zinc-200/70 bg-white/95 pt-1 text-[11px] dark:border-white/[0.07] dark:bg-[#101012]/95"
        >
          {(
            [
              { id: "tree", label: "Cây", Icon: FolderTree },
              { id: "page", label: "Trang", Icon: FileText },
              { id: "tasks", label: "Việc", Icon: CheckSquare },
              { id: "ai", label: "AI", Icon: Sparkles },
            ] as const
          ).map(({ id, label, Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => {
                if (id === "ai") {
                  syncAiNotificationThreadOnOpen(unreadCount > 0);
                } else if (mobileTab === "ai") {
                  resetAiNotificationThreadOnClose();
                }
                onSetMobileTab(id);
              }}
              aria-current={mobileTab === id ? "page" : undefined}
              className={`flex min-h-[44px] flex-col items-center justify-center gap-0.5 font-medium transition ${
                mobileTab === id
                  ? "font-semibold text-zinc-900 dark:text-zinc-100"
                  : "text-zinc-500 dark:text-zinc-400"
              }`}
            >
              <span className="relative inline-flex items-center justify-center">
                <Icon className="h-4 w-4" strokeWidth={mobileTab === id ? 2 : 1.75} />
                {id === "ai" && unreadBadge ? (
                  <span className="absolute -right-3 -top-1.5 inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-red-500 px-1 text-[10px] font-semibold leading-none text-white">
                    {unreadBadge}
                  </span>
                ) : (
                  id === "ai" &&
                  aiBackgroundBusy &&
                  mobileTab !== "ai" && (
                    <span className="absolute -right-2 -top-0.5 inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
                  )
                )}
              </span>
              <span>{label}</span>
            </button>
          ))}
        </nav>
      )}

      {edgeSwipe.active && (
        <div
          aria-hidden="true"
          style={{
            top: `${Math.max(88, Math.min(edgeSwipe.touchY - 20, 520))}px`,
            transform: `translate3d(${Math.round(edgeSwipe.progress * 26 - 8)}px, 0, 0) scale(${(0.85 + edgeSwipe.progress * 0.15).toFixed(2)})`,
            opacity: Math.min(1, 0.35 + edgeSwipe.progress * 0.65),
          }}
          className={`pointer-events-none fixed left-0 z-50 flex h-10 w-10 items-center justify-center rounded-r-full border border-l-0 shadow-popover transition-colors ${
            edgeSwipe.ready
              ? "border-zinc-800 bg-zinc-900 text-white dark:border-zinc-200 dark:bg-zinc-100 dark:text-zinc-900"
              : "border-zinc-200/90 bg-white/95 text-zinc-700 dark:border-white/[0.12] dark:bg-[#1b1b1f]/95 dark:text-zinc-200"
          }`}
        >
          <ChevronLeft className="h-5 w-5" strokeWidth={2.1} />
        </div>
      )}

      {backExitHintVisible && (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none fixed bottom-20 left-1/2 z-50 -translate-x-1/2 rounded-full bg-zinc-900/95 px-4 py-2 text-xs font-medium text-white shadow-popover dark:bg-zinc-100 dark:text-zinc-900"
        >
          {isWeb ? "Vuốt hoặc nhấn Back lần nữa để thoát" : "Nhấn Back lần nữa để thoát"}
        </div>
      )}

      {overlays}
    </div>
  );
}
