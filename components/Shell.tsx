"use client";

import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Cloud,
  CloudOff,
  Monitor,
  Moon,
  PanelLeft,
  PanelLeftClose,
  PanelRightClose,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  Sun,
} from "lucide-react";
import {
  LEFT_DEFAULT,
  RIGHT_DEFAULT,
  clampLeftWidth,
  clampRightWidth,
} from "@/lib/layout";
import { nextThemePref, useTheme } from "@/lib/theme";
import { getMizeClient } from "@/src/client";
import { usePages } from "@/store/usePages";
import { useSync } from "@/store/useSync";
import { Chat } from "./Chat";
import { CommandPalette } from "./CommandPalette";
import { SettingsDialog, type SettingsTab } from "./SettingsDialog";
import { SyncConflictModal } from "./SyncConflictModal";
import { Tree } from "./Tree";

// BlockNote touches `window` at module init — client-only lazy load.
const LazyEditor = lazy(() => import("./Editor").then((m) => ({ default: m.Editor })));

function EditorSkeleton() {
  return (
    <div className="mx-auto max-w-[740px] px-8 py-14 sm:px-14">
      <div className="h-8 w-56 animate-pulse rounded-md bg-zinc-200/70 dark:bg-white/[0.06]" />
      <div className="mt-6 space-y-3">
        <div className="h-4 w-full animate-pulse rounded bg-zinc-100 dark:bg-white/[0.04]" />
        <div className="h-4 w-4/5 animate-pulse rounded bg-zinc-100 dark:bg-white/[0.04]" />
      </div>
    </div>
  );
}

type ViewportMode = "desktop" | "tablet" | "mobile";
type MobileTab = "tree" | "page" | "ai";

function detectViewport(): ViewportMode {
  if (typeof window === "undefined") return "desktop";
  if (window.innerWidth < 768) return "mobile";
  if (window.innerWidth < 1024) return "tablet";
  return "desktop";
}

function ThemeIcon({ pref }: { pref: "system" | "light" | "dark" }) {
  if (pref === "light") return <Sun className="h-3.5 w-3.5" strokeWidth={1.75} />;
  if (pref === "dark") return <Moon className="h-3.5 w-3.5" strokeWidth={1.75} />;
  return <Monitor className="h-3.5 w-3.5" strokeWidth={1.75} />;
}

function themeLabel(pref: "system" | "light" | "dark") {
  if (pref === "light") return "Sáng";
  if (pref === "dark") return "Tối";
  return "Hệ thống";
}

