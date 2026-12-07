import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveReminderTargetLabel } from "../lib/notifications/format";
import {
  addDaysYmd,
  addMonthsYmd,
  buildClientTimeContext,
  buildMonthGrid,
  buildWeekDates,
  computeNextRecurringReminderIso,
  countTodayBadge,
  defaultReminderTimeForDate,
  diffDaysYmd,
  expandRecurringTasksInRange,
  formatMonthHeading,
  formatReminderDateTimeLabel,
  formatReminderLeadOffsetLabel,
  formatReminderTooltipLabel,
  formatShortDateLabel,
  formatShortDayMonth,
  formatVietnameseDateHeading,
  formatYmd,
  isLocalDateTimeInPast,
  localDateTimeToUtcIso,
  nextRepeatDueDateYmd,
  parseYmd,
  partitionTodayTasks,
  resolveEffectiveTaskReminderIso,
  setYearMonthYmd,
  shiftReminderForNextOccurrence,
  shiftReminderOnReschedule,
  syncReminderOnDueDateChange,
  tasksForDate,
  tasksForDateWithOccurrences,
  tasksForPage,
  todayYmd,
  toggleReminderFieldState,
  utcIsoToLocalDateAndTime,
} from "../lib/tasks/selectors";
import { resetMizeClient, setMizeClient, tauriClient } from "../src/client";
import type {
  CreateTaskInput,
  NotificationSnapshot,
  ReminderItem,
  TaskFilter,
  TaskItem,
  UpdateTaskInput,
} from "../src/client/MizeClient";
import { useNotifications } from "../store/useNotifications";
import { usePages } from "../store/usePages";
import { useTasks } from "../store/useTasks";
import { useWorkspaceView } from "../store/useWorkspaceView";

function makeTask(id: string, overrides: Partial<TaskItem> = {}): TaskItem {
  return {
    id,
    fileName: `${id}.md`,
    title: `Công việc ${id}`,
    status: "todo",
    notes: "",
    created: "2026-11-28T08:00:00.000Z",
    updated: "2026-11-28T08:00:00.000Z",
    ...overrides,
  };
}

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

function resetAllStores() {
  resetMizeClient();
  useTasks.setState({ tasks: [], loading: false, error: null });
  useWorkspaceView.setState({
    view: "page",
    focusedTaskId: null,
    calendarDate: todayYmd(),
  });
  usePages.setState({
    pages: {},
    trash: [],
    currentId: null,
    loading: false,
    error: null,
  });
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
}

afterEach(() => {
  resetAllStores();
});

