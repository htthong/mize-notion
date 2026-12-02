import { describe, expect, it, vi } from "vitest";
import {
  computeRevertPlan,
  detectManuallyEditedPages,
  executeRedoRevert,
  executeRevertPlan,
  patchMessagesAfterRedo,
  revertPlanSignature,
  summarizeRevertPlan,
  type RevertExecutionDeps,
} from "../lib/ai/chat-revert";
import type { ChatMessagePart, ChatUiMessage, PageDetail, TaskItem } from "../src/client";
import type { PageMeta, TrashEntry } from "../lib/pages/types";
import type { TaskUndoApi } from "../components/tasks/ChatTaskCard";

function makeToolPart(
  toolCallId: string,
  toolName: string,
  args: Record<string, unknown>,
  result: unknown
): Extract<ChatMessagePart, { type: "tool-invocation" }> {
  return {
    type: "tool-invocation",
    toolInvocation: {
      state: "result",
      step: 0,
      toolCallId,
      toolName,
      args,
      result,
    },
  };
}

function makeTask(id: string, overrides: Partial<TaskItem> = {}): TaskItem {
  return {
    id,
    fileName: `${id}.md`,
    title: `Task ${id}`,
    status: "todo",
    notes: "",
    created: "2026-12-01T00:00:00Z",
    updated: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function createFakeEnv(opts?: {
  pages?: Record<string, { meta: PageMeta; body: string }>;
  trash?: Record<string, { meta: PageMeta; body: string; deletedFrom: string }>;
  assets?: Record<string, Set<string>>;
  tasks?: TaskItem[];
}) {
  const pages = new Map(Object.entries(opts?.pages ?? {}));
  const trash = new Map(Object.entries(opts?.trash ?? {}));
  const assets = new Map<string, Set<string>>(
    Object.entries(opts?.assets ?? {}).map(([k, v]) => [k, new Set(v)])
  );
  let tasks: TaskItem[] = [...(opts?.tasks ?? [])];
  let currentId: string | null = pages.keys().next().value ?? null;
  let seq = 0;

  const pagesClient: RevertExecutionDeps["pagesClient"] = {
    getPage: vi.fn(async (id): Promise<PageDetail> => {
      const p = pages.get(id);
      if (!p) throw new Error(`page not found: ${id}`);
      return {
        meta: {
          id: p.meta.id,
          title: p.meta.title,
          parentId: p.meta.parentId,
          created: "2026-12-01T00:00:00Z",
          updated: p.meta.updated,
          icon: p.meta.icon,
          isTemplate: p.meta.isTemplate,
        },
        body: p.body,
      };
    }),
    updatePage: vi.fn(async (id, patch): Promise<PageMeta> => {
      const p = pages.get(id);
      if (!p) throw new Error(`page not found: ${id}`);
      const nextMeta: PageMeta = {
        ...p.meta,
        ...(typeof patch.title === "string" ? { title: patch.title } : {}),
        ...(typeof patch.parentId === "string" ? { parentId: patch.parentId } : {}),
        ...(typeof patch.title === "string" && patch.renameFolder
          ? { folder: `${patch.title.toLowerCase().replace(/\s+/g, "-")}_${id}` }
          : {}),
        updated: `2026-12-02T00:00:0${++seq}Z`,
      };
      const nextBody = typeof patch.body === "string" ? patch.body : p.body;
      pages.set(id, { meta: nextMeta, body: nextBody });
      return nextMeta;
    }),
    deletePage: vi.fn(async (id): Promise<TrashEntry> => {
      const p = pages.get(id);
      if (!p) throw new Error(`page not found: ${id}`);
      pages.delete(id);
      trash.set(id, { meta: p.meta, body: p.body, deletedFrom: p.meta.parentId });
      return {
        id,
        title: p.meta.title,
        deletedFrom: p.meta.parentId,
        deletedAt: "2026-12-02T01:00:00Z",
      };
    }),
    restorePage: vi.fn(async (id): Promise<PageMeta> => {
      const t = trash.get(id);
      if (!t) throw new Error(`trash entry not found: ${id}`);
      trash.delete(id);
      const restored: PageMeta = {
        ...t.meta,
        parentId: t.deletedFrom,
        updated: `2026-12-02T00:00:0${++seq}Z`,
      };
      pages.set(id, { meta: restored, body: t.body });
      return restored;
    }),
  };

  const mediaClient: RevertExecutionDeps["mediaClient"] = {
    deleteUnusedMedia: vi.fn(async (items) => {
      let deletedCount = 0;
      for (const item of items) {
        const p = pages.get(item.pageId);
        if (!p) continue;
        if (p.body.includes(`./assets/${item.fileName}`)) continue;
        const set = assets.get(item.pageId);
        if (set?.delete(item.fileName)) {
          deletedCount += 1;
        }
      }
      return { deletedCount, freedBytes: deletedCount * 1024 };
    }),
  };

  const taskApi: TaskUndoApi = {
    createTask: vi.fn(async (input) => {
      const created = makeTask(`t_new_${++seq}`, {
        title: input.title,
        dueDate: input.dueDate,
        dueTime: input.dueTime,
        reminderAt: input.reminderAt,
        repeat: input.repeat,
        pageId: input.pageId,
        notes: input.notes ?? "",
      });
      tasks.push(created);
      return created;
    }),
    updateTask: vi.fn(async (id, patch) => {
      const idx = tasks.findIndex((t) => t.id === id);
      if (idx < 0) return null;
      const cur = tasks[idx];
      const next: TaskItem = {
        ...cur,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.dueDate !== undefined
          ? { dueDate: patch.dueDate === null ? undefined : patch.dueDate }
          : {}),
        ...(patch.dueTime !== undefined
          ? { dueTime: patch.dueTime === null ? undefined : patch.dueTime }
          : {}),
        ...(patch.reminderAt !== undefined
          ? { reminderAt: patch.reminderAt === null ? undefined : patch.reminderAt }
          : {}),
        ...(patch.repeat !== undefined
          ? { repeat: patch.repeat === null ? undefined : patch.repeat }
          : {}),
        ...(patch.pageId !== undefined
          ? { pageId: patch.pageId === null ? undefined : patch.pageId }
          : {}),
      };
      tasks[idx] = next;
      return next;
    }),
    toggleTask: vi.fn(async (id, done) => {
      const idx = tasks.findIndex((t) => t.id === id);
      if (idx < 0) return null;
      const cur = tasks[idx];
      const next: TaskItem = { ...cur, status: done ? "done" : "todo" };
      tasks[idx] = next;
      if (done && cur.repeat && cur.status === "todo") {
        tasks.push(
          makeTask(`t_spawn_${++seq}`, {
            title: cur.title,
            repeat: cur.repeat,
            dueDate: "2026-12-03",
            status: "todo",
          })
        );
      }
      return next;
    }),
    deleteTask: vi.fn(async (id) => {
      const before = tasks.length;
      tasks = tasks.filter((t) => t.id !== id);
      return tasks.length < before;
    }),
    getTasks: () => tasks,
  };

  const syncEditorBody = vi.fn();
  const syncEditorTitle = vi.fn();
  const flushEditorSave = vi.fn(async () => {});

  const deps: RevertExecutionDeps = {
    pagesClient,
    mediaClient,
    taskApi,
    getCurrentPageId: () => currentId,
    selectPage: (id) => {
      currentId = id;
    },
    getPagesMap: () => Object.fromEntries(Array.from(pages.entries()).map(([k, v]) => [k, v.meta])),
    syncEditorBody,
    syncEditorTitle,
    flushEditorSave,
  };

  return {
    pages,
    trash,
    assets,
    getTasks: () => tasks,
    getCurrentId: () => currentId,
    setCurrentId: (id: string | null) => {
      currentId = id;
    },
    deps,
    syncEditorBody,
    syncEditorTitle,
    flushEditorSave,
  };
}

describe("BL-36 full AI revert & redo engine", () => {
  it("collects all 9 mutation action kinds while skipping errors, needsConfirm, undone, and unaccepted proposals", () => {
    const msgs: ChatUiMessage[] = [
      { id: "u0", role: "user", content: "Chạy mọi thao tác" },
      {
        id: "a0",
        role: "assistant",
        content: "",
        parts: [
          makeToolPart("err1", "renamePage", {}, { error: "failed" }),
          makeToolPart("conf1", "moveToTrash", {}, { needsConfirm: true, preview: { id: "p1" } }),
          makeToolPart("und1", "createTask", {}, { action: "create", task: makeTask("t_skip") }),
          makeToolPart(
            "prop_pend",
            "proposeTaskPlan",
            {},
            { proposal: true, kind: "taskPlan", summary: "Bỏ qua", items: [] }
          ),
          makeToolPart(
            "prop_acc",
            "proposeTaskPlan",
            {},
            { proposal: true, kind: "taskPlan", summary: "Kế hoạch sáng", items: [] }
          ),
          makeToolPart(
            "img_save_only",
            "saveDocumentImageToPage",
            {},
            { pageId: "p1", fileName: "fig.webp", appended: false }
          ),
          makeToolPart(
            "upd1",
            "updateContent",
            {},
            { meta: { id: "p1", title: "Trang 1" }, prevBody: "Old", body: "New" }
          ),
          makeToolPart(
            "sub1",
            "createSubPage",
            {},
            { id: "c1", title: "Trang con", parentId: "p1" }
          ),
          makeToolPart(
            "tpl1",
            "savePageAsTemplate",
            {},
            { id: "tpl_1", title: "Mẫu A", parentId: "root", isTemplate: true }
          ),
          makeToolPart(
            "ren1",
            "renamePage",
            {},
            { id: "p1", title: "Tên mới", prevTitle: "Tên cũ", renameFolder: false }
          ),
          makeToolPart(
            "mov1",
            "movePage",
            {},
            { id: "c1", title: "Trang con", parentId: "p2", prevParentId: "p1" }
          ),
          makeToolPart(
            "tr1",
            "moveToTrash",
            {},
            { id: "p_del", title: "Trang rác", deletedFrom: "root" }
          ),
          makeToolPart(
            "rst1",
            "restorePage",
            {},
            { id: "p_res", title: "Trang khôi phục", parentId: "root" }
          ),
          makeToolPart(
            "ct1",
            "createTask",
            {},
            { action: "create", task: makeTask("t_new", { title: "Việc mới" }) }
          ),
        ],
      },
    ];

    const plan = computeRevertPlan(msgs, 0, new Set(["und1"]), {
      prop_acc: {
        status: "accepted",
        appliedCount: 1,
        appliedRecords: [{ op: "create", createdTask: makeTask("t_plan") }],
      },
    });
    expect(plan).not.toBeNull();
    expect(plan!.hasMutations).toBe(true);
    expect(plan!.actions.map((a) => a.kind)).toEqual([
      "task_plan",
      "page_asset",
      "page_body",
      "page_created",
      "page_created",
      "page_renamed",
      "page_moved",
      "page_trashed",
      "page_restored",
      "task_mutation",
    ]);

    const summary = summarizeRevertPlan(plan!, {
      p1: { title: "Trang 1" },
      p2: { title: "Thư mục 2" },
    });
    expect(summary.map((g) => g.key)).toEqual([
      "page_body",
      "page_structure",
      "page_asset",
      "tasks",
    ]);
    expect(revertPlanSignature(plan!)).toContain("page_asset:img_save_only:p1/fig.webp");
  });

  it("executes LIFO revert and FIFO redo cleanly across createSubPage + updateContent in both orders, rename, move, trash, assets, and tasks", async () => {
    const p1Meta: PageMeta = {
      id: "p1",
      title: "Chính",
      folder: "chinh_p1",
      parentId: "root",
      updated: "2026-12-01T00:00:00Z",
      linksOut: [],
    };
    const p2Meta: PageMeta = {
      id: "p2",
      title: "Mục tiêu",
      folder: "muc-tieu_p2",
      parentId: "root",
      updated: "2026-12-01T00:00:00Z",
      linksOut: [],
    };
    const sub1Meta: PageMeta = {
      id: "sub1",
      title: "Con Mới",
      folder: "con-moi_sub1",
      parentId: "p2",
      updated: "2026-12-01T00:00:00Z",
      linksOut: [],
    };
    const trashedPageMeta: PageMeta = {
      id: "p_trash",
      title: "Đã xóa",
      folder: "da-xoa_p_trash",
      parentId: "root",
      updated: "2026-12-01T00:00:00Z",
      linksOut: [],
    };

    const spawnedTask = makeTask("t_spawn_1", { title: "Lặp mỗi ngày", repeat: "daily" });
    const recurringDone = makeTask("t_rec", {
      title: "Lặp mỗi ngày",
      status: "done",
      repeat: "daily",
    });
    const createdTask = makeTask("t_created", { title: "Việc tạo bởi AI" });
    const planCreatedTask = makeTask("t_plan_created", { title: "Việc từ kế hoạch" });
    const deletedPrevTask = makeTask("t_deleted", {
      title: "Việc bị xóa",
      status: "done",
      notes: "chi tiết",
    });

    const env = createFakeEnv({
      pages: {
        p1: { meta: p1Meta, body: "Bản mới\n\n![fig](./assets/fig.webp)\n" },
        p2: { meta: p2Meta, body: "Trang đích" },
        sub1: { meta: sub1Meta, body: "Nội dung con" },
      },
      trash: {
        p_trash: { meta: trashedPageMeta, body: "Trong thùng rác", deletedFrom: "root" },
      },
      assets: {
        p1: new Set(["fig.webp"]),
      },
      tasks: [recurringDone, spawnedTask, createdTask, planCreatedTask],
    });
    env.setCurrentId("sub1");

    const msgs: ChatUiMessage[] = [
      { id: "u0", role: "user", content: "Chỉnh sửa tổng hợp" },
      {
        id: "a0",
        role: "assistant",
        content: "",
        parts: [
          makeToolPart(
            "tc_sub",
            "createSubPage",
            {},
            { id: "sub1", title: "Con Mới", parentId: "p1" }
          ),
          makeToolPart(
            "tc_img_save",
            "saveDocumentImageToPage",
            {},
            {
              pageId: "p1",
              fileName: "fig.webp",
              appended: true,
              prevBody: "Bản gốc",
              body: "Bản mới\n\n![fig](./assets/fig.webp)\n",
            }
          ),
          makeToolPart(
            "tc_ren",
            "renamePage",
            {},
            {
              id: "p1",
              title: "Chính Đã Đổi",
              prevTitle: "Chính",
              prevFolder: "chinh_p1",
              renameFolder: true,
            }
          ),
          makeToolPart(
            "tc_mov",
            "movePage",
            {},
            { id: "sub1", title: "Con Mới", parentId: "p2", prevParentId: "p1" }
          ),
          makeToolPart(
            "tc_trash",
            "moveToTrash",
            {},
            { id: "p_trash", title: "Đã xóa", deletedFrom: "root" }
          ),
          makeToolPart(
            "tc_rec",
            "completeTask",
            {},
            {
              action: "complete",
              done: true,
              task: recurringDone,
              prevTask: makeTask("t_rec", { title: "Lặp mỗi ngày", status: "todo", repeat: "daily" }),
              spawnedTask,
            }
          ),
          makeToolPart(
            "tc_del_t",
            "deleteTask",
            {},
            { action: "delete", deleted: true, id: "t_deleted", prevTask: deletedPrevTask }
          ),
          makeToolPart(
            "tc_ct",
            "createTask",
            {},
            { action: "create", task: createdTask }
          ),
          makeToolPart(
            "tc_plan",
            "proposeTaskPlan",
            {},
            { proposal: true, kind: "taskPlan", summary: "Gói việc", items: [] }
          ),
        ],
      },
    ];

    const plan = computeRevertPlan(msgs, 0, undefined, {
      tc_plan: {
        status: "accepted",
        appliedCount: 1,
        appliedRecords: [{ op: "create", createdTask: planCreatedTask }],
      },
    })!;

    const outcome = await executeRevertPlan(plan, env.deps);

    expect(env.flushEditorSave).toHaveBeenCalledTimes(1);
    expect(outcome.warnings).toEqual([]);
    expect(outcome.touchedPages).toBe(true);
    expect(outcome.touchedTasks).toBe(true);
    expect(outcome.cleanedAssetsCount).toBe(1);
    expect(env.assets.get("p1")?.size).toBe(0);

    // p1 body & title restored, sub1 trashed, p_trash restored, currentId unselected from trashed sub1
    expect(env.pages.get("p1")?.body).toBe("Bản gốc");
    expect(env.pages.get("p1")?.meta.title).toBe("Chính");
    expect(env.pages.has("sub1")).toBe(false);
    expect(env.trash.has("sub1")).toBe(true);
    expect(env.pages.has("p_trash")).toBe(true);
    expect(env.getCurrentId()).not.toBe("sub1");

    // Tasks reverted: createdTask deleted, spawnedTask deleted, t_rec toggled to todo, deletedPrevTask recreated as done
    const tasksAfterUndo = env.getTasks();
    expect(tasksAfterUndo.some((t) => t.id === "t_created")).toBe(false);
    expect(tasksAfterUndo.some((t) => t.id === "t_spawn_1")).toBe(false);
    expect(tasksAfterUndo.find((t) => t.id === "t_rec")?.status).toBe("todo");
    const recreated = tasksAfterUndo.find((t) => t.title === "Việc bị xóa");
    expect(recreated?.status).toBe("done");

    // Now Redo FIFO ("Khôi phục")
    const redoOutcome = await executeRedoRevert(outcome.redoSteps, env.deps);
    expect(redoOutcome.warnings).toEqual([]);
    expect(redoOutcome.unmarkToolCallIds).toEqual(
      expect.arrayContaining([
        "tc_sub",
        "tc_img_save",
        "tc_ren",
        "tc_mov",
        "tc_trash",
        "tc_rec",
        "tc_del_t",
        "tc_ct",
        "tc_plan",
      ])
    );
    expect(env.pages.get("p1")?.body).toBe("Bản mới\n\n![fig](./assets/fig.webp)\n");
    expect(env.pages.get("p1")?.meta.title).toBe("Chính Đã Đổi");
    expect(env.pages.get("sub1")?.meta.parentId).toBe("p2");
    expect(env.trash.has("p_trash")).toBe(true);
    expect(env.getTasks().some((t) => t.title === "Việc tạo bởi AI")).toBe(true);
    expect(env.getTasks().some((t) => t.title === "Việc bị xóa")).toBe(false);
    expect(env.getTasks().find((t) => t.id === "t_rec")?.status).toBe("done");
    expect(redoOutcome.restoredProposalDecisions.tc_plan?.status).toBe("accepted");
  });

  it("handles missing tasks gracefully during redo without throwing", async () => {
    const task = makeTask("t_miss", { title: "Đã bị xóa giữa chừng", status: "done" });
    const env = createFakeEnv({ tasks: [task] });
    const msgs: ChatUiMessage[] = [
      { id: "u0", role: "user", content: "Hoàn thành việc" },
      {
        id: "a0",
        role: "assistant",
        content: "",
        parts: [
          makeToolPart(
            "tc_comp",
            "completeTask",
            {},
            {
              action: "complete",
              done: true,
              task,
              prevTask: makeTask("t_miss", { title: "Đã bị xóa giữa chừng", status: "todo" }),
            }
          ),
          makeToolPart(
            "tc_plan_upd",
            "proposeTaskPlan",
            {},
            { proposal: true, kind: "taskPlan", summary: "Kế hoạch", items: [] }
          ),
        ],
      },
    ];
    const plan = computeRevertPlan(msgs, 0, undefined, {
      tc_plan_upd: {
        status: "accepted",
        appliedCount: 1,
        appliedRecords: [{ op: "update", taskId: "t_miss", prevTask: task }],
      },
    })!;
    const out = await executeRevertPlan(plan, env.deps);

    // Manually delete the task before user clicks "Khôi phục"
    await env.deps.taskApi.deleteTask("t_miss");
    // Also simulate a direct missing error thrown by taskApi on second redo check
    const redoNullOutcome = await executeRedoRevert(out.redoSteps, env.deps);
    expect(redoNullOutcome.warnings.length).toBeGreaterThanOrEqual(2);

    const throwingDeps: RevertExecutionDeps = {
      ...env.deps,
      taskApi: {
        ...env.deps.taskApi,
        toggleTask: vi.fn(async () => {
          throw new Error("task not found: t_miss");
        }),
        updateTask: vi.fn(async () => {
          throw new Error("task not found: t_miss");
        }),
      },
    };
    const redoThrowOutcome = await executeRedoRevert(out.redoSteps, throwingDeps);
    expect(redoThrowOutcome.warnings.length).toBeGreaterThanOrEqual(2);
  });

  it("strips subpage card cleanly on createSubPage after updateContent and roundtrips via redo", async () => {
    const p1Meta: PageMeta = {
      id: "p1",
      title: "Cha",
      folder: "cha_p1",
      parentId: "root",
      updated: "2026-12-01T00:00:00Z",
      linksOut: [],
    };
    const subMeta: PageMeta = {
      id: "c1",
      title: "Con",
      folder: "con_c1",
      parentId: "p1",
      updated: "2026-12-01T00:00:00Z",
      linksOut: [],
    };
    const env = createFakeEnv({
      pages: {
        p1: { meta: p1Meta, body: "Mới\n\n[[page:c1|Con]]\n" },
        c1: { meta: subMeta, body: "" },
      },
    });

    const msgs: ChatUiMessage[] = [
      { id: "u0", role: "user", content: "Cập nhật rồi tạo trang con" },
      {
        id: "a0",
        role: "assistant",
        content: "",
        parts: [
          makeToolPart(
            "tc_upd",
            "updateContent",
            {},
            { meta: { id: "p1", title: "Cha" }, prevBody: "Cũ\n", body: "Mới" }
          ),
          makeToolPart(
            "tc_sub",
            "createSubPage",
            {},
            { id: "c1", title: "Con", parentId: "p1" }
          ),
        ],
      },
    ];

    const plan = computeRevertPlan(msgs, 0)!;
    // detectManuallyEditedPages should ignore the auto-inserted [[page:c1|Con]] line!
    expect(await detectManuallyEditedPages(plan, env.deps.pagesClient.getPage)).toEqual([]);

    const out = await executeRevertPlan(plan, env.deps);
    expect(env.pages.get("p1")?.body).toBe("Cũ\n");
    expect(env.pages.has("c1")).toBe(false);

    await executeRedoRevert(out.redoSteps, env.deps);
    expect(env.pages.has("c1")).toBe(true);
    expect(env.pages.get("p1")?.body).toBe("Mới\n\n[[page:c1|Con]]\n");
  });

  it("detects manually edited pages and gracefully skips missing pages/tasks during revert", async () => {
    const p1Meta: PageMeta = {
      id: "p1",
      title: "Trang sửa tay",
      folder: "trang-sua-tay_p1",
      parentId: "root",
      updated: "2026-12-01T00:00:00Z",
      linksOut: [],
    };
    const env = createFakeEnv({
      pages: {
        p1: { meta: p1Meta, body: "AI viết xong nhưng người dùng đã sửa thêm" },
      },
    });

    const msgs: ChatUiMessage[] = [
      { id: "u0", role: "user", content: "Sửa và xóa" },
      {
        id: "a0",
        role: "assistant",
        content: "",
        parts: [
          makeToolPart(
            "tc_upd",
            "updateContent",
            {},
            { meta: { id: "p1", title: "Trang sửa tay" }, prevBody: "Gốc", body: "AI viết" }
          ),
          makeToolPart(
            "tc_missing_page",
            "renamePage",
            {},
            { id: "p_gone", title: "Mất rồi", prevTitle: "Cũ", renameFolder: false }
          ),
          makeToolPart(
            "tc_missing_task",
            "updateTask",
            {},
            { action: "update", task: makeTask("t_gone"), prevTask: makeTask("t_gone") }
          ),
        ],
      },
    ];

    const plan = computeRevertPlan(msgs, 0)!;
    const edited = await detectManuallyEditedPages(plan, env.deps.pagesClient.getPage);
    expect(edited).toEqual(["Trang sửa tay"]);

    const outcome = await executeRevertPlan(plan, env.deps);
    expect(env.pages.get("p1")?.body).toBe("Gốc");
    expect(outcome.warnings.length).toBeGreaterThanOrEqual(2);
  });

  it("partially reverts rescheduleTasks and task_plan when some tasks are missing and marks empty task_plan redo as undone", async () => {
    const tKeep1 = makeTask("t_k1", { title: "Giữ 1", dueDate: "2026-12-05" });
    const tKeep2 = makeTask("t_k2", { title: "Giữ 2", dueDate: "2026-12-05" });
    const tPlanOk = makeTask("t_plan_ok", { title: "Việc plan còn", status: "done" });

    const env = createFakeEnv({ tasks: [tKeep1, tKeep2, tPlanOk] });
    const msgs: ChatUiMessage[] = [
      { id: "u0", role: "user", content: "Dời lịch và lập kế hoạch" },
      {
        id: "a0",
        role: "assistant",
        content: "",
        parts: [
          makeToolPart(
            "tc_resched",
            "rescheduleTasks",
            {},
            {
              action: "reschedule",
              targetDate: "2026-12-05",
              count: 3,
              updated: [tKeep1, makeTask("t_missing_mid", { title: "Đã xóa" }), tKeep2],
              prevTasks: [
                makeTask("t_k1", { title: "Giữ 1", dueDate: "2026-12-01" }),
                makeTask("t_missing_mid", { title: "Đã xóa", dueDate: "2026-12-01" }),
                makeTask("t_k2", { title: "Giữ 2", dueDate: "2026-12-01" }),
              ],
            }
          ),
          makeToolPart(
            "tc_plan_partial",
            "proposeTaskPlan",
            {},
            { proposal: true, kind: "taskPlan", summary: "Kế hoạch hỗn hợp", items: [] }
          ),
        ],
      },
    ];

    const plan = computeRevertPlan(msgs, 0, undefined, {
      tc_plan_partial: {
        status: "accepted",
        appliedCount: 2,
        appliedRecords: [
          { op: "complete", taskId: "t_plan_ok", prevTask: makeTask("t_plan_ok", { title: "Việc plan còn", status: "todo" }) },
          { op: "update", taskId: "t_plan_gone", prevTask: makeTask("t_plan_gone", { title: "Đã mất" }) },
        ],
      },
    })!;

    const outcome = await executeRevertPlan(plan, env.deps);
    // Remaining tasks in both batches MUST be reverted despite missing items
    expect(env.getTasks().find((t) => t.id === "t_k1")?.dueDate).toBe("2026-12-01");
    expect(env.getTasks().find((t) => t.id === "t_k2")?.dueDate).toBe("2026-12-01");
    expect(env.getTasks().find((t) => t.id === "t_plan_ok")?.status).toBe("todo");
    expect(outcome.touchedTasks).toBe(true);
    expect(outcome.appliedToolCallIds).toEqual(expect.arrayContaining(["tc_resched", "tc_plan_partial"]));
    expect(outcome.warnings.length).toBeGreaterThanOrEqual(2);

    // Delete the remaining plan task too before Redo -> restoredProposalDecisions must explicitly fall back to "undone"
    await env.deps.taskApi.deleteTask("t_plan_ok");
    const redoOut = await executeRedoRevert(outcome.redoSteps, env.deps);
    expect(redoOut.restoredProposalDecisions.tc_plan_partial?.status).toBe("undone");
    expect(redoOut.unmarkToolCallIds).toContain("tc_resched");
    expect(redoOut.unmarkToolCallIds).not.toContain("tc_plan_partial");
  });

  it("keeps Revert -> Redo -> Revert idempotent for createTask and recurring completeTask via patchMessagesAfterRedo", async () => {
    const recTask = makeTask("t_rec_loop", { title: "Việc lặp", status: "done", repeat: "daily" });
    const oldSpawn = makeTask("t_spawn_old", { title: "Việc lặp", status: "todo", repeat: "daily" });
    const createdByAi = makeTask("t_ai_1", { title: "Việc AI tạo" });

    const env = createFakeEnv({ tasks: [recTask, oldSpawn, createdByAi] });
    const msgs: ChatUiMessage[] = [
      { id: "u0", role: "user", content: "Tạo việc và đánh dấu xong việc lặp" },
      {
        id: "a0",
        role: "assistant",
        content: "",
        parts: [
          makeToolPart("tc_ct", "createTask", {}, { action: "create", task: createdByAi }),
          makeToolPart(
            "tc_cmp",
            "completeTask",
            {},
            {
              action: "complete",
              done: true,
              task: recTask,
              prevTask: makeTask("t_rec_loop", { title: "Việc lặp", status: "todo", repeat: "daily" }),
              spawnedTask: oldSpawn,
            }
          ),
        ],
      },
    ];

    // 1. Revert #1
    const plan1 = computeRevertPlan(msgs, 0)!;
    const rev1 = await executeRevertPlan(plan1, env.deps);
    expect(env.getTasks()).toHaveLength(1);
    expect(env.getTasks()[0].status).toBe("todo");

    // 2. Redo ("Khôi phục") -> creates new task ID + new recurring spawn
    const redo1 = await executeRedoRevert(rev1.redoSteps, env.deps);
    const newCreatedId = redo1.taskIdMap.t_ai_1;
    const newSpawn = redo1.spawnedTaskByToolCallId.tc_cmp;
    expect(newCreatedId).toBeTruthy();
    expect(newCreatedId).not.toBe("t_ai_1");
    expect(newSpawn).toBeDefined();
    expect(newSpawn.id).not.toBe("t_spawn_old");
    expect(redo1.taskIdMap.t_spawn_old).toBe(newSpawn.id);
    expect(env.getTasks()).toHaveLength(3);

    // 3. Patch messages + Revert #2 -> deletes BOTH newly recreated task and newly spawned occurrence cleanly!
    const patchedMsgs = patchMessagesAfterRedo(msgs, redo1);
    const plan2 = computeRevertPlan(patchedMsgs, 0)!;
    const rev2 = await executeRevertPlan(plan2, env.deps);
    expect(rev2.warnings).toEqual([]);
    expect(env.getTasks().some((t) => t.id === newCreatedId)).toBe(false);
    expect(env.getTasks().some((t) => t.id === newSpawn.id)).toBe(false);
    expect(env.getTasks()).toHaveLength(1);
    expect(env.getTasks()[0].status).toBe("todo");
  });

  it("defers selectPage until parent card strip finishes and tolerates trailing newline in manual edit detection", async () => {
    const p1Meta: PageMeta = {
      id: "p_parent",
      title: "Cha",
      folder: "cha_p_parent",
      parentId: "root",
      updated: "2026-12-01T00:00:00Z",
      linksOut: [],
    };
    const subMeta: PageMeta = {
      id: "c_open",
      title: "Con đang mở",
      folder: "con_c_open",
      parentId: "p_parent",
      updated: "2026-12-01T00:00:00Z",
      linksOut: [],
    };
    const env = createFakeEnv({
      pages: {
        p_parent: { meta: p1Meta, body: "Thân cha\n\n[[page:c_open|Con đang mở]]\n" },
        c_open: { meta: subMeta, body: "" },
      },
    });
    env.setCurrentId("c_open");

    const callOrder: string[] = [];
    const origUpdate = env.deps.pagesClient.updatePage;
    const origSelect = env.deps.selectPage;
    env.deps.pagesClient.updatePage = vi.fn(async (id, patch) => {
      callOrder.push(`updatePage:${id}`);
      return origUpdate(id, patch);
    });
    env.deps.selectPage = vi.fn((id) => {
      callOrder.push(`selectPage:${id}`);
      origSelect(id);
    });

    const msgs: ChatUiMessage[] = [
      { id: "u0", role: "user", content: "Tạo trang con" },
      {
        id: "a0",
        role: "assistant",
        content: "",
        parts: [
          makeToolPart("tc_sub", "createSubPage", {}, { id: "c_open", title: "Con đang mở", parentId: "p_parent" }),
        ],
      },
    ];

    const plan = computeRevertPlan(msgs, 0)!;
    await executeRevertPlan(plan, env.deps);

    expect(env.getCurrentId()).toBe("p_parent");
    expect(callOrder).toEqual(["updatePage:p_parent", "selectPage:p_parent"]);

    // Trailing whitespace tolerance with createdChildren.length === 0
    const nlEnv = createFakeEnv({
      pages: {
        p_nl: { meta: { ...p1Meta, id: "p_nl" }, body: "Nội dung khớp\n\n" },
      },
    });
    const nlMsgs: ChatUiMessage[] = [
      { id: "u1", role: "user", content: "Sửa" },
      {
        id: "a1",
        role: "assistant",
        content: "",
        parts: [
          makeToolPart(
            "tc_nl",
            "updateContent",
            {},
            { meta: { id: "p_nl", title: "NL" }, prevBody: "Cũ", body: "Nội dung khớp" }
          ),
        ],
      },
    ];
    expect(
      await detectManuallyEditedPages(computeRevertPlan(nlMsgs, 0)!, nlEnv.deps.pagesClient.getPage)
    ).toEqual([]);
  });
});
