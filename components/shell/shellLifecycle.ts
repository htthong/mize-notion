"use client";

import {
  BACK_PRIORITY,
  ESCAPE_PRIORITY,
  dispatchBackLayer,
  hasActiveBackOverlay,
  highestEscapePriority,
  installAndroidBackBridge,
  registerBackHandler,
  registerEscapeHandler,
  subscribeBackStackChange,
} from "@/lib/mobile/backStack";
import { isEdgeSwipeBlocked } from "@/lib/mobile/useEdgeSwipeBack";
import {
  installWebHistoryBackBridge,
  type WebBackBridgeHandle,
} from "@/lib/mobile/webBackNavigation";
export {
  ESCAPE_PRIORITY,
  hasActiveBackOverlay,
  highestEscapePriority,
  isEdgeSwipeBlocked,
  registerEscapeHandler,
};
import {
  getMizeClient,
  getPlatformCapabilities,
  setPlatformInfoOverride,
  type MizeClient,
  type MizeEventHandlers,
} from "@/src/client";
import { handlePdfRenderRequest } from "@/lib/ai/pdf-renderer";
import { editorRemote } from "@/lib/editor/editorRemote";
import { formatUnreadBadgeCount } from "@/lib/notifications/format";
import { hasActiveAiStreams, useChatRuntime } from "@/store/useChatRuntime";
import { useMobileIntent } from "@/store/useMobileIntent";
import { selectAiLauncherPreview, useNotifications } from "@/store/useNotifications";
import { usePages } from "@/store/usePages";
import { useSync } from "@/store/useSync";
import { useTasks } from "@/store/useTasks";
import { useWorkspaceView, type WorkspaceViewKind } from "@/store/useWorkspaceView";

export type ViewportMode = "desktop" | "tablet" | "mobile";
export type MobileTab = "tree" | "page" | "tasks" | "ai";

export interface ShellRuntimeExtra {
  onOpenTodayTasks?: (taskId?: string | null) => void;
  onQuickNote?: () => void;
  onOpenAiChat?: () => void;
}

export function detectViewport(): ViewportMode {
  if (typeof window === "undefined") return "desktop";
  if (window.innerWidth < 768) return "mobile";
  if (window.innerWidth < 1024) return "tablet";
  return "desktop";
}

let drainChain: Promise<void> = Promise.resolve();

export function drainMobileIntentsAndNotifications(
  client: MizeClient,
  onOpenAiNotifications?: () => void,
  extra?: ShellRuntimeExtra
): Promise<void> {
  const run = drainChain.then(async () => {
    let openedNotifications = false;
    if (client.consumeNotificationOpenTarget) {
      try {
        const target = await client.consumeNotificationOpenTarget();
        if (target?.openThread) {
          openedNotifications = true;
          if (target.targetKind === "task" && target.targetId) {
            useWorkspaceView.getState().setFocusedTask(target.targetId);
          }
          onOpenAiNotifications?.();
        }
      } catch {
        // Optional target lookup on non-Android platforms.
      }
    }
    if (!openedNotifications && client.consumeTrayOpenNotifications) {
      try {
        const shouldOpen = await client.consumeTrayOpenNotifications();
        if (shouldOpen) onOpenAiNotifications?.();
      } catch {
        // Tray popup intent is optional; ignore startup read errors.
      }
    }

    if (client.consumeMobilePendingIntents) {
      try {
        const intents = await client.consumeMobilePendingIntents();
        for (const item of intents) {
          if (item.kind === "shareText") {
            useMobileIntent.getState().setPendingShare({
              kind: "text",
              text: item.text,
              subject: item.subject,
            });
          } else if (item.kind === "shareFiles") {
            useMobileIntent.getState().setPendingShare({
              kind: "files",
              files: item.files,
            });
          } else if (item.kind === "shortcut") {
            if (item.action === "com.mize.notion.SHORTCUT_QUICK_NOTE") {
              extra?.onQuickNote?.();
            } else if (
              item.action === "com.mize.notion.SHORTCUT_TODAY_TASKS" ||
              item.action === "com.mize.notion.OPEN_TODAY"
            ) {
              extra?.onOpenTodayTasks?.();
            } else if (item.action === "com.mize.notion.SHORTCUT_ASK_AI") {
              extra?.onOpenAiChat?.();
            }
          }
        }
      } catch {
        // Desktop / browser clients do not implement mobile pending intents.
      }
    }
  });
  drainChain = run.catch(() => {
    // Keep drainChain healthy after any unexpected rejection.
  });
  return run;
}

async function lockMobileIfBiometricsReady(client: MizeClient): Promise<void> {
  if (!getPlatformCapabilities().isMobile) return;
  try {
    const bio = await client.getBiometricStatus?.();
    if (bio && (!bio.available || !bio.enrolled)) return;
  } catch {
    // Non-fatal probe; MobileBiometricGate re-checks availability on mount.
  }
  useMobileIntent.getState().setBiometricLocked(true);
}

