"use client";

import { Suspense, lazy, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  Cloud,
  CloudOff,
  LayoutTemplate,
  Monitor,
  Moon,
  PanelLeft,
  PanelLeftClose,
  Plus,
  RefreshCw,
  Search,
  Settings,
  ShieldAlert,
  Sparkles,
  Sun,
  X,
} from "lucide-react";
import { LEFT_DEFAULT, clampLeftWidth } from "@/lib/layout";
import { formatReminderPreviewLine, formatUnreadBadgeCount } from "@/lib/notifications/format";
import { pageWidthContainerClass, usePageWidth } from "@/lib/page-width";
import { nextThemePref, useTheme } from "@/lib/theme";
import { readUiStorage, writeUiStorage } from "@/lib/ui-storage";
import { getMizeClient, isTauriRuntime, type MizeClient, type MizeEventHandlers } from "@/src/client";
import { selectAiLauncherPreview, useNotifications } from "@/store/useNotifications";
import { usePages } from "@/store/usePages";
import { useSync } from "@/store/useSync";
import { useTasks } from "@/store/useTasks";
import { useWorkspaceView, type WorkspaceViewKind } from "@/store/useWorkspaceView";
import { useAiCapture } from "@/store/useAiCapture";
import { hasActiveAiStreams, useChatRuntime } from "@/store/useChatRuntime";
import { handlePdfRenderRequest } from "@/lib/ai/pdf-renderer";
import { formatRelativeTimeVi } from "@/lib/ai/chat-history";
import { editorRemote } from "@/lib/editor/editorRemote";
import { recentPageContextLabel, recentPages } from "@/lib/pages/selectors";
import { Chat } from "./Chat";
import { CommandPalette } from "./CommandPalette";
import { PageIcon } from "./PageIcon";
import { SettingsDialog, type SettingsTab } from "./SettingsDialog";
import { SyncConflictModal } from "./SyncConflictModal";
import { SyncSecretWarningModal } from "./SyncSecretWarningModal";
import type { TemplatePickerRequest } from "./TemplatePickerModal";
import { Tree } from "./Tree";
import { WindowControls } from "./WindowControls";

// BlockNote touches `window` at module init — client-only lazy load.
const LazyEditor = lazy(() => import("./Editor").then((m) => ({ default: m.Editor })));
const LazyTemplatePickerModal = lazy(() =>
  import("./TemplatePickerModal").then((m) => ({ default: m.TemplatePickerModal }))
);
const LazyTodayView = lazy(() =>
  import("./tasks/TodayView").then((m) => ({ default: m.TodayView }))
);
const LazyCalendarView = lazy(() =>
  import("./tasks/CalendarView").then((m) => ({ default: m.CalendarView }))
);

function SkeletonHeader({
  leftCollapsed = false,
  onOpenLeft,
  windowControls,
}: {
  leftCollapsed?: boolean;
  onOpenLeft?: () => void;
  windowControls?: ReactNode;
}) {
  if (!leftCollapsed && !windowControls) return null;
  return (
    <header
      data-tauri-drag-region
      className={`sticky top-0 z-10 flex h-11 shrink-0 select-none items-center justify-between border-b border-zinc-200/60 bg-white/95 ${windowControls ? "pl-4 pr-0" : "px-4"} backdrop-blur-md dark:border-white/[0.06] dark:bg-[#141416]/95`}
    >
      {leftCollapsed && onOpenLeft ? (
        <button
          type="button"
          onClick={onOpenLeft}
          aria-label="Mở cây trang"
          title="Mở cây trang (Ctrl/Cmd+B)"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-zinc-100"
        >
          <PanelLeft className="h-4 w-4" strokeWidth={1.75} />
        </button>
      ) : (
        <div className="pointer-events-none h-4 w-32 animate-pulse rounded bg-zinc-200/70 dark:bg-white/[0.06]" />
      )}
      <div data-tauri-drag-region className="min-w-0 flex-1 self-stretch" />
      {windowControls}
    </header>
  );
}

