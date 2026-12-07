"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { CalendarDays, Crop, History, LayoutTemplate, Moon, Plus, Search, Settings, Sparkles, Sun, Trash2 } from "lucide-react";
import {
  BACK_PRIORITY,
  ESCAPE_PRIORITY,
  registerBackHandler,
  registerEscapeHandler,
} from "@/lib/mobile/backStack";
import { getMizeClient, type FullTextHit } from "@/src/client";
import { recentPages } from "@/lib/pages/selectors";
import { usePages } from "@/store/usePages";
import { isSyncConfiguredForHistory, useSync } from "@/store/useSync";
import { PageIcon } from "./PageIcon";

interface CommandPaletteProps {
  onClose: () => void;
  onSelectPage: (id: string) => void;
  onCreatePage: (title: string) => void;
  onOpenTemplates?: () => void;
  onOpenSettings: () => void;
  onToggleAI: () => void;
  onCaptureToAI?: () => void;
  onCycleTheme: () => void;
  onOpenToday?: () => void;
  onOpenCalendar?: () => void;
  onDeleteCurrentPage?: () => void;
}

type ActionIconKind = "plus" | "template" | "ai" | "capture" | "theme" | "settings" | "today" | "calendar" | "history" | "trash";

type PaletteItem =
  | {
      kind: "page";
      id: string;
      title: string;
      emoji?: string;
      isTemplate?: boolean;
      subtitle: string;
      badge?: string;
      section: "recent" | "results";
    }
  | {
      kind: "action";
      id: string;
      title: string;
      actionIcon: ActionIconKind;
      subtitle: string;
      section: "actions" | "results";
      run: () => void;
    };

function ActionGlyph({ kind }: { kind: ActionIconKind }) {
  if (kind === "plus") return <Plus className="h-4 w-4 text-zinc-700 dark:text-zinc-200" strokeWidth={1.75} />;
  if (kind === "template") return <LayoutTemplate className="h-4 w-4 text-zinc-500 dark:text-zinc-400" strokeWidth={1.75} />;
  if (kind === "ai") return <Sparkles className="h-4 w-4 text-zinc-700 dark:text-zinc-200" strokeWidth={1.75} />;
  if (kind === "capture") return <Crop className="h-4 w-4 text-zinc-700 dark:text-zinc-200" strokeWidth={1.75} />;
  if (kind === "today") return <Sun className="h-4 w-4 text-amber-500" strokeWidth={1.75} />;
  if (kind === "calendar") return <CalendarDays className="h-4 w-4 text-zinc-700 dark:text-zinc-200" strokeWidth={1.75} />;
  if (kind === "history") return <History className="h-4 w-4 text-zinc-500 dark:text-zinc-400" strokeWidth={1.75} />;
  if (kind === "trash") return <Trash2 className="h-4 w-4 text-red-500 dark:text-red-400" strokeWidth={1.75} />;
  if (kind === "theme") return <Moon className="h-4 w-4 text-zinc-400" strokeWidth={1.75} />;
  return <Settings className="h-4 w-4 text-zinc-400" strokeWidth={1.75} />;
}

