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
  AI_NOTIFICATION_CONTEXT_KEY,
  AI_NOTIFICATION_SESSION_ID,
  AiNotificationThread,
  completeReminderTask,
  filterRegularChatSessions,
  toActiveReminderContexts,
} from "../components/AiNotificationThread";
import { Chat } from "../components/Chat";
import {
  buildSettingsSavePatch,
  persistNotificationSoundSetting,
  shouldCloseSettingsOnEscape,
} from "../components/SettingsDialog";
import {
  Shell,
  buildShellEventHandlers,
  initShellNotifications,
  resetAiNotificationThreadOnClose,
  syncAiNotificationThreadOnOpen,
} from "../components/Shell";
import {
  GeneralSettingsTab,
  triggerTestReminderAction,
} from "../components/settings/GeneralSettingsTab";
import {
  formatReminderLocalDateTime,
  formatReminderLocalTime,
  formatReminderLocalTooltip,
  formatReminderPreviewLine,
  formatUnreadBadgeCount,
  resolveReminderTargetLabel,
} from "../lib/notifications/format";
import { localDateTimeToUtcIso } from "../lib/tasks/selectors";
import { resetMizeClient, setMizeClient, tauriClient } from "../src/client";
import type {
  ChatSessionSummary,
  MizeEventHandlers,
  NotificationSnapshot,
  PublicSettings,
  ReminderItem,
  SettingsPatch,
  TaskItem,
} from "../src/client/MizeClient";
import { useChatRuntime } from "../store/useChatRuntime";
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

function makeTask(id: string, overrides: Partial<TaskItem> = {}): TaskItem {
  return {
    id,
    fileName: `${id}.md`,
    title: `Công việc ${id}`,
    status: "todo",
    notes: "",
    created: "2026-11-30T08:00:00.000Z",
    updated: "2026-11-30T08:00:00.000Z",
    ...overrides,
  };
}