function EditorSkeleton({
  widthClass,
  leftCollapsed,
  onOpenLeft,
  windowControls,
}: {
  widthClass: string;
  leftCollapsed?: boolean;
  onOpenLeft?: () => void;
  windowControls?: ReactNode;
}) {
  return (
    <div className="flex min-h-full flex-col">
      <SkeletonHeader
        leftCollapsed={leftCollapsed}
        onOpenLeft={onOpenLeft}
        windowControls={windowControls}
      />
      <div className={`mx-auto w-full ${widthClass} px-4 py-10 sm:px-10 sm:py-14 md:px-14`}>
        <div className="h-8 w-56 animate-pulse rounded-md bg-zinc-200/70 dark:bg-white/[0.06]" />
        <div className="mt-6 space-y-3">
          <div className="h-4 w-full animate-pulse rounded bg-zinc-100 dark:bg-white/[0.04]" />
          <div className="h-4 w-4/5 animate-pulse rounded bg-zinc-100 dark:bg-white/[0.04]" />
        </div>
      </div>
    </div>
  );
}

function TaskViewSkeleton({
  leftCollapsed,
  onOpenLeft,
  windowControls,
}: {
  leftCollapsed?: boolean;
  onOpenLeft?: () => void;
  windowControls?: ReactNode;
}) {
  return (
    <div className="flex min-h-full flex-col">
      <SkeletonHeader
        leftCollapsed={leftCollapsed}
        onOpenLeft={onOpenLeft}
        windowControls={windowControls}
      />
      <div className="mx-auto w-full max-w-3xl px-4 py-8 sm:px-8">
        <div className="h-16 w-full animate-pulse rounded-xl bg-zinc-200/70 dark:bg-white/[0.06]" />
        <div className="mt-6 space-y-3">
          <div className="h-10 w-full animate-pulse rounded-lg bg-zinc-100 dark:bg-white/[0.04]" />
          <div className="h-10 w-5/6 animate-pulse rounded-lg bg-zinc-100 dark:bg-white/[0.04]" />
        </div>
      </div>
    </div>
  );
}

type ViewportMode = "desktop" | "tablet" | "mobile";
type MobileTab = "tree" | "page" | "ai";

const WELCOME_RECENT_LIMIT = 6;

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

export function initShellNotifications(
  client: MizeClient,
  onOpenAiNotifications?: () => void
): void {
  if (client.getNotificationSnapshot) {
    void useNotifications.getState().refresh();
  }
  if (client.consumeTrayOpenNotifications) {
    void client
      .consumeTrayOpenNotifications()
      .then((shouldOpen) => {
        if (shouldOpen) onOpenAiNotifications?.();
      })
      .catch(() => {});
  }
  void client
    .getSettings?.()
    .then((s) => {
      if (typeof s.notifications?.soundEnabled === "boolean") {
        useNotifications.getState().setSoundEnabled(s.notifications.soundEnabled);
      }
    })
    .catch(() => {});
}

export function shouldHideChatForCapture(
  captureActive: boolean,
  workspaceView: WorkspaceViewKind
): boolean {
  return captureActive && workspaceView === "page";
}

export function syncAiNotificationThreadOnOpen(openForNotifications: boolean): void {
  const notif = useNotifications.getState();
  if (openForNotifications) {
    notif.openAiNotifications();
  } else if (notif.aiThreadOpen && notif.unread.length === 0) {
    notif.closeAiNotifications();
  }
}

export function resetAiNotificationThreadOnClose(): void {
  if (useNotifications.getState().aiThreadOpen) {
    useNotifications.getState().closeAiNotifications();
  }
}

export function initShellTasks(client: MizeClient): void {
  if (typeof client.listTasks === "function") {
    void useTasks.getState().refresh();
  }
}

