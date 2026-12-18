"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { PanelLeft, Search, Settings } from "lucide-react";
import { LEFT_DEFAULT, clampLeftWidth } from "@/lib/layout";
import { readUiStorage, writeUiStorage } from "@/lib/ui-storage";
import { getMizeClient, getPlatformCapabilities, getWebRuntimeBridge } from "@/src/client";
import { useAiCapture } from "@/store/useAiCapture";
import { hasValidBackHistory, usePages } from "@/store/usePages";
import { useWorkspaceView } from "@/store/useWorkspaceView";
import type { SettingsTab } from "./SettingsDialog";
import type { TemplatePickerRequest } from "./TemplatePickerModal";
import { WindowControls } from "./WindowControls";
import { ShellFloatingAi } from "./shell/ShellFloatingAi";
import { ShellMainContent } from "./shell/ShellMainContent";
import { ShellMobileLayout } from "./shell/ShellMobileLayout";
import { ShellOverlays } from "./shell/ShellOverlays";
import { ShellSidebar } from "./shell/ShellSidebar";
import {
  ESCAPE_PRIORITY,
  bindShellBackNavigation,
  buildShellEventHandlers,
  closeAiNotificationThreadDirect,
  detectViewport,
  hasActiveBackOverlay,
  highestEscapePriority,
  initShellNotifications,
  initShellTasks,
  isEdgeSwipeBlocked,
  openAiNotificationThreadDirect,
  registerEscapeHandler,
  resetAiNotificationThreadOnClose,
  shouldHideChatForCapture,
  subscribeShellRuntimeEvents,
  syncAiNotificationThreadOnOpen,
  syncWebBackGuard,
  triggerInAppBack,
  useShellAiStatus,
  type MobileTab,
  type ViewportMode,
} from "./shell/shellLifecycle";