function resetStores() {
  resetMizeClient();
  useChatRuntime.getState().resetRuntimeForTests();
  useNotifications.setState({
    unread: [],
    missedPopup: [],
    scheduled: [],
    history: [],
    aiThreadOpen: false,
    aiPreviewDismissed: false,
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

describe("lib/notifications/format helpers", () => {
  it("formats unread badge count only when > 0 and caps above 9 at 9+", () => {
    expect(formatUnreadBadgeCount(0)).toBeNull();
    expect(formatUnreadBadgeCount(-2)).toBeNull();
    expect(formatUnreadBadgeCount(1)).toBe("1");
    expect(formatUnreadBadgeCount(9)).toBe("9");
    expect(formatUnreadBadgeCount(10)).toBe("9+");
    expect(formatUnreadBadgeCount(42)).toBe("9+");
  });

  it("formats reminder local HH:mm time, preview line, and resolves target labels", () => {
    expect(formatReminderLocalTime("not-a-date")).toBe("");
    const formatted = formatReminderLocalTime("2026-11-30T07:05:00.000Z");
    expect(formatted).toMatch(/^\d{2}:\d{2}$/);

    expect(
      formatReminderPreviewLine(
        makeReminder("p1", { title: "Họp nhóm", fireAt: "2026-11-30T07:05:00.000Z" })
      )
    ).toBe(`${formatted} · Họp nhóm`);
    expect(
      formatReminderPreviewLine(
        makeReminder("p2", { title: "Không rõ giờ", fireAt: "invalid-date" })
      )
    ).toBe("Không rõ giờ");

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
    const tasks = [makeTask("t1", { title: "Nộp báo cáo quý" })];

    expect(
      resolveReminderTargetLabel(
        makeReminder("r1", { targetKind: "page", targetId: "pg1" }),
        pages,
        tasks
      )
    ).toBe("Kế hoạch tuần");
    expect(
      resolveReminderTargetLabel(
        makeReminder("r2", { targetKind: "page", targetId: "missing" }),
        pages,
        tasks
      )
    ).toBe("Mở trang");
    expect(
      resolveReminderTargetLabel(
        makeReminder("r3", { targetKind: "task", targetId: "t1" }),
        pages,
        tasks
      )
    ).toBe("Nộp báo cáo quý");
    expect(
      resolveReminderTargetLabel(
        makeReminder("r4", { targetKind: "task", targetId: "missing" }),
        pages,
        tasks
      )
    ).toBe("Mở công việc");
    expect(resolveReminderTargetLabel(makeReminder("r5"), pages, tasks)).toBeNull();
  });

  it("formats reminder local date+time and tooltip consistently across relative, same-year, and cross-year dates", () => {
    const refNow = new Date(2026, 11, 7, 10, 0, 0, 0);
    const todayIso = localDateTimeToUtcIso("2026-12-07", "09:15")!;
    const yesterdayIso = localDateTimeToUtcIso("2026-12-06", "09:15")!;
    const tomorrowIso = localDateTimeToUtcIso("2026-12-08", "08:30")!;
    const dec16Iso = localDateTimeToUtcIso("2026-12-16", "09:00")!;
    const nextYearIso = localDateTimeToUtcIso("2027-01-15", "07:45")!;

    expect(formatReminderLocalDateTime(todayIso, refNow)).toBe("Hôm nay · 09:15");
    expect(
      formatReminderLocalDateTime(todayIso, refNow, { alwaysShowDate: false })
    ).toBe("09:15");
    expect(formatReminderLocalDateTime(yesterdayIso, refNow)).toBe("Hôm qua · 09:15");
    expect(
      formatReminderLocalDateTime(yesterdayIso, refNow, { alwaysShowDate: false })
    ).toBe("Hôm qua · 09:15");
    expect(formatReminderLocalDateTime(tomorrowIso, refNow)).toBe("Ngày mai · 08:30");
    expect(formatReminderLocalDateTime(dec16Iso, refNow)).toBe("16/12 · 09:00");
    expect(formatReminderLocalDateTime(nextYearIso, refNow)).toBe("15/01/2027 · 07:45");
    expect(formatReminderLocalDateTime("invalid-date", refNow)).toBe("");
    expect(formatReminderLocalDateTime("", refNow)).toBe("");

    expect(formatReminderLocalTooltip(dec16Iso)).toBe("T4, 16/12/2026 · 09:00");
    expect(formatReminderLocalTooltip("invalid-date")).toBe("");
  });
});

describe("AiNotificationThread component and helpers", () => {
  it("caps active reminder contexts at 10 items and filters notification thread from regular history", () => {
    const many = Array.from({ length: 14 }, (_, i) =>
      makeReminder(`r${i}`, {
        targetKind: i % 2 === 0 ? "task" : "page",
        targetId: `target_${i}`,
      })
    );
    const contexts = toActiveReminderContexts(many);
    expect(contexts).toHaveLength(10);
    expect(contexts[0]).toEqual({
      id: "r0",
      title: "Nhắc hẹn r0",
      fireAt: "2026-11-30T12:00:00.000Z",
      targetKind: "task",
      targetId: "target_0",
    });

    const list: ChatSessionSummary[] = [
      {
        id: AI_NOTIFICATION_SESSION_ID,
        contextKey: AI_NOTIFICATION_CONTEXT_KEY,
        title: "Thông báo",
        createdAt: "2026-11-30T11:00:00.000Z",
        updatedAt: "2026-11-30T12:00:00.000Z",
        messageCount: 3,
      },
      {
        id: "s_other",
        contextKey: AI_NOTIFICATION_CONTEXT_KEY,
        title: "Thông báo khác",
        createdAt: "2026-11-30T11:00:00.000Z",
        updatedAt: "2026-11-30T12:01:00.000Z",
        messageCount: 1,
      },
      {
        id: "s_normal",
        contextKey: "pg1",
        title: "Hỏi đáp trang",
        createdAt: "2026-11-30T11:00:00.000Z",
        updatedAt: "2026-11-30T12:02:00.000Z",
        messageCount: 4,
      },
    ];
    expect(filterRegularChatSessions(list).map((s) => s.id)).toEqual(["s_normal"]);
  });

  it("renders empty state with upcoming scheduled caption when unread is empty", () => {
    useNotifications.setState({
      unread: [],
      scheduled: [
        makeReminder("s1", { title: "Nhắc chiều", status: "scheduled" }),
        makeReminder("s2", { title: "Nhắc tối", status: "scheduled" }),
      ],
    });
    const html = renderToStaticMarkup(
      createElement(AiNotificationThread, {
        onBackToChat: () => {},
        initialHasKey: true,
      })
    );
    expect(html).toContain("Thông báo nhắc hẹn");
    expect(html).toContain('aria-label="Quay lại chat thường"');
    expect(html).toContain(">Chat<");
    expect(html).not.toContain("← Chat");
    expect(html).toContain("Không có nhắc hẹn chưa đọc");
    expect(html).toContain("Có 2 nhắc hẹn sắp tới");
    expect(html).not.toContain("Đã đọc hết");
    expect(html).not.toContain("Đã xem gần đây");
  });

  it("renders recent dismissed history expanded when unread is empty and collapsed when unread has items", async () => {
    const todoTask = makeTask("t_hist", { title: "Testing", status: "todo" });
    const doneTask = makeTask("t_done_hist", { title: "Đã xong rồi", status: "done" });
    useTasks.setState({ tasks: [todoTask, doneTask] });

    const dismissedTodoRem = makeReminder("h1", {
      title: "Testing",
      body: "Trang: Unit 6",
      status: "dismissed",
      popupAcked: true,
      targetKind: "task",
      targetId: "t_hist",
    });
    const dismissedDoneRem = makeReminder("h2", {
      title: "Đã xong rồi",
      status: "dismissed",
      popupAcked: true,
      targetKind: "task",
      targetId: "t_done_hist",
    });
    const dismissedDeletedRem = makeReminder("h3", {
      title: "Nhắc hẹn task đã xóa",
      status: "dismissed",
      popupAcked: true,
      targetKind: "task",
      targetId: "t_missing",
    });

    // Empty unread -> "Đã xem gần đây" auto-expands with actionable controls
    useNotifications.setState({
      unread: [],
      history: [dismissedTodoRem, dismissedDoneRem, dismissedDeletedRem],
    });
    const expandedHtml = renderToStaticMarkup(
      createElement(AiNotificationThread, {
        onBackToChat: () => {},
        initialHasKey: false,
      })
    );
    expect(expandedHtml).toContain("Đã xem gần đây (3)");
    expect(expandedHtml).toContain('aria-expanded="true"');
    expect(expandedHtml).toContain("Testing");
    expect(expandedHtml).toContain("Nhắc hẹn task đã xóa");
    expect(expandedHtml).toContain("Nhắc lại +15p");
    expect(expandedHtml).toContain('aria-label="Xóa khỏi lịch sử"');
    // Only active todo task exposes Hoàn thành button (deleted/done tasks do not)
    const completeButtons = Array.from(expandedHtml.matchAll(/<button[^>]*>[\s\S]*?<\/button>/g))
      .map((m) => m[0])
      .filter((b) => b.includes("Hoàn thành"));
    expect(completeButtons).toHaveLength(1);

    // Non-empty unread -> "Đã xem gần đây" starts collapsed so unread alerts stay in focus
    useNotifications.setState({
      unread: [makeReminder("u_active", { title: "Việc mới tới hạn" })],
      history: [dismissedTodoRem],
    });
    const collapsedHtml = renderToStaticMarkup(
      createElement(AiNotificationThread, {
        onBackToChat: () => {},
        initialHasKey: true,
      })
    );
    expect(collapsedHtml).toContain("Việc mới tới hạn");
    expect(collapsedHtml).toContain("Đã xem gần đây (1)");
    expect(collapsedHtml).toContain('aria-expanded="false"');
    expect(collapsedHtml).not.toContain("Nhắc lại +15p");

    // completeReminderTask on an already-dismissed history item refreshes without calling dismissReminder again
    const toggleTask = vi.fn(async () => ({ ...todoTask, status: "done" as const }));
    const dismissReminder = vi.fn();
    const getNotificationSnapshot = vi.fn(
      async (): Promise<NotificationSnapshot> => ({
        unread: [],
        missedPopup: [],
        scheduled: [],
        history: [dismissedDoneRem],
      })
    );
    setMizeClient({
      ...tauriClient,
      toggleTask,
      dismissReminder,
      getNotificationSnapshot,
      listTasks: vi.fn(async () => [{ ...todoTask, status: "done" as const }, doneTask]),
    });
    expect(await completeReminderTask(dismissedTodoRem)).toBe(true);
    expect(toggleTask).toHaveBeenCalledWith("t_hist", true);
    expect(dismissReminder).not.toHaveBeenCalled();
    expect(getNotificationSnapshot).toHaveBeenCalled();
    expect(useNotifications.getState().history.map((r) => r.id)).toEqual(["h2"]);
  });

  it("renders unread reminder cards and keeps quick actions usable when hasKey is false", async () => {
    const task = makeTask("task_1", { title: "Nộp báo cáo quý" });
    useTasks.setState({ tasks: [task] });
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
    const taskRem = makeReminder("r_task", {
      title: "Gọi khách hàng",
      body: "Xác nhận lịch giao hàng",
      status: "missed",
      targetKind: "task",
      targetId: "task_1",
    });
    const pageRem = makeReminder("r_page", {
      title: "Xem lại ghi chú",
      targetKind: "page",
      targetId: "pg1",
    });
    useNotifications.setState({
      unread: [taskRem, pageRem],
    });

    const html = renderToStaticMarkup(
      createElement(AiNotificationThread, {
        onBackToChat: () => {},
        onClose: () => {},
        initialHasKey: false,
      })
    );

    expect(html).toContain("Đã đọc hết");
    expect(html).toContain("Gọi khách hàng");
    expect(html).toContain("Xác nhận lịch giao hàng");
    expect(html).toContain("Nộp báo cáo quý");
    expect(html).toContain("Ghi chú họp");
    expect(html).toContain("Quá giờ");
    expect(html).toContain("Hoàn thành");
    expect(html).toContain("+15p");
    expect(html).toContain("+1 giờ");
    expect(html).toContain("Ngày mai");
    expect(html).toContain('aria-label="Đã xem"');
    expect(html).toContain("Cần API key để chat với AI");

    // Local quick action buttons remain enabled when hasKey === false
    const buttons = Array.from(html.matchAll(/<button[^>]*>[\s\S]*?<\/button>/g)).map((m) => m[0]);
    for (const label of ["Hoàn thành", "+15p", "+1 giờ", "Ngày mai", "Đã đọc hết"]) {
      const btn = buttons.find((b) => b.includes(label));
      expect(btn, `Missing button for ${label}`).toBeTruthy();
      expect(btn!).not.toContain('disabled=""');
    }

    // completeReminderTask marks task done and dismisses reminder without AI key
    const toggleTask = vi.fn(async () => ({ ...task, status: "done" as const }));
    const dismissReminder = vi.fn(async () => ({
      ...taskRem,
      status: "dismissed" as const,
    }));
    const getNotificationSnapshot = vi.fn(
      async (): Promise<NotificationSnapshot> => ({
        unread: [pageRem],
        missedPopup: [],
        scheduled: [],
      })
    );
    setMizeClient({
      ...tauriClient,
      toggleTask,
      dismissReminder,
      getNotificationSnapshot,
    });

    const ok = await completeReminderTask(taskRem);
    expect(ok).toBe(true);
    expect(toggleTask).toHaveBeenCalledWith("task_1", true);
    expect(dismissReminder).toHaveBeenCalledWith("r_task");
    expect(useNotifications.getState().unread.map((r) => r.id)).toEqual(["r_page"]);
  });
});

describe("Chat unified notification integration", () => {
  it("highlights notification button in red when unread > 0 and switches to AiNotificationThread when aiThreadOpen is true", () => {
    useNotifications.setState({
      unread: [makeReminder("c1"), makeReminder("c2")],
      aiThreadOpen: false,
    });

    const chatHtml = renderToStaticMarkup(createElement(Chat));
    expect(chatHtml).toContain('aria-label="Thông báo nhắc hẹn (2 chưa đọc)"');
    expect(chatHtml).toContain("bg-red-50");
    expect(chatHtml).toContain("bg-red-500");
    expect(chatHtml).toContain(">2<");

    useNotifications.setState({ aiThreadOpen: true });
    const threadHtml = renderToStaticMarkup(createElement(Chat, { onClose: () => {} }));
    expect(threadHtml).toContain("Thông báo nhắc hẹn");
    expect(threadHtml).toContain('aria-label="Quay lại chat thường"');
    expect(threadHtml).toContain(">Chat<");
    expect(threadHtml).not.toContain("← Chat");
    expect(threadHtml).toContain("Nhắc hẹn c1");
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
    expect(htmlOn).toContain("Thông báo hệ điều hành (OS Push)");
    expect(htmlOn).toContain("Đóng cửa sổ ẩn xuống khay hệ thống (nhẹ RAM)");
    expect(htmlOn).toContain("Thử nhắc sau 5 giây");
    expect(htmlOn).toContain("Thử nhắc quá giờ");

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
        osEnabled: false,
        minimizeToTray: true,
        inputCls: "",
      })
    );
    expect(htmlOff).toContain('aria-checked="false"');
    expect(htmlOff).toContain('aria-label="Đóng cửa sổ ẩn xuống khay hệ thống (nhẹ RAM)"');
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
      osEnabled: false,
      minimizeToTray: true,
      syncSupported: false,
      syncEnabled: false,
      syncRepo: "",
      syncBranch: "main",
      syncAutoSec: "45",
      oauthClientId: "",
    });
    expect(patch.notifications).toEqual({
      soundEnabled: false,
      osEnabled: false,
      minimizeToTray: true,
    });
  });

  it("schedules 5s and overdue test reminders pointing users to Mize AI", async () => {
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
    expect(msgOverdue).toContain("Mize AI");
    expect(msgOverdue).not.toContain("hộp chuông");
    expect(msgOverdue).not.toContain("popup");
  });

  it("closes SettingsDialog cleanly on Escape", () => {
    expect(shouldCloseSettingsOnEscape("Enter")).toBe(false);
    expect(shouldCloseSettingsOnEscape("Escape")).toBe(true);

    useNotifications.setState({ missedPopup: [makeReminder("m1", { status: "missed" })] });
    expect(shouldCloseSettingsOnEscape("Escape")).toBe(true);
  });
});