export function initShellNotifications(
  client: MizeClient,
  onOpenAiNotifications?: () => void,
  opts?: { skipDrain?: boolean }
): void {
  if (client.getNotificationSnapshot) {
    void useNotifications.getState().refresh();
  }
  if (
    !opts?.skipDrain &&
    (client.consumeNotificationOpenTarget || client.consumeTrayOpenNotifications)
  ) {
    void drainMobileIntentsAndNotifications(client, onOpenAiNotifications);
  }
  void client
    .getSettings?.()
    .then((s) => {
      if (typeof s.notifications?.soundEnabled === "boolean") {
        useNotifications.getState().setSoundEnabled(s.notifications.soundEnabled);
      }
      if (getPlatformCapabilities().isMobile && s.mobile?.biometricLock) {
        void lockMobileIfBiometricsReady(client);
      }
    })
    .catch(() => {
      // Optional settings lookup; defaults handled by stores.
    });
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

export function openAiNotificationThreadDirect(): void {
  useNotifications.getState().openAiNotifications();
}

export function closeAiNotificationThreadDirect(): void {
  useNotifications.getState().closeAiNotifications();
}

export function dismissAiLauncherPreview(): void {
  useNotifications.getState().dismissAiPreview();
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
    onPagesChanged: (payload) => {
      void usePages.getState().refresh();
      if (
        payload?.reason === "sync" &&
        typeof window !== "undefined" &&
        typeof window.dispatchEvent === "function"
      ) {
        const ev =
          typeof CustomEvent === "function"
            ? new CustomEvent("mize:pages-synced", { detail: payload })
            : ({ type: "mize:pages-synced", detail: payload } as unknown as Event);
        window.dispatchEvent(ev);
      }
    },
    onSyncStatus: (syncState) => useSync.getState().applyState(syncState),
    onSyncConflict: () => useSync.getState().openConflicts(),
    onSyncSecretWarning: () => useSync.getState().openSecretWarnings(),
    onSyncCloseBlocked: (payload) => {
      const syncStore = useSync.getState();
      syncStore.setCloseBlocked(true, payload.reason);
      if (payload.reason === "conflict") {
        syncStore.openConflicts();
      } else if (payload.reason === "secrets") {
        syncStore.openSecretWarnings();
      }
    },
    onPdfRenderRequest: (req) => {
      void handlePdfRenderRequest(req)
        .then((res) => Promise.resolve(getMizeClient().respondPdfRender?.(res)))
        .catch((err) => console.warn("[shell] PDF render response failed:", err));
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

function triggerFocusSync(client: MizeClient): void {
  const fn = client.syncOnFocus;
  if (!fn) return;
  void Promise.resolve(fn()).catch((e) => {
    console.warn("[shellLifecycle] syncOnFocus failed:", e);
  });
}

export function subscribeShellRuntimeEvents(
  client: MizeClient,
  onOpenAiNotifications: () => void,
  extra?: ShellRuntimeExtra
): (() => void) | undefined {
  if (client.getPlatformInfo) {
    void client
      .getPlatformInfo()
      .then((info) => {
        setPlatformInfoOverride(info);
      })
      .catch(() => {
        // Non-fatal; UA detection remains active.
      });
  }
  if (typeof client.listPages === "function") {
    void usePages.getState().refresh();
  }
  if (client.getSyncState) {
    void useSync.getState().refresh();
  }
  initShellNotifications(client, onOpenAiNotifications, { skipDrain: true });
  initShellTasks(client);
  void drainMobileIntentsAndNotifications(client, onOpenAiNotifications, extra);

  const onPrepareClose = () => {
    void Promise.resolve(editorRemote.flushSave?.()).finally(() => {
      void client.signalCloseReady?.();
    });
  };
  const unsubEvents = client.subscribeEvents?.(
    buildShellEventHandlers({ onOpenAiNotifications, onPrepareClose })
  );

  const hasWindowListeners =
    typeof window !== "undefined" && typeof window.addEventListener === "function";
  const hasDocListeners =
    typeof document !== "undefined" && typeof document.addEventListener === "function";

  let hiddenSince = 0;
  let backgroundSyncDispatched = false;
  const flushAndSyncOnBackground = (label: string) => {
    if (backgroundSyncDispatched) {
      void editorRemote.flushSave?.();
      return;
    }
    backgroundSyncDispatched = true;
    void Promise.resolve(editorRemote.flushSave?.()).finally(() => {
      if (getPlatformCapabilities().isMobile) {
        void Promise.resolve(client.syncOnBackground?.(4000)).catch((err) => {
          console.warn(label, err);
        });
      }
    });
  };
  const onFocus = () => {
    if (!getPlatformCapabilities().isMobile) {
      triggerFocusSync(client);
    }
  };
  const onVisibilityChange = () => {
    if (typeof document === "undefined") return;
    if (document.visibilityState === "hidden") {
      hiddenSince = Date.now();
      flushAndSyncOnBackground("[shell] Mobile background sync failed:");
    } else if (document.visibilityState === "visible") {
      backgroundSyncDispatched = false;
      void drainMobileIntentsAndNotifications(client, onOpenAiNotifications, extra);
      if (getPlatformCapabilities().isMobile) {
        if (hiddenSince > 0 && Date.now() - hiddenSince > 60_000) {
          void client
            .getSettings?.()
            .then((s) => {
              if (s.mobile?.biometricLock) {
                void lockMobileIfBiometricsReady(client);
              }
            })
            .catch(() => {
              // Optional biometric setting check on resume.
            });
        }
        void Promise.resolve(client.syncOnResume?.(30)).catch((err) => {
          console.warn("[shell] Mobile resume sync failed:", err);
        });
      } else {
        triggerFocusSync(client);
      }
      hiddenSince = 0;
    }
  };

  const onPageHide = () => {
    flushAndSyncOnBackground("[shell] Mobile background sync on pagehide failed:");
  };

  const onAndroidIntent = () => {
    void drainMobileIntentsAndNotifications(client, onOpenAiNotifications, extra);
  };

  if (hasWindowListeners) {
    window.addEventListener("focus", onFocus);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("mize:android-intent", onAndroidIntent);
  }
  if (hasDocListeners) {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  return () => {
    unsubEvents?.();
    if (hasWindowListeners && typeof window.removeEventListener === "function") {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("mize:android-intent", onAndroidIntent);
    }
    if (hasDocListeners && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  };
}

let activeWebBackBridge: WebBackBridgeHandle | null = null;

function isStandalonePwaDisplayMode(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof window.matchMedia === "function" && window.matchMedia("(display-mode: standalone)").matches) {
    return true;
  }
  return Boolean((window.navigator as Navigator & { standalone?: boolean })?.standalone);
}

export function armWebBackGuard(): void {
  activeWebBackBridge?.armGuard();
}

export function syncWebBackGuard(): void {
  activeWebBackBridge?.syncGuard();
}

export function triggerInAppBack(): boolean {
  if (activeWebBackBridge) {
    return activeWebBackBridge.triggerInAppBack();
  }
  return dispatchBackLayer({ dismissKeyboard: true });
}

export function bindShellBackNavigation(opts: {
  hasOpenModal?: () => boolean;
  closeModalsIfOpen: () => boolean;
  navigateBackToTree: () => boolean;
  isMobileViewport?: () => boolean;
  canNavigateBack?: () => boolean;
}): () => void {
  let hintTimer: ReturnType<typeof setTimeout> | null = null;
  const showExitHint = () => {
    useMobileIntent.getState().setBackExitHintVisible(true);
    if (hintTimer) clearTimeout(hintTimer);
    hintTimer = setTimeout(() => {
      hintTimer = null;
      useMobileIntent.getState().setBackExitHintVisible(false);
    }, 2000);
  };
  const clearExitHint = () => {
    if (hintTimer) {
      clearTimeout(hintTimer);
      hintTimer = null;
    }
    useMobileIntent.getState().setBackExitHintVisible(false);
  };

  const unregModal = registerBackHandler(
    BACK_PRIORITY.MODAL,
    opts.closeModalsIfOpen,
    opts.hasOpenModal ? { isActive: opts.hasOpenModal } : undefined
  );
  const unregNav = registerBackHandler(BACK_PRIORITY.NAVIGATION, opts.navigateBackToTree);
  const unregBridge = installAndroidBackBridge({
    onExitHint: showExitHint,
  });

  let webBridge: WebBackBridgeHandle | null = null;
  let unsubBackStack: (() => void) | null = null;
  if (getPlatformCapabilities().isWeb) {
    const isMobileOrStandalone = () =>
      Boolean(opts.isMobileViewport?.()) || isStandalonePwaDisplayMode();
    webBridge = installWebHistoryBackBridge({
      dispatchLayer: () =>
        dispatchBackLayer({ dismissKeyboard: isMobileOrStandalone() }),
      shouldArmGuard: () =>
        isMobileOrStandalone() ||
        hasActiveBackOverlay() ||
        Boolean(opts.canNavigateBack?.()),
      trapRootExit: isMobileOrStandalone,
      onExitHint: showExitHint,
      onClearExitHint: clearExitHint,
    });
    activeWebBackBridge = webBridge;
    unsubBackStack = subscribeBackStackChange(() => {
      webBridge?.syncGuard();
    });
  }

  return () => {
    unsubBackStack?.();
    unregModal();
    unregNav();
    unregBridge();
    if (webBridge) {
      webBridge.dispose();
      if (activeWebBackBridge === webBridge) {
        activeWebBackBridge = null;
      }
    }
    clearExitHint();
  };
}

export function useShellAiStatus() {
  const aiBackgroundBusy = useChatRuntime((s) => hasActiveAiStreams(s.sessions));
  const unreadReminders = useNotifications((s) => s.unread);
  const aiPreviewDismissed = useNotifications((s) => s.aiPreviewDismissed);
  const aiLauncherPreview = selectAiLauncherPreview(unreadReminders, aiPreviewDismissed);
  const unreadBadge = formatUnreadBadgeCount(aiLauncherPreview.unreadCount);
  return {
    aiBackgroundBusy,
    aiLauncherPreview,
    unreadBadge,
  };
}