export function buildShellEventHandlers(opts?: {
  onOpenAiNotifications?: () => void;
  onPrepareClose?: () => void;
}): MizeEventHandlers {
  return {
    onPagesChanged: () => void usePages.getState().refresh(),
    onSyncStatus: (syncState) => useSync.getState().applyState(syncState),
    onSyncConflict: () => useSync.getState().openConflicts(),
    onSyncSecretWarning: () => useSync.getState().openSecretWarnings(),
    onPdfRenderRequest: (req) => {
      void handlePdfRenderRequest(req).then((res) => getMizeClient().respondPdfRender?.(res));
    },
    onNotificationsChanged: () => void useNotifications.getState().refresh(),
    onReminderTriggered: (item) => useNotifications.getState().handleTriggered(item),
    ...(opts?.onOpenAiNotifications
      ? { onOpenAiNotifications: opts.onOpenAiNotifications }
      : {}),
    ...(opts?.onPrepareClose ? { onPrepareClose: opts.onPrepareClose } : {}),
    onTasksChanged: () => void useTasks.getState().refresh(),
  };
}

export interface ShellProps {
  initialViewport?: ViewportMode;
  initialMobileTab?: MobileTab;
  initialLeftOpen?: boolean;
  forceWindowControls?: boolean;
}

export function Shell({
  initialViewport = "desktop",
  initialMobileTab = "page",
  initialLeftOpen = true,
  forceWindowControls,
}: ShellProps) {
  const showWindowControls = forceWindowControls ?? isTauriRuntime();
  const { pages, currentId, refresh, select } = usePages();
  const workspaceView = useWorkspaceView((s) => s.view);
  const { pref: themePref, effective: effectiveTheme, setPref: setThemePref } = useTheme();
  const { pref: pageWidthPref } = usePageWidth();
  const [viewport, setViewport] = useState<ViewportMode>(initialViewport);
  const [mobileTab, setMobileTab] = useState<MobileTab>(initialMobileTab);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [templatePicker, setTemplatePicker] = useState<TemplatePickerRequest | null>(null);

  const openTemplatePicker = useCallback((req: TemplatePickerRequest = {}) => {
    setTemplatePicker(req);
  }, []);

  const [leftW, setLeftW] = useState(LEFT_DEFAULT);
  const [leftOpen, setLeftOpen] = useState(initialLeftOpen);
  const [rightOpen, setRightOpen] = useState(false);
  const [aiExpanded, setAiExpanded] = useState(false);
  const [resizingLeft, setResizingLeft] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");
  const [mounted, setMounted] = useState(false);
  const persisted = useRef(false);
  const captureActive = useAiCapture((s) => s.active);
  const aiBackgroundBusy = useChatRuntime((s) => hasActiveAiStreams(s.sessions));
  const unreadReminders = useNotifications((s) => s.unread);
  const aiPreviewDismissed = useNotifications((s) => s.aiPreviewDismissed);
  const aiLauncherPreview = selectAiLauncherPreview(unreadReminders, aiPreviewDismissed);
  const unreadBadge = formatUnreadBadgeCount(aiLauncherPreview.unreadCount);
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  const openSettings = useCallback((tab: SettingsTab = "general") => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  }, []);

  useEffect(() => {
    setMounted(true);
    setLeftW(clampLeftWidth(readUiStorage("mize:leftW")));
    setLeftOpen(readUiStorage("mize:leftOpen") !== "0");
    setRightOpen(readUiStorage("mize:rightOpen") === "1");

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
    const onOpenAi = () => {
      useNotifications.getState().closeAiNotifications();
      if (viewportRef.current === "mobile") {
        setMobileTab("ai");
      } else {
        writeUiStorage("mize:rightOpen", "1");
        setRightOpen(true);
      }
    };
    const onOpenMainView = () => {
      if (viewportRef.current === "mobile") {
        setMobileTab("page");
      } else if (viewportRef.current === "tablet") {
        setDrawerOpen(false);
      }
    };
    const onOpenAiNotifications = () => {
      useNotifications.getState().openAiNotifications();
      if (viewportRef.current === "mobile") {
        setMobileTab("ai");
      } else {
        writeUiStorage("mize:rightOpen", "1");
        setRightOpen(true);
      }
    };
    window.addEventListener("mize:open-settings", onOpenSettings);
    window.addEventListener("mize:open-ai", onOpenAi);
    window.addEventListener("mize:open-main-view", onOpenMainView);
    const client = getMizeClient();
    if (client.getSyncState) {
      void useSync.getState().refresh();
    }
    initShellNotifications(client, onOpenAiNotifications);
    initShellTasks(client);
    const onPrepareClose = () => {
      void Promise.resolve(editorRemote.flushSave?.()).finally(() => {
        void client.signalCloseReady?.();
      });
    };
    const unsubscribe = client.subscribeEvents?.(
      buildShellEventHandlers({ onOpenAiNotifications, onPrepareClose })
    );
    return () => {
      window.removeEventListener("mize:open-settings", onOpenSettings);
      window.removeEventListener("mize:open-ai", onOpenAi);
      window.removeEventListener("mize:open-main-view", onOpenMainView);
      unsubscribe?.();
    };
  }, [openSettings]);

  useEffect(() => {
    if (captureActive && workspaceView !== "page") {
      useAiCapture.getState().cancelCapture();
      return;
    }
    if (captureActive && viewport === "mobile") {
      setMobileTab("page");
    }
  }, [captureActive, viewport, workspaceView]);

  const onResizeMove = useCallback((e: MouseEvent) => {
    setLeftW(clampLeftWidth(e.clientX));
  }, []);

  const stopResize = useCallback(() => {
    setResizingLeft(false);
  }, []);

  useEffect(() => {
    if (!resizingLeft) return;
    window.addEventListener("mousemove", onResizeMove);
    window.addEventListener("mouseup", stopResize, { once: true });
    return () => {
      window.removeEventListener("mousemove", onResizeMove);
      window.removeEventListener("mouseup", stopResize);
    };
  }, [resizingLeft, onResizeMove, stopResize]);

  // R-T9-t5minors: guard the persist so the mount render never overwrites
  // stored widths before the read effect applies them.
  useEffect(() => {
    if (!persisted.current) {
      persisted.current = true;
      return;
    }
    if (!resizingLeft) {
      writeUiStorage("mize:leftW", String(leftW));
    }
  }, [resizingLeft, leftW]);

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
      writeUiStorage("mize:leftOpen", v ? "0" : "1");
      return !v;
    });
  }, [viewport]);

  const toggleRight = useCallback(() => {
    if (viewport === "mobile") {
      const nextTab = mobileTab === "ai" ? "page" : "ai";
      if (nextTab === "ai") {
        syncAiNotificationThreadOnOpen(false);
      } else {
        resetAiNotificationThreadOnClose();
      }
      setMobileTab(nextTab);
      return;
    }
    const nextOpen = !rightOpen;
    if (nextOpen) {
      syncAiNotificationThreadOnOpen(false);
    } else {
      resetAiNotificationThreadOnClose();
    }
    writeUiStorage("mize:rightOpen", nextOpen ? "1" : "0");
    setRightOpen(nextOpen);
  }, [viewport, mobileTab, rightOpen]);

  const openAiToNotifications = useCallback(() => {
    useNotifications.getState().openAiNotifications();
    if (viewport === "mobile") {
      setMobileTab("ai");
      return;
    }
    writeUiStorage("mize:rightOpen", "1");
    setRightOpen(true);
  }, [viewport]);

  const closeAi = useCallback(() => {
    resetAiNotificationThreadOnClose();
    if (viewport === "mobile") {
      setMobileTab("page");
      return;
    }
    writeUiStorage("mize:rightOpen", "0");
    setRightOpen(false);
  }, [viewport]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        e.key === "Escape" &&
        rightOpen &&
        !settingsOpen &&
        !paletteOpen &&
        !templatePicker &&
        !captureActive
      ) {
        closeAi();
        return;
      }
      if (!(e.ctrlKey || e.metaKey)) return;
      const key = e.key.toLowerCase();
      if (e.shiftKey && key === "x") {
        if (workspaceView === "page" && currentId) {
          e.preventDefault();
          if (viewport === "mobile") setMobileTab("page");
          useAiCapture
            .getState()
            .startCapture("region", rightOpen || (viewport === "mobile" && mobileTab === "ai"));
        }
        return;
      }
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
  }, [
    toggleLeft,
    toggleRight,
    closeAi,
    rightOpen,
    settingsOpen,
    paletteOpen,
    templatePicker,
    captureActive,
    currentId,
    workspaceView,
    viewport,
    mobileTab,
  ]);

  const createQuickPage = useCallback(
    async (title: string) => {
      try {
        const meta = await getMizeClient().createPage(title.trim() || "Trang mới", "root");
        await refresh();
        useWorkspaceView.getState().openPage();
        select(meta.id);
        if (viewport === "mobile") setMobileTab("page");
        if (viewport === "tablet") setDrawerOpen(false);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Không tạo được trang mới.";
        console.error("[Shell] createQuickPage failed:", err);
        usePages.setState({ error: msg });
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
    } else if (status === "blockedSecrets") {
      label = `Phát hiện API key (${syncState.secretWarnings?.length ?? 0})`;
      dotCls = "bg-rose-500";
      Icon = ShieldAlert;
      onClick = () => useSync.getState().openSecretWarnings();
      title = "Đồng bộ tạm dừng vì phát hiện API key — bấm để xem chi tiết";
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
    const draggable = !onPickPage;
    return (
      <>
        <div
          data-tauri-drag-region={draggable ? "" : undefined}
          className="flex h-11 shrink-0 select-none items-center gap-2 border-b border-zinc-200/60 px-3 dark:border-white/[0.06]"
        >
          <div
            data-tauri-drag-region={draggable ? "" : undefined}
            className="flex items-center gap-2"
          >
            <span className="pointer-events-none flex h-5 w-5 items-center justify-center rounded-md bg-zinc-900 text-[11px] font-semibold text-white dark:bg-zinc-100 dark:text-zinc-900">
              M
            </span>
            <span className="pointer-events-none text-[13px] font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
              Mize
            </span>
          </div>
          <div
            data-tauri-drag-region={draggable ? "" : undefined}
            className="min-w-0 flex-1 self-stretch"
          />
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
          <Tree
            onSelect={onPickPage}
            onNavigateView={onPickPage}
            onOpenTemplatePicker={openTemplatePicker}
          />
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
    const leftCollapsed = viewport === "desktop" && !leftOpen;
    const desktopWindowControls =
      viewport === "desktop" && showWindowControls ? (
        <WindowControls forceShow={forceWindowControls} />
      ) : undefined;
    const desktopWindowControlsWithDivider =
      viewport === "desktop" && showWindowControls ? (
        <WindowControls showDivider forceShow={forceWindowControls} />
      ) : undefined;

    if (workspaceView === "today") {
      return (
        <Suspense
          fallback={
            <TaskViewSkeleton
              leftCollapsed={leftCollapsed}
              onOpenLeft={toggleLeft}
              windowControls={desktopWindowControls}
            />
          }
        >
          <LazyTodayView
            leftCollapsed={leftCollapsed}
            onOpenLeft={toggleLeft}
            windowControls={desktopWindowControls}
          />
        </Suspense>
      );
    }

    if (workspaceView === "calendar") {
      return (
        <Suspense
          fallback={
            <TaskViewSkeleton
              leftCollapsed={leftCollapsed}
              onOpenLeft={toggleLeft}
              windowControls={desktopWindowControls}
            />
          }
        >
          <LazyCalendarView
            leftCollapsed={leftCollapsed}
            onOpenLeft={toggleLeft}
            windowControls={desktopWindowControlsWithDivider}
          />
        </Suspense>
      );
    }

    const skeletonWidthClass = pageWidthContainerClass(pageWidthPref);
    if (current) {
      if (!mounted) {
        return (
          <EditorSkeleton
            widthClass={skeletonWidthClass}
            leftCollapsed={leftCollapsed}
            onOpenLeft={toggleLeft}
            windowControls={desktopWindowControls}
          />
        );
      }
      return (
        <Suspense
          fallback={
            <EditorSkeleton
              widthClass={skeletonWidthClass}
              leftCollapsed={leftCollapsed}
              onOpenLeft={toggleLeft}
              windowControls={desktopWindowControls}
            />
          }
        >
          <LazyEditor
            key={current.id}
            pageId={current.id}
            leftCollapsed={leftCollapsed}
            onOpenLeft={toggleLeft}
            windowControls={desktopWindowControlsWithDivider}
            onOpenTemplatePicker={openTemplatePicker}
          />
        </Suspense>
      );
    }
    const welcomeRecent = recentPages(pages, WELCOME_RECENT_LIMIT);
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
                onClick={toggleLeft}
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
          <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-zinc-200/80 bg-zinc-50 text-zinc-700 shadow-soft dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-200">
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
              onClick={() => void createQuickPage("Trang mới")}
              className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-3 py-1.5 text-[13px] font-medium text-white shadow-soft transition hover:bg-zinc-800 active:scale-[0.98] dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={2} />
              Tạo trang mới
            </button>
            <button
              type="button"
              onClick={() => openTemplatePicker({ targetParentId: "root" })}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200/90 bg-white px-3 py-1.5 text-[13px] font-medium text-zinc-700 shadow-soft transition hover:bg-zinc-50 active:scale-[0.98] dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
            >
              <LayoutTemplate className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
              Tạo từ mẫu…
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
                      onClick={() => {
                        useWorkspaceView.getState().openPage();
                        select(p.id);
                        if (viewport === "mobile") setMobileTab("page");
                        if (viewport === "tablet") setDrawerOpen(false);
                      }}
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

  function renderFloatingAi() {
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
                onClick={openAiToNotifications}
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
                onClick={() => useNotifications.getState().dismissAiPreview()}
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
                openAiToNotifications();
              } else {
                toggleRight();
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

    const captureOverlayActive = shouldHideChatForCapture(
      captureActive,
      workspaceView
    );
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
        <Chat
          onClose={closeAi}
          expanded={aiExpanded}
          onToggleExpand={() => setAiExpanded((v) => !v)}
        />
      </section>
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
        <SyncSecretWarningModal />
        {paletteOpen && (
          <CommandPalette
            onClose={() => setPaletteOpen(false)}
            onSelectPage={(id) => {
              useWorkspaceView.getState().openPage();
              select(id);
              if (viewport === "mobile") setMobileTab("page");
              if (viewport === "tablet") setDrawerOpen(false);
            }}
            onCreatePage={(t) => void createQuickPage(t)}
            onOpenTemplates={() => openTemplatePicker({ targetParentId: "root" })}
            onOpenToday={() => {
              useWorkspaceView.getState().openToday();
              if (viewport === "mobile") setMobileTab("page");
              if (viewport === "tablet") setDrawerOpen(false);
            }}
            onOpenCalendar={() => {
              useWorkspaceView.getState().openCalendar();
              if (viewport === "mobile") setMobileTab("page");
              if (viewport === "tablet") setDrawerOpen(false);
            }}
            onOpenSettings={() => openSettings("general")}
            onToggleAI={toggleRight}
            onCaptureToAI={
              workspaceView === "page" && current
                ? () => {
                    if (viewport === "mobile") setMobileTab("page");
                    useAiCapture
                      .getState()
                      .startCapture(
                        "region",
                        rightOpen || (viewport === "mobile" && mobileTab === "ai")
                      );
                  }
                : undefined
            }
            onCycleTheme={() => setThemePref(nextThemePref(themePref))}
          />
        )}
        {templatePicker && (
          <Suspense fallback={null}>
            <LazyTemplatePickerModal
              request={templatePicker}
              onClose={() => setTemplatePicker(null)}
              onCreated={async (meta) => {
                await refresh();
                useWorkspaceView.getState().openPage();
                select(meta.id);
                if (viewport === "mobile") setMobileTab("page");
                if (viewport === "tablet") setDrawerOpen(false);
              }}
              onApplied={async (detail) => {
                window.dispatchEvent(
                  new CustomEvent("mize:page-template-applied", { detail })
                );
                await refresh();
              }}
            />
          </Suspense>
        )}
      </>
    );
  }

  const mainViewTitle =
    workspaceView === "today"
      ? "Hôm nay"
      : workspaceView === "calendar"
        ? "Lịch"
        : current?.title ?? "Trang";

  if (viewport === "mobile") {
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
          {showWindowControls && <WindowControls showDivider forceShow={forceWindowControls} />}
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {mobileTab === "tree" && (
            <div className="flex h-full flex-col bg-[#f7f7f5] pt-2 dark:bg-[#101012]">
              <Tree
                onSelect={() => setMobileTab("page")}
                onNavigateView={() => setMobileTab("page")}
                onOpenTemplatePicker={openTemplatePicker}
              />
            </div>
          )}
          {mobileTab === "page" && renderMainContent()}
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
                  syncAiNotificationThreadOnOpen(aiLauncherPreview.unreadCount > 0);
                } else if (mobileTab === "ai") {
                  resetAiNotificationThreadOnClose();
                }
                setMobileTab(tab.id);
              }}
              aria-current={mobileTab === tab.id ? "page" : undefined}
              className={`min-h-[44px] py-2 font-medium transition ${
                mobileTab === tab.id
                  ? "text-indigo-600 dark:text-indigo-400"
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
        {renderOverlays()}
      </div>
    );
  }

  if (viewport === "tablet") {
    return (
      <div className="relative flex h-screen w-full flex-col overflow-x-hidden bg-white dark:bg-[#141416]">
        <header
          data-tauri-drag-region
          className={`flex h-11 shrink-0 select-none items-center justify-between border-b border-zinc-200/60 bg-white/95 ${showWindowControls ? "pl-3 pr-0" : "px-3"} dark:border-white/[0.06] dark:bg-[#141416]/95`}
        >
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            aria-label="Mở cây trang"
            className="inline-flex min-h-[32px] items-center gap-1.5 rounded-md border border-zinc-200/80 bg-white px-2.5 text-xs font-medium text-zinc-700 shadow-soft dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200"
          >
            <PanelLeft className="h-3.5 w-3.5" strokeWidth={1.75} />
            Cây
          </button>
          <span
            data-tauri-drag-region
            className="min-w-0 flex-1 truncate px-3 text-center text-[13px] font-medium text-zinc-700 dark:text-zinc-200"
          >
            {workspaceView === "today"
              ? "Hôm nay"
              : workspaceView === "calendar"
                ? "Lịch"
                : current?.title ?? "Mize"}
          </span>
          {showWindowControls ? (
            <WindowControls forceShow={forceWindowControls} />
          ) : (
            <div className="min-w-[2.5rem]" />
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
        {renderFloatingAi()}
        {renderOverlays()}
      </div>
    );
  }

  return (
    <div
      className="grid h-screen w-full overflow-x-hidden bg-white dark:bg-[#141416]"
      style={{
        gridTemplateColumns: `${leftOpen ? leftW : 0}px minmax(0,1fr)`,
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
            onMouseDown={() => setResizingLeft(true)}
            onDoubleClick={() => setLeftW(LEFT_DEFAULT)}
            className="absolute inset-y-0 right-0 w-1 cursor-col-resize transition-colors hover:bg-indigo-400/50 dark:hover:bg-indigo-500/40"
          />
        </aside>
      ) : (
        <div />
      )}

      <main className="relative min-h-0 overflow-y-auto bg-white dark:bg-[#141416]">{renderMainContent()}</main>

      {renderFloatingAi()}
      {renderOverlays()}
    </div>
  );
}