describe("tasks date & formatting selectors", () => {
  it("formats and parses local YYYY-MM-DD safely without UTC day drift", () => {
    const lateNight = new Date(2026, 10, 30, 23, 55, 0, 0);
    const earlyMorning = new Date(2026, 11, 1, 0, 5, 0, 0);

    expect(formatYmd(lateNight)).toBe("2026-11-30");
    expect(todayYmd(lateNight)).toBe("2026-11-30");
    expect(formatYmd(earlyMorning)).toBe("2026-12-01");
    expect(todayYmd(earlyMorning)).toBe("2026-12-01");
    expect(formatYmd(new Date("invalid"))).toBe("");

    const parsed = parseYmd("2026-11-30");
    expect(parsed).not.toBeNull();
    expect(parsed?.getFullYear()).toBe(2026);
    expect(parsed?.getMonth()).toBe(10);
    expect(parsed?.getDate()).toBe(30);
    expect(parsed?.getHours()).toBe(12);
    expect(parsed?.getMinutes()).toBe(0);

    expect(parseYmd("2024-02-29")).not.toBeNull();
    expect(parseYmd("2026-02-29")).toBeNull();
    expect(parseYmd("2026-02-30")).toBeNull();
    expect(parseYmd("2026-04-31")).toBeNull();
    expect(parseYmd("2026-13-01")).toBeNull();
    expect(parseYmd("2026-00-10")).toBeNull();
    expect(parseYmd("2026-01-00")).toBeNull();
    expect(parseYmd("2026-1-5")).toBeNull();
    expect(parseYmd("bad")).toBeNull();
  });

  it("performs day and month arithmetic with end-of-month clamping", () => {
    expect(addDaysYmd("2026-11-30", 1)).toBe("2026-12-01");
    expect(addDaysYmd("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDaysYmd("2026-03-01", -1)).toBe("2026-02-28");
    expect(addDaysYmd("2024-03-01", -1)).toBe("2024-02-29");
    expect(addDaysYmd("invalid", 3)).toBe("");

    expect(addMonthsYmd("2026-01-31", 1)).toBe("2026-02-28");
    expect(addMonthsYmd("2024-01-31", 1)).toBe("2024-02-29");
    expect(addMonthsYmd("2026-03-31", -1)).toBe("2026-02-28");
    expect(addMonthsYmd("2024-02-29", 12)).toBe("2025-02-28");
    expect(addMonthsYmd("2026-01-15", -2)).toBe("2025-11-15");
    expect(addMonthsYmd("2026-12-31", 1)).toBe("2027-01-31");

    expect(setYearMonthYmd("2026-01-31", 2026, 1)).toBe("2026-02-28");
    expect(setYearMonthYmd("2024-01-31", 2024, 1)).toBe("2024-02-29");
    expect(setYearMonthYmd("2026-12-15", 2028, 6)).toBe("2028-07-15");
    expect(setYearMonthYmd("bad", 2026, 0)).toBe("2026-01-01");
    expect(setYearMonthYmd("2026-12-15", 2026, 12)).toBe("");
    expect(setYearMonthYmd("2026-12-15", 2026, -1)).toBe("");
  });

  it("roundtrips localDateTimeToUtcIso and utcIsoToLocalDateAndTime cleanly", () => {
    const iso = localDateTimeToUtcIso("2026-11-30", "14:35");
    expect(iso).not.toBeNull();
    expect(iso?.endsWith("Z")).toBe(true);
    expect(utcIsoToLocalDateAndTime(iso!)).toEqual({
      ymd: "2026-11-30",
      timeHm: "14:35",
    });

    const midnightIso = localDateTimeToUtcIso("2026-12-01", "00:00");
    expect(utcIsoToLocalDateAndTime(midnightIso!)).toEqual({
      ymd: "2026-12-01",
      timeHm: "00:00",
    });

    expect(localDateTimeToUtcIso("2026-02-30", "09:00")).toBeNull();
    expect(localDateTimeToUtcIso("2026-11-30", "24:00")).toBeNull();
    expect(localDateTimeToUtcIso("2026-11-30", "12:60")).toBeNull();
    expect(localDateTimeToUtcIso("2026-11-30", "9:00")).toBeNull();
    expect(utcIsoToLocalDateAndTime("not-an-iso")).toBeNull();
  });

  it("computes defaultReminderTimeForDate for future dates and caps today at 23:55", () => {
    const morningNow = new Date(2026, 10, 30, 10, 10, 0, 0);
    expect(defaultReminderTimeForDate("2026-12-01", morningNow)).toBe("09:00");

    const todayTime = defaultReminderTimeForDate("2026-11-30", morningNow);
    expect(todayTime).toMatch(/^\d{2}:\d{2}$/);
    const [hh, mm] = todayTime.split(":").map(Number);
    expect(hh * 60 + mm).toBeGreaterThanOrEqual(10 * 60 + 10 + 15);
    expect(hh * 60 + mm).toBeLessThanOrEqual(23 * 60 + 55);

    const lateNow = new Date(2026, 10, 30, 23, 45, 0, 0);
    expect(defaultReminderTimeForDate("2026-11-30", lateNow)).toBe("23:55");

    const veryLateNow = new Date(2026, 10, 30, 23, 55, 0, 0);
    expect(defaultReminderTimeForDate("2026-11-30", veryLateNow)).toBe("23:55");
  });

  it("formats Vietnamese headings and short date labels", () => {
    const now = new Date(2026, 10, 30, 9, 0, 0, 0);
    expect(formatVietnameseDateHeading("2026-11-30", now)).toBe(
      "Hôm nay · T2, 30/11"
    );
    expect(formatVietnameseDateHeading("2026-12-01", now)).toBe(
      "Ngày mai · T3, 01/12"
    );
    expect(formatVietnameseDateHeading("2026-12-02", now)).toBe("T4, 02/12/2026");
    expect(formatVietnameseDateHeading("2026-12-06", now)).toBe("CN, 06/12/2026");

    expect(formatShortDateLabel("2026-11-30", "2026-11-30")).toBe("Hôm nay");
    expect(formatShortDateLabel("2026-11-29", "2026-11-30")).toBe("Hôm qua");
    expect(formatShortDateLabel("2026-12-01", "2026-11-30")).toBe("Ngày mai");
    expect(formatShortDateLabel("2026-12-05", "2026-11-30")).toBe("05/12");

    expect(formatMonthHeading("2026-11-30")).toBe("Tháng 11 / 2026");
    expect(formatMonthHeading("2026-01-05")).toBe("Tháng 1 / 2026");
  });

  it("computes DST-safe calendar day diffs via diffDaysYmd", () => {
    expect(diffDaysYmd("2026-12-16", "2026-12-17")).toBe(1);
    expect(diffDaysYmd("2026-12-18", "2026-12-17")).toBe(-1);
    expect(Object.is(diffDaysYmd("2026-12-17", "2026-12-17"), 0)).toBe(true);
    expect(diffDaysYmd("2024-02-28", "2024-03-01")).toBe(2);
    expect(diffDaysYmd("2026-02-28", "2026-03-01")).toBe(1);
    expect(diffDaysYmd("2026-12-31", "2027-01-02")).toBe(2);
    // Spring-forward / fall-back DST transition windows in US/EU zones
    expect(diffDaysYmd("2026-03-07", "2026-03-09")).toBe(2);
    expect(diffDaysYmd("2026-10-31", "2026-11-02")).toBe(2);
    expect(diffDaysYmd("2026-02-29", "2026-03-01")).toBeNull();
    expect(diffDaysYmd("invalid", "2026-12-17")).toBeNull();
    expect(diffDaysYmd("2026-12-16", "")).toBeNull();
  });

  it("formats reminder date+time labels, tooltips, lead offsets, and past checks", () => {
    const today = "2026-12-07";
    const todayIso = localDateTimeToUtcIso("2026-12-07", "09:00")!;
    const yesterdayIso = localDateTimeToUtcIso("2026-12-06", "09:00")!;
    const tomorrowIso = localDateTimeToUtcIso("2026-12-08", "09:00")!;
    const sameYearIso = localDateTimeToUtcIso("2026-12-16", "09:00")!;
    const nextYearIso = localDateTimeToUtcIso("2027-01-15", "08:30")!;
    const newYearDayIso = localDateTimeToUtcIso("2027-01-01", "09:00")!;
    const newYearEveIso = localDateTimeToUtcIso("2026-12-31", "23:30")!;

    expect(formatReminderDateTimeLabel(todayIso, { todayYmd: today })).toBe("Hôm nay · 09:00");
    expect(
      formatReminderDateTimeLabel(todayIso, { todayYmd: today, alwaysShowDate: false })
    ).toBe("09:00");
    expect(formatReminderDateTimeLabel(yesterdayIso, { todayYmd: today })).toBe(
      "Hôm qua · 09:00"
    );
    expect(
      formatReminderDateTimeLabel(yesterdayIso, { todayYmd: today, alwaysShowDate: false })
    ).toBe("Hôm qua · 09:00");
    expect(formatReminderDateTimeLabel(tomorrowIso, { todayYmd: today })).toBe(
      "Ngày mai · 09:00"
    );
    expect(formatReminderDateTimeLabel(sameYearIso, { todayYmd: today })).toBe(
      "16/12 · 09:00"
    );
    expect(formatReminderDateTimeLabel(nextYearIso, { todayYmd: today })).toBe(
      "15/01/2027 · 08:30"
    );
    expect(formatReminderDateTimeLabel(newYearDayIso, { todayYmd: "2026-12-31" })).toBe(
      "Ngày mai · 09:00"
    );
    expect(formatReminderDateTimeLabel(newYearEveIso, { todayYmd: "2027-01-01" })).toBe(
      "Hôm qua · 23:30"
    );
    expect(formatReminderDateTimeLabel("", { todayYmd: today })).toBe("");
    expect(formatReminderDateTimeLabel("bad-iso", { todayYmd: today })).toBe("");

    expect(formatReminderTooltipLabel(sameYearIso)).toBe("T4, 16/12/2026 · 09:00");
    expect(formatReminderTooltipLabel("")).toBe("");
    expect(formatReminderTooltipLabel("bad-iso")).toBe("");

    expect(formatReminderLeadOffsetLabel("2026-12-16", "2026-12-17")).toBe("Trước 1 ngày");
    expect(formatReminderLeadOffsetLabel("2026-12-14", "2026-12-17")).toBe("Trước 3 ngày");
    expect(formatReminderLeadOffsetLabel("2026-12-19", "2026-12-17")).toBe("Sau 2 ngày");
    expect(formatReminderLeadOffsetLabel("2026-12-17", "2026-12-17")).toBeNull();
    expect(formatReminderLeadOffsetLabel("2026-12-16", "")).toBeNull();
    expect(formatReminderLeadOffsetLabel("2026-12-16", undefined)).toBeNull();

    const refNow = new Date(2026, 11, 7, 10, 0, 0, 0);
    expect(isLocalDateTimeInPast("2026-12-07", "09:59", refNow)).toBe(true);
    expect(isLocalDateTimeInPast("2026-12-06", "23:59", refNow)).toBe(true);
    expect(isLocalDateTimeInPast("2026-12-07", "10:01", refNow)).toBe(false);
    expect(isLocalDateTimeInPast("2026-12-16", "09:00", refNow)).toBe(false);
    expect(isLocalDateTimeInPast("invalid", "09:00", refNow)).toBe(false);
  });

  it("syncs reminder fields on dueDate change and handles safe toggle state transitions", () => {
    const refNow = new Date(2026, 11, 7, 10, 0, 0, 0);
    const today = "2026-12-07";

    // Disabled reminder silently follows next dueDate + default time
    expect(
      syncReminderOnDueDateChange(
        { enabled: false, reminderDate: today, reminderTime: "10:30", dueDate: today },
        "2026-12-20",
        { today, reminderDateManuallyEdited: false, now: refNow }
      )
    ).toEqual({ reminderDate: "2026-12-20", reminderTime: "09:00" });

    // Enabled + not manually edited preserves leadDays (+1, 0, -1)
    expect(
      syncReminderOnDueDateChange(
        {
          enabled: true,
          reminderDate: "2026-12-16",
          reminderTime: "09:00",
          dueDate: "2026-12-17",
        },
        "2026-12-20",
        { today, reminderDateManuallyEdited: false }
      )
    ).toEqual({ reminderDate: "2026-12-19", reminderTime: "09:00" });

    expect(
      syncReminderOnDueDateChange(
        {
          enabled: true,
          reminderDate: "2026-12-17",
          reminderTime: "08:00",
          dueDate: "2026-12-17",
        },
        "2026-12-20",
        { today, reminderDateManuallyEdited: false }
      )
    ).toEqual({ reminderDate: "2026-12-20", reminderTime: "08:00" });

    expect(
      syncReminderOnDueDateChange(
        {
          enabled: true,
          reminderDate: "2026-12-18",
          reminderTime: "10:00",
          dueDate: "2026-12-17",
        },
        "2026-12-20",
        { today, reminderDateManuallyEdited: false }
      )
    ).toEqual({ reminderDate: "2026-12-21", reminderTime: "10:00" });

    // Enabled + manually edited keeps user's manual reminderDate intact
    expect(
      syncReminderOnDueDateChange(
        {
          enabled: true,
          reminderDate: "2026-12-15",
          reminderTime: "09:00",
          dueDate: "2026-12-17",
        },
        "2026-12-20",
        { today, reminderDateManuallyEdited: true }
      )
    ).toEqual({ reminderDate: "2026-12-15", reminderTime: "09:00" });

    // Clearing dueDate preserves active reminderDate
    expect(
      syncReminderOnDueDateChange(
        {
          enabled: true,
          reminderDate: "2026-12-16",
          reminderTime: "09:00",
          dueDate: "2026-12-17",
        },
        "",
        { today, reminderDateManuallyEdited: false }
      )
    ).toEqual({ reminderDate: "2026-12-16", reminderTime: "09:00" });

    // Undated -> dated respects preserveWhenUndated (TaskDetailStrip vs quick-create)
    expect(
      syncReminderOnDueDateChange(
        { enabled: true, reminderDate: "2026-12-16", reminderTime: "09:00", dueDate: "" },
        "2026-12-20",
        { today, reminderDateManuallyEdited: false, preserveWhenUndated: true }
      )
    ).toEqual({ reminderDate: "2026-12-16", reminderTime: "09:00" });

    expect(
      syncReminderOnDueDateChange(
        { enabled: true, reminderDate: "2026-12-07", reminderTime: "10:30", dueDate: "" },
        "2026-12-20",
        { today, reminderDateManuallyEdited: false, preserveWhenUndated: false }
      )
    ).toEqual({ reminderDate: "2026-12-20", reminderTime: "10:30" });

    // toggleReminderFieldState fills empty fields on enable and unlocks customized on disable
    expect(
      toggleReminderFieldState(
        { enabled: false, reminderDate: "", reminderTime: "", customized: false },
        "2026-12-17",
        today,
        refNow
      )
    ).toEqual({
      enabled: true,
      reminderDate: "2026-12-17",
      reminderTime: "09:00",
      customized: false,
    });

    expect(
      toggleReminderFieldState(
        { enabled: true, reminderDate: "2026-12-16", reminderTime: "09:00", customized: true },
        "2026-12-17",
        today,
        refNow
      )
    ).toEqual({
      enabled: false,
      reminderDate: "2026-12-16",
      reminderTime: "09:00",
      customized: false,
    });
  });
});

describe("calendar grid & week builders", () => {
  it("builds Monday-first month grids of 35 or 42 cells across boundaries and leap years", () => {
    const nov2026 = buildMonthGrid(2026, 10);
    expect(nov2026).toHaveLength(42);
    expect(nov2026[0]).toEqual({ ymd: "2026-10-26", day: 26, inMonth: false });
    expect(nov2026[6]).toEqual({ ymd: "2026-11-01", day: 1, inMonth: true });
    expect(nov2026[35]).toEqual({ ymd: "2026-11-30", day: 30, inMonth: true });
    expect(nov2026[41]).toEqual({ ymd: "2026-12-06", day: 6, inMonth: false });

    const leapFeb2024 = buildMonthGrid(2024, 1);
    expect(leapFeb2024).toHaveLength(35);
    expect(leapFeb2024[0]).toEqual({ ymd: "2024-01-29", day: 29, inMonth: false });
    expect(
      leapFeb2024.find((c) => c.ymd === "2024-02-29")
    ).toEqual({ ymd: "2024-02-29", day: 29, inMonth: true });

    const nonLeapFeb2026 = buildMonthGrid(2026, 1);
    expect(nonLeapFeb2026).toHaveLength(35);
    expect(nonLeapFeb2026.some((c) => c.ymd === "2026-02-29")).toBe(false);

    const jun2026 = buildMonthGrid(2026, 5);
    expect(jun2026).toHaveLength(35);
    expect(jun2026[0]).toEqual({ ymd: "2026-06-01", day: 1, inMonth: true });
  });

  it("builds Monday-first week dates across month boundaries", () => {
    const fromMonday = buildWeekDates("2026-11-30");
    const fromSunday = buildWeekDates("2026-12-06");
    const expected = [
      { ymd: "2026-11-30", day: 30, weekdayLabel: "T2" },
      { ymd: "2026-12-01", day: 1, weekdayLabel: "T3" },
      { ymd: "2026-12-02", day: 2, weekdayLabel: "T4" },
      { ymd: "2026-12-03", day: 3, weekdayLabel: "T5" },
      { ymd: "2026-12-04", day: 4, weekdayLabel: "T6" },
      { ymd: "2026-12-05", day: 5, weekdayLabel: "T7" },
      { ymd: "2026-12-06", day: 6, weekdayLabel: "CN" },
    ];
    expect(fromMonday).toEqual(expected);
    expect(fromSunday).toEqual(expected);
  });
});

describe("task list selectors", () => {
  it("partitions tasks into overdue, today, upcoming, and sorted done buckets", () => {
    const tOverdue = makeTask("over", { dueDate: "2026-11-28" });
    const tTodayLate = makeTask("today_late", {
      dueDate: "2026-11-30",
      dueTime: "16:00",
    });
    const tTodayEarly = makeTask("today_early", {
      dueDate: "2026-11-30",
      dueTime: "08:30",
    });
    const tTodayUntimed = makeTask("today_notime", { dueDate: "2026-11-30" });
    const tFuture = makeTask("future", { dueDate: "2026-12-03" });
    const tUndated = makeTask("undated");
    const tDoneOld = makeTask("done_old", {
      status: "done",
      dueDate: "2026-11-30",
      completedAt: "2026-11-29T09:00:00.000Z",
      updated: "2026-11-29T09:00:00.000Z",
    });
    const tDoneFallbackUpdated = makeTask("done_mid", {
      status: "done",
      updated: "2026-11-30T10:00:00.000Z",
    });
    const tDoneNew = makeTask("done_new", {
      status: "done",
      completedAt: "2026-11-30T15:00:00.000Z",
      updated: "2026-11-30T14:00:00.000Z",
    });

    const tasks = [
      tDoneOld,
      tUndated,
      tTodayUntimed,
      tFuture,
      tDoneFallbackUpdated,
      tTodayLate,
      tOverdue,
      tDoneNew,
      tTodayEarly,
    ];

    const parts = partitionTodayTasks(tasks, "2026-11-30");
    expect(parts.overdue.map((t) => t.id)).toEqual(["over"]);
    expect(parts.today.map((t) => t.id)).toEqual([
      "today_early",
      "today_late",
      "today_notime",
    ]);
    expect(parts.upcoming.map((t) => t.id)).toEqual(["future", "undated"]);
    expect(parts.done.map((t) => t.id)).toEqual([
      "done_new",
      "done_mid",
      "done_old",
    ]);

    expect(countTodayBadge(tasks, "2026-11-30")).toBe(4);
  });

  it("selects tasksForDate and tasksForPage cleanly", () => {
    const tasks = [
      makeTask("t1", { dueDate: "2026-11-30", dueTime: "14:00", pageId: "pg1" }),
      makeTask("t2", { dueDate: "2026-11-30", dueTime: "09:00", pageId: "pg2" }),
      makeTask("t3", {
        dueDate: "2026-11-30",
        status: "done",
        pageId: "pg1",
        completedAt: "2026-11-30T12:00:00.000Z",
      }),
      makeTask("t4", { dueDate: "2026-12-01", pageId: "pg1" }),
      makeTask("t5", {
        status: "done",
        pageId: "pg1",
        completedAt: "2026-11-30T16:00:00.000Z",
      }),
    ];

    expect(tasksForDate(tasks, "2026-11-30").map((t) => t.id)).toEqual([
      "t2",
      "t1",
      "t3",
    ]);

    const forPg1 = tasksForPage(tasks, "pg1");
    expect(forPg1.open.map((t) => t.id)).toEqual(["t1", "t4"]);
    expect(forPg1.done.map((t) => t.id)).toEqual(["t5", "t3"]);
  });
});

describe("useWorkspaceView store", () => {
  it("manages page, today, and calendar transitions safely", () => {
    expect(useWorkspaceView.getState().view).toBe("page");
    expect(useWorkspaceView.getState().focusedTaskId).toBeNull();
    expect(useWorkspaceView.getState().calendarDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    useWorkspaceView.getState().openToday("task_42");
    expect(useWorkspaceView.getState().view).toBe("today");
    expect(useWorkspaceView.getState().focusedTaskId).toBe("task_42");

    useWorkspaceView.getState().setFocusedTask("task_99");
    expect(useWorkspaceView.getState().focusedTaskId).toBe("task_99");

    useWorkspaceView.getState().openCalendar("2026-12-25");
    expect(useWorkspaceView.getState().view).toBe("calendar");
    expect(useWorkspaceView.getState().focusedTaskId).toBeNull();
    expect(useWorkspaceView.getState().calendarDate).toBe("2026-12-25");

    useWorkspaceView.getState().setCalendarDate("2026-02-30");
    expect(useWorkspaceView.getState().calendarDate).toBe("2026-12-25");

    useWorkspaceView.getState().openToday("task_55");
    useWorkspaceView.getState().openCalendar();
    expect(useWorkspaceView.getState().view).toBe("calendar");
    expect(useWorkspaceView.getState().focusedTaskId).toBeNull();
    expect(useWorkspaceView.getState().calendarDate).toBe("2026-12-25");

    useWorkspaceView.getState().openPage();
    expect(useWorkspaceView.getState().view).toBe("page");
    expect(useWorkspaceView.getState().focusedTaskId).toBeNull();
  });
});

describe("useTasks store", () => {
  it("guards out-of-order refresh calls and handles refresh errors", async () => {
    let resolveFirst!: (items: TaskItem[]) => void;
    let resolveSecond!: (items: TaskItem[]) => void;
    const listTasks = vi
      .fn<() => Promise<TaskItem[]>>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          })
      );

    setMizeClient({ ...tauriClient, listTasks });

    const p1 = useTasks.getState().refresh();
    const p2 = useTasks.getState().refresh();

    const newer = [makeTask("new")];
    const stale = [makeTask("old")];
    resolveSecond(newer);
    await p2;
    expect(useTasks.getState().tasks).toEqual(newer);
    expect(useTasks.getState().loading).toBe(false);

    resolveFirst(stale);
    await p1;
    expect(useTasks.getState().tasks).toEqual(newer);

    listTasks.mockRejectedValueOnce(new Error("SQLite read failed"));
    await useTasks.getState().refresh();
    expect(useTasks.getState().loading).toBe(false);
    expect(useTasks.getState().error).toBe("SQLite read failed");
  });

  it("mutates tasks, preserves explicit null fields in updateTask, and refreshes notifications", async () => {
    let store: TaskItem[] = [];
    const listTasks = vi.fn(async () => [...store]);
    const createTask = vi.fn(async (input: CreateTaskInput) => {
      const created = makeTask("t1", {
        title: input.title,
        dueDate: input.dueDate,
        dueTime: input.dueTime,
        reminderAt: input.reminderAt,
        pageId: input.pageId,
      });
      store = [created];
      return created;
    });
    const updateTask = vi.fn(async (id: string, patch: UpdateTaskInput) => {
      const current = store.find((t) => t.id === id) ?? makeTask(id);
      const next: TaskItem = {
        ...current,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.dueDate !== undefined
          ? { dueDate: patch.dueDate ?? undefined }
          : {}),
        ...(patch.dueTime !== undefined
          ? { dueTime: patch.dueTime ?? undefined }
          : {}),
        ...(patch.reminderAt !== undefined
          ? { reminderAt: patch.reminderAt ?? undefined }
          : {}),
        ...(patch.pageId !== undefined
          ? { pageId: patch.pageId ?? undefined }
          : {}),
      };
      store = store.map((t) => (t.id === id ? next : t));
      return next;
    });
    const toggleTask = vi.fn(async (id: string, done: boolean) => {
      const current = store.find((t) => t.id === id) ?? makeTask(id);
      const next: TaskItem = {
        ...current,
        status: done ? "done" : "todo",
        completedAt: done ? "2026-11-30T10:00:00.000Z" : undefined,
      };
      store = store.map((t) => (t.id === id ? next : t));
      return next;
    });
    const rescheduleOverdueTasks = vi.fn(async (today: string) => {
      store = store.map((t) => ({ ...t, dueDate: today }));
      return [...store];
    });
    const deleteTask = vi.fn(async (id: string) => {
      const before = store.length;
      store = store.filter((t) => t.id !== id);
      return store.length < before;
    });
    const getNotificationSnapshot = vi.fn(
      async (): Promise<NotificationSnapshot> => ({
        unread: [],
        missedPopup: [],
        scheduled: [],
      })
    );

    setMizeClient({
      ...tauriClient,
      listTasks,
      createTask,
      updateTask,
      toggleTask,
      rescheduleOverdueTasks,
      deleteTask,
      getNotificationSnapshot,
    });

    const created = await useTasks.getState().createTask({
      title: "Họp dự án",
      dueDate: "2026-11-30",
      dueTime: "09:00",
      reminderAt: "2026-11-30T02:00:00.000Z",
      pageId: "pg1",
    });
    expect(created?.id).toBe("t1");
    expect(useTasks.getState().tasks).toHaveLength(1);
    expect(getNotificationSnapshot).toHaveBeenCalledTimes(1);

    await useTasks.getState().updateTask("t1", {
      title: undefined,
      dueDate: null,
      reminderAt: null,
      pageId: null,
    });
    const sentPatch = updateTask.mock.calls[0][1];
    expect("title" in sentPatch).toBe(false);
    expect("dueDate" in sentPatch).toBe(true);
    expect(sentPatch.dueDate).toBeNull();
    expect(sentPatch.reminderAt).toBeNull();
    expect(sentPatch.pageId).toBeNull();
    expect(getNotificationSnapshot).toHaveBeenCalledTimes(2);

    await useTasks.getState().toggleTask("t1", true);
    expect(toggleTask).toHaveBeenCalledWith("t1", true);
    expect(useTasks.getState().tasks[0].status).toBe("done");
    expect(getNotificationSnapshot).toHaveBeenCalledTimes(3);

    const moved = await useTasks.getState().rescheduleOverdue("2026-11-30");
    expect(rescheduleOverdueTasks).toHaveBeenCalledWith("2026-11-30");
    expect(moved).toHaveLength(1);
    expect(getNotificationSnapshot).toHaveBeenCalledTimes(4);

    await useTasks.getState().rescheduleOverdue();
    expect(rescheduleOverdueTasks).toHaveBeenLastCalledWith(todayYmd());
    expect(getNotificationSnapshot).toHaveBeenCalledTimes(5);

    const deleted = await useTasks.getState().deleteTask("t1");
    expect(deleted).toBe(true);
    expect(useTasks.getState().tasks).toEqual([]);
    expect(getNotificationSnapshot).toHaveBeenCalledTimes(6);

    createTask.mockRejectedValueOnce(new Error("Create failed"));
    const failedCreate = await useTasks.getState().createTask({ title: "Lỗi" });
    expect(failedCreate).toBeNull();
    expect(useTasks.getState().error).toBe("Create failed");

    updateTask.mockRejectedValueOnce(new Error("Update failed"));
    expect(await useTasks.getState().updateTask("t1", { title: "X" })).toBeNull();
    expect(useTasks.getState().error).toBe("Update failed");

    toggleTask.mockRejectedValueOnce(new Error("Toggle failed"));
    expect(await useTasks.getState().toggleTask("t1", true)).toBeNull();
    expect(useTasks.getState().error).toBe("Toggle failed");

    rescheduleOverdueTasks.mockRejectedValueOnce(new Error("Reschedule failed"));
    expect(await useTasks.getState().rescheduleOverdue("2026-11-30")).toEqual([]);
    expect(useTasks.getState().error).toBe("Reschedule failed");

    deleteTask.mockRejectedValueOnce(new Error("Delete failed"));
    expect(await useTasks.getState().deleteTask("t1")).toBe(false);
    expect(useTasks.getState().error).toBe("Delete failed");
  });
});

