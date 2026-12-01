import { create } from "zustand";
import { playReminderChime } from "@/lib/notifications/sound";
import { getMizeClient } from "@/src/client";
import type { ReminderItem } from "@/src/client/MizeClient";
import { usePages } from "./usePages";
import { useWorkspaceView } from "./useWorkspaceView";

export interface AiLauncherPreview {
  unreadCount: number;
  latest: ReminderItem | null;
  showBubble: boolean;
}

export function selectAiLauncherPreview(
  unread: ReminderItem[],
  previewDismissed: boolean
): AiLauncherPreview {
  const unreadCount = unread.length;
  if (unreadCount === 0) {
    return { unreadCount: 0, latest: null, showBubble: false };
  }
  let latest = unread[0];
  for (let i = 1; i < unread.length; i += 1) {
    if (unread[i].fireAt >= latest.fireAt) {
      latest = unread[i];
    }
  }
  return {
    unreadCount,
    latest,
    showBubble: !previewDismissed,
  };
}

interface NotificationsStore {
  unread: ReminderItem[];
  missedPopup: ReminderItem[];
  scheduled: ReminderItem[];
  history: ReminderItem[];
  aiThreadOpen: boolean;
  aiPreviewDismissed: boolean;
  soundEnabled: boolean;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  openAiNotifications: () => void;
  closeAiNotifications: () => void;
  dismissAiPreview: () => void;
  setSoundEnabled: (enabled: boolean) => void;
  handleTriggered: (item: ReminderItem, chime?: () => void) => void;
  snooze: (id: string, newFireAt: string) => Promise<void>;
  dismiss: (id: string) => Promise<void>;
  dismissAll: () => Promise<void>;
  remove: (id: string) => Promise<void>;
  closeMissedPopup: () => Promise<void>;
  scheduleTest: (delaySecs?: number, title?: string) => Promise<ReminderItem | null>;
  openTarget: (item: ReminderItem) => void;
  clearError: () => void;
}

const MAX_LOCAL_HISTORY = 20;
let refreshSeq = 0;

function removeIdFromLists(
  prev: Pick<NotificationsStore, "missedPopup" | "unread">,
  id: string
) {
  return {
    missedPopup: prev.missedPopup.filter((item) => item.id !== id),
    unread: prev.unread.filter((item) => item.id !== id),
  };
}

function prependDismissedHistory(
  existing: ReminderItem[],
  incoming: ReminderItem[]
): ReminderItem[] {
  if (incoming.length === 0) return existing;
  const incomingIds = new Set(incoming.map((item) => item.id));
  const normalized = incoming.map((item) => ({
    ...item,
    status: "dismissed" as const,
    popupAcked: true,
  }));
  return [...normalized, ...existing.filter((item) => !incomingIds.has(item.id))].slice(
    0,
    MAX_LOCAL_HISTORY
  );
}

