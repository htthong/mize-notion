import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("zustand", async () => {
  const actual = await vi.importActual<typeof import("zustand")>("zustand");
  const attach = <T,>(store: {
    getState: () => T;
    setState: unknown;
    subscribe: unknown;
    getInitialState: () => T;
  }) => {
    const hook = (selector?: (s: T) => unknown) =>
      selector ? selector(store.getState()) : store.getState();
    return Object.assign(hook, store);
  };
  const wrappedCreate = ((createState?: unknown) => {
    const createImpl = actual.create as unknown as (fn: unknown) => {
      getState: () => unknown;
      setState: unknown;
      subscribe: unknown;
      getInitialState: () => unknown;
    };
    if (!createState) {
      return (fn: unknown) => attach(createImpl(fn));
    }
    return attach(createImpl(createState));
  }) as unknown as typeof actual.create;
  return {
    ...actual,
    create: wrappedCreate,
  };
});
import {
  NotificationBell,
  computeBellPopoverPosition,
  formatReminderLocalTime,
  formatUnreadBadgeCount,
  handleBellEscapeKey,
  resolveReminderTargetLabel,
  shouldCloseBellOnMouseDown,
} from "../components/NotificationBell";
import {
  NotificationOverlays,
  handleMissedPopupEscapeKey,
} from "../components/NotificationOverlays";
import {
  buildSettingsSavePatch,
  persistNotificationSoundSetting,
  shouldCloseSettingsOnEscape,
} from "../components/SettingsDialog";
import { Shell, buildShellEventHandlers, initShellNotifications } from "../components/Shell";
import {
  GeneralSettingsTab,
  triggerTestReminderAction,
} from "../components/settings/GeneralSettingsTab";
import { resetMizeClient, setMizeClient, tauriClient } from "../src/client";
import type {
  MizeEventHandlers,
  NotificationSnapshot,
  PublicSettings,
  ReminderItem,
  SettingsPatch,
  TaskItem,
} from "../src/client/MizeClient";
import { useNotifications } from "../store/useNotifications";
import { usePages } from "../store/usePages";
import { useTasks } from "../store/useTasks";
import { useWorkspaceView } from "../store/useWorkspaceView";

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
  useTasks.setState({
    tasks: [],
    loading: false,
    error: null,
  });
  useWorkspaceView.setState({
    view: "page",
    focusedTaskId: null,
  });
}

afterEach(() => {
  resetStores();
});