export {
  buildShellEventHandlers,
  initShellNotifications,
  initShellTasks,
  resetAiNotificationThreadOnClose,
  shouldHideChatForCapture,
  syncAiNotificationThreadOnOpen,
};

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
  const showWindowControls = forceWindowControls ?? getPlatformCapabilities().supportsWindowControls;
  const { pages, currentId, history, refresh, select } = usePages();
  const workspaceView = useWorkspaceView((s) => s.view);
  const [viewport, setViewport] = useState<ViewportMode>(initialViewport);
  const [mobileTab, setMobileTab] = useState<MobileTab>(initialMobileTab);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [templatePicker, setTemplatePicker] = useState<TemplatePickerRequest | null>(null);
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
  const { aiBackgroundBusy, aiLauncherPreview, unreadBadge } = useShellAiStatus();
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const mobileTabRef = useRef(mobileTab);
  mobileTabRef.current = mobileTab;
  const modalStateRef = useRef({
    settingsOpen,
    paletteOpen,
    templatePicker,
    drawerOpen,
    captureActive,
  });
  modalStateRef.current = {
    settingsOpen,
    paletteOpen,
    templatePicker,
    drawerOpen,
    captureActive,
  };
  const edgeSwipeStartX = useRef<number | null>(null);
  const edgeSwipeStartY = useRef<number | null>(null);

  const openTemplatePicker = useCallback((req: TemplatePickerRequest = {}) => {
    setTemplatePicker(req);
  }, []);

  const openSettings = useCallback((tab: SettingsTab = "general") => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  }, []);

  const handleSetMobileTab = useCallback((tab: MobileTab) => {
    const viewStore = useWorkspaceView.getState();
    if (tab === "page" && viewStore.view !== "page") {
      viewStore.openPage();
    } else if (tab === "tasks" && viewStore.view === "page") {
      viewStore.openToday();
    }
    setMobileTab(tab);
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
    const onOpenSettings = (e: Event) => {
      const tab = (e as CustomEvent<{ tab?: SettingsTab }>).detail?.tab ?? "ai";
      openSettings(tab);
    };
    const onOpenAi = () => {
      closeAiNotificationThreadDirect();
      if (viewportRef.current === "mobile") {
        setMobileTab("ai");
      } else {
        if (viewportRef.current === "tablet") setDrawerOpen(false);
        writeUiStorage("mize:rightOpen", "1");
        setRightOpen(true);
      }
    };
    const onOpenMainView = () => {
      if (viewportRef.current === "mobile") {
        const activeView = useWorkspaceView.getState().view;
        setMobileTab(activeView === "today" || activeView === "calendar" ? "tasks" : "page");
      } else if (viewportRef.current === "tablet") {
        setDrawerOpen(false);
      }
    };
    const onOpenTree = () => {
      if (viewportRef.current === "mobile") {
        setMobileTab("tree");
      } else if (viewportRef.current === "tablet") {
        setDrawerOpen(true);
      }
    };
    const onNavigateBack = () => {
      if (useWorkspaceView.getState().view === "page" && usePages.getState().goBack()) {
        return;
      }
      onOpenTree();
    };
    const onOpenAiNotifications = () => {
      openAiNotificationThreadDirect();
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
    window.addEventListener("mize:open-tree", onOpenTree);
    window.addEventListener("mize:navigate-back", onNavigateBack);
    const unsubscribe = subscribeShellRuntimeEvents(
      getMizeClient(),
      onOpenAiNotifications,
      {
        onOpenTodayTasks: (taskId) => {
          useWorkspaceView.getState().openToday(taskId);
          if (viewportRef.current === "mobile") {
            setMobileTab("tasks");
          } else if (viewportRef.current === "tablet") {
            setDrawerOpen(false);
          }
        },
        onQuickNote: () => {
          void getMizeClient()
            .createPage("Ghi chú nhanh", "root")
            .then(async (meta) => {
              await refresh();
              useWorkspaceView.getState().openPage();
              select(meta.id);
              if (viewportRef.current === "mobile") setMobileTab("page");
            })
            .catch((err) => console.error("[Shell] Shortcut quick note failed:", err));
        },
        onOpenAiChat: onOpenAi,
      }
    );
    const unbindBack = bindShellBackNavigation({
      hasOpenModal: () => {
        const st = modalStateRef.current;
        return Boolean(
          st.settingsOpen || st.paletteOpen || st.templatePicker || st.captureActive
        );
      },
      isMobileViewport: () => viewportRef.current === "mobile",
      canNavigateBack: () => {
        if (modalStateRef.current.drawerOpen) return true;
        if (viewportRef.current === "mobile" && mobileTabRef.current !== "tree") {
          return true;
        }
        const pageState = usePages.getState();
        return (
          useWorkspaceView.getState().view === "page" &&
          hasValidBackHistory(pageState.pages, pageState.currentId, pageState.history)
        );
      },
      closeModalsIfOpen: () => {
        const st = modalStateRef.current;
        if (st.settingsOpen) {
          setSettingsOpen(false);
          return true;
        }
        if (st.paletteOpen) {
          setPaletteOpen(false);
          return true;
        }
        if (st.templatePicker) {
          setTemplatePicker(null);
          return true;
        }
        if (st.captureActive) {
          useAiCapture.getState().cancelCapture();
          return true;
        }
        return false;
      },
      navigateBackToTree: () => {
        if (modalStateRef.current.drawerOpen) {
          setDrawerOpen(false);
          return true;
        }
        const activeView = useWorkspaceView.getState().view;
        if (viewportRef.current === "mobile") {
          if (mobileTabRef.current === "page" && activeView === "page") {
            if (usePages.getState().goBack()) {
              return true;
            }
          }
          if (mobileTabRef.current !== "tree") {
            if (mobileTabRef.current === "ai") {
              resetAiNotificationThreadOnClose();
            }
            setMobileTab("tree");
            return true;
          }
          return false;
        }
        if (activeView === "page" && usePages.getState().goBack()) {
          return true;
        }
        return false;
      },
    });
    return () => {
      window.removeEventListener("mize:open-settings", onOpenSettings);
      window.removeEventListener("mize:open-ai", onOpenAi);
      window.removeEventListener("mize:open-main-view", onOpenMainView);
      window.removeEventListener("mize:open-tree", onOpenTree);
      window.removeEventListener("mize:navigate-back", onNavigateBack);
      unsubscribe?.();
      unbindBack();
    };
  }, [openSettings, refresh, select]);

  const hasPageBackHistory = hasValidBackHistory(pages, currentId, history);

  useEffect(() => {
    syncWebBackGuard();
  }, [
    settingsOpen,
    paletteOpen,
    templatePicker,
    captureActive,
    drawerOpen,
    viewport,
    mobileTab,
    workspaceView,
    currentId,
    hasPageBackHistory,
  ]);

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
    openAiNotificationThreadDirect();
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
    if (!drawerOpen && !rightOpen) return;
    return registerEscapeHandler(ESCAPE_PRIORITY.NAVIGATION, () => {
      const st = modalStateRef.current;
      if (
        viewportRef.current === "mobile" ||
        st.settingsOpen ||
        st.paletteOpen ||
        st.templatePicker ||
        st.captureActive
      ) {
        return false;
      }
      if (st.drawerOpen) {
        setDrawerOpen(false);
        return true;
      }
      if (rightOpen) {
        closeAi();
        return true;
      }
      return false;
    });
  }, [drawerOpen, rightOpen, closeAi]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      const topEsc = highestEscapePriority();
      if (topEsc >= ESCAPE_PRIORITY.LOCK) return;
      const key = e.key.toLowerCase();
      if (key === "s") {
        if (topEsc >= ESCAPE_PRIORITY.TOP_MODAL) return;
        e.preventDefault();
        window.dispatchEvent(new Event("mize:save-now"));
        return;
      }
      if (key === "k") {
        if (
          topEsc >= ESCAPE_PRIORITY.MODAL &&
          !(paletteOpen && topEsc <= ESCAPE_PRIORITY.HIGH_MODAL)
        ) {
          return;
        }
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if (topEsc >= ESCAPE_PRIORITY.MODAL) return;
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
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    toggleLeft,
    toggleRight,
    drawerOpen,
    rightOpen,
    paletteOpen,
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

  const pickPageFromWelcome = useCallback(
    (id: string) => {
      useWorkspaceView.getState().openPage();
      select(id);
      if (viewport === "mobile") setMobileTab("page");
      if (viewport === "tablet") setDrawerOpen(false);
    },
    [select, viewport]
  );

  const current = currentId ? pages[currentId] : undefined;

  const mainContent = (
    <ShellMainContent
      workspaceView={workspaceView}
      current={current}
      pages={pages}
      mounted={mounted}
      viewport={viewport}
      leftOpen={leftOpen}
      showWindowControls={showWindowControls}
      forceWindowControls={forceWindowControls}
      onToggleLeft={toggleLeft}
      onCreateQuickPage={(t) => void createQuickPage(t)}
      onOpenTemplatePicker={openTemplatePicker}
      onOpenPalette={() => setPaletteOpen(true)}
      onOpenGithubSync={
        getWebRuntimeBridge()?.getSnapshot().authMode === "guest"
          ? undefined
          : () => openSettings("github")
      }
      onPickRecentPage={pickPageFromWelcome}
    />
  );

  const overlays = (
    <ShellOverlays
      settingsOpen={settingsOpen}
      settingsTab={settingsTab}
      paletteOpen={paletteOpen}
      templatePicker={templatePicker}
      workspaceView={workspaceView}
      hasCurrentPage={Boolean(current)}
      viewport={viewport}
      mobileTab={mobileTab}
      rightOpen={rightOpen}
      onCloseSettings={() => setSettingsOpen(false)}
      onSettingsSaved={() => {
        setSettingsOpen(false);
        window.dispatchEvent(new Event("mize:settings-saved"));
      }}
      onClosePalette={() => setPaletteOpen(false)}
      onSelectPage={select}
      onCreatePage={(t) => void createQuickPage(t)}
      onOpenTemplates={() => openTemplatePicker({ targetParentId: "root" })}
      onCloseTemplates={() => setTemplatePicker(null)}
      onOpenSettings={() => openSettings("general")}
      onToggleAi={toggleRight}
      onSetMobileTab={handleSetMobileTab}
      onCloseDrawer={() => setDrawerOpen(false)}
      onRefreshPages={() => refresh()}
    />
  );

  const floatingAi = (
    <ShellFloatingAi
      rightOpen={rightOpen}
      aiExpanded={aiExpanded}
      captureActive={captureActive}
      workspaceView={workspaceView}
      aiBackgroundBusy={aiBackgroundBusy}
      aiLauncherPreview={aiLauncherPreview}
      unreadBadge={unreadBadge}
      onOpenAiToNotifications={openAiToNotifications}
      onToggleRight={toggleRight}
      onCloseAi={closeAi}
      onToggleExpand={() => setAiExpanded((v) => !v)}
    />
  );

  const mainViewTitle =
    workspaceView === "today"
      ? "Hôm nay"
      : workspaceView === "calendar"
        ? "Lịch"
        : current?.title ?? "Trang";

  if (viewport === "mobile") {
    return (
      <ShellMobileLayout
        mobileTab={mobileTab}
        workspaceView={workspaceView}
        hasCurrentPage={Boolean(current)}
        mainViewTitle={mainViewTitle}
        showWindowControls={showWindowControls}
        forceWindowControls={forceWindowControls}
        unreadBadge={unreadBadge}
        unreadCount={aiLauncherPreview.unreadCount}
        aiBackgroundBusy={aiBackgroundBusy}
        mainContent={mainContent}
        overlays={overlays}
        onSetMobileTab={handleSetMobileTab}
        onSelectTasksView={(view) => {
          if (view === "calendar") useWorkspaceView.getState().openCalendar();
          else useWorkspaceView.getState().openToday();
        }}
        onOpenPalette={() => setPaletteOpen(true)}
        onOpenSettings={openSettings}
        onOpenTemplatePicker={openTemplatePicker}
      />
    );
  }

  if (viewport === "tablet") {
    return (
      <div
        onTouchStart={(e) => {
          if (
            e.touches.length === 1 &&
            e.touches[0].clientX <= 28 &&
            !isEdgeSwipeBlocked(e.target)
          ) {
            edgeSwipeStartX.current = e.touches[0].clientX;
            edgeSwipeStartY.current = e.touches[0].clientY;
          } else {
            edgeSwipeStartX.current = null;
          }
        }}
        onTouchEnd={(e) => {
          if (edgeSwipeStartX.current === null || edgeSwipeStartY.current === null) return;
          const touch = e.changedTouches[0];
          const dx = touch.clientX - edgeSwipeStartX.current;
          const dy = Math.abs(touch.clientY - edgeSwipeStartY.current);
          edgeSwipeStartX.current = null;
          edgeSwipeStartY.current = null;
          if (dx >= 56 && dy < 48) {
            const pageState = usePages.getState();
            const canPopBack =
              hasActiveBackOverlay() ||
              (useWorkspaceView.getState().view === "page" &&
                hasValidBackHistory(pageState.pages, pageState.currentId, pageState.history));
            if (canPopBack && triggerInAppBack()) {
              return;
            }
            setDrawerOpen(true);
          }
        }}
        className="safe-pt safe-pb safe-px relative flex h-dvh w-full flex-col overflow-x-hidden bg-white dark:bg-[#141416]"
      >
        <header
          data-tauri-drag-region={showWindowControls ? true : undefined}
          className={`flex min-h-[48px] shrink-0 select-none items-center justify-between border-b border-zinc-200/60 bg-white/95 ${showWindowControls ? "pl-3 pr-0" : "px-3"} dark:border-white/[0.06] dark:bg-[#141416]/95`}
        >
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            aria-label="Mở cây trang"
            className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-zinc-200/80 bg-white px-3 text-xs font-medium text-zinc-700 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200"
          >
            <PanelLeft className="h-3.5 w-3.5" strokeWidth={1.75} />
            Cây
          </button>
          <span
            data-tauri-drag-region={showWindowControls ? true : undefined}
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
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setPaletteOpen(true)}
                aria-label="Tìm nhanh"
                className="flex h-10 w-10 items-center justify-center rounded-md text-zinc-600 transition hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-white/[0.06]"
              >
                <Search className="h-4 w-4" strokeWidth={1.75} />
              </button>
              <button
                type="button"
                onClick={() => openSettings("general")}
                aria-label="Cài đặt"
                className="flex h-10 w-10 items-center justify-center rounded-md text-zinc-600 transition hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-white/[0.06]"
              >
                <Settings className="h-4 w-4" strokeWidth={1.75} />
              </button>
            </div>
          )}
        </header>
        <main className="min-h-0 flex-1 overflow-y-auto">{mainContent}</main>
        {drawerOpen && (
          <div
            className="fixed inset-0 z-30 flex bg-black/30 backdrop-blur-[1px]"
            onClick={() => setDrawerOpen(false)}
          >
            <aside
              role="dialog"
              aria-modal="true"
              aria-label="Điều hướng"
              onClick={(e) => e.stopPropagation()}
              className="safe-pt safe-pb safe-px flex h-full w-72 max-w-[85vw] flex-col border-r border-zinc-200/80 bg-[#f7f7f5] shadow-popover dark:border-white/[0.08] dark:bg-[#101012]"
            >
              <ShellSidebar
                viewport={viewport}
                onPickPage={() => setDrawerOpen(false)}
                onOpenPalette={() => setPaletteOpen(true)}
                onToggleLeft={toggleLeft}
                onOpenTemplatePicker={openTemplatePicker}
                onOpenSettings={openSettings}
              />
            </aside>
          </div>
        )}
        {floatingAi}
        {overlays}
      </div>
    );
  }

  return (
    <div
      className="grid h-dvh w-full overflow-x-hidden bg-white dark:bg-[#141416]"
      style={{
        gridTemplateColumns: `${leftOpen ? leftW : 0}px minmax(0,1fr)`,
      }}
    >
      {leftOpen ? (
        <aside
          aria-label="Điều hướng"
          className="relative flex min-h-0 flex-col border-r border-zinc-200/70 bg-[#f7f7f5] dark:border-white/[0.07] dark:bg-[#101012]"
        >
          <ShellSidebar
            viewport={viewport}
            onOpenPalette={() => setPaletteOpen(true)}
            onToggleLeft={toggleLeft}
            onOpenTemplatePicker={openTemplatePicker}
            onOpenSettings={openSettings}
          />
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Đổi độ rộng cột trái"
            title="Kéo để đổi độ rộng · Double-click để đặt lại"
            onMouseDown={() => setResizingLeft(true)}
            onDoubleClick={() => setLeftW(LEFT_DEFAULT)}
            className="absolute inset-y-0 right-0 w-1 cursor-col-resize transition-colors hover:bg-zinc-400/50 dark:hover:bg-white/20"
          />
        </aside>
      ) : (
        <div />
      )}

      <main className="relative min-h-0 overflow-y-auto bg-white dark:bg-[#141416]">
        {mainContent}
      </main>

      {floatingAi}
      {overlays}
    </div>
  );
}