describe("Shell unified AI launcher & notification event wiring", () => {
  it("renders zero legacy NotificationBell buttons and zero top-right toast overlays across viewports", () => {
    const renders = [
      renderToStaticMarkup(createElement(Shell, { initialViewport: "desktop", initialLeftOpen: true })),
      renderToStaticMarkup(createElement(Shell, { initialViewport: "desktop", initialLeftOpen: false })),
      renderToStaticMarkup(createElement(Shell, { initialViewport: "tablet" })),
      renderToStaticMarkup(createElement(Shell, { initialViewport: "mobile", initialMobileTab: "page" })),
      renderToStaticMarkup(createElement(Shell, { initialViewport: "mobile", initialMobileTab: "tree" })),
      renderToStaticMarkup(createElement(Shell, { initialViewport: "mobile", initialMobileTab: "ai" })),
    ];

    for (const html of renders) {
      expect(html).not.toContain('title="Thông báo nhắc hẹn"');
      expect(html).not.toContain("fixed top-14 right-4");
    }
  });

  it("renders short preview bubble + red unread badge beside floating AI launcher and hides bubble when dismissed", () => {
    const r1 = makeReminder("r1", {
      title: "Gửi báo cáo tuần",
      fireAt: "2026-11-30T08:00:00.000Z",
    });
    const r2 = makeReminder("r2", {
      title: "Chốt thiết kế",
      fireAt: "2026-11-30T09:15:00.000Z",
    });
    useNotifications.setState({
      unread: [r1, r2],
      aiPreviewDismissed: false,
    });

    const expectedPreview = formatReminderPreviewLine(r2);
    const desktopHtml = renderToStaticMarkup(
      createElement(Shell, { initialViewport: "desktop" })
    );
    expect(desktopHtml).toContain(expectedPreview);
    expect(desktopHtml).toContain('aria-label="Ẩn xem trước thông báo"');
    expect(desktopHtml).toContain('data-testid="ai-unread-badge"');
    expect(desktopHtml).toContain("bg-red-500");
    expect(desktopHtml).toContain(">2<");

    useNotifications.setState({ aiPreviewDismissed: true });
    const dismissedHtml = renderToStaticMarkup(
      createElement(Shell, { initialViewport: "desktop" })
    );
    expect(dismissedHtml).not.toContain('aria-label="Ẩn xem trước thông báo"');
    expect(dismissedHtml).not.toContain(expectedPreview);
    expect(dismissedHtml).toContain('data-testid="ai-unread-badge"');
    expect(dismissedHtml).toContain(">2<");

    const mobileHtml = renderToStaticMarkup(
      createElement(Shell, { initialViewport: "mobile", initialMobileTab: "page" })
    );
    expect(mobileHtml).toContain("bg-red-500");
    expect(mobileHtml).toContain(">2<");
  });

  it("hydrates snapshot, soundEnabled, and resets aiPreviewDismissed on triggered reminders", async () => {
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

    useNotifications.getState().dismissAiPreview();
    expect(useNotifications.getState().aiPreviewDismissed).toBe(true);

    capturedHandlers?.onReminderTriggered?.(rTrig);
    expect(useNotifications.getState().unread.map((r) => r.id)).toEqual(["t1", "u1"]);
    expect(useNotifications.getState().aiPreviewDismissed).toBe(false);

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

  it("resets stale aiThreadOpen on close and when opening AI with zero unread reminders", () => {
    const rem = makeReminder("r_stale");
    useNotifications.setState({ unread: [rem], aiThreadOpen: true });

    resetAiNotificationThreadOnClose();
    expect(useNotifications.getState().aiThreadOpen).toBe(false);

    useNotifications.setState({ unread: [], aiThreadOpen: true });
    syncAiNotificationThreadOnOpen(false);
    expect(useNotifications.getState().aiThreadOpen).toBe(false);

    useNotifications.setState({ unread: [rem], aiThreadOpen: false });
    syncAiNotificationThreadOnOpen(true);
    expect(useNotifications.getState().aiThreadOpen).toBe(true);
  });

  it("opens AI notifications thread on tray wakeup flag or tray:open-ai-notifications event", async () => {
    const onOpenAiNotifications = vi.fn(() => {
      useNotifications.getState().openAiNotifications();
    });
    const fakeClient = {
      ...tauriClient,
      consumeTrayOpenNotifications: vi.fn(async () => true),
      getNotificationSnapshot: vi.fn(async () => ({
        unread: [],
        missedPopup: [],
        scheduled: [],
      })),
      getSettings: vi.fn(async () => ({
        version: 2 as const,
        ai: { baseUrl: "", model: "" },
        aiKeyConfigured: false,
        dataDir: "",
        notifications: { soundEnabled: true, osEnabled: true, minimizeToTray: true },
      })),
    };

    initShellNotifications(fakeClient, onOpenAiNotifications);
    await new Promise((r) => setTimeout(r, 0));
    expect(fakeClient.consumeTrayOpenNotifications).toHaveBeenCalledTimes(1);
    expect(onOpenAiNotifications).toHaveBeenCalledTimes(1);
    expect(useNotifications.getState().aiThreadOpen).toBe(true);

    const handlers = buildShellEventHandlers({ onOpenAiNotifications });
    handlers.onOpenAiNotifications?.();
    expect(onOpenAiNotifications).toHaveBeenCalledTimes(2);
  });

  it("renders Markdown formatting inside AiNotificationThread assistant messages", () => {
    useChatRuntime.getState().ensureSession(AI_NOTIFICATION_SESSION_ID, AI_NOTIFICATION_CONTEXT_KEY, {
      hydrated: true,
      input: "",
      messages: [
        { id: "nu1", role: "user", content: "có task nào đang treo không?" },
        {
          id: "na1",
          role: "assistant",
          content:
            "Có 1 việc còn treo:\n\n- **Testing** — gắn trang *Unit 6* (`zc3e`).",
        },
      ],
    });

    const html = renderToStaticMarkup(
      createElement(AiNotificationThread, {
        onBackToChat: () => {},
        initialHasKey: true,
      })
    );
    expect(html).toContain("<ul");
    expect(html).toContain("Testing</strong>");
    expect(html).toContain("Unit 6</em>");
    expect(html).toContain("zc3e</code>");
  });
});

describe("AiNotificationThread date+time rendering (BL-41)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows date+time on scheduled and history reminders, and adds date on off-today unread reminders", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 7, 10, 0, 0, 0));

    const dec16Iso = localDateTimeToUtcIso("2026-12-16", "09:00")!;
    const tomorrowIso = localDateTimeToUtcIso("2026-12-08", "08:30")!;
    const yesterdayIso = localDateTimeToUtcIso("2026-12-06", "09:15")!;
    const todayIso = localDateTimeToUtcIso("2026-12-07", "09:45")!;

    // Scheduled & History (when unread is empty)
    useNotifications.setState({
      unread: [],
      scheduled: [
        makeReminder("sch1", { title: "Nộp báo cáo", fireAt: dec16Iso, status: "scheduled" }),
        makeReminder("sch2", { title: "Họp sáng", fireAt: tomorrowIso, status: "scheduled" }),
      ],
      history: [
        makeReminder("hist1", {
          title: "Gọi đối tác",
          fireAt: yesterdayIso,
          status: "dismissed",
          popupAcked: true,
        }),
      ],
    });
    const emptyUnreadHtml = renderToStaticMarkup(
      createElement(AiNotificationThread, {
        onBackToChat: () => {},
        initialHasKey: true,
      })
    );
    expect(emptyUnreadHtml).toContain("16/12 · 09:00 · Nộp báo cáo");
    expect(emptyUnreadHtml).toContain("Ngày mai · 08:30 · Họp sáng");
    expect(emptyUnreadHtml).toContain('title="T4, 16/12/2026 · 09:00"');
    expect(emptyUnreadHtml).toContain("Hôm qua · 09:15");
    expect(emptyUnreadHtml).toContain("tabular-nums");

    // Unread: today shows compact HH:MM, off-today shows date + HH:MM
    useNotifications.setState({
      unread: [
        makeReminder("u_today", { title: "Việc hôm nay", fireAt: todayIso, status: "fired" }),
        makeReminder("u_yest", {
          title: "Việc hôm qua",
          fireAt: yesterdayIso,
          status: "missed",
        }),
      ],
      scheduled: [],
      history: [],
    });
    const unreadHtml = renderToStaticMarkup(
      createElement(AiNotificationThread, {
        onBackToChat: () => {},
        initialHasKey: true,
      })
    );
    expect(unreadHtml).toContain("09:45");
    expect(unreadHtml).not.toContain("Hôm nay · 09:45");
    expect(unreadHtml).toContain("Hôm qua · 09:15");
    expect(unreadHtml).toContain('title="CN, 06/12/2026 · 09:15"');
  });
});
