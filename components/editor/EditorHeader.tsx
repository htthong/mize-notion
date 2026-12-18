"use client";

import { useEffect, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Cloud,
  CloudOff,
  FilePlus2,
  LayoutTemplate,
  List,
  MoreHorizontal,
  MoveHorizontal,
  PanelLeft,
  Trash2,
} from "lucide-react";
import {
  BACK_PRIORITY,
  ESCAPE_PRIORITY,
  registerBackHandler,
  registerEscapeHandler,
} from "@/lib/mobile/backStack";
import { nextPageWidthPref, pageWidthLabel, type PageWidthPref } from "@/lib/page-width";
import { formatLucideIconValue, LUCIDE_ICON_ITEMS } from "@/lib/pages/icons";
import type { TocItem } from "@/lib/pages/toc";
import {
  canUsePageWidthPref,
  getPlatformCapabilities,
  getWebRuntimeBridge,
  type ViewportKind,
} from "@/src/client";
import { useWorkspaceView } from "@/store/useWorkspaceView";
import { MobileActionSheet, type MobileActionItem } from "../ui/MobileActionSheet";
import { PageIcon } from "../PageIcon";

export type SaveStatus = "loading" | "saved" | "saving" | "error";

const ICON_PRESETS = [
  "📄", "📝", "📌", "💡", "🚀", "🎯", "✅", "📅",
  "📋", "🔍", "📚", "💼", "🎨", "🛠", "🧪", "📊",
  "🧠", "💬", "⭐", "🔥", "📁", "🗂", "🧭", "🧩",
];