describe("notifications routing & target label integration", () => {
  it("routes task reminders to Today view with focus and page reminders to Page view", () => {
    const taskRem = makeReminder("rt", {
      targetKind: "task",
      targetId: "task_1",
    });
    const pageRem = makeReminder("rp", {
      targetKind: "page",
      targetId: "pg_target",
    });

    useNotifications.setState({
      aiThreadOpen: true,
      unread: [taskRem, pageRem],
    });
    useNotifications.getState().openTarget(taskRem);
    expect(useWorkspaceView.getState().view).toBe("today");
    expect(useWorkspaceView.getState().focusedTaskId).toBe("task_1");
    expect(usePages.getState().currentId).toBeNull();
    expect(useNotifications.getState().aiThreadOpen).toBe(false);

    useNotifications.getState().openTarget(pageRem);
    expect(usePages.getState().currentId).toBe("pg_target");
    expect(useWorkspaceView.getState().view).toBe("page");
    expect(useWorkspaceView.getState().focusedTaskId).toBeNull();
  });

  it("resolves task titles in resolveReminderTargetLabel with fallback", () => {
    const pages = {
      pg1: {
        id: "pg1",
        title: "Trang 1",
        parentId: "root",
        folder: "trang-1_pg1",
        updated: "2026-11-30T00:00:00.000Z",
        linksOut: [],
      },
    };
    const tasks = [makeTask("t1", { title: "Gửi hóa đơn" })];
    const taskRem = makeReminder("r1", { targetKind: "task", targetId: "t1" });
    const missingTaskRem = makeReminder("r2", {
      targetKind: "task",
      targetId: "t_missing",
    });

    expect(resolveReminderTargetLabel(taskRem, pages, tasks)).toBe("Gửi hóa đơn");
    expect(resolveReminderTargetLabel(missingTaskRem, pages, tasks)).toBe(
      "Mở công việc"
    );
    expect(resolveReminderTargetLabel(taskRem, pages)).toBe("Mở công việc");
  });
});

