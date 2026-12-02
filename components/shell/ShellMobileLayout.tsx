"use client";

import type { ReactNode } from "react";
import { Search, Settings } from "lucide-react";
import { Chat } from "../Chat";
import type { SettingsTab } from "../SettingsDialog";
import type { TemplatePickerRequest } from "../TemplatePickerModal";
import { Tree } from "../Tree";
import { WindowControls } from "../WindowControls";
import {
  resetAiNotificationThreadOnClose,
  syncAiNotificationThreadOnOpen,
  type MobileTab,
} from "./shellLifecycle";

export function ShellMobileLayout({
  mobileTab,
  mainViewTitle,
  showWindowControls,
  forceWindowControls,
  unreadBadge,
  unreadCount,
  aiBackgroundBusy,
  mainContent,
  overlays,
  onSetMobileTab,
  onOpenPalette,
  onOpenSettings,
  onOpenTemplatePicker,
}: {
  mobileTab: MobileTab;
  mainViewTitle: string;
  showWindowControls: boolean;
  forceWindowControls?: boolean;
  unreadBadge: string | null;
  unreadCount: number;
  aiBackgroundBusy: boolean;
  mainContent: ReactNode;
  overlays: ReactNode;
  onSetMobileTab: (tab: MobileTab) => void;
  onOpenPalette: () => void;
  onOpenSettings: (tab: SettingsTab) => void;
  onOpenTemplatePicker: (req?: TemplatePickerRequest) => void;
}) {
  return (
    <div className="flex h-screen w-full flex-col overflow-x-hidden bg-white dark:bg-[#141416]">
      <header
        data-tauri-drag-region
        className={`flex h-11 shrink-0 select-none items-center justify-between border-b border-zinc-200/60 bg-white/95 ${showWindowControls ? "pl-3 pr-0" : "px-3"} dark:border-white/[0.06] dark:bg-[#141416]/95`}
      >
        <div data-tauri-drag-region className="flex items-center gap-1.5">
          <span className="pointer-events-none flex h-5 w-5 items-center justify-center rounded-md bg-zinc-900 text-[10px] font-semibold text-white dark:bg-zinc-100 dark:text-zinc-900">
            M
          </span>
          <span className="pointer-events-none text-xs font-semibold tracking-tight text-zinc-700 dark:text-zinc-200">
            Mize
          </span>
        </div>
        <span
          data-tauri-drag-region
          className="min-w-0 flex-1 truncate px-2 text-center text-[13px] font-medium text-zinc-800 dark:text-zinc-100"
        >
          {mobileTab === "tree" ? "Cây trang" : mobileTab === "ai" ? "Trợ lý AI" : mainViewTitle}
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onOpenPalette}
            aria-label="Tìm nhanh"
            className="flex h-8 w-8 items-center justify-center rounded-md text-zinc-600 dark:text-zinc-300"
          >
            <Search className="h-4 w-4" strokeWidth={1.75} />
          </button>
          <button
            type="button"
            onClick={() => onOpenSettings("general")}
            aria-label="Cài đặt"
            className="flex h-8 w-8 items-center justify-center rounded-md text-zinc-600 dark:text-zinc-300"
          >
            <Settings className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>
        {showWindowControls && <WindowControls showDivider forceShow={forceWindowControls} />}
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {mobileTab === "tree" && (
          <div className="flex h-full flex-col bg-[#f7f7f5] pt-2 dark:bg-[#101012]">
            <Tree
              onSelect={() => onSetMobileTab("page")}
              onNavigateView={() => onSetMobileTab("page")}
              onOpenTemplatePicker={onOpenTemplatePicker}
            />
          </div>
        )}
        {mobileTab === "page" && mainContent}
        {mobileTab === "ai" && (
          <div className="flex h-full flex-col bg-white dark:bg-[#141416]">
            <Chat />
          </div>
        )}
      </div>
      <nav
        aria-label="Điều hướng di động"
        className="grid shrink-0 grid-cols-3 border-t border-zinc-200/70 bg-white/95 text-xs dark:border-white/[0.07] dark:bg-[#101012]/95"
      >
        {(
          [
            { id: "tree", label: "Cây" },
            { id: "page", label: "Trang" },
            { id: "ai", label: "AI" },
          ] as { id: MobileTab; label: string }[]
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => {
              if (tab.id === "ai") {
                syncAiNotificationThreadOnOpen(unreadCount > 0);
              } else if (mobileTab === "ai") {
                resetAiNotificationThreadOnClose();
              }
              onSetMobileTab(tab.id);
            }}
            aria-current={mobileTab === tab.id ? "page" : undefined}
            className={`min-h-[44px] py-2 font-medium transition ${
              mobileTab === tab.id
                ? "font-semibold text-zinc-900 dark:text-zinc-100"
                : "text-zinc-500 dark:text-zinc-400"
            }`}
          >
            <span className="inline-flex items-center gap-1">
              <span>{tab.label}</span>
              {tab.id === "ai" && unreadBadge ? (
                <span className="inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-red-500 px-1 text-[10px] font-semibold leading-none text-white">
                  {unreadBadge}
                </span>
              ) : (
                tab.id === "ai" &&
                aiBackgroundBusy &&
                mobileTab !== "ai" && (
                  <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
                )
              )}
            </span>
          </button>
        ))}
      </nav>
      {overlays}
    </div>
  );
}