export function EditorHeader({
  leftCollapsed,
  onOpenLeft,
  crumbs,
  title,
  saveStatus,
  savedTimeText,
  noSync,
  togglingNoSync,
  pageWidthPref,
  tocItems,
  tocOpen,
  windowControls,
  onSelectCrumb,
  onToggleNoSync,
  onChangePageWidth,
  onSetTocOpen,
  onCreateSubpage,
  onOpenTemplatePicker,
  onDeletePage,
}: {
  leftCollapsed: boolean;
  onOpenLeft?: () => void;
  crumbs: { id: string; title: string }[];
  title: string;
  saveStatus: SaveStatus;
  savedTimeText: string | null;
  noSync: boolean;
  togglingNoSync: boolean;
  pageWidthPref: PageWidthPref;
  tocItems: TocItem[];
  tocOpen: boolean;
  windowControls?: ReactNode;
  onSelectCrumb: (id: string) => void;
  onToggleNoSync: () => void;
  onChangePageWidth: (pref: PageWidthPref) => void;
  onSetTocOpen: (updater: boolean | ((cur: boolean) => boolean)) => void;
  onCreateSubpage?: () => void;
  onOpenTemplatePicker?: () => void;
  onDeletePage?: () => void;
}) {
  const caps = getPlatformCapabilities();
  const dragAttr = !caps.isMobile ? { "data-tauri-drag-region": true as const } : {};
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [desktopMenuOpen, setDesktopMenuOpen] = useState(false);
  const [viewport, setViewport] = useState<ViewportKind>("desktop");

  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncViewport = () => {
      const w = window.innerWidth;
      setViewport(w < 768 ? "mobile" : w < 1024 ? "tablet" : "desktop");
    };
    syncViewport();
    window.addEventListener("resize", syncViewport);
    return () => window.removeEventListener("resize", syncViewport);
  }, []);

  const showPageWidth = canUsePageWidthPref(caps, viewport);
  const mobileActions: MobileActionItem[] = [
    ...(onCreateSubpage
      ? [
          {
            id: "create-subpage",
            label: "Tạo trang con",
            description: "Thêm trang con mới lồng bên dưới trang này",
            icon: <FilePlus2 className="h-4 w-4 text-zinc-500 dark:text-zinc-400" strokeWidth={1.75} />,
            onSelect: onCreateSubpage,
          },
        ]
      : []),
    ...(onOpenTemplatePicker
      ? [
          {
            id: "apply-template",
            label: "Áp mẫu trang",
            description: "Chèn hoặc áp dụng khuôn mẫu có sẵn",
            icon: <LayoutTemplate className="h-4 w-4 text-zinc-500 dark:text-zinc-400" strokeWidth={1.75} />,
            onSelect: onOpenTemplatePicker,
          },
        ]
      : []),
    ...(getWebRuntimeBridge()?.getSnapshot().authMode !== "guest"
      ? [
          {
            id: "toggle-no-sync",
            label: noSync ? "Bật lại đồng bộ GitHub" : "Chỉ lưu trên máy (tắt sync)",
            description: noSync
              ? "Trang hiện chỉ lưu cục bộ"
              : "Đang đồng bộ hai chiều với GitHub",
            icon: noSync ? (
              <Cloud className="h-4 w-4 text-emerald-500" strokeWidth={1.75} />
            ) : (
              <CloudOff className="h-4 w-4 text-amber-500" strokeWidth={1.75} />
            ),
            disabled: togglingNoSync,
            onSelect: onToggleNoSync,
          },
        ]
      : []),
    ...(showPageWidth
      ? [
          {
            id: "cycle-width",
            label: `Độ rộng trang: ${pageWidthLabel(pageWidthPref)}`,
            description: "Bấm để chuyển chế độ độ rộng",
            icon: <MoveHorizontal className="h-4 w-4 text-zinc-400" strokeWidth={1.75} />,
            onSelect: () => onChangePageWidth(nextPageWidthPref(pageWidthPref)),
          },
        ]
      : []),
    ...(onDeletePage
      ? [
          {
            id: "delete-page",
            label: "Xóa trang",
            description: "Chuyển trang này vào Thùng rác",
            danger: true,
            icon: <Trash2 className="h-4 w-4" strokeWidth={1.75} />,
            onSelect: onDeletePage,
          },
        ]
      : []),
  ];

  const hasDesktopMenu = Boolean(onCreateSubpage || onOpenTemplatePicker || onDeletePage);

  const statusText =
    saveStatus === "loading"
      ? "Đang tải…"
      : saveStatus === "saving"
        ? "Đang lưu…"
        : saveStatus === "error"
          ? "Lỗi lưu"
          : savedTimeText
            ? `Đã lưu ${savedTimeText}`
            : "Đã lưu";

  const tocRef = useRef<HTMLDivElement | null>(null);
  const desktopMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!desktopMenuOpen) return;
    const unregEsc = registerEscapeHandler(ESCAPE_PRIORITY.POPOVER, () => {
      setDesktopMenuOpen(false);
      return true;
    });
    const unregBack = registerBackHandler(BACK_PRIORITY.PALETTE, () => {
      setDesktopMenuOpen(false);
      return true;
    });
    const onPointerDown = (e: PointerEvent) => {
      if (desktopMenuRef.current && !desktopMenuRef.current.contains(e.target as Node)) {
        setDesktopMenuOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      unregEsc();
      unregBack();
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [desktopMenuOpen]);

  useEffect(() => {
    if (!tocOpen) return;
    const unregEsc = registerEscapeHandler(ESCAPE_PRIORITY.POPOVER, () => {
      onSetTocOpen(false);
      return true;
    });
    const unregBack = registerBackHandler(BACK_PRIORITY.PALETTE, () => {
      onSetTocOpen(false);
      return true;
    });
    const onPointerDown = (e: PointerEvent) => {
      if (tocRef.current && !tocRef.current.contains(e.target as Node)) {
        onSetTocOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      unregEsc();
      unregBack();
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [tocOpen, onSetTocOpen]);

  return (
    <>
    <header
      {...dragAttr}
      className={`sticky top-0 z-10 flex h-11 select-none items-center gap-2 border-b border-zinc-200/60 bg-white/95 ${windowControls ? "pl-4 pr-0" : "px-3 md:px-4"} text-xs text-zinc-500 backdrop-blur-md dark:border-white/[0.06] dark:bg-[#141416]/95 dark:text-zinc-400`}
    >
      <button
        type="button"
        onClick={() => window.dispatchEvent(new Event("mize:navigate-back"))}
        aria-label="Quay lại"
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-zinc-600 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-300 dark:hover:bg-white/[0.06] md:hidden"
      >
        <ArrowLeft className="h-4 w-4" strokeWidth={1.85} />
      </button>
      {leftCollapsed && onOpenLeft && (
        <button
          type="button"
          onClick={onOpenLeft}
          aria-label="Mở cây trang"
          title="Mở cây trang (Ctrl/Cmd+B)"
          className="hidden h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-zinc-100 md:flex"
        >
          <PanelLeft className="h-4 w-4" strokeWidth={1.75} />
        </button>
      )}
      <span className="min-w-0 flex-1 truncate font-medium text-zinc-800 dark:text-zinc-100 md:hidden">
        {title || "Không tên"}
      </span>
      <nav
        {...dragAttr}
        aria-label="Đường dẫn"
        className="hidden min-w-0 flex-1 items-center gap-1 self-stretch overflow-hidden md:flex"
      >
        <span className="pointer-events-none shrink-0 font-medium text-zinc-400 dark:text-zinc-500">
          Mize
        </span>
        {crumbs.map((c) => (
          <span key={c.id} {...dragAttr} className="flex min-w-0 items-center gap-1">
            <ChevronRight
              className="pointer-events-none h-3 w-3 shrink-0 text-zinc-300 dark:text-zinc-600"
              strokeWidth={2}
            />
            <button
              type="button"
              onClick={() => {
                useWorkspaceView.getState().openPage();
                onSelectCrumb(c.id);
              }}
              className="truncate rounded px-1 py-0.5 text-zinc-600 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-300 dark:hover:bg-white/[0.06] dark:hover:text-zinc-100"
              title={c.title}
            >
              {c.title}
            </button>
          </span>
        ))}
        <ChevronRight
          className="pointer-events-none h-3 w-3 shrink-0 text-zinc-300 dark:text-zinc-600"
          strokeWidth={2}
        />
        <span className="pointer-events-none truncate font-medium text-zinc-800 dark:text-zinc-200">
          {title || "Không tên"}
        </span>
      </nav>
      <span
        role="status"
        aria-label={statusText}
        title={statusText}
        className={`h-2 w-2 shrink-0 rounded-full md:hidden ${
          saveStatus === "error"
            ? "bg-red-500"
            : saveStatus === "saving" || saveStatus === "loading"
              ? "animate-pulse bg-amber-500"
              : "bg-emerald-500"
        }`}
      />
      <span
        {...dragAttr}
        role="status"
        aria-label="Trạng thái lưu"
        className={`hidden shrink-0 items-center gap-1 text-[11.5px] md:inline-flex ${
          saveStatus === "error" ? "text-red-600 dark:text-red-400" : "text-zinc-400 dark:text-zinc-500"
        }`}
      >
        {saveStatus === "loading" ? (
          "Đang tải…"
        ) : saveStatus === "saving" ? (
          "Đang lưu…"
        ) : saveStatus === "error" ? (
          "Lỗi lưu"
        ) : (
          <>
            <Check className="pointer-events-none h-3 w-3 text-emerald-500" strokeWidth={2.25} />
            <span className="pointer-events-none">{savedTimeText ? `Đã lưu ${savedTimeText}` : "Đã lưu"}</span>
          </>
        )}
      </span>
      <button
        type="button"
        onClick={() => setMobileMenuOpen(true)}
        aria-label="Tùy chọn trang"
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-zinc-600 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-300 dark:hover:bg-white/[0.06] md:hidden"
      >
        <MoreHorizontal className="h-4 w-4" strokeWidth={1.85} />
      </button>
      {getWebRuntimeBridge()?.getSnapshot().authMode !== "guest" && (
        <button
          type="button"
          disabled={togglingNoSync}
          onClick={onToggleNoSync}
          aria-pressed={noSync}
          aria-label={noSync ? "Không sync GitHub — bấm để bật sync" : "Đang bật sync GitHub — bấm để tắt sync"}
          title={
            noSync
              ? "Chỉ lưu trên máy (không đồng bộ lên GitHub) — bấm để bật lại sync"
              : "Đang bật đồng bộ GitHub (mặc định) — bấm để chuyển sang chỉ lưu máy"
          }
          className={`hidden h-7 shrink-0 items-center gap-1 rounded-md border px-2 text-[11.5px] font-medium transition disabled:opacity-50 md:inline-flex ${
            noSync
              ? "border-amber-300/90 bg-amber-50 text-amber-800 hover:bg-amber-100 dark:border-amber-800/70 dark:bg-amber-950/50 dark:text-amber-300 dark:hover:bg-amber-900/60"
              : "border-zinc-200/80 bg-white text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
          }`}
        >
          {noSync ? (
            <>
              <CloudOff className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
              <span>Không sync</span>
            </>
          ) : (
            <>
              <Cloud className="h-3.5 w-3.5 shrink-0 text-zinc-400" strokeWidth={1.75} />
              <span>Sync</span>
            </>
          )}
        </button>
      )}
      {showPageWidth && (
        <button
          type="button"
          onClick={() => onChangePageWidth(nextPageWidthPref(pageWidthPref))}
          aria-label={`Độ rộng trang: ${pageWidthLabel(pageWidthPref)}`}
          title={`Độ rộng trang: ${pageWidthLabel(pageWidthPref)} (bấm để đổi)`}
          className={`hidden h-7 shrink-0 items-center gap-1 rounded-md border px-2 text-[11.5px] font-medium transition md:inline-flex ${
            pageWidthPref !== "standard"
              ? "border-zinc-400 bg-zinc-200/70 text-zinc-900 hover:bg-zinc-200 dark:border-white/25 dark:bg-white/[0.12] dark:text-zinc-100 dark:hover:bg-white/[0.18]"
              : "border-zinc-200/80 bg-white text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
          }`}
        >
          <MoveHorizontal className="h-3.5 w-3.5 shrink-0 text-zinc-400" strokeWidth={1.75} />
          <span>{pageWidthLabel(pageWidthPref)}</span>
        </button>
      )}
      {tocItems.length >= 2 && (
        <div ref={tocRef} className="relative hidden shrink-0 md:block">
          <button
            type="button"
            onClick={() => onSetTocOpen((v) => !v)}
            aria-expanded={tocOpen}
            aria-label="Mục lục trang"
            title="Mục lục trang"
            className="inline-flex h-7 items-center gap-1 rounded-md border border-zinc-200/80 bg-white px-2 text-xs font-medium text-zinc-600 transition hover:bg-zinc-50 hover:text-zinc-900 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
          >
            <List className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
            <span>Mục lục</span>
            <span className="font-mono text-[10px] text-zinc-400">{tocItems.length}</span>
          </button>
          {tocOpen && (
            <>
              <div
                role="menu"
                aria-label="Mục lục"
                className="absolute right-0 top-8 z-20 max-h-72 w-64 max-w-[calc(100vw-2rem)] animate-pop-in overflow-y-auto rounded-xl border border-zinc-200/90 bg-white p-1.5 shadow-popover dark:border-white/[0.1] dark:bg-[#1b1b1f]"
              >
                <p className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                  Mục lục
                </p>
                {tocItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      onSetTocOpen(false);
                      const el = document.querySelector(`[data-id="${item.id}"]`);
                      el?.scrollIntoView({ behavior: "smooth", block: "center" });
                    }}
                    style={{ paddingLeft: `${(item.level - 1) * 12 + 8}px` }}
                    className="block w-full truncate rounded-md py-1.5 pr-2 text-left text-xs text-zinc-700 transition hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-white/[0.07]"
                  >
                    {item.text}
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      )}
      {hasDesktopMenu && (
        <div ref={desktopMenuRef} className="relative hidden shrink-0 md:block">
          <button
            type="button"
            data-testid="editor-desktop-menu-btn"
            onClick={() => setDesktopMenuOpen((v) => !v)}
            aria-haspopup="menu"
            aria-expanded={desktopMenuOpen}
            aria-label="Tùy chọn trang"
            title="Tùy chọn trang"
            className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-zinc-200/80 bg-white text-zinc-600 transition hover:bg-zinc-50 hover:text-zinc-900 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
          >
            <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.85} />
          </button>
          {desktopMenuOpen && (
            <div
              role="menu"
              aria-label="Tùy chọn trang"
              className="absolute right-0 top-8 z-20 w-52 animate-pop-in overflow-hidden rounded-xl border border-zinc-200/90 bg-white p-1 shadow-popover dark:border-white/[0.1] dark:bg-[#1b1b1f]"
            >
              {onCreateSubpage && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setDesktopMenuOpen(false);
                    onCreateSubpage();
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-white/[0.07]"
                >
                  <FilePlus2 className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
                  <span>Tạo trang con</span>
                </button>
              )}
              {onOpenTemplatePicker && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setDesktopMenuOpen(false);
                    onOpenTemplatePicker();
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-white/[0.07]"
                >
                  <LayoutTemplate className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
                  <span>Áp mẫu trang</span>
                </button>
              )}
              {onDeletePage && (
                <>
                  {(onCreateSubpage || onOpenTemplatePicker) && (
                    <div className="my-1 border-t border-zinc-100 dark:border-white/[0.06]" />
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setDesktopMenuOpen(false);
                      onDeletePage();
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-red-600 transition-colors hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/50"
                  >
                    <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                    <span>Xóa trang</span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      )}
      {windowControls}
    </header>
    <MobileActionSheet
      open={mobileMenuOpen}
      title={title || "Không tên"}
      subtitle={statusText}
      actions={mobileActions}
      onClose={() => setMobileMenuOpen(false)}
    >
      {tocItems.length >= 2 && (
        <div className="mt-2 border-t border-zinc-200/70 pt-2 dark:border-white/[0.08]">
          <p className="px-3 pb-1 text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
            Mục lục ({tocItems.length})
          </p>
          <div className="space-y-0.5">
            {tocItems.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  const el = document.querySelector(`[data-id="${item.id}"]`);
                  el?.scrollIntoView({ behavior: "smooth", block: "center" });
                }}
                style={{ paddingLeft: `${(item.level - 1) * 12 + 12}px` }}
                className="flex min-h-[40px] w-full items-center truncate rounded-lg pr-3 text-left text-[13px] text-zinc-700 transition hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-white/[0.07]"
              >
                <span className="truncate">{item.text}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </MobileActionSheet>
    </>
  );
}

export function EditorTitleRow({
  title,
  currentIcon,
  iconPickerOpen,
  iconTab,
  customIcon,
  titleFocusedRef,
  onToggleIconPicker,
  onCloseIconPicker,
  onChangeIconTab,
  onChangeCustomIcon,
  onApplyIcon,
  onChangeTitle,
  onFocusEditor,
}: {
  title: string;
  currentIcon?: string;
  iconPickerOpen: boolean;
  iconTab: "lucide" | "emoji";
  customIcon: string;
  titleFocusedRef: MutableRefObject<boolean>;
  onToggleIconPicker: () => void;
  onCloseIconPicker: () => void;
  onChangeIconTab: (tab: "lucide" | "emoji") => void;
  onChangeCustomIcon: (val: string) => void;
  onApplyIcon: (nextIcon: string | null) => void;
  onChangeTitle: (val: string) => void;
  onFocusEditor: () => void;
}) {
  useEffect(() => {
    if (!iconPickerOpen) return;
    const unregEsc = registerEscapeHandler(ESCAPE_PRIORITY.POPOVER, () => {
      onCloseIconPicker();
      return true;
    });
    const unregBack = registerBackHandler(BACK_PRIORITY.PALETTE, () => {
      onCloseIconPicker();
      return true;
    });
    return () => {
      unregEsc();
      unregBack();
    };
  }, [iconPickerOpen, onCloseIconPicker]);

  return (
    <div data-mize-capture-block="title" className="relative flex items-center gap-2.5">
      <button
        type="button"
        onClick={onToggleIconPicker}
        aria-label="Đổi biểu tượng trang"
        title="Đổi biểu tượng trang"
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 active:scale-95 dark:text-zinc-500 dark:hover:bg-white/[0.06] dark:hover:text-zinc-200"
      >
        <PageIcon
          icon={currentIcon}
          className="h-6 w-6 text-zinc-500 dark:text-zinc-400"
          emojiClassName="text-[26px] leading-none"
          strokeWidth={1.5}
        />
      </button>
      <input
        value={title}
        onChange={(e) => onChangeTitle(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onFocusEditor();
          }
        }}
        onFocus={() => {
          titleFocusedRef.current = true;
        }}
        onBlur={() => {
          titleFocusedRef.current = false;
        }}
        placeholder="Tiêu đề trang"
        aria-label="Tiêu đề trang"
        className="min-w-0 flex-1 bg-transparent text-2xl font-bold leading-tight tracking-[-0.025em] text-zinc-900 outline-none placeholder:text-zinc-300 dark:text-zinc-50 dark:placeholder:text-zinc-600 sm:text-[32px]"
      />
      {iconPickerOpen && (
        <>
          <div className="fixed inset-0 z-10" onClick={onCloseIconPicker} />
          <div
            role="dialog"
            aria-label="Chọn biểu tượng"
            className="absolute left-0 top-11 z-20 w-64 max-w-[calc(100vw-2rem)] animate-pop-in rounded-xl border border-zinc-200/90 bg-white p-3 shadow-popover dark:border-white/[0.1] dark:bg-[#1b1b1f]"
          >
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <div className="inline-flex rounded-lg border border-zinc-200/80 bg-zinc-50 p-0.5 dark:border-white/[0.08] dark:bg-white/[0.04]">
                <button
                  type="button"
                  onClick={() => onChangeIconTab("lucide")}
                  className={`rounded-md px-2 py-0.5 text-xs font-medium transition ${
                    iconTab === "lucide"
                      ? "bg-white text-zinc-900 ring-1 ring-zinc-200/80 dark:bg-white/[0.1] dark:text-zinc-100 dark:ring-white/[0.12]"
                      : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400"
                  }`}
                >
                  Biểu tượng
                </button>
                <button
                  type="button"
                  onClick={() => onChangeIconTab("emoji")}
                  className={`rounded-md px-2 py-0.5 text-xs font-medium transition ${
                    iconTab === "emoji"
                      ? "bg-white text-zinc-900 ring-1 ring-zinc-200/80 dark:bg-white/[0.1] dark:text-zinc-100 dark:ring-white/[0.12]"
                      : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400"
                  }`}
                >
                  Emoji
                </button>
              </div>
              {currentIcon && (
                <button
                  type="button"
                  onClick={() => onApplyIcon(null)}
                  className="rounded-md px-2 py-0.5 text-xs text-red-600 transition hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/50"
                >
                  Xóa
                </button>
              )}
            </div>
            {iconTab === "lucide" ? (
              <div className="grid grid-cols-5 gap-1">
                {LUCIDE_ICON_ITEMS.map((item) => {
                  const Comp = item.component;
                  const active = currentIcon === formatLucideIconValue(item.key);
                  return (
                    <button
                      key={item.key}
                      type="button"
                      title={item.label}
                      aria-label={item.label}
                      aria-pressed={active}
                      onClick={() => onApplyIcon(formatLucideIconValue(item.key))}
                      className={`flex h-9 w-full items-center justify-center rounded-md transition ${
                        active
                          ? "bg-zinc-100 text-zinc-900 ring-1 ring-zinc-300 dark:bg-white/[0.12] dark:text-zinc-100 dark:ring-white/[0.2]"
                          : "text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100"
                      }`}
                    >
                      <Comp className="h-4 w-4" strokeWidth={1.75} />
                    </button>
                  );
                })}
              </div>
            ) : (
              <>
                <div className="grid grid-cols-8 gap-1">
                  {ICON_PRESETS.map((em) => (
                    <button
                      key={em}
                      type="button"
                      onClick={() => onApplyIcon(em)}
                      className="rounded-md p-1 text-lg transition hover:bg-zinc-100 dark:hover:bg-white/[0.08]"
                    >
                      {em}
                    </button>
                  ))}
                </div>
                <div className="mt-2.5 flex gap-1">
                  <input
                    value={customIcon}
                    onChange={(e) => onChangeCustomIcon(e.target.value)}
                    placeholder="Emoji khác…"
                    aria-label="Emoji tùy chọn"
                    className="min-w-0 flex-1 rounded-md border border-zinc-200 bg-transparent px-2 py-1 text-base outline-none focus:border-zinc-400 dark:border-white/[0.1] dark:focus:border-white/30 sm:text-xs"
                  />
                  <button
                    type="button"
                    disabled={!customIcon.trim()}
                    onClick={() => onApplyIcon(customIcon.trim())}
                    className="rounded-md border border-zinc-200 px-2 py-1 text-xs transition hover:bg-zinc-100 disabled:opacity-40 dark:border-white/[0.1] dark:hover:bg-white/[0.07]"
                  >
                    Đặt
                  </button>
                </div>
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}
