import { create } from "zustand";
import { playReminderChime } from "@/lib/notifications/sound";
import { getMizeClient } from "@/src/client";
import type { ReminderItem } from "@/src/client/MizeClient";
import { usePages } from "./usePages";
import { useWorkspaceView } from "./useWorkspaceView";

const MAX_LIVE_TOASTS = 3;

interface NotificationsStore {
  unread: ReminderItem[];
  missedPopup: ReminderItem[];
  scheduled: ReminderItem[];
  liveToasts: ReminderItem[];
  bellOpen: boolean;
  soundEnabled: boolean;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  setBellOpen: (open: boolean) => void;
  setSoundEnabled: (enabled: boolean) => void;
  handleTriggered: (item: ReminderItem, chime?: () => void) => void;
  dismissToast: (id: string) => void;
  snooze: (id: string, newFireAt: string) => Promise<void>;
  dismiss: (id: string) => Promise<void>;
  dismissAll: () => Promise<void>;
  closeMissedPopup: () => Promise<void>;
  scheduleTest: (delaySecs?: number, title?: string) => Promise<ReminderItem | null>;
  openTarget: (item: ReminderItem) => void;
}

let refreshSeq = 0;

function removeIdFromLists(
  prev: Pick<NotificationsStore, "liveToasts" | "missedPopup" | "unread">,
  id: string
) {
  return {
    liveToasts: prev.liveToasts.filter((item) => item.id !== id),
    missedPopup: prev.missedPopup.filter((item) => item.id !== id),
    unread: prev.unread.filter((item) => item.id !== id),
  };
}

export const useNotifications = create<NotificationsStore>((set, get) => ({
  unread: [],
  missedPopup: [],
  scheduled: [],
  liveToasts: [],
  bellOpen: false,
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
      set({
        unread: snapshot.unread,
        missedPopup: snapshot.missedPopup,
        scheduled: snapshot.scheduled,
        loading: false,
      });
    } catch (e) {
      if (seq !== refreshSeq) return;
      set({
        loading: false,
        error: e instanceof Error ? e.message : "Không tải được thông báo",
      });
    }
  },

  setBellOpen: (open) => set({ bellOpen: open }),

  setSoundEnabled: (enabled) => set({ soundEnabled: enabled }),

  handleTriggered: (item, chime) => {
    const { soundEnabled, liveToasts } = get();
    const alreadyInLiveToasts = liveToasts.some((t) => t.id === item.id);
    const shouldPlayChime = soundEnabled && !alreadyInLiveToasts;

    set((prev) => {
      const hasToast = prev.liveToasts.some((t) => t.id === item.id);
      const nextToasts = hasToast
        ? prev.liveToasts.map((t) => (t.id === item.id ? item : t))
        : [item, ...prev.liveToasts].slice(0, MAX_LIVE_TOASTS);

      const hasUnread = prev.unread.some((u) => u.id === item.id);
      const nextUnread = hasUnread
        ? prev.unread.map((u) => (u.id === item.id ? item : u))
        : [item, ...prev.unread];

      return {
        liveToasts: nextToasts,
        unread: nextUnread,
        scheduled: prev.scheduled.filter((s) => s.id !== item.id),
      };
    });

    if (shouldPlayChime) {
      (chime ?? playReminderChime)();
    }
  },

  dismissToast: (id) =>
    set((prev) => ({
      liveToasts: prev.liveToasts.filter((item) => item.id !== id),
    })),

  snooze: async (id, newFireAt) => {
    const fn = getMizeClient().snoozeReminder;
    if (!fn) return;
    set({ error: null });
    try {
      await fn(id, newFireAt);
      set((prev) => removeIdFromLists(prev, id));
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
    set({ error: null });
    try {
      await fn(id);
      set((prev) => removeIdFromLists(prev, id));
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
    set({ error: null });
    try {
      await fn();
      set({ unread: [], liveToasts: [], missedPopup: [] });
      await get().refresh();
    } catch (e) {
      set({
        error: e instanceof Error ? e.message : "Không thể xóa tất cả thông báo",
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
    set((prev) => ({
      bellOpen: false,
      liveToasts: prev.liveToasts.filter((t) => t.id !== item.id),
    }));
    if (get().missedPopup.length > 0) {
      void get().closeMissedPopup();
    }
  },
}));
