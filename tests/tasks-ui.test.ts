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

import { Chat } from "../components/Chat";
import { CommandPalette } from "../components/CommandPalette";
import {
  Shell,
  buildShellEventHandlers,
  initShellTasks,
  shouldHideChatForCapture,
} from "../components/Shell";
import { openSecretWarningPage } from "../components/SyncSecretWarningModal";
import { Tree } from "../components/Tree";
import { CalendarDayAgenda } from "../components/tasks/CalendarDayAgenda";
import {
  CalendarView,
  buildCalendarReschedulePatch,
  buildYearGrid,
  computeCalendarPickerPosition,
} from "../components/tasks/CalendarView";
import { PageTasksSection } from "../components/tasks/PageTasksSection";
import { ReminderDateTimeFields } from "../components/tasks/ReminderDateTimeFields";
import {
  TaskDetailStrip,
  buildTaskDetailSavePatch,
  draftFromTask,
  resolveReminderUtcIso,
} from "../components/tasks/TaskDetailStrip";
import { TaskRow } from "../components/tasks/TaskRow";
import { TodayView } from "../components/tasks/TodayView";
import {
  addDaysYmd,
  formatVietnameseDateHeading,
  localDateTimeToUtcIso,
  todayYmd,
  utcIsoToLocalDateAndTime,
} from "../lib/tasks/selectors";
import type { PageMeta } from "../lib/pages/types";
import { resetMizeClient, setMizeClient, tauriClient } from "../src/client";
import type { MizeEventHandlers, ReminderItem, TaskItem } from "../src/client/MizeClient";
import { useAiCapture } from "../store/useAiCapture";
import { useNotifications } from "../store/useNotifications";
import { usePages } from "../store/usePages";
import { useTasks } from "../store/useTasks";
import { useWorkspaceView } from "../store/useWorkspaceView";

