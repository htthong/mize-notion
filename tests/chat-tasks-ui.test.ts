import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ChatTaskCard,
  buildTaskRestorePatch,
  undoTaskToolResult,
  type TaskUndoApi,
} from "../components/tasks/ChatTaskCard";
import {
  TaskPlanProposalCard,
  applyTaskPlanItems,
  executeTaskPlanAccept,
  undoAppliedTaskPlan,
  type TaskPlanProposalItem,
} from "../components/tasks/TaskPlanProposalCard";
import type { PageMeta } from "../lib/pages/types";
import { localDateTimeToUtcIso } from "../lib/tasks/selectors";
import { resetMizeClient, setMizeClient, tauriClient } from "../src/client";
import type { ChatToolInvocation, TaskItem } from "../src/client/MizeClient";
import { useChatRuntime } from "../store/useChatRuntime";

function makeTask(id: string, overrides: Partial<TaskItem> = {}): TaskItem {
  return {
    id,
    fileName: `${id}.md`,
    title: `Công việc ${id}`,
    status: "todo",
    notes: "",
    created: "2026-12-01T00:00:00.000Z",
    updated: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function makePage(id: string, title: string): PageMeta {
  return {
    id,
    title,
    parentId: "root",
    folder: `${id}_folder`,
    updated: "2026-12-01T00:00:00.000Z",
    linksOut: [],
  };
}

afterEach(() => {
  resetMizeClient();
  useChatRuntime.getState().resetRuntimeForTests();
});

describe("ChatTaskCard & task undo helpers", () => {
  it("buildTaskRestorePatch sets explicit null for absent optional fields", () => {
    const prev = makeTask("t1", {
      title: "Tiêu đề cũ",
      notes: "Ghi chú cũ",
      status: "todo",
    });

    const patch = buildTaskRestorePatch(prev);
    expect(patch).toEqual({
      title: "Tiêu đề cũ",
      notes: "Ghi chú cũ",
      status: "todo",
      dueDate: null,
      dueTime: null,
      reminderAt: null,
      repeat: null,
      pageId: null,
    });
  });

  it("undoTaskToolResult reverses create, update, complete, reschedule, and delete actions", async () => {
    const createTask = vi.fn(async () => makeTask("restored_1"));
    const updateTask = vi.fn(async () => makeTask("t1"));
    const toggleTask = vi.fn(async () => makeTask("t1"));
    const deleteTask = vi.fn(async () => true);
    const api: TaskUndoApi = { createTask, updateTask, toggleTask, deleteTask };

    expect(
      await undoTaskToolResult("createTask", { action: "create", task: makeTask("t_new") }, api)
    ).toBe(true);
    expect(deleteTask).toHaveBeenCalledWith("t_new");

    const prevUpd = makeTask("t_upd", { title: "Trước khi sửa" });
    expect(
      await undoTaskToolResult(
        "updateTask",
        { action: "update", task: makeTask("t_upd", { dueDate: "2026-12-05" }), prevTask: prevUpd },
        api
      )
    ).toBe(true);
    expect(updateTask).toHaveBeenCalledWith("t_upd", buildTaskRestorePatch(prevUpd));

    expect(
      await undoTaskToolResult(
        "completeTask",
        { action: "complete", done: true, task: makeTask("t_cmp", { status: "done" }), prevTask: makeTask("t_cmp", { status: "todo" }) },
        api
      )
    ).toBe(true);
    expect(toggleTask).toHaveBeenCalledWith("t_cmp", false);

    const prevBatch = [
      makeTask("b1", { dueDate: "2026-11-29", reminderAt: "2026-11-29T02:00:00.000Z" }),
      makeTask("b2", { dueDate: "2026-11-30" }),
    ];
    expect(
      await undoTaskToolResult(
        "rescheduleTasks",
        { action: "reschedule", targetDate: "2026-12-02", count: 2, prevTasks: prevBatch },
        api
      )
    ).toBe(true);
    expect(updateTask).toHaveBeenCalledWith("b1", buildTaskRestorePatch(prevBatch[0]));
    expect(updateTask).toHaveBeenCalledWith("b2", buildTaskRestorePatch(prevBatch[1]));

    const prevDelDone = makeTask("t_del", {
      title: "Việc đã xóa",
      status: "done",
      dueDate: "2026-12-01",
      pageId: "p1",
      notes: "Chi tiết",
    });
    expect(
      await undoTaskToolResult("deleteTask", { action: "delete", deleted: true, prevTask: prevDelDone }, api)
    ).toBe(true);
    expect(createTask).toHaveBeenCalledWith({
      title: "Việc đã xóa",
      dueDate: "2026-12-01",
      dueTime: undefined,
      reminderAt: undefined,
      pageId: "p1",
      notes: "Chi tiết",
    });
    expect(updateTask).toHaveBeenCalledWith("restored_1", { status: "done" });
  });

  it("ChatTaskCard renders single task details, linked page pill, batch list, and undo state", () => {
    const pages = { p1: makePage("p1", "Kế hoạch Q4") };
    const singleInv: ChatToolInvocation = {
      state: "result",
      step: 0,
      toolCallId: "c1",
      toolName: "createTask",
      args: {},
      result: {
        action: "create",
        pageTitle: "Kế hoạch Q4",
        task: makeTask("t1", {
          title: "Nộp báo cáo Q4",
          dueDate: "2026-12-03",
          dueTime: "09:00",
          reminderAt: "2026-12-03T01:45:00.000Z",
          pageId: "p1",
        }),
      },
    };

    const htmlActive = renderToStaticMarkup(
      createElement(ChatTaskCard, {
        invocation: singleInv,
        pages,
        undone: false,
        busy: false,
        onOpenTask: () => {},
        onOpenPage: () => {},
        onUndo: () => {},
      })
    );
    expect(htmlActive).toContain("Đã tạo việc");
    expect(htmlActive).toContain("Nộp báo cáo Q4");
    expect(htmlActive).toContain("Kế hoạch Q4");
    expect(htmlActive).toContain("Hoàn tác");

    const htmlUndone = renderToStaticMarkup(
      createElement(ChatTaskCard, {
        invocation: singleInv,
        pages,
        undone: true,
        busy: false,
        onOpenTask: () => {},
        onOpenPage: () => {},
        onUndo: () => {},
      })
    );
    expect(htmlUndone).toContain("Đã hoàn tác");
    expect(htmlUndone).not.toContain(">Hoàn tác<");

    const batchInv: ChatToolInvocation = {
      state: "result",
      step: 0,
      toolCallId: "b1",
      toolName: "rescheduleTasks",
      args: {},
      result: {
        action: "reschedule",
        targetDate: "2026-12-02",
        count: 6,
        updated: Array.from({ length: 6 }, (_, i) =>
          makeTask(`bt${i + 1}`, { title: `Việc quá hạn ${i + 1}`, dueDate: "2026-12-02" })
        ),
        prevTasks: [],
      },
    };
    const batchHtml = renderToStaticMarkup(
      createElement(ChatTaskCard, {
        invocation: batchInv,
        pages,
        undone: false,
        busy: false,
        onOpenTask: () => {},
        onOpenPage: () => {},
        onUndo: () => {},
      })
    );
    expect(batchHtml).toContain("Đã dời 6 việc");
    expect(batchHtml).toContain("Việc quá hạn 5");
    expect(batchHtml).toContain("…và 1 việc khác");

    const delInv: ChatToolInvocation = {
      state: "result",
      step: 0,
      toolCallId: "d1",
      toolName: "deleteTask",
      args: {},
      result: {
        action: "delete",
        deleted: true,
        prevTask: makeTask("t_del_old", { title: "Việc đã xóa tạm" }),
      },
    };
    const delActiveHtml = renderToStaticMarkup(
      createElement(ChatTaskCard, {
        invocation: delInv,
        pages,
        undone: false,
        busy: false,
        onOpenTask: () => {},
        onOpenPage: () => {},
        onUndo: () => {},
      })
    );
    expect(delActiveHtml).toContain("line-through");
    expect(delActiveHtml).not.toMatch(/<button[^>]*>[\s\S]*?Việc đã xóa tạm[\s\S]*?<\/button>/);

    const delUndoneHtml = renderToStaticMarkup(
      createElement(ChatTaskCard, {
        invocation: delInv,
        pages,
        undone: true,
        busy: false,
        onOpenTask: () => {},
        onOpenPage: () => {},
        onUndo: () => {},
      })
    );
    expect(delUndoneHtml).toContain("Đã hoàn tác");
    expect(delUndoneHtml).not.toContain("line-through");
    expect(delUndoneHtml).not.toMatch(/<button[^>]*>[\s\S]*?Việc đã xóa tạm[\s\S]*?<\/button>/);
  });
});

describe("TaskPlanProposalCard & batch apply/undo helpers", () => {
  it("applyTaskPlanItems runs only selected items locally and undoAppliedTaskPlan reverses them LIFO", async () => {
    const createdTask = makeTask("created_9", { title: "Họp chiều", dueDate: "2026-12-01", dueTime: "15:00" });
    const prevUpdate = makeTask("upd_1", { title: "Dọn backlog", dueDate: "2026-11-30" });
    const prevComplete = makeTask("cmp_1", { title: "Gửi mail", status: "todo" });
    const prevDelete = makeTask("del_1", { title: "Việc thừa", notes: "ghi chú cũ" });

    const api: TaskUndoApi = {
      createTask: vi.fn(async (input) =>
        input.title === "Việc thừa" ? makeTask("restored_del_1") : createdTask
      ),
      updateTask: vi.fn(async () => makeTask("upd_1", { dueDate: "2026-12-01", dueTime: "16:30" })),
      toggleTask: vi.fn(async () => makeTask("cmp_1", { status: "done" })),
      deleteTask: vi.fn(async () => true),
    };

    const items: TaskPlanProposalItem[] = [
      {
        itemId: "p_0",
        op: "create",
        title: "Họp chiều",
        dueDate: "2026-12-01",
        dueTime: "15:00",
        reminderAt: "2026-12-01T07:45:00.000Z",
        pageId: "pg1",
      },
      {
        itemId: "p_1",
        op: "update",
        taskId: "upd_1",
        title: "Dọn backlog",
        dueDate: "2026-12-01",
        dueTime: "16:30",
        patch: { dueDate: "2026-12-01", dueTime: "16:30" },
        prevTask: prevUpdate,
      },
      {
        itemId: "p_2",
        op: "complete",
        taskId: "cmp_1",
        title: "Gửi mail",
        done: true,
        prevTask: prevComplete,
      },
      {
        itemId: "p_3",
        op: "delete",
        taskId: "del_1",
        title: "Việc thừa",
        prevTask: prevDelete,
      },
    ];

    // Deselect p_2 ("complete")
    const records = await applyTaskPlanItems(items, new Set(["p_0", "p_1", "p_3"]), api);
    expect(records).toHaveLength(3);
    expect(api.createTask).toHaveBeenCalledWith({
      title: "Họp chiều",
      dueDate: "2026-12-01",
      dueTime: "15:00",
      reminderAt: "2026-12-01T07:45:00.000Z",
      pageId: "pg1",
      notes: undefined,
    });
    expect(api.updateTask).toHaveBeenCalledWith("upd_1", { dueDate: "2026-12-01", dueTime: "16:30" });
    expect(api.toggleTask).not.toHaveBeenCalled();
    expect(api.deleteTask).toHaveBeenCalledWith("del_1");

    const undoOk = await undoAppliedTaskPlan(records, api);
    expect(undoOk).toBe(true);
    // Undoing delete recreated prevDelete, undoing update restored explicit null fields, undoing create deleted created_9
    expect(api.deleteTask).toHaveBeenCalledWith("created_9");
    expect(api.updateTask).toHaveBeenCalledWith("upd_1", {
      title: "Dọn backlog",
      notes: "",
      status: "todo",
      dueDate: "2026-11-30",
      dueTime: null,
      reminderAt: null,
      repeat: null,
      pageId: null,
    });
    expect(api.createTask).toHaveBeenCalledWith({
      title: "Việc thừa",
      dueDate: undefined,
      dueTime: undefined,
      reminderAt: undefined,
      pageId: undefined,
      notes: "ghi chú cũ",
    });
  });

  it("TaskPlanProposalCard renders conflicts, free slots, checkboxes, Accept/Reject and status badges", () => {
    const pages = { pg1: makePage("pg1", "Kế hoạch tuần") };
    const inv: ChatToolInvocation = {
      state: "result",
      step: 0,
      toolCallId: "plan_1",
      toolName: "proposeTaskPlan",
      args: {},
      result: {
        proposal: true,
        kind: "taskPlan",
        summary: "Xếp lại lịch chiều nay",
        conflicts: ["2026-12-01 14:15: “Họp A” gần sát/trùng với “Họp B” lúc 14:00"],
        suggestedFreeSlots: ["10:30", "15:30"],
        items: [
          {
            itemId: "p_0",
            op: "create",
            title: "Họp A",
            dueDate: "2026-12-01",
            dueTime: "14:15",
            pageId: "pg1",
            reason: "Đầu giờ chiều",
          },
          {
            itemId: "p_1",
            op: "update",
            taskId: "t2",
            title: "Viết spec",
            dueDate: "2026-12-01",
            dueTime: "15:30",
            patch: { dueDate: "2026-12-01", dueTime: "15:30" },
            prevTask: makeTask("t2", { title: "Viết spec", dueDate: "2026-11-30" }),
          },
        ],
      },
    };

    const pendingHtml = renderToStaticMarkup(
      createElement(TaskPlanProposalCard, {
        invocation: inv,
        pages,
        busy: false,
        onAccept: () => {},
        onReject: () => {},
        onUndo: () => {},
        onOpenTask: () => {},
        onOpenPage: () => {},
      })
    );
    expect(pendingHtml).toContain("Xếp lại lịch chiều nay");
    expect(pendingHtml).toContain("Họp A");
    expect(pendingHtml).toContain("Khung giờ trống gợi ý");
    expect(pendingHtml).toContain("10:30");
    expect(pendingHtml).toContain("15:30");
    expect(pendingHtml).toContain("Kế hoạch tuần");
    expect(pendingHtml).toContain('type="checkbox"');
    expect(pendingHtml).toContain("Chấp nhận (2)");
    expect(pendingHtml).toContain("Từ chối");

    const acceptedHtml = renderToStaticMarkup(
      createElement(TaskPlanProposalCard, {
        invocation: inv,
        pages,
        decision: {
          status: "accepted",
          appliedCount: 2,
          appliedRecords: [{ op: "create", createdTask: makeTask("created_1") }],
        },
        busy: false,
        onAccept: () => {},
        onReject: () => {},
        onUndo: () => {},
        onOpenTask: () => {},
        onOpenPage: () => {},
      })
    );
    expect(acceptedHtml).toContain("Đã áp dụng 2 thay đổi");
    expect(acceptedHtml).toContain("Hoàn tác");

    const rejectedHtml = renderToStaticMarkup(
      createElement(TaskPlanProposalCard, {
        invocation: inv,
        pages,
        decision: { status: "rejected" },
        busy: false,
        onAccept: () => {},
        onReject: () => {},
        onUndo: () => {},
        onOpenTask: () => {},
        onOpenPage: () => {},
      })
    );
    expect(rejectedHtml).toContain("Đã từ chối đề xuất");

    const multiDayInv: ChatToolInvocation = {
      state: "result",
      step: 0,
      toolCallId: "plan_multi",
      toolName: "proposeTaskPlan",
      args: {},
      result: {
        proposal: true,
        kind: "taskPlan",
        summary: "Lịch nhiều ngày",
        conflicts: [],
        suggestedFreeSlots: ["09:00"],
        suggestedFreeSlotsByDate: [
          { date: "2099-05-01", slots: ["09:00", "14:00"] },
          { date: "2099-05-02", slots: ["10:30"] },
        ],
        items: [
          {
            itemId: "m_0",
            op: "create",
            title: "Việc nhiều ngày",
            dueDate: "2099-05-01",
            dueTime: "09:00",
          },
        ],
      },
    };
    const multiDayHtml = renderToStaticMarkup(
      createElement(TaskPlanProposalCard, {
        invocation: multiDayInv,
        pages,
        busy: false,
        onAccept: () => {},
        onReject: () => {},
        onUndo: () => {},
        onOpenTask: () => {},
        onOpenPage: () => {},
      })
    );
    expect(multiDayHtml).toContain("01/05");
    expect(multiDayHtml).toContain("02/05");
    expect(multiDayHtml).toContain("10:30");
  });

  it("executeTaskPlanAccept prevents concurrent double-clicks and keeps proposal interactive after failure rollback", async () => {
    let releaseCreate!: () => void;
    const createSpy = vi.fn(
      () =>
        new Promise<TaskItem>((resolve) => {
          releaseCreate = () => resolve(makeTask("created_once", { title: "Việc 1" }));
        })
    );
    setMizeClient({
      ...tauriClient,
      listTasks: vi.fn(async () => []),
      getNotificationSnapshot: vi.fn(async () => ({
        unread: [],
        missedPopup: [],
        scheduled: [],
      })),
      createTask: createSpy,
    });

    const items: TaskPlanProposalItem[] = [
      { itemId: "p_0", op: "create", title: "Việc 1" },
    ];
    const p1 = executeTaskPlanAccept("plan_dbl", ["p_0"], items);
    await vi.waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    const p2 = executeTaskPlanAccept("plan_dbl", ["p_0"], items);
    expect(createSpy).toHaveBeenCalledTimes(1);

    releaseCreate();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(false);
    expect(useChatRuntime.getState().proposalDecisions["plan_dbl"]?.status).toBe("accepted");

    // Partial failure + rollback must NOT permanently lock decision as "rejected"
    setMizeClient({
      ...tauriClient,
      listTasks: vi.fn(async () => []),
      getNotificationSnapshot: vi.fn(async () => ({
        unread: [],
        missedPopup: [],
        scheduled: [],
      })),
      createTask: vi.fn(async () => {
        throw new Error("Tạo thất bại");
      }),
    });
    const failRes = await executeTaskPlanAccept("plan_retry", ["p_0"], items);
    expect(failRes.ok).toBe(false);
    expect(failRes.error).toContain("Tạo thất bại");
    expect(useChatRuntime.getState().proposalDecisions["plan_retry"]).toBeUndefined();
  });

  it("undoTaskToolResult and task plan undo clean up recurring spawned tasks and restore done recurring tasks without respawning", async () => {
    const deleteTask = vi.fn(async () => true);
    const updateTask = vi.fn(async (id: string) => makeTask(id, { status: "done", repeat: "daily" }));
    const toggleTask = vi.fn(async (id: string, done: boolean) =>
      makeTask(id, { status: done ? "done" : "todo", repeat: "daily" })
    );
    const createTask = vi.fn(async () => makeTask("restored_done_rec", { status: "todo", repeat: "daily" }));
    const api: TaskUndoApi = { createTask, updateTask, toggleTask, deleteTask };

    // Restoring deleted `done` recurring task MUST updateTask(status:"done"), NOT toggleTask(true)
    expect(
      await undoTaskToolResult(
        "deleteTask",
        {
          action: "delete",
          prevTask: makeTask("rec_done", { status: "done", repeat: "daily" }),
        },
        api
      )
    ).toBe(true);
    expect(updateTask).toHaveBeenCalledWith("restored_done_rec", { status: "done" });
    expect(toggleTask).not.toHaveBeenCalled();

    // Undoing completeTask / updateTask(status:"done") with spawnedTask deletes spawned occurrence
    expect(
      await undoTaskToolResult(
        "completeTask",
        {
          action: "complete",
          task: makeTask("rec_1", { status: "done", repeat: "daily" }),
          prevTask: makeTask("rec_1", { status: "todo", repeat: "daily" }),
          spawnedTask: makeTask("rec_spawned_1", { status: "todo", repeat: "daily" }),
        },
        api
      )
    ).toBe(true);
    expect(toggleTask).toHaveBeenCalledWith("rec_1", false);
    expect(deleteTask).toHaveBeenCalledWith("rec_spawned_1");

    // Batch TaskPlanProposalCard apply + LIFO undo deletes newly spawned recurring occurrence
    let storeTasks: TaskItem[] = [
      makeTask("plan_rec_1", { title: "Check mail", status: "todo", repeat: "daily" }),
    ];
    const batchApi: TaskUndoApi = {
      createTask,
      updateTask,
      deleteTask,
      getTasks: () => storeTasks,
      toggleTask: vi.fn(async (id: string, done: boolean) => {
        const cur = makeTask(id, { title: "Check mail", status: done ? "done" : "todo", repeat: "daily" });
        if (done) {
          storeTasks = [
            cur,
            makeTask("plan_rec_spawned", { title: "Check mail", status: "todo", repeat: "daily" }),
          ];
        }
        return cur;
      }),
    };
    const planRecords = await applyTaskPlanItems(
      [
        {
          itemId: "rp_0",
          op: "complete",
          taskId: "plan_rec_1",
          title: "Check mail",
          done: true,
          prevTask: storeTasks[0],
        },
      ],
      new Set(["rp_0"]),
      batchApi
    );
    expect(planRecords[0]?.spawnedTaskId).toBe("plan_rec_spawned");
    expect(await undoAppliedTaskPlan(planRecords, batchApi)).toBe(true);
    expect(deleteTask).toHaveBeenCalledWith("plan_rec_spawned");
  });
});

describe("ChatTaskCard & TaskPlanProposalCard reminder date+time rendering (BL-41)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders full date+time and tooltip on reminder chips when reminder date differs from dueDate", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 7, 10, 0, 0, 0));

    const remIso = localDateTimeToUtcIso("2026-12-16", "09:00")!;
    const pages = { p1: makePage("p1", "Báo cáo cuối năm") };

    const taskCardInv: ChatToolInvocation = {
      state: "result",
      step: 0,
      toolCallId: "bl41_card",
      toolName: "createTask",
      args: {},
      result: {
        action: "create",
        task: makeTask("t_bl41", {
          title: "Nộp báo cáo",
          dueDate: "2026-12-17",
          dueTime: "18:15",
          reminderAt: remIso,
          pageId: "p1",
        }),
      },
    };
    const cardHtml = renderToStaticMarkup(
      createElement(ChatTaskCard, {
        invocation: taskCardInv,
        pages,
        undone: false,
        busy: false,
        onOpenTask: () => {},
        onOpenPage: () => {},
        onUndo: () => {},
      })
    );
    expect(cardHtml).toContain("17/12 · 18:15");
    expect(cardHtml).toContain("Nhắc 16/12 · 09:00");
    expect(cardHtml).toContain('title="Nhắc hẹn: T4, 16/12/2026 · 09:00"');

    const proposalInv: ChatToolInvocation = {
      state: "result",
      step: 0,
      toolCallId: "bl41_plan",
      toolName: "proposeTaskPlan",
      args: {},
      result: {
        proposal: true,
        kind: "taskPlan",
        summary: "Lên lịch nhắc trước hạn",
        items: [
          {
            itemId: "p_0",
            op: "create",
            title: "Chuẩn bị slide",
            dueDate: "2026-12-17",
            dueTime: "18:15",
            reminderAt: remIso,
          },
        ],
      },
    };
    const planHtml = renderToStaticMarkup(
      createElement(TaskPlanProposalCard, {
        invocation: proposalInv,
        pages,
        busy: false,
        onAccept: () => {},
        onReject: () => {},
        onUndo: () => {},
        onOpenTask: () => {},
        onOpenPage: () => {},
      })
    );
    expect(planHtml).toContain("17/12 · 18:15");
    expect(planHtml).toContain("Nhắc 16/12 · 09:00");
    expect(planHtml).toContain('title="Nhắc hẹn: T4, 16/12/2026 · 09:00"');
  });
});