describe("tauriClient tasks IPC and events", () => {
  it("invokes tasks_* commands and subscribes to tasks:changed", async () => {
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
          if (cmd === "plugin:event|unlisten") return undefined;
          if (cmd === "tasks_list" || cmd === "tasks_reschedule_overdue") {
            return [makeTask("t1")];
          }
          if (cmd === "tasks_delete") return true;
          return makeTask("t1");
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: {
        unregisterListener: vi.fn(),
      },
    };

    try {
      const filter: TaskFilter = { status: "todo", pageId: "pg1" };
      const createInput: CreateTaskInput = {
        title: "Việc mới",
        dueDate: "2026-11-30",
      };
      const updatePatch: UpdateTaskInput = {
        dueDate: null,
        notes: "Ghi chú",
      };

      await tauriClient.listTasks();
      await tauriClient.listTasks(filter);
      await tauriClient.getTask("t1");
      await tauriClient.createTask(createInput);
      await tauriClient.updateTask("t1", updatePatch);
      await tauriClient.toggleTask("t1", true);
      await tauriClient.rescheduleOverdueTasks("2026-11-30");
      await tauriClient.deleteTask("t1");

      expect(invoked).toEqual([
        { cmd: "tasks_list", args: { filter: null } },
        { cmd: "tasks_list", args: { filter } },
        { cmd: "tasks_get", args: { id: "t1" } },
        { cmd: "tasks_create", args: { input: createInput } },
        { cmd: "tasks_update", args: { id: "t1", patch: updatePatch } },
        { cmd: "tasks_toggle", args: { id: "t1", done: true } },
        { cmd: "tasks_reschedule_overdue", args: { todayYmd: "2026-11-30" } },
        { cmd: "tasks_delete", args: { id: "t1" } },
      ]);

      const onTasksChanged = vi.fn();
      const unsub = tauriClient.subscribeEvents?.({ onTasksChanged });
      await new Promise((resolve) => setTimeout(resolve, 0));

      const tasksChangedCb = callbacks.get(listeners.get("tasks:changed")!);
      expect(tasksChangedCb).toBeDefined();

      tasksChangedCb?.({ payload: null });
      expect(onTasksChanged).toHaveBeenCalledTimes(1);
      expect(onTasksChanged).toHaveBeenCalledWith();

      unsub?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      tasksChangedCb?.({ payload: null });
      expect(onTasksChanged).toHaveBeenCalledTimes(1);
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });

  it("buildClientTimeContext returns local date, HH:MM and east-positive UTC offset without -0", () => {
    const sample = new Date(2026, 11, 1, 9, 5, 0);
    const spy = vi.spyOn(sample, "getTimezoneOffset").mockReturnValue(-420);
    const ctx = buildClientTimeContext(sample);
    expect(spy).toHaveBeenCalled();
    expect(ctx.localDate).toBe("2026-12-01");
    expect(ctx.localTime).toBe("09:05");
    expect(ctx.utcOffsetMinutes).toBe(420);

    const utcZero = new Date(2026, 11, 1, 0, 0, 0);
    vi.spyOn(utcZero, "getTimezoneOffset").mockReturnValue(0);
    const zeroCtx = buildClientTimeContext(utcZero);
    expect(Object.is(zeroCtx.utcOffsetMinutes, 0)).toBe(true);
  });

  it("useTasks.updateTask forwards repeat updates and explicit null clears cleanly", async () => {
    const updateTask = vi.fn(async (_id: string, _patch: UpdateTaskInput) => makeTask("t_rep"));
    const listTasks = vi.fn(async () => [makeTask("t_rep")]);
    setMizeClient({
      ...tauriClient,
      updateTask,
      listTasks,
      getNotificationSnapshot: vi.fn(async () => ({
        unread: [],
        missedPopup: [],
        scheduled: [],
      })),
    });

    await useTasks.getState().updateTask("t_rep", { repeat: "daily" });
    expect(updateTask).toHaveBeenCalledWith("t_rep", { repeat: "daily" });

    await useTasks.getState().updateTask("t_rep", { repeat: null });
    expect(updateTask).toHaveBeenCalledWith("t_rep", { repeat: null });
  });

  it("useTasks.refresh awaits superseding refresh so toggleTask resolves with spawned recurring task", async () => {
    const baseTask = makeTask("t_rec", {
      title: "Họp nhóm",
      repeat: "daily",
      dueDate: "2026-12-01",
    });
    const doneTask = makeTask("t_rec", {
      title: "Họp nhóm",
      repeat: "daily",
      status: "done",
      dueDate: "2026-12-01",
      completedAt: "2026-12-01T06:00:00.000Z",
    });
    const spawnedTask = makeTask("t_rec_next", {
      title: "Họp nhóm",
      repeat: "daily",
      status: "todo",
      dueDate: "2026-12-02",
    });

    useTasks.setState({ tasks: [baseTask], loading: false, error: null });

    let resolveToggleList!: (items: TaskItem[]) => void;
    let resolveEventList!: (items: TaskItem[]) => void;
    const listTasks = vi
      .fn<() => Promise<TaskItem[]>>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveToggleList = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveEventList = resolve;
          })
      );
    const toggleTask = vi.fn(async () => doneTask);

    setMizeClient({
      ...tauriClient,
      listTasks,
      toggleTask,
      getNotificationSnapshot: vi.fn(async () => ({
        unread: [],
        missedPopup: [],
        scheduled: [],
      })),
    });

    const togglePromise = useTasks.getState().toggleTask("t_rec", true);
    let toggleSettled = false;
    void togglePromise.then(() => {
      toggleSettled = true;
    });

    // Yield microtask so toggleTask enters refresh() (#1)
    await Promise.resolve();

    // Superseding "tasks:changed" refresh (#2) arrives before #1 completes
    const eventPromise = useTasks.getState().refresh();

    // Even if #1 returns stale list first, toggleTask waits for superseding #2
    resolveToggleList([doneTask]);
    await Promise.resolve();
    await Promise.resolve();
    expect(toggleSettled).toBe(false);

    resolveEventList([doneTask, spawnedTask]);
    await Promise.all([togglePromise, eventPromise]);

    expect(toggleSettled).toBe(true);
    expect(listTasks).toHaveBeenCalledTimes(2);
    expect(useTasks.getState().tasks.map((t) => t.id)).toEqual(["t_rec", "t_rec_next"]);
    expect(useTasks.getState().loading).toBe(false);
  });
});