function makePage(id: string, title: string, overrides: Partial<PageMeta> = {}): PageMeta {
  return {
    id,
    title,
    parentId: "root",
    folder: `${id}_folder`,
    updated: "2026-11-30T08:00:00.000Z",
    linksOut: [],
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
  useNotifications.setState({
    unread: [],
    missedPopup: [],
    scheduled: [],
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
    calendarDate: todayYmd(),
  });
  useAiCapture.setState({
    active: false,
    mode: "region",
    reopenChatOnFinish: false,
    queuedAttachments: [],
    pendingSelection: null,
  });
}

afterEach(() => {
  resetStores();
});

describe("TaskRow component", () => {
  it("renders accessible toggle, title, optional page chip, reminder badge, and short date label", () => {
    const today = todayYmd();
    const reminderIso = localDateTimeToUtcIso(today, "14:30")!;
    const localTime = utcIsoToLocalDateAndTime(reminderIso)!.timeHm;
    const page = makePage("pg1", "Kế hoạch sprint");
    const todoTask = makeTask("t1", {
      title: "Gửi bản nháp",
      dueDate: addDaysYmd(today, 1),
      reminderAt: reminderIso,
      repeat: "weekdays",
      pageId: "pg1",
    });

    const html = renderToStaticMarkup(
      createElement(TaskRow, {
        task: todoTask,
        showDate: true,
        pageMeta: page,
        onToggle: () => {},
        onSelect: () => {},
        onOpenPage: () => {},
      })
    );

    expect(html).toContain('aria-label="Hoàn thành Gửi bản nháp"');
    expect(html).toContain("Gửi bản nháp");
    expect(html).not.toContain("line-through");
    expect(html).toContain("Kế hoạch sprint");
    expect(html).toContain("T2–T6");
    expect(html).toContain(localTime);
    expect(html).toContain("Ngày mai");
    expect(html).not.toContain("indigo-");
    expect(html).not.toContain("shadow-soft");

    const doneTask = makeTask("t2", {
      title: "Chốt thiết kế",
      status: "done",
    });
    const doneHtml = renderToStaticMarkup(
      createElement(TaskRow, {
        task: doneTask,
        selected: true,
        onToggle: () => {},
        onSelect: () => {},
      })
    );
    expect(doneHtml).toContain('aria-label="Mở lại Chốt thiết kế"');
    expect(doneHtml).toContain("line-through");
    expect(doneHtml).toContain("text-zinc-400");
    expect(doneHtml).not.toContain("indigo-");
    expect(doneHtml).not.toContain("shadow-soft");

    const overdueDueTimeTask = makeTask("t3", {
      title: "Kiểm thử",
      dueDate: addDaysYmd(today, -1),
      dueTime: "16:45",
    });
    const overdueHtml = renderToStaticMarkup(
      createElement(TaskRow, {
        task: overdueDueTimeTask,
        showDate: true,
        onToggle: () => {},
        onSelect: () => {},
      })
    );
    expect(overdueHtml).toContain("16:45");
    expect(overdueHtml).toContain("Hôm qua");
    expect(overdueHtml).toContain("bg-amber-50");
  });
});

describe("TaskDetailStrip component", () => {
  it("renders inline edit fields, sorted linked page selector, open page button, and actions", () => {
    const today = todayYmd();
    usePages.setState({
      pages: {
        p_b: makePage("p_b", "Zeta Notes"),
        p_a: makePage("p_a", "Alpha Spec"),
      },
    });
    const task = makeTask("td1", {
      title: "Kiểm tra API",
      dueDate: today,
      dueTime: "10:15",
      reminderAt: localDateTimeToUtcIso(today, "09:45")!,
      pageId: "p_a",
      notes: "Ghi chú chi tiết",
    });

    const html = renderToStaticMarkup(
      createElement(TaskDetailStrip, {
        task,
        onClose: () => {},
      })
    );

    expect(html).toContain('value="Kiểm tra API"');
    expect(html).toContain("Hôm nay");
    expect(html).toContain("Ngày mai");
    expect(html).toContain('type="date"');
    expect(html).toContain("Xóa ngày");
    expect(html).toContain('type="time"');
    expect(html).toContain("nhắc hẹn");
    expect(html).toContain("Mở trang");
    expect(html).toContain("Alpha Spec");
    expect(html).toContain("Zeta Notes");
    expect(html.indexOf("Alpha Spec")).toBeLessThan(html.indexOf("Zeta Notes"));
    expect(html).toContain('rows="2"');
    expect(html).toContain('aria-label="Lặp lại"');
    expect(html).toContain("Hằng tuần");
    expect(html).toContain("Ghi chú chi tiết");
    expect(html).toContain("Lưu");
    expect(html).toContain("Xóa việc");
    expect(html).toContain("Đóng");
    expect(html).not.toContain("indigo-");
    expect(html).not.toContain("shadow-soft");
  });

  it("builds exact UpdateTaskInput patch with explicit null for cleared fields and UTC ISO reminder", () => {
    const cleared = buildTaskDetailSavePatch({
      title: "  Việc đã xóa ngày  ",
      dueDate: "",
      dueTime: "",
      reminderEnabled: false,
      reminderDate: "",
      reminderTime: "09:00",
      pageId: "",
      notes: "ghi chú",
    });
    expect(cleared).toEqual({
      title: "Việc đã xóa ngày",
      dueDate: null,
      dueTime: null,
      reminderAt: null,
      pageId: null,
      notes: "ghi chú",
    });

    const today = todayYmd();
    const withReminder = buildTaskDetailSavePatch({
      title: "Họp chiều",
      dueDate: "",
      dueTime: "15:00",
      reminderEnabled: true,
      reminderDate: "",
      reminderTime: "14:45",
      pageId: "pg1",
      notes: "",
    });
    expect(withReminder).toEqual({
      title: "Họp chiều",
      dueDate: null,
      dueTime: "15:00",
      reminderAt: localDateTimeToUtcIso(today, "14:45"),
      pageId: "pg1",
      notes: "",
    });

    const withRepeat = buildTaskDetailSavePatch({
      title: "Họp thứ 2",
      dueDate: today,
      dueTime: "09:00",
      reminderEnabled: false,
      reminderDate: today,
      reminderTime: "09:00",
      repeat: "weekly",
      pageId: "",
      notes: "",
    });
    expect(withRepeat.repeat).toBe("weekly");

    const clearedRepeat = buildTaskDetailSavePatch({
      title: "Họp thứ 2",
      dueDate: today,
      dueTime: "",
      reminderEnabled: false,
      reminderDate: today,
      reminderTime: "09:00",
      repeat: "",
      pageId: "",
      notes: "",
    });
    expect(clearedRepeat.repeat).toBeNull();

    const otherDay = addDaysYmd(today, 3);
    const preservedUndatedReminder = buildTaskDetailSavePatch(
      {
        title: "Việc không ngày có nhắc hẹn riêng",
        dueDate: "",
        dueTime: "",
        reminderEnabled: true,
        reminderDate: "",
        reminderTime: "10:15",
        pageId: "",
        notes: "",
      },
      otherDay
    );
    expect(preservedUndatedReminder.reminderAt).toBe(
      localDateTimeToUtcIso(otherDay, "10:15")
    );
  });
});

describe("TodayView component", () => {
  it("renders overdue reschedule button, today section, upcoming section without Inbox, and keeps done collapsed by default", () => {
    const today = todayYmd();
    const yesterday = addDaysYmd(today, -1);
    const tomorrow = addDaysYmd(today, 1);

    useTasks.setState({
      tasks: [
        makeTask("o1", { title: "Việc trễ hạn", dueDate: yesterday }),
        makeTask("t1", { title: "Việc hôm nay", dueDate: today }),
        makeTask("u1", { title: "Việc sắp tới", dueDate: tomorrow }),
        makeTask("u2", { title: "Việc chưa xếp ngày" }),
        makeTask("d1", {
          title: "Việc đã hoàn thành",
          status: "done",
          completedAt: "2026-11-30T10:00:00.000Z",
        }),
      ],
    });

    const html = renderToStaticMarkup(createElement(TodayView));
    expect(html).toContain("Lịch &amp; Việc ›");
    expect(html).toContain('placeholder="+ Thêm việc mới…"');
    expect(html).toContain("Nhắc hẹn");
    expect(html).toContain("Quá hạn (1)");
    expect(html).toContain("Dời hết sang hôm nay");
    expect(html).toContain("Việc trễ hạn");
    expect(html).toContain("Hôm nay (1)");
    expect(html).toContain("Việc hôm nay");
    expect(html).toContain("Sắp tới (2)");
    expect(html).toContain("Việc sắp tới");
    expect(html).toContain("Việc chưa xếp ngày");
    expect(html).toContain("Đã xong (1)");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("Việc đã hoàn thành");
    expect(html).not.toContain("Inbox");
  });

  it("shows empty today hint when no tasks are due today and auto-expands done when focusedTaskId is in done", () => {
    useTasks.setState({
      tasks: [
        makeTask("d_focus", {
          title: "Nhắc việc đã xong",
          status: "done",
          completedAt: "2026-11-30T10:00:00.000Z",
        }),
      ],
    });
    useWorkspaceView.setState({
      view: "today",
      focusedTaskId: "d_focus",
    });

    const html = renderToStaticMarkup(createElement(TodayView));
    expect(html).toContain("Hôm nay (0)");
    expect(html).toContain("Chưa có việc nào hôm nay.");
    expect(html).not.toContain("Quá hạn (");
    expect(html).not.toContain("Sắp tới (");
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("Nhắc việc đã xong");
    // Detail strip also opens for focusedTaskId
    expect(html).toContain("Xóa việc");
    expect(html).toContain("Lưu");
  });
});

describe("CalendarView component", () => {
  it("renders Mon-Sun month grid and selected day tasks in side panel", () => {
    const today = todayYmd();
    const yesterday = addDaysYmd(today, -1);
    useWorkspaceView.setState({
      view: "calendar",
      calendarDate: today,
    });
    useTasks.setState({
      tasks: [
        makeTask("c1", { title: "Họp đầu ngày", dueDate: today, dueTime: "09:00" }),
        makeTask("c2", { title: "Bù việc hôm qua", dueDate: yesterday }),
      ],
    });

    const monthHtml = renderToStaticMarkup(createElement(CalendarView));
    for (const label of ["T2", "T3", "T4", "T5", "T6", "T7", "CN"]) {
      expect(monthHtml).toContain(label);
    }
    expect(monthHtml).toContain("Tháng");
    expect(monthHtml).toContain("Tuần");
    expect(monthHtml).toContain("Hôm nay");
    expect(monthHtml).toContain('aria-label="Chọn tháng và năm"');
    expect(monthHtml).toContain("Nhắc hẹn");
    expect(monthHtml).toContain("Họp đầu ngày");
    expect(monthHtml).toContain('aria-label="Có việc đã lên lịch"');
    expect(monthHtml).toContain('aria-label="Có việc quá hạn"');
    expect(monthHtml).toContain("bg-zinc-700");
    expect(monthHtml).toContain("bg-amber-500");
    expect(monthHtml).toContain("lg:h-full");
    expect(monthHtml).toContain("auto-rows-[minmax(76px,1fr)]");
    expect(monthHtml).not.toContain("indigo-");
    expect(monthHtml).not.toContain("shadow-soft");
    expect(monthHtml).not.toContain("backdrop-blur");

    const weekHtml = renderToStaticMarkup(
      createElement(CalendarView, { initialMode: "week" })
    );
    for (const label of ["T2", "T3", "T4", "T5", "T6", "T7", "CN"]) {
      expect(weekHtml).toContain(label);
    }
    expect(weekHtml).toContain("Họp đầu ngày");
    expect(weekHtml).toContain("flex-1 flex-col gap-2");
    expect(weekHtml).not.toContain("indigo-");
    expect(weekHtml).not.toContain("shadow-soft");
  });

  it("renders direct month/year/date picker popover and computes drag-reschedule patches", () => {
    const years = buildYearGrid(2026);
    expect(years).toHaveLength(12);
    expect(years).toEqual([
      2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024, 2025, 2026, 2027,
    ]);

    expect(
      computeCalendarPickerPosition(
        { bottom: 40, left: 320 },
        { width: 400, height: 600 },
        272,
        8,
        12
      )
    ).toEqual({ top: 48, left: 116 });

    const today = todayYmd();
    const targetDay = addDaysYmd(today, 4);
    const taskWithRem = makeTask("cr1", {
      dueDate: today,
      reminderAt: localDateTimeToUtcIso(today, "14:15")!,
    });
    expect(buildCalendarReschedulePatch(taskWithRem, targetDay)).toEqual({
      dueDate: targetDay,
      reminderAt: localDateTimeToUtcIso(targetDay, "14:15"),
    });

    const taskNoRem = makeTask("cr2", { dueDate: today });
    expect(buildCalendarReschedulePatch(taskNoRem, targetDay)).toEqual({
      dueDate: targetDay,
    });

    useWorkspaceView.setState({
      view: "calendar",
      calendarDate: "2026-12-01",
    });
    const pickerHtml = renderToStaticMarkup(
      createElement(CalendarView, { initialPickerOpen: true })
    );
    expect(pickerHtml).toContain('role="dialog"');
    expect(pickerHtml).toContain('aria-label="Chọn tháng và năm"');
    expect(pickerHtml).toContain("Th1");
    expect(pickerHtml).toContain("Th12");
    expect(pickerHtml).toContain('aria-label="Tháng 1"');
    expect(pickerHtml).toContain('aria-label="Tháng 12"');
    expect(pickerHtml).toContain('aria-label="Chọn năm (2026)"');
    expect(pickerHtml).toContain('aria-label="Nhảy tới ngày"');
  });
});

describe("PageTasksSection component", () => {
  it("renders strictly one compact trigger button when empty (progressive disclosure)", () => {
    useTasks.setState({
      tasks: [makeTask("other", { title: "Việc trang khác", pageId: "p2" })],
    });

    const html = renderToStaticMarkup(
      createElement(PageTasksSection, { pageId: "p1" })
    );
    expect(html).toContain("+ Thêm việc cho trang này");
    expect(html).not.toContain("Việc của trang này (");
    expect(html).not.toContain("<input");
    expect((html.match(/<button/g) ?? []).length).toBe(1);
    expect(html).not.toContain("Việc trang khác");
  });

  it("renders collapsible linked tasks and done toggle when populated", () => {
    const today = todayYmd();
    useTasks.setState({
      tasks: [
        makeTask("pt1", { title: "Viết tài liệu", pageId: "p1", dueDate: today }),
        makeTask("pt2", {
          title: "Tạo trang",
          pageId: "p1",
          status: "done",
          completedAt: "2026-11-30T10:00:00.000Z",
        }),
      ],
    });

    const html = renderToStaticMarkup(
      createElement(PageTasksSection, { pageId: "p1" })
    );
    expect(html).toContain("Việc của trang này (1)");
    expect(html).toContain("Viết tài liệu");
    expect(html).toContain("Đã xong (1)");
    expect(html).not.toContain("Tạo trang");
  });
});

describe("Tree Lịch & Việc section", () => {
  it("renders Lịch & Việc with strictly Hôm nay and Lịch (no Inbox) and shows badge only when > 0", () => {
    const today = todayYmd();
    const tomorrow = addDaysYmd(today, 1);

    useTasks.setState({
      tasks: [
        makeTask("future", { dueDate: tomorrow }),
        makeTask("done_today", { dueDate: today, status: "done" }),
      ],
    });
    const zeroHtml = renderToStaticMarkup(createElement(Tree));
    expect(zeroHtml).toContain("Lịch &amp; Việc");
    expect(zeroHtml).toContain("Hôm nay");
    expect(zeroHtml).toContain("Lịch");
    expect(zeroHtml).not.toContain("Inbox");
    expect(zeroHtml).not.toContain("tree-today-badge");
    expect(zeroHtml.indexOf("Lịch &amp; Việc")).toBeGreaterThan(zeroHtml.indexOf("Chưa có trang nào"));
    expect(zeroHtml.indexOf("Lịch &amp; Việc")).toBeLessThan(zeroHtml.indexOf("Thùng rác"));

    useTasks.setState({
      tasks: [
        makeTask("over", { dueDate: addDaysYmd(today, -1) }),
        makeTask("due_today", { dueDate: today }),
        makeTask("future", { dueDate: tomorrow }),
      ],
    });
    useWorkspaceView.setState({ view: "today" });
    usePages.setState({
      pages: { p1: makePage("p1", "Ghi chú") },
      currentId: "p1",
    });

    const badgeHtml = renderToStaticMarkup(createElement(Tree));
    expect(badgeHtml).toContain("tree-today-badge");
    expect(badgeHtml).toContain(">2<");
    expect(badgeHtml).toContain('aria-current="page"');
    // Page row should not have aria-selected="true" when workspaceView is "today"
    expect(badgeHtml).not.toContain('aria-selected="true"');

    useWorkspaceView.setState({ view: "calendar" });
    const calendarActiveHtml = renderToStaticMarkup(createElement(Tree));
    expect(calendarActiveHtml).toContain('aria-current="page"');
    expect(calendarActiveHtml).not.toContain('aria-selected="true"');
  });
});

describe("CommandPalette task view actions", () => {
  it("renders quick actions to open Today and Calendar views when provided", () => {
    const html = renderToStaticMarkup(
      createElement(CommandPalette, {
        onClose: () => {},
        onSelectPage: () => {},
        onCreatePage: () => {},
        onOpenSettings: () => {},
        onToggleAI: () => {},
        onCycleTheme: () => {},
        onOpenToday: () => {},
        onOpenCalendar: () => {},
      })
    );
    expect(html).toContain("Mở Lịch &amp; Việc: Hôm nay");
    expect(html).toContain("Mở Lịch tháng / tuần");
  });
});

describe("Shell workspace view routing, zero-bell invariant & tasks event wiring", () => {
  function countLegacyBellTriggers(html: string): number {
    return (html.match(/title="Thông báo nhắc hẹn"/g) ?? []).length;
  }

  it("renders 0 legacy NotificationBell buttons on desktop, tablet, and mobile across page, today, and calendar views", () => {
    usePages.setState({
      pages: { p1: makePage("p1", "Trang nghiên cứu") },
      currentId: "p1",
    });

    for (const view of ["page", "today", "calendar"] as const) {
      useWorkspaceView.setState({ view });

      const desktopOpen = renderToStaticMarkup(
        createElement(Shell, { initialViewport: "desktop", initialLeftOpen: true })
      );
      expect(countLegacyBellTriggers(desktopOpen)).toBe(0);

      const desktopCollapsed = renderToStaticMarkup(
        createElement(Shell, { initialViewport: "desktop", initialLeftOpen: false })
      );
      expect(countLegacyBellTriggers(desktopCollapsed)).toBe(0);

      const tablet = renderToStaticMarkup(
        createElement(Shell, { initialViewport: "tablet" })
      );
      expect(countLegacyBellTriggers(tablet)).toBe(0);

      const mobilePage = renderToStaticMarkup(
        createElement(Shell, { initialViewport: "mobile", initialMobileTab: "page" })
      );
      expect(countLegacyBellTriggers(mobilePage)).toBe(0);

      const mobileTree = renderToStaticMarkup(
        createElement(Shell, { initialViewport: "mobile", initialMobileTab: "tree" })
      );
      expect(countLegacyBellTriggers(mobileTree)).toBe(0);

      const mobileAi = renderToStaticMarkup(
        createElement(Shell, { initialViewport: "mobile", initialMobileTab: "ai" })
      );
      expect(countLegacyBellTriggers(mobileAi)).toBe(0);
    }

    // Also verify desktop Welcome state across page view with open/collapsed left
    usePages.setState({ pages: {}, currentId: null });
    useWorkspaceView.setState({ view: "page" });
    expect(
      countLegacyBellTriggers(
        renderToStaticMarkup(
          createElement(Shell, { initialViewport: "desktop", initialLeftOpen: true })
        )
      )
    ).toBe(0);
    expect(
      countLegacyBellTriggers(
        renderToStaticMarkup(
          createElement(Shell, { initialViewport: "desktop", initialLeftOpen: false })
        )
      )
    ).toBe(0);
  });

  it("updates Mobile and Tablet header titles when switching between page, today, and calendar views", () => {
    usePages.setState({
      pages: { p1: makePage("p1", "Trang nghiên cứu") },
      currentId: "p1",
    });

    useWorkspaceView.setState({ view: "today" });
    const mobileToday = renderToStaticMarkup(
      createElement(Shell, { initialViewport: "mobile", initialMobileTab: "page" })
    );
    const tabletToday = renderToStaticMarkup(
      createElement(Shell, { initialViewport: "tablet" })
    );
    expect(mobileToday).toContain(">Hôm nay<");
    expect(tabletToday).toContain(">Hôm nay<");

    useWorkspaceView.setState({ view: "calendar" });
    const mobileCal = renderToStaticMarkup(
      createElement(Shell, { initialViewport: "mobile", initialMobileTab: "page" })
    );
    const tabletCal = renderToStaticMarkup(
      createElement(Shell, { initialViewport: "tablet" })
    );
    expect(mobileCal).toContain(">Lịch<");
    expect(tabletCal).toContain(">Lịch<");
  });

  it("hydrates tasks on initShellTasks and refreshes on buildShellEventHandlers().onTasksChanged", async () => {
    const initialTask = makeTask("t_init", { title: "Việc ban đầu" });
    const updatedTask = makeTask("t_next", { title: "Việc mới đồng bộ" });
    let capturedHandlers: MizeEventHandlers | undefined;

    const listTasks = vi
      .fn<() => Promise<TaskItem[]>>()
      .mockResolvedValueOnce([initialTask])
      .mockResolvedValueOnce([initialTask, updatedTask]);

    const fakeClient = {
      ...tauriClient,
      listTasks,
      subscribeEvents: (handlers: MizeEventHandlers) => {
        capturedHandlers = handlers;
        return () => {};
      },
    };
    setMizeClient(fakeClient);

    initShellTasks(fakeClient);
    const unsub = fakeClient.subscribeEvents(buildShellEventHandlers());
    await new Promise((r) => setTimeout(r, 0));

    expect(listTasks).toHaveBeenCalledTimes(1);
    expect(useTasks.getState().tasks.map((t) => t.id)).toEqual(["t_init"]);

    capturedHandlers?.onTasksChanged?.();
    await new Promise((r) => setTimeout(r, 0));

    expect(listTasks).toHaveBeenCalledTimes(2);
    expect(useTasks.getState().tasks.map((t) => t.id)).toEqual([
      "t_init",
      "t_next",
    ]);
    unsub();
  });
});

describe("Review regression guards: capture lock, dangling pageId, error banners, calendar labels & mobile/tablet bell navigation", () => {
  it("disables Chat capture button outside page view even when currentId is set", () => {
    usePages.setState({
      pages: { p1: makePage("p1", "Ghi chú") },
      currentId: "p1",
    });

    useWorkspaceView.setState({ view: "page" });
    const pageChatHtml = renderToStaticMarkup(createElement(Chat));
    const pageCaptureBtn = pageChatHtml.match(
      /<button[^>]*aria-label="Chụp vùng hoặc block trang gửi AI"[^>]*>/
    )?.[0];
    expect(pageCaptureBtn).toBeDefined();
    expect(pageCaptureBtn).not.toContain('disabled=""');

    for (const view of ["today", "calendar"] as const) {
      useWorkspaceView.setState({ view });
      const nonPageChatHtml = renderToStaticMarkup(createElement(Chat));
      const captureBtn = nonPageChatHtml.match(
        /<button[^>]*aria-label="Chụp vùng hoặc block trang gửi AI"[^>]*>/
      )?.[0];
      expect(captureBtn).toBeDefined();
      expect(captureBtn).toContain('disabled=""');
      expect(captureBtn).toContain(
        'title="Chuyển về trang ghi chú để chụp vùng gửi AI"'
      );
    }

    expect(shouldHideChatForCapture(true, "page")).toBe(true);
    expect(shouldHideChatForCapture(true, "today")).toBe(false);
    expect(shouldHideChatForCapture(true, "calendar")).toBe(false);
    expect(shouldHideChatForCapture(false, "page")).toBe(false);
  });

  it("switches workspace view to page and dispatches mize:open-main-view when opening secret warning page", () => {
    const dispatched: string[] = [];
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      dispatchEvent: (ev: { type?: string }) => {
        if (ev?.type) dispatched.push(ev.type);
        return true;
      },
    };
    try {
      useWorkspaceView.setState({ view: "calendar" });
      const close = vi.fn();
      openSecretWarningPage("pg_sec", usePages.getState().select, close);
      expect(usePages.getState().currentId).toBe("pg_sec");
      expect(useWorkspaceView.getState().view).toBe("page");
      expect(close).toHaveBeenCalledTimes(1);
      expect(dispatched).toEqual(["mize:open-main-view"]);
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });

  it("dispatches mize:open-main-view and updates stores cleanly when useNotifications.openTarget runs", () => {
    const dispatched: string[] = [];
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      dispatchEvent: (ev: { type?: string }) => {
        if (ev?.type) dispatched.push(ev.type);
        return true;
      },
    };
    try {
      const pageRem: ReminderItem = {
        id: "r_pg",
        title: "Mở trang",
        fireAt: "2026-11-30T09:00:00.000Z",
        status: "fired",
        popupAcked: false,
        targetKind: "page",
        targetId: "pg_1",
        createdAt: "2026-11-30T08:00:00.000Z",
        updatedAt: "2026-11-30T09:00:00.000Z",
      };
      useWorkspaceView.setState({ view: "today" });
      useNotifications.setState({ aiThreadOpen: true, unread: [pageRem] });
      useNotifications.getState().openTarget(pageRem);

      expect(usePages.getState().currentId).toBe("pg_1");
      expect(useWorkspaceView.getState().view).toBe("page");
      expect(useNotifications.getState().aiThreadOpen).toBe(false);
      expect(dispatched).toEqual(["mize:open-main-view"]);

      const taskRem: ReminderItem = {
        id: "r_tk",
        title: "Mở việc",
        fireAt: "2026-11-30T10:00:00.000Z",
        status: "fired",
        popupAcked: false,
        targetKind: "task",
        targetId: "tk_1",
        createdAt: "2026-11-30T08:00:00.000Z",
        updatedAt: "2026-11-30T10:00:00.000Z",
      };
      useNotifications.setState({ aiThreadOpen: true, unread: [taskRem] });
      useNotifications.getState().openTarget(taskRem);

      expect(useWorkspaceView.getState().view).toBe("today");
      expect(useWorkspaceView.getState().focusedTaskId).toBe("tk_1");
      expect(useNotifications.getState().aiThreadOpen).toBe(false);
      expect(dispatched).toEqual(["mize:open-main-view", "mize:open-main-view"]);
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });

  it("renders distinct aria-label date labels on CalendarView day buttons", () => {
    const today = todayYmd();
    const tomorrow = addDaysYmd(today, 1);
    useWorkspaceView.setState({ view: "calendar", calendarDate: today });

    const html = renderToStaticMarkup(createElement(CalendarView));
    expect(html).toContain(`aria-label="${formatVietnameseDateHeading(today)}"`);
    expect(html).toContain(
      `aria-label="${formatVietnameseDateHeading(tomorrow)}"`
    );
  });

  it("renders dangling pageId fallback option and hides Mở trang in TaskDetailStrip", () => {
    usePages.setState({
      pages: { p1: makePage("p1", "Trang tồn tại") },
    });
    const task = makeTask("td_dangling", {
      title: "Việc gắn trang đã xóa",
      pageId: "deleted_99",
    });

    const html = renderToStaticMarkup(
      createElement(TaskDetailStrip, {
        task,
        onClose: () => {},
      })
    );
    expect(html).toContain("Trang không còn tồn tại (deleted_99)");
    expect(html).not.toContain("Mở trang");
  });

  it("renders useTasks.error banner across TodayView, CalendarView, and PageTasksSection", () => {
    useTasks.setState({
      tasks: [makeTask("t_err", { pageId: "p1" })],
      error: "Không tải được danh sách công việc",
    });

    const todayHtml = renderToStaticMarkup(createElement(TodayView));
    expect(todayHtml).toContain('role="alert"');
    expect(todayHtml).toContain("Không tải được danh sách công việc");

    const calHtml = renderToStaticMarkup(createElement(CalendarView));
    expect(calHtml).toContain('role="alert"');
    expect(calHtml).toContain("Không tải được danh sách công việc");

    const pageHtml = renderToStaticMarkup(
      createElement(PageTasksSection, { pageId: "p1" })
    );
    expect(pageHtml).toContain('role="alert"');
    expect(pageHtml).toContain("Không tải được danh sách công việc");
  });

  it("renders task quick prompts in Chat empty state when workspaceView is today or calendar", () => {
    useWorkspaceView.setState({ view: "today" });
    const todayChatHtml = renderToStaticMarkup(createElement(Chat));
    expect(todayChatHtml).toContain("Lên lịch hôm nay");
    expect(todayChatHtml).toContain("Dọn việc cuối ngày");

    useWorkspaceView.setState({ view: "calendar" });
    const calChatHtml = renderToStaticMarkup(createElement(Chat));
    expect(calChatHtml).toContain("Lên lịch hôm nay");
    expect(calChatHtml).toContain("Dọn việc cuối ngày");

    useWorkspaceView.setState({ view: "page" });
    const pageChatHtml = renderToStaticMarkup(createElement(Chat));
    expect(pageChatHtml).not.toContain("Lên lịch hôm nay");
  });
});

describe("BL-41 reminder date+time UI, save regressions & reschedule leadDays", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("preserves cross-day reminderDate in TaskDetailStrip draft/save and renders full date+time fields", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 7, 10, 0, 0, 0));

    const remDec16 = localDateTimeToUtcIso("2026-12-16", "09:00")!;
    const task = makeTask("bl41_save", {
      title: "Nộp báo cáo",
      dueDate: "2026-12-17",
      dueTime: "18:15",
      reminderAt: remDec16,
      notes: "Bản nháp cũ",
    });

    // Save regression: opening task and editing only notes must preserve 2026-12-16 (not overwrite to 2026-12-17)
    const draft = draftFromTask(task, "2026-12-07");
    expect(draft.reminderEnabled).toBe(true);
    expect(draft.reminderDate).toBe("2026-12-16");
    expect(draft.reminderTime).toBe("09:00");

    const savedPatch = buildTaskDetailSavePatch(
      { ...draft, notes: "Đã bổ sung số liệu" },
      "2026-12-07"
    );
    expect(savedPatch.dueDate).toBe("2026-12-17");
    expect(savedPatch.reminderAt).toBe(remDec16);

    // Changing reminderDate explicitly saves exact new UTC ISO
    const customPatch = buildTaskDetailSavePatch(
      { ...draft, reminderDate: "2026-12-14", reminderTime: "08:30" },
      "2026-12-07"
    );
    expect(customPatch.reminderAt).toBe(localDateTimeToUtcIso("2026-12-14", "08:30"));

    // Undated task with explicit reminderDate saves exact UTC ISO
    const undatedPatch = buildTaskDetailSavePatch(
      {
        title: "Nhắc không hạn",
        dueDate: "",
        dueTime: "",
        reminderEnabled: true,
        reminderDate: "2026-12-20",
        reminderTime: "11:00",
        pageId: "",
        notes: "",
      },
      "2026-12-07"
    );
    expect(undatedPatch.dueDate).toBeNull();
    expect(undatedPatch.reminderAt).toBe(localDateTimeToUtcIso("2026-12-20", "11:00"));

    // resolveReminderUtcIso priority: reminderDate > dueDate > fallback
    expect(resolveReminderUtcIso("2026-12-16", "2026-12-17", true, "09:00", "2026-12-07")).toBe(
      remDec16
    );
    expect(resolveReminderUtcIso("", "2026-12-17", true, "09:00", "2026-12-07")).toBe(
      localDateTimeToUtcIso("2026-12-17", "09:00")
    );
    expect(resolveReminderUtcIso("", "", true, "09:00", "2026-12-07")).toBe(
      localDateTimeToUtcIso("2026-12-07", "09:00")
    );
    expect(resolveReminderUtcIso("2026-12-16", "2026-12-17", false, "09:00")).toBeUndefined();

    // SSR rendering of TaskDetailStrip with future reminder
    const htmlFuture = renderToStaticMarkup(
      createElement(TaskDetailStrip, { task, onClose: () => {} })
    );
    expect(htmlFuture).toContain('aria-label="Ngày nhắc hẹn"');
    expect(htmlFuture).toContain('value="2026-12-16"');
    expect(htmlFuture).toContain('aria-label="Giờ nhắc hẹn"');
    expect(htmlFuture).toContain('value="09:00"');
    expect(htmlFuture).toContain("Cùng ngày");
    expect(htmlFuture).toContain("Trước 1 ngày");
    expect(htmlFuture).not.toContain("Mốc nhắc đã qua");

    // Past reminder shows non-blocking warning for todo task, but NOT for done task
    const pastIso = localDateTimeToUtcIso("2026-12-06", "09:00")!;
    const pastTodoHtml = renderToStaticMarkup(
      createElement(TaskDetailStrip, {
        task: makeTask("bl41_past_todo", {
          dueDate: "2026-12-07",
          reminderAt: pastIso,
          status: "todo",
        }),
        onClose: () => {},
      })
    );
    expect(pastTodoHtml).toContain("Mốc nhắc đã qua");

    const pastDoneHtml = renderToStaticMarkup(
      createElement(TaskDetailStrip, {
        task: makeTask("bl41_past_done", {
          dueDate: "2026-12-07",
          reminderAt: pastIso,
          status: "done",
        }),
        onClose: () => {},
      })
    );
    expect(pastDoneHtml).not.toContain("Mốc nhắc đã qua");
  });

  it("guards 'Trước 1 ngày' preset in ReminderDateTimeFields when dueDate is today", () => {
    const refNow = new Date(2026, 11, 7, 10, 0, 0, 0);

    // dueDate === today & reminderDate === today -> hide 'Trước 1 ngày' (avoid yesterday past trap)
    const todayHtml = renderToStaticMarkup(
      createElement(ReminderDateTimeFields, {
        enabled: true,
        reminderDate: "2026-12-07",
        reminderTime: "15:00",
        dueDate: "2026-12-07",
        today: "2026-12-07",
        now: refNow,
        onToggle: () => {},
        onChangeDate: () => {},
        onChangeTime: () => {},
      })
    );
    expect(todayHtml).toContain("Cùng ngày");
    expect(todayHtml).not.toContain("Trước 1 ngày");

    // dueDate > today -> show 'Trước 1 ngày'
    const tomorrowHtml = renderToStaticMarkup(
      createElement(ReminderDateTimeFields, {
        enabled: true,
        reminderDate: "2026-12-08",
        reminderTime: "09:00",
        dueDate: "2026-12-08",
        today: "2026-12-07",
        now: refNow,
        onToggle: () => {},
        onChangeDate: () => {},
        onChangeTime: () => {},
      })
    );
    expect(tomorrowHtml).toContain("Cùng ngày");
    expect(tomorrowHtml).toContain("Trước 1 ngày");

    // Existing past reminderDate === prevDay still shows active 'Trước 1 ngày'
    const existingPastHtml = renderToStaticMarkup(
      createElement(ReminderDateTimeFields, {
        enabled: true,
        reminderDate: "2026-12-06",
        reminderTime: "09:00",
        dueDate: "2026-12-07",
        today: "2026-12-07",
        now: refNow,
        onToggle: () => {},
        onChangeDate: () => {},
        onChangeTime: () => {},
      })
    );
    expect(existingPastHtml).toContain("Trước 1 ngày");
    expect(existingPastHtml).toContain("Mốc nhắc đã qua");
  });

  it("renders both dueTime and full date+time reminder badge on TaskRow without hiding dueTime", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 7, 10, 0, 0, 0));

    const remDec16 = localDateTimeToUtcIso("2026-12-16", "09:00")!;
    const bothHtml = renderToStaticMarkup(
      createElement(TaskRow, {
        task: makeTask("tr_both", {
          title: "Nộp báo cáo cuối kỳ",
          dueDate: "2026-12-17",
          dueTime: "18:15",
          reminderAt: remDec16,
        }),
        showDate: true,
        onToggle: () => {},
        onSelect: () => {},
      })
    );
    expect(bothHtml).toContain("17/12");
    expect(bothHtml).toContain("18:15");
    expect(bothHtml).toContain("16/12 · 09:00");
    expect(bothHtml).toContain('title="Nhắc hẹn: T4, 16/12/2026 · 09:00"');
    expect(bothHtml).toContain("items-start");

    // Same-day reminder shows "Hôm nay · HH:MM"
    const sameDayHtml = renderToStaticMarkup(
      createElement(TaskRow, {
        task: makeTask("tr_today", {
          title: "Gọi điện",
          dueDate: "2026-12-07",
          reminderAt: localDateTimeToUtcIso("2026-12-07", "14:30")!,
        }),
        onToggle: () => {},
        onSelect: () => {},
      })
    );
    expect(sameDayHtml).toContain("Hôm nay · 14:30");

    // Undated task with reminder still shows full date+time
    const undatedHtml = renderToStaticMarkup(
      createElement(TaskRow, {
        task: makeTask("tr_undated", {
          title: "Nhắc không hạn",
          reminderAt: remDec16,
        }),
        onToggle: () => {},
        onSelect: () => {},
      })
    );
    expect(undatedHtml).toContain("16/12 · 09:00");

    // Title-only task keeps single-line centered alignment with no empty metadata bar
    const plainHtml = renderToStaticMarkup(
      createElement(TaskRow, {
        task: makeTask("tr_plain", { title: "Mua cà phê" }),
        onToggle: () => {},
        onSelect: () => {},
      })
    );
    expect(plainHtml).toContain("items-center");
    expect(plainHtml).not.toContain("mt-1 flex flex-wrap");
  });

  it("renders both reminder date and time inputs when enabled in quick-create forms", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 7, 10, 0, 0, 0));

    const agendaHtml = renderToStaticMarkup(
      createElement(CalendarDayAgenda, {
        calendarDate: "2026-12-17",
        newTitle: "",
        reminderEnabled: true,
        reminderDate: "2026-12-16",
        reminderTime: "09:00",
        submitting: false,
        dayTasks: [],
        selectedTaskId: null,
        pages: {},
        onChangeTitle: () => {},
        onToggleReminder: () => {},
        onChangeReminderDate: () => {},
        onChangeReminderTime: () => {},
        onQuickAdd: () => {},
        onToggleTask: () => {},
        onSelectTask: () => {},
        onOpenPage: () => {},
        onRescheduleTask: () => {},
      })
    );
    expect(agendaHtml).toContain('aria-label="Ngày nhắc hẹn"');
    expect(agendaHtml).toContain('value="2026-12-16"');
    expect(agendaHtml).toContain('aria-label="Giờ nhắc hẹn"');
    expect(agendaHtml).toContain("Trước 1 ngày");

    const todayHtml = renderToStaticMarkup(
      createElement(TodayView, { initialReminderEnabled: true })
    );
    expect(todayHtml).toContain('aria-label="Ngày nhắc hẹn"');
    expect(todayHtml).toContain('aria-label="Giờ nhắc hẹn"');
    expect(todayHtml).toContain("w-full basis-full");
    expect(todayHtml.indexOf('aria-label="Gắn với trang"')).toBeLessThan(
      todayHtml.indexOf('aria-label="Ngày nhắc hẹn"')
    );

    const pageHtml = renderToStaticMarkup(
      createElement(PageTasksSection, {
        pageId: "p1",
        initialAddOpen: true,
        initialReminderEnabled: true,
      })
    );
    expect(pageHtml).toContain('aria-label="Ngày nhắc hẹn"');
    expect(pageHtml).toContain('aria-label="Giờ nhắc hẹn"');
  });

  it("preserves leadDays offset in buildCalendarReschedulePatch across drag/reschedule", () => {
    // 1-day-early reminder: 17/12 (rem 16/12 09:00) -> 20/12 => rem 19/12 09:00
    const earlyTask = makeTask("res_1", {
      dueDate: "2026-12-17",
      reminderAt: localDateTimeToUtcIso("2026-12-16", "09:00")!,
    });
    expect(buildCalendarReschedulePatch(earlyTask, "2026-12-20")).toEqual({
      dueDate: "2026-12-20",
      reminderAt: localDateTimeToUtcIso("2026-12-19", "09:00"),
    });

    // 3-day-early reminder across year boundary: 2027-01-02 -> 2026-12-30
    const crossYearTask = makeTask("res_yr", {
      dueDate: "2026-12-17",
      reminderAt: localDateTimeToUtcIso("2026-12-14", "08:30")!,
    });
    expect(buildCalendarReschedulePatch(crossYearTask, "2027-01-02")).toEqual({
      dueDate: "2027-01-02",
      reminderAt: localDateTimeToUtcIso("2026-12-30", "08:30"),
    });

    // Post-due reminder (negative leadDays = -1): 17/12 (rem 18/12 10:00) -> 20/12 => 21/12 10:00
    const postDueTask = makeTask("res_post", {
      dueDate: "2026-12-17",
      reminderAt: localDateTimeToUtcIso("2026-12-18", "10:00")!,
    });
    expect(buildCalendarReschedulePatch(postDueTask, "2026-12-20")).toEqual({
      dueDate: "2026-12-20",
      reminderAt: localDateTimeToUtcIso("2026-12-21", "10:00"),
    });

    // Undated task rescheduled to a specific day moves reminder to targetYmd keeping local HH:MM
    const undatedTask = makeTask("res_undated", {
      reminderAt: localDateTimeToUtcIso("2026-12-16", "14:00")!,
    });
    expect(buildCalendarReschedulePatch(undatedTask, "2026-12-22")).toEqual({
      dueDate: "2026-12-22",
      reminderAt: localDateTimeToUtcIso("2026-12-22", "14:00"),
    });
  });
});