export const useNotifications = create<NotificationsStore>((set, get) => ({
  unread: [],
  missedPopup: [],
  scheduled: [],
  history: [],
  aiThreadOpen: false,
  aiPreviewDismissed: false,
  soundEnabled: true,
  loading: false,
  error: null,

  refresh: async () => {
    const fn = getMizeClient().getNotificationSnapshot;
    if (!fn) return;
    const seq = ++refreshSeq;
    set({ loading: true, error: null });
    try {
      const snapshot = await fn();
      if (seq !== refreshSeq) return;
      set((prev) => ({
        unread: snapshot.unread,
        missedPopup: snapshot.missedPopup,
        scheduled: snapshot.scheduled,
        history: Array.isArray(snapshot.history) ? snapshot.history : prev.history,
        loading: false,
      }));
    } catch (e) {
      if (seq !== refreshSeq) return;
      set({
        loading: false,
        error: e instanceof Error ? e.message : "Không tải được thông báo",
      });
    }
  },

  openAiNotifications: () => {
    set({ aiThreadOpen: true });
    if (get().missedPopup.length > 0) {
      void get().closeMissedPopup();
    }
  },

  closeAiNotifications: () => set({ aiThreadOpen: false }),

  dismissAiPreview: () => set({ aiPreviewDismissed: true }),

  setSoundEnabled: (enabled) => set({ soundEnabled: enabled }),

  handleTriggered: (item, chime) => {
    const { soundEnabled, unread } = get();
    const alreadyUnread = unread.some((u) => u.id === item.id);
    const shouldPlayChime = soundEnabled && !alreadyUnread;

    set((prev) => {
      const hasUnread = prev.unread.some((u) => u.id === item.id);
      const nextUnread = hasUnread
        ? prev.unread.map((u) => (u.id === item.id ? item : u))
        : [item, ...prev.unread];

      return {
        unread: nextUnread,
        scheduled: prev.scheduled.filter((s) => s.id !== item.id),
        history: prev.history.filter((h) => h.id !== item.id),
        aiPreviewDismissed: false,
      };
    });

    if (shouldPlayChime) {
      (chime ?? playReminderChime)();
    }
  },

  snooze: async (id, newFireAt) => {
    const fn = getMizeClient().snoozeReminder;
    if (!fn) return;
    set({ error: null });
    try {
      await fn(id, newFireAt);
      set((prev) => ({
        ...removeIdFromLists(prev, id),
        history: prev.history.filter((item) => item.id !== id),
      }));
      await get().refresh();
    } catch (e) {
      set({
        error: e instanceof Error ? e.message : "Không thể báo lại nhắc hẹn",
      });
    }
  },

  dismiss: async (id) => {
    const fn = getMizeClient().dismissReminder;
    if (!fn) return;
    const existing =
      get().unread.find((r) => r.id === id) ??
      get().missedPopup.find((r) => r.id === id) ??
      get().scheduled.find((r) => r.id === id);
    set({ error: null });
    try {
      await fn(id);
      set((prev) => ({
        ...removeIdFromLists(prev, id),
        ...(existing
          ? { history: prependDismissedHistory(prev.history, [existing]) }
          : {}),
      }));
      await get().refresh();
    } catch (e) {
      set({
        error: e instanceof Error ? e.message : "Không thể bỏ qua nhắc hẹn",
      });
    }
  },

  dismissAll: async () => {
    const fn = getMizeClient().dismissAllNotifications;
    if (!fn) return;
    const dismissedItems = get().unread;
    set({ error: null });
    try {
      await fn();
      set((prev) => ({
        unread: [],
        missedPopup: [],
        history: prependDismissedHistory(prev.history, dismissedItems),
      }));
      await get().refresh();
    } catch (e) {
      set({
        error: e instanceof Error ? e.message : "Không thể xóa tất cả thông báo",
      });
    }
  },

  remove: async (id) => {
    const fn = getMizeClient().deleteReminder;
    if (!fn) return;
    set({ error: null });
    try {
      await fn(id);
      set((prev) => ({
        ...removeIdFromLists(prev, id),
        scheduled: prev.scheduled.filter((item) => item.id !== id),
        history: prev.history.filter((item) => item.id !== id),
      }));
      await get().refresh();
    } catch (e) {
      set({
        error: e instanceof Error ? e.message : "Không thể xóa thông báo",
      });
    }
  },

  closeMissedPopup: async () => {
    const ids = get().missedPopup.map((r) => r.id);
    set({ missedPopup: [] });
    if (ids.length === 0) return;
    const fn = getMizeClient().ackMissedPopup;
    if (!fn) return;
    try {
      await fn(ids);
    } catch (e) {
      set({
        error:
          e instanceof Error
            ? e.message
            : "Không thể xác nhận thông báo bỏ lỡ",
      });
    }
  },

  scheduleTest: async (delaySecs, title) => {
    const fn = getMizeClient().scheduleTestReminder;
    if (!fn) return null;
    set({ error: null });
    try {
      const created = await fn(delaySecs, title);
      await get().refresh();
      return created;
    } catch (e) {
      set({
        error: e instanceof Error ? e.message : "Không thể tạo nhắc hẹn thử",
      });
      return null;
    }
  },

  openTarget: (item) => {
    if (item.targetKind === "page" && item.targetId) {
      usePages.getState().select(item.targetId);
      useWorkspaceView.getState().openPage();
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("mize:open-main-view"));
      }
    } else if (item.targetKind === "task" && item.targetId) {
      useWorkspaceView.getState().openToday(item.targetId);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("mize:open-main-view"));
      }
    }
    set({ aiThreadOpen: false });
    if (get().missedPopup.length > 0) {
      void get().closeMissedPopup();
    }
  },

  clearError: () => {
    if (get().error !== null) {
      set({ error: null });
    }
  },
}));
