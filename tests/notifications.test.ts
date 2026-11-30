import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeSnoozeIso,
  formatReminderRelative,
  playReminderChime,
} from "../lib/notifications/sound";
import { resetMizeClient, setMizeClient, tauriClient } from "../src/client";
import type {
  NotificationSnapshot,
  ReminderItem,
  UpsertReminderInput,
} from "../src/client/MizeClient";
import { useNotifications } from "../store/useNotifications";
import { usePages } from "../store/usePages";

function makeReminder(
  id: string,
  overrides: Partial<ReminderItem> = {}
): ReminderItem {
  return {
    id,
    title: `Nhắc hẹn ${id}`,
    fireAt: "2026-11-30T12:00:00.000Z",
    status: "fired",
    popupAcked: false,
    createdAt: "2026-11-30T11:00:00.000Z",
    updatedAt: "2026-11-30T12:00:00.000Z",
    ...overrides,
  };
}

function resetStores() {
  resetMizeClient();
  useNotifications.setState({
    unread: [],
    missedPopup: [],
    scheduled: [],
    liveToasts: [],
    bellOpen: false,
    soundEnabled: true,
    loading: false,
    error: null,
  });
  usePages.setState({
    pages: {},
    trash: [],
    currentId: null,
    loading: false,
    error: null,
  });
}

afterEach(() => {
  resetStores();
});