export function Shell() {
  const { pages, currentId, refresh, select } = usePages();
  const { pref: themePref, effective: effectiveTheme, setPref: setThemePref } = useTheme();
  const [viewport, setViewport] = useState<ViewportMode>("desktop");
  const [mobileTab, setMobileTab] = useState<MobileTab>("page");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);

  const [leftW, setLeftW] = useState(LEFT_DEFAULT);
  const [rightW, setRightW] = useState(RIGHT_DEFAULT);
  const [leftOpen, setLeftOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(false);
  const [resizingSide, setResizingSide] = useState<"left" | "right" | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");
  const [mounted, setMounted] = useState(false);
  const persisted = useRef(false);

  const openSettings = useCallback((tab: SettingsTab = "general") => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  }, []);

  useEffect(() => {
    setMounted(true);
    setLeftW(clampLeftWidth(window.localStorage.getItem("mize:leftW")));
    setRightW(clampRightWidth(window.localStorage.getItem("mize:rightW")));
    setLeftOpen(window.localStorage.getItem("mize:leftOpen") !== "0");
    setRightOpen(window.localStorage.getItem("mize:rightOpen") === "1");

    const onResize = () => setViewport(detectViewport());
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    void getMizeClient().setWindowTheme?.(effectiveTheme);
  }, [effectiveTheme]);

  useEffect(() => {
    const onOpenSettings = () => openSettings("ai");
    window.addEventListener("mize:open-settings", onOpenSettings);
    const client = getMizeClient();
    if (client.getSyncState) {
      void useSync.getState().refresh();
    }
    const unsubscribe = client.subscribeEvents?.({
      onPagesChanged: () => void usePages.getState().refresh(),
      onSyncStatus: (syncState) => useSync.getState().applyState(syncState),
      onSyncConflict: () => useSync.getState().openConflicts(),
    });
    return () => {
      window.removeEventListener("mize:open-settings", onOpenSettings);
      unsubscribe?.();
    };
  }, []);

  const onResizeMove = useCallback(
    (e: MouseEvent) => {
      if (resizingSide === "left") {
        setLeftW(clampLeftWidth(e.clientX));
      } else if (resizingSide === "right") {
        setRightW(clampRightWidth(window.innerWidth - e.clientX));
      }
    },
    [resizingSide]
  );

  const stopResize = useCallback(() => {
    setResizingSide(null);
  }, []);

  useEffect(() => {
    if (!resizingSide) return;
    window.addEventListener("mousemove", onResizeMove);
    window.addEventListener("mouseup", stopResize, { once: true });
    return () => {
      window.removeEventListener("mousemove", onResizeMove);
      window.removeEventListener("mouseup", stopResize);
    };
  }, [resizingSide, onResizeMove, stopResize]);

  // R-T9-t5minors: guard the persist so the mount render never overwrites
  // stored widths before the read effect applies them.
  useEffect(() => {
    if (!persisted.current) {
      persisted.current = true;
      return;
    }
    if (!resizingSide) {
      window.localStorage.setItem("mize:leftW", String(leftW));
      window.localStorage.setItem("mize:rightW", String(rightW));
    }
  }, [resizingSide, leftW, rightW]);

  const toggleLeft = useCallback(() => {
    if (viewport === "tablet") {
      setDrawerOpen((v) => !v);
      return;
    }
    if (viewport === "mobile") {
      setMobileTab((t) => (t === "tree" ? "page" : "tree"));
      return;
    }
    setLeftOpen((v) => {
      window.localStorage.setItem("mize:leftOpen", v ? "0" : "1");
      return !v;
    });
  }, [viewport]);

  const toggleRight = useCallback(() => {
    if (viewport === "mobile") {
      setMobileTab((t) => (t === "ai" ? "page" : "ai"));
      return;
    }
    setRightOpen((v) => {
      window.localStorage.setItem("mize:rightOpen", v ? "0" : "1");
      return !v;
    });
  }, [viewport]);

  const openRight = useCallback(() => {
    if (viewport === "mobile") {
      setMobileTab("ai");
      return;
    }
    window.localStorage.setItem("mize:rightOpen", "1");
    setRightOpen(true);
  }, [viewport]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      const key = e.key.toLowerCase();
      if (key === "b") {
        e.preventDefault();
        toggleLeft();
      } else if (key === "j") {
        e.preventDefault();
        toggleRight();
      } else if (key === "s") {
        e.preventDefault();
        window.dispatchEvent(new Event("mize:save-now"));
      } else if (key === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleLeft, toggleRight]);

  const createQuickPage = useCallback(
    async (title: string) => {
      try {
        const meta = await getMizeClient().createPage(title.trim() || "Trang mới", "root");
        await refresh();
        select(meta.id);
        if (viewport === "mobile") setMobileTab("page");
      } catch {
        /* ignore */
      }
    },
    [refresh, select, viewport]
  );

  const current = currentId ? pages[currentId] : undefined;

  function handleSettingsSaved() {
    setSettingsOpen(false);
    window.dispatchEvent(new Event("mize:settings-saved"));
  }

  const syncState = useSync((s) => s.state);
  const syncBusy = useSync((s) => s.busy);

  function renderSyncStatusBar() {
    if (!syncState || !getMizeClient().syncNow) return null;
    const status = syncBusy ? "syncing" : syncState.status;

    let label = "Kết nối GitHub…";
    let dotCls = "bg-zinc-400";
    let Icon = Cloud;
    let onClick = () => openSettings("github");
    let title = "Cấu hình đồng bộ GitHub trong Cài đặt";

    if (status === "syncing") {
      label = "Đang đồng bộ…";
      dotCls = "bg-indigo-500 animate-pulse";
      Icon = RefreshCw;
      onClick = () => {};
      title = "Đang đồng bộ với GitHub";
    } else if (status === "conflict") {
      label = `Xung đột (${syncState.conflicts.length})`;
      dotCls = "bg-amber-500";
      Icon = AlertTriangle;
      onClick = () => useSync.getState().openConflicts();
      title = "Bấm để xử lý xung đột đồng bộ";
    } else if (status === "dirty") {
      label = `Chưa đồng bộ (${syncState.dirtyCount})`;
      dotCls = "bg-amber-500";
      Icon = Cloud;
      onClick = () => void useSync.getState().syncNow();
      title = `${syncState.repo ?? "GitHub"} (${syncState.branch}) — bấm để đồng bộ ngay`;
    } else if (status === "idle") {
      label = "Đã đồng bộ";
      dotCls = "bg-emerald-500";
      Icon = Cloud;
      onClick = () => void useSync.getState().syncNow();
      title = `${syncState.repo ?? "GitHub"} (${syncState.branch}) — bấm để kiểm tra cập nhật`;
    } else if (status === "offline") {
      label = "Ngoại tuyến";
      dotCls = "bg-zinc-400";
      Icon = CloudOff;
      onClick = () => void useSync.getState().syncNow();
      title = syncState.lastError ?? "Không có kết nối mạng — bấm để thử lại";
    } else if (status === "error") {
      label = "Lỗi sync";
      dotCls = "bg-rose-500";
      Icon = AlertTriangle;
      onClick = () => openSettings("github");
      title = syncState.lastError ?? "Lỗi đồng bộ GitHub — bấm để kiểm tra cài đặt";
    }

    return (
      <div className="border-t border-zinc-200/70 px-2 py-1 dark:border-white/[0.07]">
        <button
          type="button"
          disabled={status === "syncing"}
          onClick={onClick}
          title={title}
          className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-[12px] font-medium text-zinc-600 transition hover:bg-black/[0.05] hover:text-zinc-900 disabled:opacity-60 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-zinc-100"
        >
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotCls}`} />
          <Icon className={`h-3.5 w-3.5 shrink-0 ${status === "syncing" ? "animate-spin" : ""}`} strokeWidth={1.75} />
          <span className="min-w-0 flex-1 truncate text-left">{label}</span>
        </button>
      </div>
    );
  }

  function renderSidebarContent(onPickPage?: () => void) {
    return (
      <>
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-zinc-200/60 px-3 dark:border-white/[0.06]">
          <div className="flex items-center gap-2">
            <span className="flex h-5 w-5 items-center justify-center rounded-md bg-zinc-900 text-[11px] font-semibold text-white dark:bg-zinc-100 dark:text-zinc-900">
              M
            </span>
            <span className="text-[13px] font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
              Mize
            </span>
          </div>
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              title="Tìm nhanh (Ctrl/Cmd+K)"
              aria-label="Tìm nhanh"
              className="flex h-7 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.07] dark:hover:text-zinc-100"
            >
              <Search className="h-3 w-3" strokeWidth={1.75} />
              <span className="font-mono text-[10px] opacity-80">⌘K</span>
            </button>
            {viewport === "desktop" && (
              <button
                type="button"
                onClick={toggleLeft}
                title="Thu gọn cây trang (Ctrl/Cmd+B)"
                aria-label="Thu gọn cây trang"
                className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-black/[0.05] hover:text-zinc-700 dark:hover:bg-white/[0.07] dark:hover:text-zinc-200"
              >
                <PanelLeftClose className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
            )}
          </div>
        </div>
        <div className="min-h-0 flex-1">
          <Tree onSelect={onPickPage} />
        </div>
        {renderSyncStatusBar()}
        <div className="flex items-center gap-1 border-t border-zinc-200/70 px-2 py-1.5 dark:border-white/[0.07]">
          <button
            type="button"
            onClick={() => openSettings("general")}
            aria-label="Cài đặt"
            title="Cài đặt chung, AI và GitHub"
            className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-[13px] font-medium text-zinc-600 transition hover:bg-black/[0.05] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-zinc-100"
          >
            <Settings className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
            <span className="truncate">Cài đặt</span>
          </button>
          <button
            type="button"
            onClick={() => setThemePref(nextThemePref(themePref))}
            aria-label={`Giao diện: ${themeLabel(themePref)}`}
            title={`Giao diện: ${themeLabel(themePref)} (bấm để đổi)`}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-zinc-100"
          >
            <ThemeIcon pref={themePref} />
          </button>
        </div>
      </>
    );
  }

  function renderMainContent() {
    if (current) {
      if (!mounted) return <EditorSkeleton />;
      return (
        <Suspense fallback={<EditorSkeleton />}>
          <LazyEditor
            key={current.id}
            pageId={current.id}
            aiOpen={rightOpen}
            onOpenAI={toggleRight}
            leftCollapsed={viewport === "desktop" && !leftOpen}
            onOpenLeft={toggleLeft}
          />
        </Suspense>
      );
    }
    return (
      <div className="flex h-full flex-col">
        {viewport === "desktop" && (
          <div className="flex h-11 items-center justify-between border-b border-zinc-200/60 bg-white/95 px-4 dark:border-white/[0.06] dark:bg-[#141416]/95">
            <div>
              {!leftOpen && (
                <button
                  type="button"
                  onClick={toggleLeft}
                  aria-label="Mở cây trang"
                  title="Mở cây trang (Ctrl/Cmd+B)"
                  className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-zinc-100"
                >
                  <PanelLeft className="h-4 w-4" strokeWidth={1.75} />
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={toggleRight}
              title={rightOpen ? "Thu gọn panel AI (Ctrl/Cmd+J)" : "Mở panel AI (Ctrl/Cmd+J)"}
              aria-label={rightOpen ? "Thu gọn panel AI" : "Mở panel AI"}
              aria-pressed={rightOpen}
              className={`inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs font-medium transition active:scale-[0.98] ${
                rightOpen
                  ? "border-indigo-300/80 bg-indigo-50/70 text-indigo-700 dark:border-indigo-500/40 dark:bg-indigo-500/15 dark:text-indigo-300"
                  : "border-zinc-200/80 bg-white text-zinc-700 hover:bg-zinc-50 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
              }`}
            >
              <Sparkles className="h-3.5 w-3.5 text-indigo-500 dark:text-indigo-400" strokeWidth={1.75} />
              <span>AI</span>
            </button>
          </div>
        )}
        <div className="mx-auto flex max-w-md flex-1 flex-col items-center justify-center px-6 py-16 text-center">
          <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-zinc-200/80 bg-zinc-50 text-zinc-700 shadow-soft dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-200">
            <Sparkles className="h-5 w-5" strokeWidth={1.6} />
          </div>
          <h1 className="mt-4 text-lg font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
            Chào mừng đến với Mize
          </h1>
          <p className="mt-1.5 text-[13px] leading-relaxed text-zinc-500 dark:text-zinc-400">
            Ghi chú Markdown local-first theo cây thư mục. Chọn một trang bên trái hoặc bắt đầu nhanh bên dưới.
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => void createQuickPage("Trang mới")}
              className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-3 py-1.5 text-[13px] font-medium text-white shadow-soft transition hover:bg-zinc-800 active:scale-[0.98] dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={2} />
              Tạo trang mới
            </button>
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200/90 bg-white px-3 py-1.5 text-[13px] font-medium text-zinc-700 shadow-soft transition hover:bg-zinc-50 active:scale-[0.98] dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
            >
              <Search className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
              Tìm nhanh
              <kbd className="ml-1 rounded bg-zinc-100 px-1 py-0.5 font-mono text-[10px] text-zinc-500 dark:bg-white/[0.08] dark:text-zinc-400">
                ⌘K
              </kbd>
            </button>
          </div>
        </div>
      </div>
    );
  }

  function renderAiPanel(showCollapseBtn: boolean) {
    return (
      <div className="flex min-h-0 flex-1 animate-fade-in flex-col">
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-zinc-200/60 px-3 dark:border-white/[0.06]">
          <div className="flex items-center gap-1.5 text-[13px] font-semibold text-zinc-800 dark:text-zinc-100">
            <Sparkles className="h-3.5 w-3.5 text-indigo-500 dark:text-indigo-400" strokeWidth={1.75} />
            <span>Trợ lý AI</span>
          </div>
          {showCollapseBtn && (
            <button
              type="button"
              onClick={toggleRight}
              aria-label="Thu gọn panel AI"
              title="Thu gọn panel AI (Ctrl/Cmd+J)"
              className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-black/[0.05] hover:text-zinc-700 dark:hover:bg-white/[0.07] dark:hover:text-zinc-200"
            >
              <PanelRightClose className="h-3.5 w-3.5" strokeWidth={1.75} />
            </button>
          )}
        </div>
        <div className="flex min-h-0 flex-1 flex-col p-3">
          <Chat />
        </div>
      </div>
    );
  }

  function renderOverlays() {
    return (
      <>
        {settingsOpen && (
          <SettingsDialog
            initialTab={settingsTab}
            onClose={() => setSettingsOpen(false)}
            onSaved={handleSettingsSaved}
          />
        )}
        <SyncConflictModal />
        {paletteOpen && (
          <CommandPalette
            onClose={() => setPaletteOpen(false)}
            onSelectPage={(id) => {
              select(id);
              if (viewport === "mobile") setMobileTab("page");
              if (viewport === "tablet") setDrawerOpen(false);
            }}
              onCreatePage={(t) => void createQuickPage(t)}
              onOpenSettings={() => openSettings("general")}
              onToggleAI={toggleRight}
            onCycleTheme={() => setThemePref(nextThemePref(themePref))}
          />
        )}
      </>
    );
  }

  if (viewport === "mobile") {
    return (
      <div className="flex h-screen w-full flex-col overflow-x-hidden bg-white dark:bg-[#141416]">
        <header className="flex h-11 shrink-0 items-center justify-between border-b border-zinc-200/60 bg-white/95 px-3 dark:border-white/[0.06] dark:bg-[#141416]/95">
          <span className="text-xs font-semibold tracking-tight text-zinc-700 dark:text-zinc-200">Mize</span>
          <span className="min-w-0 flex-1 truncate px-2 text-center text-[13px] font-medium text-zinc-800 dark:text-zinc-100">
            {mobileTab === "tree" ? "Cây trang" : mobileTab === "ai" ? "Trợ lý AI" : current?.title ?? "Trang"}
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              aria-label="Tìm nhanh"
              className="flex h-8 w-8 items-center justify-center rounded-md text-zinc-600 dark:text-zinc-300"
            >
              <Search className="h-4 w-4" strokeWidth={1.75} />
            </button>
            <button
              type="button"
              onClick={() => openSettings("general")}
              aria-label="Cài đặt"
              className="flex h-8 w-8 items-center justify-center rounded-md text-zinc-600 dark:text-zinc-300"
            >
              <Settings className="h-4 w-4" strokeWidth={1.75} />
            </button>
          </div>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {mobileTab === "tree" && (
            <div className="flex h-full flex-col bg-[#f7f7f5] pt-2 dark:bg-[#101012]">
              <Tree onSelect={() => setMobileTab("page")} />
            </div>
          )}
          {mobileTab === "page" && renderMainContent()}
          {mobileTab === "ai" && (
            <div className="flex h-full flex-col bg-[#f7f7f5] dark:bg-[#101012]">{renderAiPanel(false)}</div>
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
              onClick={() => setMobileTab(tab.id)}
              aria-current={mobileTab === tab.id ? "page" : undefined}
              className={`min-h-[44px] py-2 font-medium transition ${
                mobileTab === tab.id
                  ? "text-indigo-600 dark:text-indigo-400"
                  : "text-zinc-500 dark:text-zinc-400"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </nav>
        {renderOverlays()}
      </div>
    );
  }

  if (viewport === "tablet") {
    return (
      <div className="relative flex h-screen w-full flex-col overflow-x-hidden bg-white dark:bg-[#141416]">
        <header className="flex h-11 shrink-0 items-center justify-between border-b border-zinc-200/60 bg-white/95 px-3 dark:border-white/[0.06] dark:bg-[#141416]/95">
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            aria-label="Mở cây trang"
            className="inline-flex min-h-[32px] items-center gap-1.5 rounded-md border border-zinc-200/80 bg-white px-2.5 text-xs font-medium text-zinc-700 shadow-soft dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200"
          >
            <PanelLeft className="h-3.5 w-3.5" strokeWidth={1.75} />
            Cây
          </button>
          <span className="truncate px-3 text-[13px] font-medium text-zinc-700 dark:text-zinc-200">
            {current?.title ?? "Mize"}
          </span>
          {!current ? (
            <button
              type="button"
              onClick={toggleRight}
              aria-label="Mở AI Chat"
              className="inline-flex min-h-[32px] items-center gap-1.5 rounded-md border border-zinc-200/80 bg-white px-2.5 text-xs font-medium text-zinc-700 shadow-soft dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200"
            >
              <Sparkles className="h-3.5 w-3.5 text-indigo-500" strokeWidth={1.75} />
              AI
            </button>
          ) : (
            <div className="w-12" />
          )}
        </header>
        <main className="min-h-0 flex-1 overflow-y-auto">{renderMainContent()}</main>
        {drawerOpen && (
          <div className="fixed inset-0 z-30 flex bg-black/30 backdrop-blur-[1px]" onClick={() => setDrawerOpen(false)}>
            <aside
              aria-label="Điều hướng"
              onClick={(e) => e.stopPropagation()}
              className="flex h-full w-72 max-w-[85vw] flex-col border-r border-zinc-200/80 bg-[#f7f7f5] shadow-popover dark:border-white/[0.08] dark:bg-[#101012]"
            >
              {renderSidebarContent(() => setDrawerOpen(false))}
            </aside>
          </div>
        )}
        {rightOpen && (
          <div className="fixed inset-0 z-30 flex justify-end bg-black/30 backdrop-blur-[1px]" onClick={() => setRightOpen(false)}>
            <aside
              aria-label="Trợ lý AI"
              onClick={(e) => e.stopPropagation()}
              className="flex h-full w-80 max-w-[90vw] flex-col border-l border-zinc-200/80 bg-[#f7f7f5] shadow-popover dark:border-white/[0.08] dark:bg-[#101012]"
            >
              {renderAiPanel(true)}
            </aside>
          </div>
        )}
        {renderOverlays()}
      </div>
    );
  }

  return (
    <div
      className="grid h-screen w-full overflow-x-hidden bg-white dark:bg-[#141416]"
      style={{
        gridTemplateColumns: `${leftOpen ? leftW : 0}px minmax(0,1fr) ${rightOpen ? rightW : 0}px`,
      }}
    >
      {leftOpen ? (
        <aside
          aria-label="Điều hướng"
          className="relative flex min-h-0 flex-col border-r border-zinc-200/70 bg-[#f7f7f5] dark:border-white/[0.07] dark:bg-[#101012]"
        >
          {renderSidebarContent()}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Đổi độ rộng cột trái"
            title="Kéo để đổi độ rộng · Double-click để đặt lại"
            onMouseDown={() => setResizingSide("left")}
            onDoubleClick={() => setLeftW(LEFT_DEFAULT)}
            className="absolute inset-y-0 right-0 w-1 cursor-col-resize transition-colors hover:bg-indigo-400/50 dark:hover:bg-indigo-500/40"
          />
        </aside>
      ) : (
        <div />
      )}

      <main className="relative min-h-0 overflow-y-auto bg-white dark:bg-[#141416]">{renderMainContent()}</main>

      {rightOpen ? (
        <aside
          aria-label="Trợ lý AI"
          className="relative flex min-h-0 flex-col border-l border-zinc-200/70 bg-[#f7f7f5] dark:border-white/[0.07] dark:bg-[#101012]"
        >
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Đổi độ rộng cột phải"
            title="Kéo để đổi độ rộng · Double-click để đặt lại"
            onMouseDown={() => setResizingSide("right")}
            onDoubleClick={() => setRightW(RIGHT_DEFAULT)}
            className="absolute inset-y-0 left-0 z-10 w-1 cursor-col-resize transition-colors hover:bg-indigo-400/50 dark:hover:bg-indigo-500/40"
          />
          {renderAiPanel(true)}
        </aside>
      ) : (
        <div />
      )}

      {renderOverlays()}
    </div>
  );
}