describe("BL-40 recurring virtual occurrences & reminder parity selectors", () => {
  it("computes nextRepeatDueDateYmd matching Rust TaskRepeat::next_due_date across boundaries", () => {
    expect(nextRepeatDueDateYmd("2026-12-03", "daily")).toBe("2026-12-04");
    expect(nextRepeatDueDateYmd("2026-12-31", "daily")).toBe("2027-01-01");
    expect(nextRepeatDueDateYmd("2024-02-28", "daily")).toBe("2024-02-29");
    expect(nextRepeatDueDateYmd("2024-02-29", "daily")).toBe("2024-03-01");
    expect(nextRepeatDueDateYmd("2026-02-28", "daily")).toBe("2026-03-01");

    // Weekdays: Thu -> Fri, Fri -> Mon, Sat -> Mon, Sun -> Mon
    expect(nextRepeatDueDateYmd("2026-12-03", "weekdays")).toBe("2026-12-04");
    expect(nextRepeatDueDateYmd("2026-12-04", "weekdays")).toBe("2026-12-07");
    expect(nextRepeatDueDateYmd("2026-12-05", "weekdays")).toBe("2026-12-07");
    expect(nextRepeatDueDateYmd("2026-12-06", "weekdays")).toBe("2026-12-07");

    // Weekly across month & year end
    expect(nextRepeatDueDateYmd("2026-12-04", "weekly")).toBe("2026-12-11");
    expect(nextRepeatDueDateYmd("2026-12-28", "weekly")).toBe("2027-01-04");
    expect(nextRepeatDueDateYmd("invalid", "daily")).toBe("");
    expect(formatShortDayMonth("2026-12-07")).toBe("07/12");
  });

  it("expands daily, weekdays, weekly virtual occurrences cleanly including far-future O(1) jumps", () => {
    const today = "2026-12-07"; // Monday
    const tasks = [
      makeTask("d1", { title: "Đọc sách", dueDate: "2026-12-07", dueTime: "20:00", repeat: "daily" }),
      makeTask("w1", { title: "Standup", dueDate: "2026-12-07", dueTime: "09:00", repeat: "weekdays" }),
      makeTask("wk1", { title: "Họp tuần", dueDate: "2026-12-09", dueTime: "14:00", repeat: "weekly" }),
      makeTask("done_rep", {
        title: "Chuỗi đã đóng",
        status: "done",
        dueDate: "2026-12-07",
        repeat: "daily",
      }),
    ];

    const map = expandRecurringTasksInRange(tasks, "2026-12-07", "2026-12-16", today);

    // Day 0 (2026-12-07): only real tasks (not virtual duplicates)
    const dec07 = map.get("2026-12-07") ?? [];
    expect(dec07.filter((o) => !o.isVirtual).map((o) => o.sourceTask.id)).toEqual([
      "w1",
      "d1",
      "done_rep",
    ]);
    expect(dec07.some((o) => o.isVirtual)).toBe(false);

    // Saturday 2026-12-12: daily projects, weekdays skips, done_rep never projects
    const sat = map.get("2026-12-12") ?? [];
    expect(sat.map((o) => `${o.sourceTask.id}:${o.isVirtual}`)).toEqual(["d1:true"]);

    // Monday 2026-12-14: weekdays resumes sorted before 20:00 daily
    const mon = map.get("2026-12-14") ?? [];
    expect(mon.map((o) => `${o.sourceTask.id}:${o.isVirtual}`)).toEqual([
      "w1:true",
      "d1:true",
    ]);

    // Wednesday 2026-12-16: weekly projects (+7 from Dec 9) along with weekdays & daily
    const wed = map.get("2026-12-16") ?? [];
    expect(wed.map((o) => `${o.sourceTask.id}:${o.isVirtual}`)).toEqual([
      "w1:true",
      "wk1:true",
      "d1:true",
    ]);

    // Far-future year jump (2030) works instantaneously via O(1) fast-forward
    const farMap = expandRecurringTasksInRange(tasks, "2030-05-01", "2030-05-07", today);
    // 2030-05-01 is Wednesday -> matches wk1 (Wed), w1 (weekday), d1 (daily)
    expect((farMap.get("2030-05-01") ?? []).map((o) => o.sourceTask.id)).toEqual([
      "w1",
      "wk1",
      "d1",
    ]);
  });

  it("enforces overdue start >= today, deduplicates real/virtual with newest-source priority, and keeps TodayView/badge strictly real", () => {
    const today = "2026-12-07"; // Monday
    const tasks = [
      makeTask("over_daily", {
        title: "Uống thuốc",
        dueDate: "2026-12-04", // Friday (3 days overdue)
        dueTime: "08:00",
        repeat: "daily",
      }),
      makeTask("over_evening", {
        title: "Uống thuốc",
        dueDate: "2026-12-04",
        dueTime: "20:00",
        repeat: "daily",
      }),
      makeTask("over_weekly", {
        title: "Tổng kết",
        dueDate: "2026-12-02", // Wednesday
        dueTime: "16:00",
        repeat: "weekly",
      }),
      // Duplicate series: older reopened overdue + newer real task on Dec 8 -> virtuals after Dec 8 must anchor to newer
      makeTask("old_dup", {
        title: "Viết nhật ký",
        dueDate: "2026-12-05",
        repeat: "daily",
        notes: "Ghi chú cũ",
      }),
      makeTask("new_dup", {
        title: "Viết nhật ký",
        dueDate: "2026-12-08",
        repeat: "daily",
        notes: "Ghi chú mới nhất",
      }),
      // Real completed task on Dec 9 suppresses virtual for that same series on Dec 9
      makeTask("done_dec9", {
        title: "Uống thuốc",
        status: "done",
        dueDate: "2026-12-09",
        dueTime: "08:00",
        repeat: "daily",
      }),
    ];

    const map = expandRecurringTasksInRange(tasks, "2026-12-02", "2026-12-10", today);

    // Past days Dec 5 & Dec 6 have NO virtual pills for overdue tasks
    expect((map.get("2026-12-05") ?? []).filter((o) => o.isVirtual)).toHaveLength(0);
    expect((map.get("2026-12-06") ?? []).filter((o) => o.isVirtual)).toHaveLength(0);

    // Today (Dec 7): overdue daily tasks project starting >= today (both 08:00 and 20:00 preserved!), weekly stays Wed Dec 9
    const dec07 = map.get("2026-12-07") ?? [];
    expect(dec07.map((o) => `${o.sourceTask.id}:${o.isVirtual}`)).toEqual([
      "over_daily:true",
      "over_evening:true",
      "old_dup:true",
    ]);

    // Dec 8: real new_dup takes precedence over virtual old_dup (zero duplicate)
    const dec08 = map.get("2026-12-08") ?? [];
    const journalDec08 = dec08.filter((o) => o.sourceTask.title === "Viết nhật ký");
    expect(journalDec08).toHaveLength(1);
    expect(journalDec08[0].isVirtual).toBe(false);
    expect(journalDec08[0].sourceTask.id).toBe("new_dup");

    // Dec 9: virtual for "Viết nhật ký" anchors to NEWEST active task (`new_dup`, dueDate DESC)
    // AND real done `done_dec9` suppresses virtual `over_daily` (08:00) while keeping `over_evening` (20:00) and `over_weekly` (16:00)
    const dec09 = tasksForDateWithOccurrences(tasks, "2026-12-09", today);
    expect(dec09.map((o) => `${o.sourceTask.id}:${o.isVirtual}`)).toEqual([
      "over_weekly:true",
      "over_evening:true",
      "new_dup:true",
      "done_dec9:false",
    ]);

    // Weekend overdue weekdays task starts projecting on Monday
    const satToday = "2026-12-05"; // Saturday
    const wdTask = makeTask("wd_over", {
      title: "Kiểm tra mail",
      dueDate: "2026-12-03",
      repeat: "weekdays",
    });
    const wdMap = expandRecurringTasksInRange([wdTask], "2026-12-03", "2026-12-08", satToday);
    expect(wdMap.get("2026-12-04")).toBeUndefined();
    expect(wdMap.get("2026-12-05")).toBeUndefined();
    expect(wdMap.get("2026-12-06")).toBeUndefined();
    expect((wdMap.get("2026-12-07") ?? []).map((o) => o.sourceTask.id)).toEqual(["wd_over"]);

    // TodayView & Badge remain strictly real tasks (zero virtual inflation)
    const parts = partitionTodayTasks(tasks, today);
    expect(parts.overdue.map((t) => t.id)).toEqual([
      "over_weekly",
      "over_daily",
      "over_evening",
      "old_dup",
    ]);
    expect(parts.today).toEqual([]);
    expect(parts.upcoming.map((t) => t.id)).toEqual(["new_dup"]);
    expect(countTodayBadge(tasks, today)).toBe(4);
  });

  it("shifts reschedule reminders and computes recurring rollover without negative-diff bugs", () => {
    const nowMorning = new Date(2026, 11, 7, 10, 0, 0, 0); // 2026-12-07 10:00 local

    // Overdue task with 20:00 yesterday reminder -> preserves 20:00 today when moved to today
    const yest20 = localDateTimeToUtcIso("2026-12-06", "20:00")!;
    expect(shiftReminderOnReschedule(yest20, "2026-12-06", "2026-12-07", nowMorning)).toBe(
      localDateTimeToUtcIso("2026-12-07", "20:00")
    );

    // Overdue task with 08:00 yesterday reminder -> already passed today at 10:00 -> cleared
    const yest08 = localDateTimeToUtcIso("2026-12-06", "08:00")!;
    expect(shiftReminderOnReschedule(yest08, "2026-12-06", "2026-12-07", nowMorning)).toBeUndefined();

    // Overdue task with 1-day-early 20:00 reminder (due Dec 6, rem Dec 5 20:00) -> falls back to Dec 7 20:00
    const dec05_20 = localDateTimeToUtcIso("2026-12-05", "20:00")!;
    expect(shiftReminderOnReschedule(dec05_20, "2026-12-06", "2026-12-07", nowMorning)).toBe(
      localDateTimeToUtcIso("2026-12-07", "20:00")
    );

    // Already-future reminder stays intact
    const futureRem = localDateTimeToUtcIso("2026-12-09", "11:00")!;
    expect(shiftReminderOnReschedule(futureRem, "2026-12-06", "2026-12-07", nowMorning)).toBe(
      futureRem
    );

    // shiftReminderForNextOccurrence preserves leadDays for future occurrence
    expect(
      shiftReminderForNextOccurrence(
        localDateTimeToUtcIso("2026-12-06", "09:00")!,
        "2026-12-07",
        "2026-12-14",
        nowMorning
      )
    ).toBe(localDateTimeToUtcIso("2026-12-13", "09:00"));

    // BL-41 multi-day early reminder on future weekly dueDate (due Dec 10, rem Dec 6 09:00, leadDays=4, now Dec 7 10:00)
    // Must clamp fast-forward >= baseDate (no backwards jump / negative diff) -> falls back to dueDate Dec 10 09:00
    const earlyWeekly = makeTask("early_wk", {
      dueDate: "2026-12-10",
      repeat: "weekly",
      reminderAt: localDateTimeToUtcIso("2026-12-06", "09:00")!,
    });
    expect(computeNextRecurringReminderIso(earlyWeekly, nowMorning)).toBe(
      localDateTimeToUtcIso("2026-12-10", "09:00")
    );
    expect(resolveEffectiveTaskReminderIso(earlyWeekly, nowMorning)).toBe(
      localDateTimeToUtcIso("2026-12-10", "09:00")
    );

    // Overdue daily task (due Dec 6, rem Dec 6 20:00) at Dec 7 10:00 rolls over to Dec 7 20:00
    const overdueDaily = makeTask("ov_daily", {
      dueDate: "2026-12-06",
      repeat: "daily",
      reminderAt: yest20,
    });
    expect(resolveEffectiveTaskReminderIso(overdueDaily, nowMorning)).toBe(
      localDateTimeToUtcIso("2026-12-07", "20:00")
    );
  });
});