export function CommandPalette({
  onClose,
  onSelectPage,
  onCreatePage,
  onOpenTemplates,
  onOpenSettings,
  onToggleAI,
  onCaptureToAI,
  onCycleTheme,
  onOpenToday,
  onOpenCalendar,
  onDeleteCurrentPage,
}: CommandPaletteProps) {
  const { pages, currentId } = usePages();
  const syncState = useSync((s) => s.state);
  const openPageHistory = useSync((s) => s.openPageHistory);
  const activeHistoryPage = currentId ? pages[currentId] : undefined;
  const canOpenActiveHistory = Boolean(
    activeHistoryPage &&
      !activeHistoryPage.noSync &&
      !activeHistoryPage.isTemplate &&
      isSyncConfiguredForHistory(syncState)
  );
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<FullTextHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const unregEsc = registerEscapeHandler(ESCAPE_PRIORITY.HIGH_MODAL, () => {
      onCloseRef.current();
      return true;
    });
    const unregBack = registerBackHandler(BACK_PRIORITY.HIGH_MODAL, () => {
      onCloseRef.current();
      return true;
    });
    return () => {
      unregEsc();
      unregBack();
    };
  }, []);

  useEffect(() => {
    const trimmed = q.trim();
    if (!trimmed) {
      setHits([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const t = setTimeout(() => {
      void getMizeClient()
        .searchContent(trimmed)
        .then((d) => {
          if (!cancelled) {
            setHits(d.hits ?? []);
            setSearching(false);
          }
        })
        .catch((err) => {
          console.warn("[CommandPalette] searchContent failed:", err);
          if (!cancelled) {
            setHits([]);
            setSearching(false);
          }
        });
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [q]);

  const items: PaletteItem[] = useMemo(() => {
    const trimmed = q.trim();
    if (!trimmed) {
      const recent: PaletteItem[] = recentPages(pages, 6, {
        includeTemplates: true,
      }).map((p) => ({
          kind: "page",
          id: p.id,
          title: p.title,
          emoji: p.icon,
          isTemplate: p.isTemplate,
          subtitle: p.isTemplate
            ? "Mẫu của tôi"
            : p.parentId === "root"
              ? "Gốc"
              : `Trong ${pages[p.parentId]?.title ?? p.parentId}`,
          section: "recent",
        }));
      const actions: PaletteItem[] = [
        {
          kind: "action",
          id: "__new__",
          title: "Tạo trang mới",
          actionIcon: "plus",
          subtitle: "Tạo trang gốc mới",
          section: "actions",
          run: () => onCreatePage("Trang mới"),
        },
        ...(onOpenTemplates
          ? [
              {
                kind: "action" as const,
                id: "__from_template__",
                title: "Tạo trang từ mẫu…",
                actionIcon: "template" as const,
                subtitle: "Chọn từ 6 mẫu dựng sẵn hoặc mẫu riêng",
                section: "actions" as const,
                run: onOpenTemplates,
              },
            ]
          : []),
        ...(onOpenToday
          ? [
              {
                kind: "action" as const,
                id: "__open_today__",
                title: "Mở Lịch & Việc: Hôm nay",
                actionIcon: "today" as const,
                subtitle: "Xem việc quá hạn, hôm nay và sắp tới",
                section: "actions" as const,
                run: onOpenToday,
              },
            ]
          : []),
        ...(onOpenCalendar
          ? [
              {
                kind: "action" as const,
                id: "__open_calendar__",
                title: "Mở Lịch tháng / tuần",
                actionIcon: "calendar" as const,
                subtitle: "Xem và lên lịch công việc theo ngày",
                section: "actions" as const,
                run: onOpenCalendar,
              },
            ]
          : []),
        {
          kind: "action",
          id: "__ai__",
          title: "Bật / tắt AI Chat",
          actionIcon: "ai",
          subtitle: "Ctrl/Cmd+J",
          section: "actions",
          run: onToggleAI,
        },
        ...(onCaptureToAI
          ? [
              {
                kind: "action" as const,
                id: "__capture_ai__",
                title: "Chụp vùng trang gửi AI",
                actionIcon: "capture" as const,
                subtitle: "Ctrl/Cmd+Shift+X",
                section: "actions" as const,
                run: onCaptureToAI,
              },
            ]
          : []),
        ...(canOpenActiveHistory && activeHistoryPage
          ? [
              {
                kind: "action" as const,
                id: "__page_history__",
                title: "Xem lịch sử phiên bản trang này",
                actionIcon: "history" as const,
                subtitle: activeHistoryPage.title,
                section: "actions" as const,
                run: () => openPageHistory(activeHistoryPage.id),
              },
            ]
          : []),
        ...(onDeleteCurrentPage && activeHistoryPage
          ? [
              {
                kind: "action" as const,
                id: "__delete_page__",
                title: "Xóa trang này",
                actionIcon: "trash" as const,
                subtitle: `Chuyển “${activeHistoryPage.title}” vào Thùng rác`,
                section: "actions" as const,
                run: onDeleteCurrentPage,
              },
            ]
          : []),
        {
          kind: "action",
          id: "__theme__",
          title: "Đổi giao diện (Hệ thống / Sáng / Tối)",
          actionIcon: "theme",
          subtitle: "Chuyển theme ngay",
          section: "actions",
          run: onCycleTheme,
        },
        {
          kind: "action",
          id: "__settings__",
          title: "Mở Cài đặt",
          actionIcon: "settings",
          subtitle: "AI key, thư mục data, bảo trì",
          section: "actions",
          run: onOpenSettings,
        },
      ];
      return [...recent, ...actions];
    }

    const pageItems: PaletteItem[] = hits.map((h) => ({
      kind: "page",
      id: h.id,
      title: h.title,
      emoji: h.icon,
      isTemplate: pages[h.id]?.isTemplate,
      subtitle:
        h.snippet ||
        (pages[h.id]?.isTemplate
          ? "Mẫu của tôi"
          : h.parentId === "root"
            ? "Gốc"
            : pages[h.parentId]?.title ?? h.parentId),
      badge: h.matchIn === "body" ? "nội dung" : h.matchIn === "both" ? "tiêu đề + nội dung" : "tiêu đề",
      section: "results",
    }));

    const foldedQ = trimmed
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/gi, "d")
      .toLowerCase();
    if (
      onOpenTemplates &&
      foldedQ.length >= 2 &&
      ("mau".startsWith(foldedQ) ||
        "template".startsWith(foldedQ) ||
        "tao trang tu mau".startsWith(foldedQ) ||
        foldedQ.includes("mau") ||
        foldedQ.includes("template"))
    ) {
      pageItems.push({
        kind: "action",
        id: "__from_template__",
        title: "Tạo trang từ mẫu…",
        actionIcon: "template",
        subtitle: "Mở thư viện mẫu trang",
        section: "results",
        run: onOpenTemplates,
      });
    }

    if (
      canOpenActiveHistory &&
      activeHistoryPage &&
      foldedQ.length >= 2 &&
      ["lich su", "history", "phien ban", "version", "khoi phuc", "restore"].some(
        (kw) => kw.startsWith(foldedQ) || foldedQ.includes(kw)
      )
    ) {
      pageItems.push({
        kind: "action",
        id: "__page_history__",
        title: "Xem lịch sử phiên bản trang này",
        actionIcon: "history",
        subtitle: activeHistoryPage.title,
        section: "results",
        run: () => openPageHistory(activeHistoryPage.id),
      });
    }

    if (
      onDeleteCurrentPage &&
      activeHistoryPage &&
      foldedQ.length >= 2 &&
      ["xoa", "delete", "trash", "thung rac", "remove"].some(
        (kw) => kw.startsWith(foldedQ) || foldedQ.includes(kw)
      )
    ) {
      pageItems.push({
        kind: "action",
        id: "__delete_page__",
        title: "Xóa trang này",
        actionIcon: "trash",
        subtitle: `Chuyển “${activeHistoryPage.title}” vào Thùng rác`,
        section: "results",
        run: onDeleteCurrentPage,
      });
    }

    pageItems.push({
      kind: "action",
      id: "__create_q__",
      title: `Tạo trang mới “${trimmed}”`,
      actionIcon: "plus",
      subtitle: "Tạo trang gốc với tiêu đề này",
      section: "results",
      run: () => onCreatePage(trimmed),
    });

    return pageItems;
  }, [
    q,
    hits,
    pages,
    onCreatePage,
    onOpenTemplates,
    onOpenToday,
    onOpenCalendar,
    onDeleteCurrentPage,
    onToggleAI,
    onCaptureToAI,
    onCycleTheme,
    onOpenSettings,
    canOpenActiveHistory,
    activeHistoryPage,
    openPageHistory,
  ]);

  useEffect(() => {
    setActiveIdx(0);
  }, [items.length, q]);

  const execute = (item: PaletteItem | undefined) => {
    if (!item) return;
    onClose();
    if (item.kind === "page") onSelectPage(item.id);
    else item.run();
  };

  return (
    <div
      className="safe-pt safe-pb safe-px fixed inset-0 z-40 bg-black/40 backdrop-blur-[3px]"
      onClick={onClose}
    >
      <div className="flex h-full w-full items-start justify-center pt-[12dvh]">
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Tìm nhanh trang và lệnh"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setActiveIdx((i) => (items.length ? (i + 1) % items.length : 0));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActiveIdx((i) => (items.length ? (i - 1 + items.length) % items.length : 0));
            } else if (e.key === "Enter") {
              e.preventDefault();
              execute(items[activeIdx]);
            }
          }}
          className="mx-4 flex max-h-[70dvh] w-full max-w-xl animate-pop-in flex-col overflow-hidden rounded-2xl border border-zinc-200/90 bg-white shadow-popover dark:border-white/[0.1] dark:bg-[#18181b]"
        >
        <div className="flex items-center gap-2.5 border-b border-zinc-200/70 px-4 py-3 dark:border-white/[0.08]">
          <Search className="h-4 w-4 shrink-0 text-zinc-400" strokeWidth={1.75} />
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Tìm tiêu đề, nội dung trang hoặc lệnh…"
            aria-label="Tìm kiếm toàn văn"
            className="min-w-0 flex-1 bg-transparent text-base text-zinc-900 outline-none placeholder:text-zinc-400 dark:text-zinc-100 dark:placeholder:text-zinc-500 sm:text-sm"
          />
          {searching && <span className="text-xs text-zinc-400">Đang tìm…</span>}
          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng"
            className="inline-flex min-h-[36px] items-center justify-center rounded-md px-2 text-xs text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100"
          >
            <span className="sm:hidden">Đóng</span>
            <kbd className="hidden rounded border border-zinc-200 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400 dark:border-white/[0.1] sm:inline">
              Esc
            </kbd>
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {items.length === 0 ? (
            <p className="px-3 py-6 text-center text-xs text-zinc-500">Không có kết quả phù hợp.</p>
          ) : (
            items.map((item, i) => {
              const active = i === activeIdx;
              const prevSection = i > 0 ? items[i - 1].section : null;
              const showHeader = item.section !== prevSection;
              const headerText =
                item.section === "recent" ? "Gần đây" : item.section === "actions" ? "Hành động nhanh" : "Kết quả";
              return (
                <div key={`${item.kind}-${item.id}`}>
                  {showHeader && (
                    <div className="px-3 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wider text-zinc-400 dark:text-zinc-500">
                      {headerText}
                    </div>
                  )}
                  <button
                    type="button"
                    onMouseEnter={() => setActiveIdx(i)}
                    onClick={() => execute(item)}
                    className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left transition ${
                      active
                        ? "bg-black/[0.05] dark:bg-white/[0.08]"
                        : "hover:bg-black/[0.03] dark:hover:bg-white/[0.04]"
                    }`}
                  >
                    <span aria-hidden className="flex h-5 w-5 shrink-0 items-center justify-center">
                      {item.kind === "page" ? (
                        <PageIcon
                          icon={item.emoji}
                          className="h-4 w-4 text-zinc-400"
                          emojiClassName="text-sm leading-none"
                        />
                      ) : (
                        <ActionGlyph kind={item.actionIcon} />
                      )}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-[13.5px] font-medium text-zinc-900 dark:text-zinc-100">
                          {item.title}
                        </span>
                        {item.kind === "page" && item.isTemplate && (
                          <span className="shrink-0 rounded bg-zinc-100 px-1.5 py-0.5 text-[10px] font-medium text-zinc-500 dark:bg-white/[0.07] dark:text-zinc-400">
                            Mẫu
                          </span>
                        )}
                        {item.kind === "page" && item.badge && (
                          <span className="shrink-0 rounded bg-zinc-100 px-1.5 py-0.5 text-[10px] font-medium text-zinc-500 dark:bg-white/[0.07] dark:text-zinc-400">
                            {item.badge}
                          </span>
                        )}
                      </div>
                      <p className="truncate text-xs text-zinc-500 dark:text-zinc-400">{item.subtitle}</p>
                    </div>
                  </button>
                </div>
              );
            })
          )}
        </div>
        <div className="flex items-center justify-between border-t border-zinc-200/70 bg-zinc-50/70 px-4 py-1.5 text-[11px] text-zinc-400 dark:border-white/[0.06] dark:bg-white/[0.02] dark:text-zinc-500">
          <span>↑↓ Di chuyển · ↵ Chọn</span>
          <span>Ctrl/Cmd+K</span>
        </div>
      </div>
      </div>
    </div>
  );
}
