"use client";

import type { ReactNode } from "react";
import { GitBranch, LayoutTemplate, PanelLeft, Plus, Search, Sparkles } from "lucide-react";
import { formatRelativeTimeVi } from "@/lib/ai/chat-history";
import { recentPageContextLabel, recentPages } from "@/lib/pages/selectors";
import type { PageMeta } from "@/lib/pages/types";
import { PageIcon } from "../PageIcon";
import type { TemplatePickerRequest } from "../TemplatePickerModal";
import type { ViewportMode } from "./shellLifecycle";

const WELCOME_RECENT_LIMIT = 6;

export function ShellWelcomeView({
  pages,
  viewport,
  leftOpen,
  showWindowControls,
  desktopWindowControls,
  onToggleLeft,
  onCreateQuickPage,
  onOpenTemplatePicker,
  onOpenPalette,
  onOpenGithubSync,
  onPickRecentPage,
}: {
  pages: Record<string, PageMeta>;
  viewport: ViewportMode;
  leftOpen: boolean;
  showWindowControls: boolean;
  desktopWindowControls?: ReactNode;
  onToggleLeft: () => void;
  onCreateQuickPage: (title: string) => void;
  onOpenTemplatePicker: (req: TemplatePickerRequest) => void;
  onOpenPalette: () => void;
  onOpenGithubSync?: () => void;
  onPickRecentPage: (id: string) => void;
}) {
  const welcomeRecent = recentPages(pages, WELCOME_RECENT_LIMIT);
  const isEmptyWorkspace = Object.keys(pages).length === 0;

  return (
    <div className="flex min-h-full flex-col">
      {viewport === "desktop" && (!leftOpen || showWindowControls) && (
        <div
          data-tauri-drag-region
          className={`flex h-11 shrink-0 select-none items-center justify-between border-b border-zinc-200/60 bg-white/95 ${desktopWindowControls ? "pl-4 pr-0" : "px-4"} dark:border-white/[0.06] dark:bg-[#141416]/95`}
        >
          {!leftOpen ? (
            <button
              type="button"
              onClick={onToggleLeft}
              aria-label="Mở cây trang"
              title="Mở cây trang (Ctrl/Cmd+B)"
              className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-zinc-100"
            >
              <PanelLeft className="h-4 w-4" strokeWidth={1.75} />
            </button>
          ) : (
            <div />
          )}
          <div data-tauri-drag-region className="min-w-0 flex-1 self-stretch" />
          {desktopWindowControls}
        </div>
      )}
      <div className="mx-auto flex w-full max-w-xl flex-1 flex-col items-center justify-center px-6 py-16 text-center">
        <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-zinc-200/80 bg-zinc-50 text-zinc-700 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-200">
          <Sparkles className="h-5 w-5" strokeWidth={1.6} />
        </div>
        <h1 className="mt-4 text-lg font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
          Chào mừng đến với Mize
        </h1>
        <p className="mt-1.5 max-w-md text-[13px] leading-relaxed text-zinc-500 dark:text-zinc-400">
          Ghi chú Markdown local-first theo cây thư mục. Chọn một trang bên trái hoặc bắt đầu nhanh bên dưới.
        </p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
          <button
            type="button"
            onClick={() => onCreateQuickPage("Trang mới")}
            className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-3 py-1.5 text-[13px] font-medium text-white transition hover:bg-zinc-800 active:scale-[0.98] dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={2} />
            Tạo trang mới
          </button>
          <button
            type="button"
            onClick={() => onOpenTemplatePicker({ targetParentId: "root" })}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200/90 bg-white px-3 py-1.5 text-[13px] font-medium text-zinc-700 transition hover:bg-zinc-50 active:scale-[0.98] dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
          >
            <LayoutTemplate className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
            Tạo từ mẫu…
          </button>
          {onOpenGithubSync && (viewport === "mobile" || isEmptyWorkspace) && (
            <button
              type="button"
              onClick={onOpenGithubSync}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-zinc-200/90 bg-white px-3 py-1.5 text-[13px] font-medium text-zinc-700 transition hover:bg-zinc-50 active:scale-[0.98] dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
            >
              <GitBranch className="h-3.5 w-3.5 text-zinc-500" strokeWidth={1.75} />
              Kết nối GitHub & kéo ghi chú từ PC
            </button>
          )}
          <button
            type="button"
            onClick={onOpenPalette}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200/90 bg-white px-3 py-1.5 text-[13px] font-medium text-zinc-700 transition hover:bg-zinc-50 active:scale-[0.98] dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
          >
            <Search className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
            Tìm nhanh
            {viewport !== "mobile" && (
              <kbd className="ml-1 rounded bg-zinc-100 px-1 py-0.5 font-mono text-[10px] text-zinc-500 dark:bg-white/[0.08] dark:text-zinc-400">
                ⌘K
              </kbd>
            )}
          </button>
        </div>
        {welcomeRecent.length > 0 && (
          <div data-testid="welcome-recent" className="mt-8 w-full text-left">
            <div className="mb-2 px-0.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-400 dark:text-zinc-500">
              Gần đây
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {welcomeRecent.map((p) => {
                const contextLabel = recentPageContextLabel(p, pages);
                const relTime = formatRelativeTimeVi(p.updated);
                const subtitle = relTime ? `${contextLabel} · ${relTime}` : contextLabel;
                return (
                  <button
                    type="button"
                    key={p.id}
                    data-testid="welcome-recent-item"
                    onClick={() => onPickRecentPage(p.id)}
                    className="group flex min-w-0 items-center gap-2.5 rounded-xl border border-zinc-200/80 bg-zinc-50/50 px-3 py-2.5 text-left transition hover:border-zinc-300/90 hover:bg-zinc-100/70 active:scale-[0.99] dark:border-white/[0.08] dark:bg-white/[0.025] dark:hover:border-white/[0.14] dark:hover:bg-white/[0.05]"
                  >
                    <span
                      aria-hidden
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-zinc-200/70 bg-white text-zinc-500 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-400"
                    >
                      <PageIcon
                        icon={p.icon}
                        className="h-3.5 w-3.5"
                        emojiClassName="text-sm leading-none"
                      />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-medium text-zinc-800 group-hover:text-zinc-950 dark:text-zinc-100 dark:group-hover:text-white">
                        {p.title}
                      </div>
                      <div className="truncate text-[11.5px] text-zinc-400 dark:text-zinc-500">
                        {subtitle}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
