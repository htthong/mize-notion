"use client";

import type { ReactNode } from "react";
import { CalendarDays, ChevronRight, RotateCcw, Sun, Trash2 } from "lucide-react";
import { recentPageContextLabel } from "@/lib/pages/selectors";
import type { PageMeta, TrashEntry } from "@/lib/pages/types";
import { getPlatformCapabilities } from "@/src/client";
import { PageIcon } from "../PageIcon";

export function TreeRecentSection({
  recent,
  pages,
  recentOpen,
  workspaceView,
  currentId,
  onToggleOpen,
  onPick,
}: {
  recent: PageMeta[];
  pages: Record<string, PageMeta>;
  recentOpen: boolean;
  workspaceView: string;
  currentId: string | null;
  onToggleOpen: () => void;
  onPick: (id: string) => void;
}) {
  if (recent.length === 0) return null;

  return (
    <div
      data-testid="tree-recent"
      className="mb-2.5 border-b border-zinc-200/70 pb-2 dark:border-white/[0.06]"
    >
      <button
        type="button"
        onClick={onToggleOpen}
        aria-expanded={recentOpen}
        className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-[10px] font-semibold uppercase tracking-wider text-zinc-400 transition hover:text-zinc-700 dark:hover:text-zinc-200"
      >
        <ChevronRight
          className={`h-3 w-3 shrink-0 transition-transform duration-150 ${recentOpen ? "rotate-90" : ""}`}
          strokeWidth={2}
        />
        <span>Gần đây</span>
      </button>
      {recentOpen && (
        <div className="mt-0.5 space-y-0.5">
          {recent.map((p) => {
            const selected = workspaceView === "page" && currentId === p.id;
            return (
              <button
                key={p.id}
                type="button"
                data-testid="tree-recent-item"
                aria-current={selected ? "page" : undefined}
                title={`${p.title} · ${recentPageContextLabel(p, pages)}`}
                onClick={() => onPick(p.id)}
                className={`flex h-[30px] w-full items-center gap-2 rounded-md px-2 text-left text-[13px] transition-colors ${
                  selected
                    ? "bg-black/[0.06] font-medium text-zinc-900 dark:bg-white/[0.08] dark:text-zinc-50"
                    : "text-zinc-600 hover:bg-black/[0.04] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.05] dark:hover:text-zinc-100"
                }`}
              >
                <span aria-hidden className="flex w-4 shrink-0 items-center justify-center">
                  <PageIcon
                    icon={p.icon}
                    className={`h-3.5 w-3.5 ${
                      selected
                        ? "text-zinc-700 dark:text-zinc-200"
                        : "text-zinc-400 dark:text-zinc-500"
                    }`}
                  />
                </span>
                <span className="min-w-0 flex-1 truncate">{p.title}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function TreeTemplatesSection({
  customTemplates,
  templatesOpen,
  onToggleOpen,
  renderTemplateRow,
}: {
  customTemplates: PageMeta[];
  templatesOpen: boolean;
  onToggleOpen: () => void;
  renderTemplateRow: (t: PageMeta) => ReactNode;
}) {
  if (customTemplates.length === 0) return null;

  return (
    <div className="mt-3 border-t border-zinc-200/70 pt-2 dark:border-white/[0.06]">
      <button
        type="button"
        onClick={onToggleOpen}
        aria-expanded={templatesOpen}
        className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-[10px] font-semibold uppercase tracking-wider text-zinc-400 transition hover:text-zinc-700 dark:hover:text-zinc-200"
      >
        <ChevronRight
          className={`h-3 w-3 shrink-0 transition-transform duration-150 ${templatesOpen ? "rotate-90" : ""}`}
          strokeWidth={2}
        />
        <span>Mẫu của tôi ({customTemplates.length})</span>
      </button>
      {templatesOpen && (
        <div className="mt-0.5 space-y-0.5">{customTemplates.map((t) => renderTemplateRow(t))}</div>
      )}
    </div>
  );
}

export function TreeTasksSection({
  tasksSectionOpen,
  workspaceView,
  todayCount,
  onToggleOpen,
  onOpenToday,
  onOpenCalendar,
}: {
  tasksSectionOpen: boolean;
  workspaceView: string;
  todayCount: number;
  onToggleOpen: () => void;
  onOpenToday: () => void;
  onOpenCalendar: () => void;
}) {
  return (
    <div className="mt-3 border-t border-zinc-200/70 pt-2 dark:border-white/[0.06]">
      <button
        type="button"
        onClick={onToggleOpen}
        aria-expanded={tasksSectionOpen}
        className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-[10px] font-semibold uppercase tracking-wider text-zinc-400 transition hover:text-zinc-700 dark:hover:text-zinc-200"
      >
        <ChevronRight
          className={`h-3 w-3 shrink-0 transition-transform duration-150 ${tasksSectionOpen ? "rotate-90" : ""}`}
          strokeWidth={2}
        />
        <span>Lịch &amp; Việc</span>
      </button>
      {tasksSectionOpen && (
        <div className="mt-0.5 space-y-0.5">
          <button
            type="button"
            aria-current={workspaceView === "today" ? "page" : undefined}
            onClick={onOpenToday}
            className={`flex h-[30px] w-full items-center gap-2 rounded-md px-2 text-left text-[13px] transition-colors ${
              workspaceView === "today"
                ? "bg-black/[0.06] font-medium text-zinc-900 dark:bg-white/[0.08] dark:text-zinc-50"
                : "text-zinc-600 hover:bg-black/[0.04] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.05] dark:hover:text-zinc-100"
            }`}
          >
            <Sun className="h-3.5 w-3.5 shrink-0 text-amber-500" strokeWidth={1.75} />
            <span className="min-w-0 flex-1 truncate">Hôm nay</span>
            {todayCount > 0 && (
              <span
                data-testid="tree-today-badge"
                className="rounded-full bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-700 dark:bg-amber-500/20 dark:text-amber-300"
              >
                {todayCount}
              </span>
            )}
          </button>
          <button
            type="button"
            aria-current={workspaceView === "calendar" ? "page" : undefined}
            onClick={onOpenCalendar}
            className={`flex h-[30px] w-full items-center gap-2 rounded-md px-2 text-left text-[13px] transition-colors ${
              workspaceView === "calendar"
                ? "bg-black/[0.06] font-medium text-zinc-900 dark:bg-white/[0.08] dark:text-zinc-50"
                : "text-zinc-600 hover:bg-black/[0.04] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.05] dark:hover:text-zinc-100"
            }`}
          >
            <CalendarDays className="h-3.5 w-3.5 shrink-0 text-zinc-600 dark:text-zinc-300" strokeWidth={1.75} />
            <span className="min-w-0 flex-1 truncate">Lịch</span>
          </button>
        </div>
      )}
    </div>
  );
}

export function TreeTrashSection({
  trash,
  pages,
  trashOpen,
  onToggleOpen,
  onRestore,
  onOpenEmpty,
}: {
  trash: TrashEntry[];
  pages: Record<string, PageMeta>;
  trashOpen: boolean;
  onToggleOpen: () => void;
  onRestore: (id: string) => void;
  onOpenEmpty: (entry: TrashEntry) => void;
}) {
  const isWeb = getPlatformCapabilities().isWeb;

  return (
    <div className="mt-3 border-t border-zinc-200/70 pt-2 dark:border-white/[0.06]">
      <button
        type="button"
        onClick={onToggleOpen}
        aria-expanded={trashOpen}
        className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-[12.5px] text-zinc-500 transition hover:bg-black/[0.04] hover:text-zinc-800 dark:text-zinc-400 dark:hover:bg-white/[0.05] dark:hover:text-zinc-200"
      >
        <ChevronRight
          className={`h-3 w-3 shrink-0 transition-transform duration-150 ${trashOpen ? "rotate-90" : ""}`}
          strokeWidth={2}
        />
        <Trash2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
        <span className="flex-1">Thùng rác</span>
        <span className="rounded bg-black/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-zinc-500 dark:bg-white/[0.07] dark:text-zinc-400">
          {trash.length}
        </span>
      </button>
      {trashOpen &&
        (trash.length === 0 ? (
          <p className="px-7 py-1.5 text-xs text-zinc-400">Thùng rác trống.</p>
        ) : (
          <div className="mt-1 space-y-0.5">
            {trash.map((t) => {
              const title = t.title || t.id;
              const from =
                t.deletedFrom === "root" ? "gốc" : pages[t.deletedFrom]?.title ?? t.deletedFrom;
              return (
                <div
                  key={t.id}
                  className="group flex min-h-[40px] items-center gap-1 rounded-md py-1 pl-7 pr-1.5 text-xs text-zinc-500 hover:bg-black/[0.03] dark:text-zinc-400 dark:hover:bg-white/[0.04] md:min-h-0"
                >
                  <span className="min-w-0 flex-1 truncate" title={`${title} (từ ${from})`}>
                    {title} <span className="text-zinc-400 dark:text-zinc-500">· {from}</span>
                  </span>
                  <button
                    type="button"
                    aria-label={`Khôi phục ${title}`}
                    title="Khôi phục"
                    onClick={() => onRestore(t.id)}
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded text-zinc-500 transition hover:bg-black/[0.06] hover:text-zinc-900 dark:hover:bg-white/[0.1] dark:hover:text-zinc-100 md:h-6 md:w-6"
                  >
                    <RotateCcw className="h-3.5 w-3.5 md:h-3 md:w-3" strokeWidth={1.75} />
                  </button>
                  <button
                    type="button"
                    aria-label={`Xóa hẳn ${title}`}
                    title={isWeb ? "Xóa vĩnh viễn" : "Xóa hẳn khỏi đĩa"}
                    onClick={() => onOpenEmpty(t)}
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded text-red-500 transition hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/60 md:h-6 md:w-6"
                  >
                    <Trash2 className="h-3.5 w-3.5 md:h-3 md:w-3" strokeWidth={1.75} />
                  </button>
                </div>
              );
            })}
          </div>
        ))}
    </div>
  );
}
