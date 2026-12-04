"use client";

import { getMizeClient, type MizeClient, type MizeEventHandlers } from "@/src/client";
import { handlePdfRenderRequest } from "@/lib/ai/pdf-renderer";
import { editorRemote } from "@/lib/editor/editorRemote";
import { formatUnreadBadgeCount } from "@/lib/notifications/format";
import { hasActiveAiStreams, useChatRuntime } from "@/store/useChatRuntime";
import { selectAiLauncherPreview, useNotifications } from "@/store/useNotifications";
import { usePages } from "@/store/usePages";
import { useSync } from "@/store/useSync";
import { useTasks } from "@/store/useTasks";
import type { WorkspaceViewKind } from "@/store/useWorkspaceView";

export type ViewportMode = "desktop" | "tablet" | "mobile";
export type MobileTab = "tree" | "page" | "ai";

export function detectViewport(): ViewportMode {
  if (typeof window === "undefined") return "desktop";
  if (window.innerWidth < 768) return "mobile";
  if (window.innerWidth < 1024) return "tablet";
  return "desktop";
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
      .catch(() => {
        // Tray popup intent is optional; ignore startup read errors.
      });
  }
  void client
    .getSettings?.()
    .then((s) => {
      if (typeof s.notifications?.soundEnabled === "boolean") {
        useNotifications.getState().setSoundEnabled(s.notifications.soundEnabled);
      }
    })
    .catch(() => {
      // Optional sound preference; defaults handled by notifications store.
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

function triggerFocusSync(client: MizeClient): void {
  const fn = client.syncOnFocus;
  if (!fn) return;
  void Promise.resolve(fn()).catch((e) => {
    console.warn("[shellLifecycle] syncOnFocus failed:", e);
  });
}

export function subscribeShellRuntimeEvents(
  client: MizeClient,
  onOpenAiNotifications: () => void
): (() => void) | undefined {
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
  const unsubClient = client.subscribeEvents?.(
    buildShellEventHandlers({ onOpenAiNotifications, onPrepareClose })
  );

  const onFocus = () => triggerFocusSync(client);
  const onVisibilityChange = () => {
    if (typeof document !== "undefined" && document.visibilityState === "visible") {
      triggerFocusSync(client);
    }
  };

  const hasWindowListeners =
    typeof window !== "undefined" && typeof window.addEventListener === "function";
  const hasDocListeners =
    typeof document !== "undefined" && typeof document.addEventListener === "function";

  if (hasWindowListeners) {
    window.addEventListener("focus", onFocus);
  }
  if (hasDocListeners) {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  return () => {
    unsubClient?.();
    if (hasWindowListeners && typeof window.removeEventListener === "function") {
      window.removeEventListener("focus", onFocus);
    }
    if (hasDocListeners && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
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