describe("NotificationBell component and helpers", () => {
  it("formats unread badge count only when > 0 and caps above 9 at 9+", () => {
    expect(formatUnreadBadgeCount(0)).toBeNull();
    expect(formatUnreadBadgeCount(-2)).toBeNull();
    expect(formatUnreadBadgeCount(1)).toBe("1");
    expect(formatUnreadBadgeCount(9)).toBe("9");
    expect(formatUnreadBadgeCount(10)).toBe("9+");
    expect(formatUnreadBadgeCount(42)).toBe("9+");
  });

  it("formats reminder local HH:mm time safely and resolves target labels", () => {
    expect(formatReminderLocalTime("not-a-date")).toBe("");
    const formatted = formatReminderLocalTime("2026-11-30T07:05:00.000Z");
    expect(formatted).toMatch(/^\d{2}:\d{2}$/);

    const pages = {
      pg1: {
        id: "pg1",
        title: "Kế hoạch tuần",
        parentId: "root",
        folder: "ke-hoach_pg1",
        updated: "2026-11-30T00:00:00.000Z",
        linksOut: [],
      },
    };
    expect(
      resolveReminderTargetLabel(
        makeReminder("r1", { targetKind: "page", targetId: "pg1" }),
        pages
      )
    ).toBe("Kế hoạch tuần");
    expect(
      resolveReminderTargetLabel(
        makeReminder("r2", { targetKind: "page", targetId: "missing" }),
        pages
      )
    ).toBe("Mở trang");
    expect(
      resolveReminderTargetLabel(
        makeReminder("r3", { targetKind: "task", targetId: "t1" }),
        pages
      )
    ).toBe("Mở công việc");
    expect(resolveReminderTargetLabel(makeReminder("r4"), pages)).toBeNull();
  });

  it("hides badge and popover when unread is empty and bell is closed", () => {
    const html = renderToStaticMarkup(createElement(NotificationBell));
    expect(html).toContain('title="Thông báo nhắc hẹn"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("h-7 w-7");
    expect(html).not.toContain("notification-unread-badge");
    expect(html).not.toContain("Không có nhắc hẹn chưa đọc");

    const mdHtml = renderToStaticMarkup(
      createElement(NotificationBell, { size: "md" })
    );
    expect(mdHtml).toContain("h-8 w-8");
  });

  it("renders unread badge count and caps > 9 as 9+", () => {
    useNotifications.setState({
      unread: [makeReminder("1"), makeReminder("2"), makeReminder("3")],
    });
    const threeHtml = renderToStaticMarkup(createElement(NotificationBell));
    expect(threeHtml).toContain("notification-unread-badge");
    expect(threeHtml).toContain(">3<");

    useNotifications.setState({
      unread: Array.from({ length: 12 }, (_, i) => makeReminder(`r${i}`)),
    });
    const twelveHtml = renderToStaticMarkup(createElement(NotificationBell));
    expect(twelveHtml).toContain(">9+<");
    expect(twelveHtml).not.toContain(">12<");
  });

  it("renders empty popover with upcoming count caption when bellOpen is true", () => {
    useNotifications.setState({
      bellOpen: true,
      unread: [],
      scheduled: [makeReminder("s1", { status: "scheduled" }), makeReminder("s2", { status: "scheduled" })],
    });
    const html = renderToStaticMarkup(createElement(NotificationBell));
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain("fixed inset-0 z-30");
    expect(html).toContain("fixed z-40");
    expect(html).toContain("Nhắc hẹn");
    expect(html).toContain("Không có nhắc hẹn chưa đọc");
    expect(html).toContain("Có 2 nhắc hẹn sắp tới");
    expect(html).not.toContain("Đã xem hết");
  });

  it("computes clamped viewport coordinates for portaled popover and handles outside mousedown across trigger and popover", () => {
    expect(
      computeBellPopoverPosition(
        { bottom: 36, right: 1264 },
        { width: 1280, height: 800 }
      )
    ).toEqual({ top: 44, right: 16 });

    expect(
      computeBellPopoverPosition(
        { bottom: 2, right: 1278 },
        { width: 1280, height: 800 }
      )
    ).toEqual({ top: 12, right: 12 });

    expect(
      computeBellPopoverPosition(
        { bottom: 780, right: -40 },
        { width: 360, height: 640 }
      )
    ).toEqual({ top: 508, right: 348 });

    const triggerNode = { id: "trigger" } as unknown as Node;
    const popoverNode = { id: "popover" } as unknown as Node;
    const outsideNode = { id: "outside" } as unknown as Node;
    const containerEl = {
      contains: (node: Node | null) => node === triggerNode,
    };
    const popoverEl = {
      contains: (node: Node | null) => node === popoverNode,
    };

    expect(shouldCloseBellOnMouseDown(triggerNode, containerEl, popoverEl)).toBe(false);
    expect(shouldCloseBellOnMouseDown(popoverNode, containerEl, popoverEl)).toBe(false);
    expect(shouldCloseBellOnMouseDown(outsideNode, containerEl, popoverEl)).toBe(true);
    expect(shouldCloseBellOnMouseDown(null, containerEl, popoverEl)).toBe(false);
  });

  it("renders unread items with body, target chip, quick actions, and dismiss all", () => {
    usePages.setState({
      pages: {
        pg1: {
          id: "pg1",
          title: "Ghi chú họp",
          parentId: "root",
          folder: "ghi-chu-hop_pg1",
          updated: "2026-11-30T00:00:00.000Z",
          linksOut: [],
        },
      },
    });
    useNotifications.setState({
      bellOpen: true,
      unread: [
        makeReminder("r1", {
          title: "Gọi khách hàng",
          body: "Xác nhận lịch giao hàng",
          targetKind: "page",
          targetId: "pg1",
        }),
      ],
    });
    const html = renderToStaticMarkup(createElement(NotificationBell));
    expect(html).toContain("Đã xem hết");
    expect(html).toContain("Gọi khách hàng");
    expect(html).toContain("Xác nhận lịch giao hàng");
    expect(html).toContain("Ghi chú họp");
    expect(html).toContain("+15p");
    expect(html).toContain("+1h");
    expect(html).toContain('aria-label="Đã xem"');
  });

  it("renders task title from useTasks inside NotificationBell and NotificationOverlays", () => {
    const task: TaskItem = {
      id: "task_1",
      fileName: "task_1.md",
      title: "Nộp báo cáo quý",
      status: "todo",
      notes: "",
      created: "2026-11-30T08:00:00.000Z",
      updated: "2026-11-30T08:00:00.000Z",
    };
    const rem = makeReminder("rt_1", {
      targetKind: "task",
      targetId: "task_1",
    });
    const missingRem = makeReminder("rt_missing", {
      targetKind: "task",
      targetId: "task_missing",
    });

    useTasks.setState({ tasks: [task] });
    useNotifications.setState({
      bellOpen: true,
      unread: [rem],
      liveToasts: [rem],
      missedPopup: [missingRem],
    });

    const bellHtml = renderToStaticMarkup(createElement(NotificationBell));
    expect(bellHtml).toContain("Nộp báo cáo quý");

    const overlaysHtml = renderToStaticMarkup(createElement(NotificationOverlays));
    expect(overlaysHtml).toContain("Nộp báo cáo quý");
    expect(overlaysHtml).toContain("Mở công việc");
  });

  it("closes bell on Escape key", () => {
    const closeBell = vi.fn();
    expect(handleBellEscapeKey("Enter", closeBell)).toBe(false);
    expect(closeBell).not.toHaveBeenCalled();

    expect(handleBellEscapeKey("Escape", closeBell)).toBe(true);
    expect(closeBell).toHaveBeenCalledTimes(1);
  });
});

describe("NotificationOverlays component", () => {
  it("renders nothing when liveToasts and missedPopup are empty", () => {
    const html = renderToStaticMarkup(createElement(NotificationOverlays));
    expect(html).toBe("");
  });

  it("renders live toast stack at top-14 right-4 with snooze and dismiss controls", () => {
    usePages.setState({
      pages: {
        pg1: {
          id: "pg1",
          title: "Trang dự án",
          parentId: "root",
          folder: "trang-du-an_pg1",
          updated: "2026-11-30T00:00:00.000Z",
          linksOut: [],
        },
      },
    });
    useNotifications.setState({
      liveToasts: [
        makeReminder("t1", {
          title: "Gửi báo cáo tuần",
          body: "Đính kèm file số liệu",
          targetKind: "page",
          targetId: "pg1",
        }),
      ],
    });

    const html = renderToStaticMarkup(createElement(NotificationOverlays));
    expect(html).toContain("fixed top-14 right-4 z-30");
    expect(html).toContain("Đến giờ nhắc");
    expect(html).toContain("Gửi báo cáo tuần");
    expect(html).toContain("Đính kèm file số liệu");
    expect(html).toContain("Trang dự án");
    expect(html).toContain("+15p");
    expect(html).toContain("+1 giờ");
    expect(html).toContain("Ngày mai");
    expect(html).toContain("Đã xem");
    expect(html).toContain('aria-label="Đóng thông báo"');
  });

  it("renders missed reminders modal and acks popup on Escape while preserving unread", async () => {
    const m1 = makeReminder("m1", {
      title: "Họp nhóm sáng",
      status: "missed",
      fireAt: "2026-11-30T08:00:00.000Z",
    });
    const m2 = makeReminder("m2", {
      title: "Nộp hóa đơn",
      status: "missed",
      fireAt: "2026-11-30T09:30:00.000Z",
    });
    const ackMissedPopup = vi.fn(async (ids: string[]) => ids.length);
    setMizeClient({
      ...tauriClient,
      ackMissedPopup,
    });
    useNotifications.setState({
      missedPopup: [m1, m2],
      unread: [m1, m2],
    });

    const html = renderToStaticMarkup(createElement(NotificationOverlays));
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-label="Nhắc hẹn đã qua giờ"');
    expect(html).toContain("Bạn có 2 nhắc hẹn đã qua giờ");
    expect(html).toContain("Họp nhóm sáng");
    expect(html).toContain("Nộp hóa đơn");
    expect(html).toContain("Đóng (✕) vẫn giữ chưa đọc trong hộp chuông");
    expect(html).toContain("Đã xem tất cả");
    expect(html).toContain("+15p");

    const closeMissed = () => useNotifications.getState().closeMissedPopup();
    expect(handleMissedPopupEscapeKey("Enter", closeMissed)).toBe(false);
    expect(handleMissedPopupEscapeKey("Escape", closeMissed)).toBe(true);
    await Promise.resolve();

    expect(ackMissedPopup).toHaveBeenCalledWith(["m1", "m2"]);
    expect(useNotifications.getState().missedPopup).toEqual([]);
    expect(useNotifications.getState().unread).toEqual([m1, m2]);
  });
});

describe("Settings notifications controls", () => {
  it("renders sound switch and test reminder buttons in GeneralSettingsTab", () => {
    const htmlOn = renderToStaticMarkup(
      createElement(GeneralSettingsTab, {
        dataDir: "",
        setDataDir: () => {},
        dirStatus: null,
        checkDir: async () => {},
        onStartBrowse: () => {},
        themePref: "system",
        setThemePref: () => {},
        pageWidthPref: "standard",
        setPageWidthPref: () => {},
        soundEnabled: true,
        onToggleSoundEnabled: () => {},
        inputCls: "",
      })
    );
    expect(htmlOn).toContain("Thông báo nhắc hẹn");
    expect(htmlOn).toContain('role="switch"');
    expect(htmlOn).toContain('aria-checked="true"');
    expect(htmlOn).toContain("Âm thanh nhắc nhẹ trong app");
    expect(htmlOn).toContain("Thử nhắc sau 5 giây");
    expect(htmlOn).toContain("Xem thử popup quá giờ");

    const htmlOff = renderToStaticMarkup(
      createElement(GeneralSettingsTab, {
        dataDir: "",
        setDataDir: () => {},
        dirStatus: null,
        checkDir: async () => {},
        onStartBrowse: () => {},
        themePref: "system",
        setThemePref: () => {},
        pageWidthPref: "standard",
        setPageWidthPref: () => {},
        soundEnabled: false,
        onToggleSoundEnabled: () => {},
        inputCls: "",
      })
    );
    expect(htmlOff).toContain('aria-checked="false"');
  });

  it("persists sound toggle immediately and includes notifications in save payload", async () => {
    const saveSettings = vi.fn(
      async (patch: SettingsPatch): Promise<PublicSettings> => ({
        version: 2,
        ai: { baseUrl: "", model: "" },
        aiKeyConfigured: false,
        dataDir: "",
        notifications: {
          soundEnabled: patch.notifications?.soundEnabled ?? true,
        },
      })
    );
    setMizeClient({
      ...tauriClient,
      saveSettings,
    });

    persistNotificationSoundSetting(false);
    expect(useNotifications.getState().soundEnabled).toBe(false);
    expect(saveSettings).toHaveBeenCalledWith({
      notifications: { soundEnabled: false },
    });

    const patch = buildSettingsSavePatch({
      baseUrl: "https://api.example.com/v1",
      model: "gpt-4o-mini",
      apiKey: "",
      clearAiKey: false,
      dataDir: "/notes",
      soundEnabled: false,
      syncSupported: false,
      syncEnabled: false,
      syncRepo: "",
      syncBranch: "main",
      syncAutoSec: "45",
      oauthClientId: "",
    });
    expect(patch.notifications).toEqual({ soundEnabled: false });
  });

  it("schedules 5s and overdue test reminders with status messages", async () => {
    const scheduleTestReminder = vi.fn(
      async (delaySecs?: number, title?: string) =>
        makeReminder("test_1", {
          title: title ?? "Test",
          status: (delaySecs ?? 0) < 0 ? "missed" : "scheduled",
        })
    );
    const getNotificationSnapshot = vi.fn(
      async (): Promise<NotificationSnapshot> => ({
        unread: [],
        missedPopup: [],
        scheduled: [],
      })
    );
    setMizeClient({
      ...tauriClient,
      scheduleTestReminder,
      getNotificationSnapshot,
    });

    const msg5s = await triggerTestReminderAction(5, "Nhắc hẹn thử nghiệm");
    expect(scheduleTestReminder).toHaveBeenCalledWith(5, "Nhắc hẹn thử nghiệm");
    expect(msg5s).toContain("5 giây");

    const msgOverdue = await triggerTestReminderAction(
      -180,
      "Nhắc hẹn quá giờ thử nghiệm"
    );
    expect(scheduleTestReminder).toHaveBeenCalledWith(
      -180,
      "Nhắc hẹn quá giờ thử nghiệm"
    );
    expect(msgOverdue).toContain("quá giờ");
  });

  it("defers SettingsDialog Escape close while missedPopup modal is open", () => {
    expect(shouldCloseSettingsOnEscape("Enter")).toBe(false);
    expect(shouldCloseSettingsOnEscape("Escape")).toBe(true);

    useNotifications.setState({ missedPopup: [makeReminder("m1", { status: "missed" })] });
    expect(shouldCloseSettingsOnEscape("Escape")).toBe(false);
  });
});

describe("Shell single-bell viewport invariants & event wiring", () => {
  function countBells(html: string): number {
    return (html.match(/title="Thông báo nhắc hẹn"/g) ?? []).length;
  }

  it("renders strictly one NotificationBell across desktop, tablet, and mobile viewports", () => {
    const desktopWelcomeOpenLeft = renderToStaticMarkup(
      createElement(Shell, { initialViewport: "desktop", initialLeftOpen: true })
    );
    expect(countBells(desktopWelcomeOpenLeft)).toBe(1);

    const desktopWelcomeCollapsedLeft = renderToStaticMarkup(
      createElement(Shell, { initialViewport: "desktop", initialLeftOpen: false })
    );
    expect(countBells(desktopWelcomeCollapsedLeft)).toBe(1);

    const tabletWelcome = renderToStaticMarkup(
      createElement(Shell, { initialViewport: "tablet" })
    );
    expect(countBells(tabletWelcome)).toBe(1);

    const mobilePage = renderToStaticMarkup(
      createElement(Shell, { initialViewport: "mobile", initialMobileTab: "page" })
    );
    expect(countBells(mobilePage)).toBe(1);

    const mobileTree = renderToStaticMarkup(
      createElement(Shell, { initialViewport: "mobile", initialMobileTab: "tree" })
    );
    expect(countBells(mobileTree)).toBe(1);

    const mobileAi = renderToStaticMarkup(
      createElement(Shell, { initialViewport: "mobile", initialMobileTab: "ai" })
    );
    expect(countBells(mobileAi)).toBe(1);

    usePages.setState({
      pages: {
        p1: {
          id: "p1",
          title: "Trang A",
          parentId: "root",
          folder: "trang-a_p1",
          updated: "2026-11-30T00:00:00.000Z",
          linksOut: [],
        },
      },
      currentId: "p1",
    });
    const tabletWithPage = renderToStaticMarkup(
      createElement(Shell, { initialViewport: "tablet" })
    );
    expect(countBells(tabletWithPage)).toBe(1);

    const mobileWithPage = renderToStaticMarkup(
      createElement(Shell, { initialViewport: "mobile", initialMobileTab: "page" })
    );
    expect(countBells(mobileWithPage)).toBe(1);
  });

  it("mounts NotificationOverlays inside Shell", () => {
    useNotifications.setState({
      liveToasts: [makeReminder("toast_shell", { title: "Nhắc từ Shell" })],
    });
    const html = renderToStaticMarkup(
      createElement(Shell, { initialViewport: "desktop" })
    );
    expect(html).toContain("Nhắc từ Shell");
    expect(html).toContain("fixed top-14 right-4 z-30");
  });

  it("hydrates snapshot, soundEnabled, and handles notification events cleanly", async () => {
    const rUnread = makeReminder("u1");
    const rTrig = makeReminder("t1", { title: "Vừa kích hoạt" });
    let capturedHandlers: MizeEventHandlers | undefined;

    const getNotificationSnapshot = vi.fn(
      async (): Promise<NotificationSnapshot> => ({
        unread: [rUnread],
        missedPopup: [],
        scheduled: [],
      })
    );
    const getSettings = vi.fn(
      async (): Promise<PublicSettings> => ({
        version: 2,
        ai: { baseUrl: "", model: "" },
        aiKeyConfigured: false,
        dataDir: "",
        notifications: { soundEnabled: false },
      })
    );

    const fakeClient = {
      ...tauriClient,
      getNotificationSnapshot,
      getSettings,
      subscribeEvents: (handlers: MizeEventHandlers) => {
        capturedHandlers = handlers;
        return () => {};
      },
    };
    setMizeClient(fakeClient);

    initShellNotifications(fakeClient);
    const unsub = fakeClient.subscribeEvents(buildShellEventHandlers());
    await new Promise((r) => setTimeout(r, 0));

    expect(getNotificationSnapshot).toHaveBeenCalledTimes(1);
    expect(getSettings).toHaveBeenCalledTimes(1);
    expect(useNotifications.getState().unread).toEqual([rUnread]);
    expect(useNotifications.getState().soundEnabled).toBe(false);

    capturedHandlers?.onReminderTriggered?.(rTrig);
    expect(useNotifications.getState().liveToasts.map((r) => r.id)).toEqual(["t1"]);

    getNotificationSnapshot.mockResolvedValueOnce({
      unread: [rUnread, rTrig],
      missedPopup: [],
      scheduled: [],
    });
    capturedHandlers?.onNotificationsChanged?.();
    await new Promise((r) => setTimeout(r, 0));
    expect(useNotifications.getState().unread.map((r) => r.id)).toEqual(["u1", "t1"]);
    unsub();
  });
});