describe("BL-40 virtual recurring occurrences UI in CalendarView, CalendarDayAgenda, TaskRow & TaskDetailStrip", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders dashed non-draggable virtual pills on Month/Week views while keeping amber overdue dot real-only", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 7, 10, 0, 0, 0)); // Mon 2026-12-07

    const recurring = makeTask("rec_daily", {
      title: "Đọc paper tối",
      dueDate: "2026-12-06", // Overdue yesterday
      dueTime: "20:00",
      repeat: "daily",
    });

    useWorkspaceView.setState({
      view: "calendar",
      calendarDate: "2026-12-09",
    });
    useTasks.setState({ tasks: [recurring] });

    const monthHtml = renderToStaticMarkup(createElement(CalendarView));
    // Real overdue cell (Dec 6) gets amber dot; future virtual days get soft virtual dot (NOT amber)
    expect((monthHtml.match(/aria-label="Có việc quá hạn"/g) ?? []).length).toBe(1);
    expect(monthHtml).toContain('aria-label="Có kỳ lặp dự kiến"');
    expect(monthHtml).toContain('data-virtual-occurrence="true"');
    expect(monthHtml).toContain('draggable="false"');
    expect(monthHtml).toContain('title="Kỳ lặp dự kiến — bấm để xem việc gốc"');
    expect(monthHtml).toContain("border-dashed");
    expect(monthHtml).not.toContain("indigo-");
    expect(monthHtml).not.toContain("shadow-soft");
    expect(monthHtml).not.toContain("backdrop-blur");

    // Selected future day (2026-12-09) in Agenda renders virtual row WITHOUT completion checkbox
    expect(monthHtml).toContain("Lặp dự kiến");
    expect(monthHtml).toContain("Kỳ gốc: 06/12");
    expect(monthHtml).not.toContain('role="checkbox"');

    // Week view also projects virtual pills
    const weekHtml = renderToStaticMarkup(
      createElement(CalendarView, { initialMode: "week" })
    );
    expect(weekHtml).toContain('data-virtual-occurrence="true"');
    expect(weekHtml).toContain('draggable="false"');
    expect(weekHtml).toContain("border-dashed");

    // Selecting the virtual occurrence opens source TaskDetailStrip with responsive notice + jump button
    const selectedHtml = renderToStaticMarkup(
      createElement(CalendarView, { initialSelectedTaskId: "rec_daily" })
    );
    expect(selectedHtml).toContain(
      "Kỳ lặp dự kiến — chỉnh sửa sẽ áp dụng cho chuỗi lặp gốc."
    );
    expect(selectedHtml).toContain("Về kỳ hiện tại (06/12)");
    expect(selectedHtml).toContain("flex-col gap-1.5");
  });

  it("renders virtual TaskRow cleanly with optional onToggle and hides quick reschedule button", () => {
    const recurring = makeTask("vr_1", {
      title: "Chạy bộ sáng",
      dueDate: "2026-12-07",
      dueTime: "06:30",
      reminderAt: localDateTimeToUtcIso("2026-12-07", "06:15")!,
      repeat: "daily",
    });

    const html = renderToStaticMarkup(
      createElement(TaskRow, {
        task: recurring,
        isVirtual: true,
        onSelect: () => {},
        onReschedule: () => {},
      })
    );

    expect(html).toContain('data-virtual-occurrence="true"');
    expect(html).toContain("Lặp dự kiến");
    expect(html).toContain("Kỳ gốc: 07/12");
    expect(html).toContain("06:30");
    expect(html).toContain("Hằng ngày");
    expect(html).not.toContain('role="checkbox"');
    expect(html).not.toContain("Dời lịch Chạy bộ sáng");
    expect(html).not.toContain("06:15"); // Stale source-date reminder hidden on virtual row
  });
});