describe("notifications helpers", () => {
  it("computeSnoozeIso_computes_presets_and_tomorrow_9am_local", () => {
    const now = new Date(2026, 10, 30, 14, 25, 30, 500);

    expect(computeSnoozeIso("15m", now)).toBe(
      new Date(now.getTime() + 15 * 60_000).toISOString()
    );
    expect(computeSnoozeIso("60m", now)).toBe(
      new Date(now.getTime() + 60 * 60_000).toISOString()
    );

    const expectedTomorrow9am = new Date(2026, 11, 1, 9, 0, 0, 0);
    const tomorrowIso = computeSnoozeIso("tomorrow9am", now);
    expect(tomorrowIso).toBe(expectedTomorrow9am.toISOString());

    const local = new Date(tomorrowIso);
    expect(local.getFullYear()).toBe(2026);
    expect(local.getMonth()).toBe(11);
    expect(local.getDate()).toBe(1);
    expect(local.getHours()).toBe(9);
    expect(local.getMinutes()).toBe(0);
    expect(local.getSeconds()).toBe(0);
    expect(local.getMilliseconds()).toBe(0);
  });

  it("formatReminderRelative_formats_overdue_minutes_and_hours", () => {
    const now = new Date("2026-11-30T12:00:00.000Z");

    expect(formatReminderRelative("2026-11-30T12:10:00.000Z", now)).toBe(
      "Sắp tới"
    );
    expect(formatReminderRelative("2026-11-30T12:00:00.000Z", now)).toBe(
      "Đến giờ"
    );
    expect(formatReminderRelative("2026-11-30T11:59:30.000Z", now)).toBe(
      "Đến giờ"
    );
    expect(formatReminderRelative("2026-11-30T11:45:00.000Z", now)).toBe(
      "Quá 15 phút"
    );
    expect(formatReminderRelative("2026-11-30T10:00:00.000Z", now)).toBe(
      "Quá 2 giờ"
    );
    expect(formatReminderRelative("2026-11-28T12:00:00.000Z", now)).toBe(
      "Quá 2 ngày"
    );
  });

  it("playReminderChime_handles_node_and_blocked_audio_context_safely", () => {
    expect(() => playReminderChime()).not.toThrow();

    const prevWindow = (globalThis as { window?: unknown }).window;
    const freqCalls: number[] = [];
    const oscStarts: number[] = [];

    class FakeAudioContext {
      currentTime = 0;
      state = "running";
      destination = {};
      createOscillator() {
        return {
          type: "sine",
          frequency: {
            setValueAtTime: (freq: number) => freqCalls.push(freq),
          },
          connect: vi.fn(),
          start: (when = 0) => oscStarts.push(when),
          stop: vi.fn(),
          onended: null as null | (() => void),
        };
      }
      createGain() {
        return {
          gain: {
            setValueAtTime: vi.fn(),
            linearRampToValueAtTime: vi.fn(),
            exponentialRampToValueAtTime: vi.fn(),
          },
          connect: vi.fn(),
        };
      }
      resume = vi.fn(async () => {});
      close = vi.fn(async () => {});
    }

    (globalThis as { window?: unknown }).window = {
      webkitAudioContext: FakeAudioContext,
    };
    try {
      expect(() => playReminderChime()).not.toThrow();
      expect(freqCalls.length).toBe(2);
      expect(freqCalls[0]).toBeGreaterThan(500);
      expect(freqCalls[1]).toBeGreaterThan(700);
      expect(oscStarts).toHaveLength(2);

      (globalThis as { window?: unknown }).window = {
        AudioContext: class ThrowingContext {
          constructor() {
            throw new Error("AudioContext blocked");
          }
        },
      };
      expect(() => playReminderChime()).not.toThrow();
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });
});

describe("useNotifications store", () => {
  it("handleTriggered_deduplicates_liveToasts_and_respects_soundEnabled", () => {
    const r1 = makeReminder("r1");
    const r2 = makeReminder("r2");
    const r3 = makeReminder("r3");
    const r4 = makeReminder("r4");
    const chime = vi.fn();

    useNotifications.setState({ soundEnabled: true });
    useNotifications.getState().handleTriggered(r1, chime);

    expect(useNotifications.getState().liveToasts).toHaveLength(1);
    expect(useNotifications.getState().liveToasts[0].id).toBe("r1");
    expect(useNotifications.getState().unread.map((r) => r.id)).toEqual(["r1"]);
    expect(chime).toHaveBeenCalledTimes(1);

    useNotifications.getState().handleTriggered(r1, chime);
    expect(useNotifications.getState().liveToasts).toHaveLength(1);
    expect(chime).toHaveBeenCalledTimes(1);

    useNotifications.getState().setSoundEnabled(false);
    useNotifications.getState().handleTriggered(r2, chime);
    expect(useNotifications.getState().liveToasts).toHaveLength(2);
    expect(chime).toHaveBeenCalledTimes(1);

    useNotifications.getState().handleTriggered(r3, chime);
    useNotifications.getState().handleTriggered(r4, chime);
    const toastIds = useNotifications
      .getState()
      .liveToasts.map((item) => item.id);
    expect(toastIds).toHaveLength(3);
    expect(toastIds).toContain("r2");
    expect(toastIds).toContain("r3");
    expect(toastIds).toContain("r4");
    expect(toastIds).not.toContain("r1");
  });

  it("closeMissedPopup_acks_popup_while_keeping_unread_in_bell", async () => {
    const r1 = makeReminder("r1", { status: "missed" });
    const r2 = makeReminder("r2", { status: "missed" });
    const ackMissedPopup = vi.fn(async (ids: string[]) => ids.length);

    setMizeClient({
      ...tauriClient,
      ackMissedPopup,
    });

    useNotifications.setState({
      missedPopup: [r1, r2],
      unread: [r1, r2],
    });

    await useNotifications.getState().closeMissedPopup();

    expect(ackMissedPopup).toHaveBeenCalledTimes(1);
    expect(ackMissedPopup).toHaveBeenCalledWith(["r1", "r2"]);
    expect(useNotifications.getState().missedPopup).toEqual([]);
    expect(useNotifications.getState().unread).toEqual([r1, r2]);
  });

  it("snooze_and_dismiss_update_store_and_clear_live_toast", async () => {
    const r1 = makeReminder("r1");
    const r2 = makeReminder("r2");
    let backendUnread: ReminderItem[] = [r1, r2];
    let backendMissed: ReminderItem[] = [r1];
    let backendScheduled: ReminderItem[] = [];

    const snoozeReminder = vi.fn(async (id: string, newFireAt: string) => {
      const target = backendUnread.find((r) => r.id === id) ?? r1;
      const updated: ReminderItem = {
        ...target,
        fireAt: newFireAt,
        snoozedFrom: target.fireAt,
        status: "scheduled",
      };
      backendUnread = backendUnread.filter((r) => r.id !== id);
      backendMissed = backendMissed.filter((r) => r.id !== id);
      backendScheduled = [...backendScheduled, updated];
      return updated;
    });

    const dismissReminder = vi.fn(async (id: string) => {
      const target = backendUnread.find((r) => r.id === id) ?? r2;
      backendUnread = backendUnread.filter((r) => r.id !== id);
      backendMissed = backendMissed.filter((r) => r.id !== id);
      return { ...target, status: "dismissed" as const };
    });

    const getNotificationSnapshot = vi.fn(
      async (): Promise<NotificationSnapshot> => ({
        unread: backendUnread,
        missedPopup: backendMissed,
        scheduled: backendScheduled,
      })
    );

    setMizeClient({
      ...tauriClient,
      snoozeReminder,
      dismissReminder,
      getNotificationSnapshot,
    });

    useNotifications.setState({
      liveToasts: [r1, r2],
      missedPopup: [r1],
      unread: [r1, r2],
    });

    const futureIso = "2026-12-01T09:00:00.000Z";
    await useNotifications.getState().snooze("r1", futureIso);

    expect(snoozeReminder).toHaveBeenCalledWith("r1", futureIso);
    expect(useNotifications.getState().liveToasts.map((r) => r.id)).toEqual([
      "r2",
    ]);
    expect(useNotifications.getState().missedPopup).toEqual([]);
    expect(useNotifications.getState().unread.map((r) => r.id)).toEqual([
      "r2",
    ]);
    expect(useNotifications.getState().scheduled.map((r) => r.id)).toEqual([
      "r1",
    ]);

    await useNotifications.getState().dismiss("r2");

    expect(dismissReminder).toHaveBeenCalledWith("r2");
    expect(useNotifications.getState().liveToasts).toEqual([]);
    expect(useNotifications.getState().missedPopup).toEqual([]);
    expect(useNotifications.getState().unread).toEqual([]);
  });

  it("refresh_dismissAll_scheduleTest_and_openTarget_work_cleanly", async () => {
    const r1 = makeReminder("r1", {
      targetKind: "page",
      targetId: "pg_target",
    });
    const r2 = makeReminder("r2", {
      targetKind: "task",
      targetId: "task_1",
    });
    let snapshot: NotificationSnapshot = {
      unread: [r1, r2],
      missedPopup: [r1],
      scheduled: [],
    };

    const getNotificationSnapshot = vi.fn(async () => snapshot);
    const dismissAllNotifications = vi.fn(async () => {
      const count = snapshot.unread.length;
      snapshot = { unread: [], missedPopup: [], scheduled: [] };
      return count;
    });
    const scheduleTestReminder = vi.fn(
      async (delaySecs?: number, title?: string) => {
        const created = makeReminder("r_test", {
          title: title ?? "Nhắc hẹn thử",
          status: "scheduled",
          fireAt: new Date(
            Date.now() + (delaySecs ?? 5) * 1000
          ).toISOString(),
        });
        snapshot = { ...snapshot, scheduled: [created] };
        return created;
      }
    );
    const ackMissedPopup = vi.fn(async (ids: string[]) => ids.length);

    setMizeClient({
      ...tauriClient,
      getNotificationSnapshot,
      dismissAllNotifications,
      scheduleTestReminder,
      ackMissedPopup,
    });

    await useNotifications.getState().refresh();
    expect(useNotifications.getState().unread).toEqual([r1, r2]);
    expect(useNotifications.getState().missedPopup).toEqual([r1]);

    const created = await useNotifications
      .getState()
      .scheduleTest(10, "Nhắc thử");
    expect(scheduleTestReminder).toHaveBeenCalledWith(10, "Nhắc thử");
    expect(created?.id).toBe("r_test");
    expect(useNotifications.getState().scheduled.map((r) => r.id)).toEqual([
      "r_test",
    ]);

    useNotifications.setState({ bellOpen: true, liveToasts: [r1, r2] });
    useNotifications.getState().openTarget(r2);
    expect(usePages.getState().currentId).toBeNull();
    expect(useNotifications.getState().bellOpen).toBe(false);
    expect(useNotifications.getState().liveToasts.map((r) => r.id)).toEqual([
      "r1",
    ]);

    useNotifications.setState({ bellOpen: true, missedPopup: [r1] });
    useNotifications.getState().openTarget(r1);
    expect(usePages.getState().currentId).toBe("pg_target");
    expect(useNotifications.getState().bellOpen).toBe(false);
    expect(useNotifications.getState().liveToasts).toEqual([]);

    await useNotifications.getState().dismissAll();
    expect(dismissAllNotifications).toHaveBeenCalledTimes(1);
    expect(useNotifications.getState().unread).toEqual([]);
    expect(useNotifications.getState().missedPopup).toEqual([]);
    expect(useNotifications.getState().liveToasts).toEqual([]);
  });

  it("tauriClient_invokes_expected_notification_commands_and_events", async () => {
    const invoked: Array<{ cmd: string; args: unknown }> = [];
    const callbacks = new Map<number, (ev: { payload: unknown }) => void>();
    const listeners = new Map<string, number>();
    let nextId = 1;
    const prevWindow = (globalThis as { window?: unknown }).window;

    (globalThis as { window?: unknown }).window = {
      __TAURI_INTERNALS__: {
        transformCallback: (cb: (ev: { payload: unknown }) => void) => {
          const id = nextId++;
          callbacks.set(id, cb);
          return id;
        },
        invoke: async (cmd: string, args?: unknown) => {
          invoked.push({ cmd, args });
          if (cmd === "plugin:event|listen") {
            const payload = args as { event: string; handler: number };
            listeners.set(payload.event, payload.handler);
            return payload.handler;
          }
          if (cmd === "plugin:event|unlisten") {
            return undefined;
          }
          if (cmd === "notifications_snapshot") {
            return { unread: [], missedPopup: [], scheduled: [] };
          }
          if (cmd === "notifications_dismiss_all" || cmd === "notifications_ack_popup") {
            return 1;
          }
          if (cmd === "notifications_delete") {
            return undefined;
          }
          return makeReminder("rem_ipc");
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: {
        unregisterListener: vi.fn(),
      },
    };

    try {
      await tauriClient.getNotificationSnapshot?.();
      const input: UpsertReminderInput = {
        title: "Test",
        fireAt: "2026-12-01T09:00:00.000Z",
        targetKind: "page",
        targetId: "p1",
      };
      await tauriClient.upsertReminder?.(input);
      await tauriClient.snoozeReminder?.("r1", "2026-12-01T10:00:00.000Z");
      await tauriClient.dismissReminder?.("r1");
      await tauriClient.dismissAllNotifications?.();
      await tauriClient.ackMissedPopup?.(["r1", "r2"]);
      await tauriClient.deleteReminder?.("r1");
      await tauriClient.scheduleTestReminder?.(undefined, undefined);

      expect(invoked).toEqual([
        { cmd: "notifications_snapshot", args: {} },
        { cmd: "notifications_upsert_reminder", args: { input } },
        {
          cmd: "notifications_snooze",
          args: { id: "r1", newFireAt: "2026-12-01T10:00:00.000Z" },
        },
        { cmd: "notifications_dismiss", args: { id: "r1" } },
        { cmd: "notifications_dismiss_all", args: {} },
        { cmd: "notifications_ack_popup", args: { ids: ["r1", "r2"] } },
        { cmd: "notifications_delete", args: { id: "r1" } },
        {
          cmd: "notifications_schedule_test",
          args: { delaySecs: null, title: null },
        },
      ]);

      const onChanged = vi.fn();
      const onTriggered = vi.fn();
      const unsub = tauriClient.subscribeEvents?.({
        onNotificationsChanged: onChanged,
        onReminderTriggered: onTriggered,
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      const changedCb = callbacks.get(listeners.get("notifications:changed")!);
      const triggeredCb = callbacks.get(
        listeners.get("notifications:triggered")!
      );
      expect(changedCb).toBeDefined();
      expect(triggeredCb).toBeDefined();

      const sample = makeReminder("ev_1");
      changedCb?.({ payload: null });
      triggeredCb?.({ payload: sample });
      expect(onChanged).toHaveBeenCalledTimes(1);
      expect(onChanged).toHaveBeenCalledWith();
      expect(onTriggered).toHaveBeenCalledWith(sample);

      unsub?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      changedCb?.({ payload: null });
      expect(onChanged).toHaveBeenCalledTimes(1);
      expect(invoked.filter((c) => c.cmd === "plugin:event|unlisten")).toHaveLength(2);
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });
});
