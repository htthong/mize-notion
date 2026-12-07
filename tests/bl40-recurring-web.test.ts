import { describe, expect, it } from "vitest";
import { localDateTimeToUtcIso } from "../lib/tasks/selectors";
import { createWebMediaManager } from "../src/client/web/media";
import { createMemoryKVStore } from "../src/client/web/storage/idb";
import {
  createWorkspaceStore,
  resolveEffectiveTaskReminderIso,
} from "../src/client/web/storage/workspaceStore";
import { executeWebTool } from "../src/client/web/ai/tools";

describe("BL-40 Web/PWA storage & recurring task parity", () => {
  it("anchors overdue recurring toggleTask to today, shifts reminderAt with leadDays, and handles undated recurring tasks", async () => {
    const kv = createMemoryKVStore();
    const fixedNow = new Date(2026, 11, 7, 9, 0, 0, 0); // Mon 2026-12-07 09:00 local
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main", {
      now: () => fixedNow,
    });

    // Overdue daily task due 3 days ago with 20:00 reminder
    const overdue = await store.createTask({
      title: "Đọc sách tối",
      dueDate: "2026-12-04",
      dueTime: "20:00",
      reminderAt: localDateTimeToUtcIso("2026-12-04", "20:00")!,
      repeat: "daily",
    });
    await store.toggleTask(overdue.id, true);
    const afterOverdue = await store.listTasks({ status: "todo" });
    expect(afterOverdue).toHaveLength(1);
    expect(afterOverdue[0].dueDate).toBe("2026-12-08"); // next after localToday (2026-12-07), not Dec 5!
    expect(afterOverdue[0].reminderAt).toBe(localDateTimeToUtcIso("2026-12-08", "20:00"));

    // Weekly task with 1-day-early reminder preserves leadDays on toggle
    const weekly = await store.createTask({
      title: "Họp tổng kết",
      dueDate: "2026-12-10",
      dueTime: "10:00",
      reminderAt: localDateTimeToUtcIso("2026-12-09", "09:00")!,
      repeat: "weekly",
    });
    await store.toggleTask(weekly.id, true);
    const nextWeekly = (await store.listTasks({ status: "todo" })).find(
      (t) => t.title === "Họp tổng kết"
    );
    expect(nextWeekly?.dueDate).toBe("2026-12-17");
    expect(nextWeekly?.reminderAt).toBe(localDateTimeToUtcIso("2026-12-16", "09:00"));

    // Undated recurring task spawns tomorrow with shifted reminder and returns spawnedTask via completeTask
    const media = createWebMediaManager({
      store,
      getRepoRef: () => ({ owner: "htthong", repo: "mize-notes", branch: "main" }),
    });
    const undated = await store.createTask({
      title: "Uống vitamin",
      reminderAt: localDateTimeToUtcIso("2026-12-05", "08:00")!,
      repeat: "daily",
    });
    const completedRes = await executeWebTool(
      "completeTask",
      { id: undated.id, done: true },
      { store, media, reviewEditsBeforeApply: false }
    );
    const payload = completedRes.result as {
      action?: string;
      spawnedTask?: { dueDate?: string; reminderAt?: string };
    };
    expect(payload.action).toBe("complete");
    expect(payload.spawnedTask?.dueDate).toBe("2026-12-08");
    expect(payload.spawnedTask?.reminderAt).toBe(localDateTimeToUtcIso("2026-12-08", "08:00"));
  });

  it("shifts future-today reminders and clears past-today reminders in Web rescheduleOverdueTasks", async () => {
    const kv = createMemoryKVStore();
    const fixedNow = new Date(2026, 11, 7, 10, 0, 0, 0); // 2026-12-07 10:00 local
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main", {
      now: () => fixedNow,
    });

    const keepEvening = await store.createTask({
      title: "Tập thể dục",
      dueDate: "2026-12-06",
      reminderAt: localDateTimeToUtcIso("2026-12-06", "19:30")!,
      repeat: "daily",
    });
    const clearMorning = await store.createTask({
      title: "Uống cà phê sáng",
      dueDate: "2026-12-06",
      reminderAt: localDateTimeToUtcIso("2026-12-06", "08:00")!,
    });
    const keepAlreadyFuture = await store.createTask({
      title: "Gửi báo cáo",
      dueDate: "2026-12-06",
      reminderAt: localDateTimeToUtcIso("2026-12-09", "14:00")!,
    });

    // Effective reminder rollover parity before rescheduling
    expect(resolveEffectiveTaskReminderIso(keepEvening, fixedNow)).toBe(
      localDateTimeToUtcIso("2026-12-07", "19:30")
    );

    const moved = await store.rescheduleOverdueTasks("2026-12-07");
    expect(moved).toHaveLength(3);

    const mEvening = moved.find((t) => t.id === keepEvening.id);
    const mMorning = moved.find((t) => t.id === clearMorning.id);
    const mFuture = moved.find((t) => t.id === keepAlreadyFuture.id);

    expect(mEvening?.dueDate).toBe("2026-12-07");
    expect(mEvening?.reminderAt).toBe(localDateTimeToUtcIso("2026-12-07", "19:30"));
    expect(mMorning?.dueDate).toBe("2026-12-07");
    expect(mMorning?.reminderAt).toBeUndefined();
    expect(mFuture?.dueDate).toBe("2026-12-07");
    expect(mFuture?.reminderAt).toBe(localDateTimeToUtcIso("2026-12-09", "14:00"));
  });

  it("projects recurring virtual occurrences into Web AI listTasks and proposeTaskPlan conflicts/busyTimes", async () => {
    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");
    const media = createWebMediaManager({
      store,
      getRepoRef: () => ({ owner: "htthong", repo: "mize-notes", branch: "main" }),
    });
    const timeContext = {
      localDate: "2026-12-07",
      localTime: "08:30",
      utcOffsetMinutes: 420,
    };

    const daily = await store.createTask({
      title: "Standup nhóm",
      dueDate: "2026-12-07",
      dueTime: "09:00",
      repeat: "weekdays",
    });
    const doneRep = await store.createTask({
      title: "Lịch cũ đã xong",
      dueDate: "2026-12-07",
      dueTime: "15:00",
      repeat: "daily",
    });
    await store.updateTask(doneRep.id, { status: "done" });

    // Single-day future listTasks (Wed 2026-12-09) returns virtual occurrence + busyTimes + free slots avoiding 09:00
    const singleDay = await executeWebTool(
      "listTasks",
      { fromDate: "2026-12-09", toDate: "2026-12-09" },
      { store, media, reviewEditsBeforeApply: false, timeContext }
    );
    const singleRes = singleDay.result as {
      total: number;
      tasks: Array<Record<string, unknown>>;
      busyTimes: Array<Record<string, unknown>>;
      suggestedFreeSlots: string[];
    };
    expect(singleRes.total).toBe(1);
    expect(singleRes.tasks[0].isVirtualOccurrence).toBe(true);
    expect(singleRes.tasks[0].sourceTaskId).toBe(daily.id);
    expect(singleRes.tasks[0].dueDate).toBe("2026-12-09");
    expect(singleRes.busyTimes).toHaveLength(1);
    expect(singleRes.busyTimes[0].isVirtualOccurrence).toBe(true);
    expect(singleRes.busyTimes[0].sourceTaskId).toBe(daily.id);
    expect(singleRes.busyTimes[0].dueTime).toBe("09:00");
    expect(singleRes.suggestedFreeSlots).not.toContain("08:30");
    expect(singleRes.suggestedFreeSlots).not.toContain("09:00");
    expect(singleRes.suggestedFreeSlots).not.toContain("09:30");
    expect(singleRes.suggestedFreeSlots).toContain("10:00");

    // proposeTaskPlan detects conflict near virtual recurring 09:00 on 2026-12-09
    const planRes = await executeWebTool(
      "proposeTaskPlan",
      {
        summary: "Đặt họp thứ 4",
        items: [
          {
            op: "create",
            title: "Họp đối tác",
            dueDate: "2026-12-09",
            dueTime: "09:15",
          },
        ],
      },
      { store, media, reviewEditsBeforeApply: false, timeContext }
    );
    const plan = planRes.result as {
      conflicts: string[];
      suggestedFreeSlots: string[];
      suggestedFreeSlotsByDate: Array<{ date: string; slots: string[] }>;
    };
    expect(plan.conflicts.some((c) => c.includes("Standup nhóm") && c.includes("lặp dự kiến"))).toBe(
      true
    );
    expect(plan.suggestedFreeSlotsByDate[0]?.date).toBe("2026-12-09");
    expect(plan.suggestedFreeSlots).not.toContain("09:00");

    // Updating the recurring task itself in proposeTaskPlan excludes its own ID (no false self-conflict)
    const selfUpdateRes = await executeWebTool(
      "proposeTaskPlan",
      {
        summary: "Dời standup",
        items: [
          {
            op: "update",
            taskId: daily.id,
            dueDate: "2026-12-09",
            dueTime: "09:15",
          },
        ],
      },
      { store, media, reviewEditsBeforeApply: false, timeContext }
    );
    expect((selfUpdateRes.result as { conflicts: string[] }).conflicts).toEqual([]);
  });
});
