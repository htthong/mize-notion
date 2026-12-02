import { describe, expect, it } from "vitest";
import {
  analyzeAssistantMessage,
  decideQueuedSelectionAction,
  describeToolAction,
  formatConfirmCard,
  serializeMessagesForAi,
  toolActionGroup,
} from "../lib/ai/chat-activity";
import type { ChatMessagePart, ChatUiMessage } from "../src/client";

function makeToolPart(
  toolCallId: string,
  toolName: string,
  args: Record<string, unknown>,
  result?: unknown,
  state: "call" | "result" = "result"
): Extract<ChatMessagePart, { type: "tool-invocation" }> {
  return {
    type: "tool-invocation",
    toolInvocation: {
      state,
      step: 0,
      toolCallId,
      toolName,
      args,
      ...(state === "result" ? { result } : {}),
    },
  };
}

describe("analyzeAssistantMessage", () => {
  it("keeps plain text messages without activity drawer", () => {
    const msg: ChatUiMessage = {
      id: "a-text",
      role: "assistant",
      content: "Xin chào!",
      parts: [{ type: "text", text: "Xin chào!" }],
    };

    const res = analyzeAssistantMessage(msg, false);
    expect(res.hasActivity).toBe(false);
    expect(res.groups).toEqual([]);
    expect(res.confirmParts).toEqual([]);
    expect(res.mutationCards).toEqual([]);
    expect(res.taskCards).toEqual([]);
    expect(res.proposalCards).toEqual([]);
    expect(res.finalTextParts).toEqual([{ key: "a-text-0", text: "Xin chào!" }]);
  });

  it("groups consecutive same-type actions (even across intermediate thoughts) into 1 step and hides thoughts", () => {
    const parts: ChatMessagePart[] = [
      { type: "text", text: "I'll inspect the note and slides first." },
      makeToolPart("c1", "getPage", { id: "zc3e" }, { meta: { id: "zc3e", title: "Unit 6" }, body: "..." }),
      makeToolPart("r1", "renderDocumentPage", { page: 8 }, { fileName: "unit6.pdf", page: 8, totalPages: 55, width: 1000, height: 600 }),
      { type: "text", text: "Checking remaining figure pages now." },
    ];
    for (let p = 20; p <= 25; p++) {
      parts.push(
        makeToolPart(`r-${p}`, "renderDocumentPage", { page: p }, { fileName: "unit6.pdf", page: p, totalPages: 55, width: 1000, height: 600 })
      );
    }
    parts.push({ type: "text", text: "All figures located. Saving images now." });
    parts.push(
      makeToolPart(
        "s1",
        "saveDocumentImageToPage",
        { page: 8, targetPageId: "zc3e" },
        { pageId: "zc3e", fileName: "fig-1.webp", sourcePage: 8, width: 500, height: 300, appended: false, relPath: "./assets/fig-1.webp" }
      )
    );
    parts.push(
      makeToolPart(
        "s2",
        "saveDocumentImageToPage",
        { page: 20, targetPageId: "zc3e" },
        { pageId: "zc3e", fileName: "fig-2.webp", sourcePage: 20, width: 600, height: 400, appended: false, relPath: "./assets/fig-2.webp" }
      )
    );
    parts.push(
      makeToolPart(
        "u1",
        "updateContent",
        { pageId: "zc3e" },
        { meta: { id: "zc3e", title: "Unit 6" }, body: "new", prevBody: "old" }
      )
    );
    parts.push({ type: "text", text: "Đã chèn đủ 2 hình vào trang Unit 6." });

    const res = analyzeAssistantMessage({ id: "a-multi", role: "assistant", content: "", parts }, false);
    expect(res.hasActivity).toBe(true);
    expect(res.groups).toHaveLength(4); // read_notes -> render_document -> save_document_image -> edit_notes
    expect(res.totalActions).toBe(11);
    expect(res.groups[0].thoughts).toEqual(["I'll inspect the note and slides first."]);
    expect(res.groups[1].groupKey).toBe("render_document");
    expect(res.groups[1].items).toHaveLength(7);
    expect(res.groups[1].thoughts).toEqual(["Checking remaining figure pages now."]);
    expect(res.groups[2].groupKey).toBe("save_document_image");
    expect(res.groups[2].items).toHaveLength(2);
    expect(res.groups[2].thoughts).toEqual(["All figures located. Saving images now."]);

    // Only final answer after last tool call renders as main bubble
    expect(res.finalTextParts).toEqual([
      { key: "a-multi-14", text: "Đã chèn đủ 2 hình vào trang Unit 6." },
    ]);
    // Mutation card (updateContent) stays visible; non-appended saveDocumentImageToPage stays inside drawer
    expect(res.mutationCards).toHaveLength(1);
    expect(res.mutationCards[0].toolInvocation.toolCallId).toBe("u1");
    expect(res.isActivityRunning).toBe(false);
    expect(res.hasInterrupted).toBe(false);
    expect(res.latestActionLabel).toBe("Hoàn tất 11 thao tác");
  });

  it("tracks compactContext, interrupted incomplete calls when stream ends, and error counts", () => {
    const interrupted = analyzeAssistantMessage(
      {
        id: "a-int",
        role: "assistant",
        content: "",
        parts: [
          makeToolPart(
            "cmp-1",
            "compactContext",
            { attempt: 1, maxAttempts: 2 },
            { compacted: true, attempt: 1, maxAttempts: 2, savedImagesCount: 19 }
          ),
          makeToolPart("err-1", "updateContent", { pageId: "zc3e" }, { error: "stale conflict" }),
          makeToolPart("call-aborted", "renderDocumentPage", { page: 30 }, undefined, "call"),
        ],
      },
      false
    );

    expect(interrupted.isActivityRunning).toBe(false);
    expect(interrupted.hasInterrupted).toBe(true);
    expect(interrupted.errorCount).toBe(1);
    expect(interrupted.groups).toHaveLength(3);
    expect(interrupted.groups[0].groupKey).toBe("compact_context");
    expect(interrupted.groups[0].items[0].doneLabel).toBe("Đã nén ngữ cảnh & tiếp tục (lần 1/2)");
    expect(interrupted.groups[0].items[0].detail).toBe("19 ảnh đã lưu");
    expect(interrupted.groups[1].errorCount).toBe(1);
    expect(interrupted.groups[2].hasRunning).toBe(false);
    expect(interrupted.groups[2].hasInterrupted).toBe(true);
    expect(interrupted.groups[2].items[0].interrupted).toBe(true);
    expect(interrupted.latestActionLabel).toBe("Hoàn tất 3 thao tác · 1 lỗi, chưa hoàn tất");
  });

  it("tracks live running status for the latest action and separates needsConfirm & appended cards", () => {
    const streamingMsg: ChatUiMessage = {
      id: "a-live",
      role: "assistant",
      content: "",
      parts: [
        makeToolPart(
          "r1",
          "renderDocumentPage",
          { page: 29, crop: { x: 0, y: 0, width: 1, height: 1 } },
          undefined,
          "call"
        ),
      ],
    };
    const liveRes = analyzeAssistantMessage(streamingMsg, true);
    expect(liveRes.isActivityRunning).toBe(true);
    expect(liveRes.latestActionLabel).toContain("Đang xem trang 29 (cắt vùng)");

    const betweenToolsRes = analyzeAssistantMessage(
      {
        id: "a-between",
        role: "assistant",
        content: "",
        parts: [
          makeToolPart(
            "s-done",
            "saveDocumentImageToPage",
            { page: 44, targetPageId: "zc3e" },
            { pageId: "zc3e", fileName: "fig-6-8.webp", sourcePage: 44, width: 800, height: 600, appended: true, body: "![img](./assets/fig-6-8.webp)", prevBody: "" }
          ),
          makeToolPart(
            "del-confirm",
            "moveToTrash",
            { id: "old1" },
            { needsConfirm: true, preview: { id: "old1", title: "Old Page" } }
          ),
        ],
      },
      true
    );
    expect(betweenToolsRes.isActivityRunning).toBe(true);
    expect(betweenToolsRes.latestActionLabel).toContain("Đang xử lý tiếp…");
    expect(betweenToolsRes.confirmParts).toHaveLength(1);
    expect(betweenToolsRes.mutationCards).toHaveLength(1);

    const streamingWriteMsg = analyzeAssistantMessage(
      {
        id: "a-write-stream",
        role: "assistant",
        content: "",
        parts: [
          makeToolPart(
            "upd-stream",
            "updateContent",
            { _streaming: true, _streamingBytes: 4608 },
            undefined,
            "call"
          ),
        ],
      },
      true
    );
    expect(streamingWriteMsg.latestActionLabel).toBe("Đang soạn nội dung cập nhật trang (4.5 KB)…");

    const executingWriteMsg = analyzeAssistantMessage(
      {
        id: "a-write-exec",
        role: "assistant",
        content: "",
        parts: [
          makeToolPart(
            "upd-exec",
            "updateContent",
            { pageId: "zc3e", newBody: "full" },
            undefined,
            "call"
          ),
        ],
      },
      true
    );
    expect(executingWriteMsg.latestActionLabel).toBe("Đang ghi nội dung vào trang…");
  });
});

describe("serializeMessagesForAi", () => {
  it("includes compact tool summaries, preserves latest mutations beyond 25 reads, keeps confirm IDs, and skips compactContext", () => {
    const manyParts: ChatMessagePart[] = [];
    for (let i = 1; i <= 30; i++) {
      manyParts.push(
        makeToolPart(
          `r-${i}`,
          "renderDocumentPage",
          { page: i },
          { fileName: "unit6.pdf", page: i, cropped: false }
        )
      );
    }
    manyParts.push(
      makeToolPart(
        "cmp-ignore",
        "compactContext",
        { attempt: 1 },
        { compacted: true, attempt: 1, maxAttempts: 2 }
      )
    );
    manyParts.push(
      makeToolPart(
        "tc-ok",
        "saveDocumentImageToPage",
        { page: 20, targetPageId: "zc3e" },
        {
          pageId: "zc3e",
          sourcePage: 20,
          fileName: "fig.webp",
          relPath: "./assets/fig.webp",
          appended: false,
        }
      )
    );
    manyParts.push(
      makeToolPart("tc-upd", "updateContent", { pageId: "zc3e" }, { meta: { id: "zc3e" }, body: "ok" })
    );
    manyParts.push(makeToolPart("tc-err", "updateContent", {}, { error: "stale" }));
    manyParts.push(
      makeToolPart(
        "tc-confirm",
        "moveToTrash",
        { id: "old9" },
        { needsConfirm: true, preview: { id: "old9", title: "Old Page" } }
      )
    );
    manyParts.push(makeToolPart("tc-running", "getPage", {}, undefined, "call"));

    const history: ChatUiMessage[] = [
      { id: "u1", role: "user", content: "Chèn ảnh", parts: [{ type: "text", text: "Chèn ảnh" }] },
      {
        id: "a1",
        role: "assistant",
        content: "",
        parts: manyParts,
      },
      { id: "u2", role: "user", content: "Tiếp tục", parts: [{ type: "text", text: "Tiếp tục" }] },
    ];

    const out = serializeMessagesForAi(history);
    const assistantParts = out[1].parts ?? [];
    const summaries = assistantParts.filter((p) => p.type === "tool-summary");
    expect(summaries).toHaveLength(25);
    expect(summaries.some((s) => s.toolName === "compactContext")).toBe(false);
    expect(summaries.some((s) => s.summary?.includes("./assets/fig.webp"))).toBe(true);
    expect(summaries.some((s) => s.summary?.includes("updateContent: đã cập nhật nội dung trang zc3e"))).toBe(true);
    expect(summaries.some((s) => s.summary?.includes("targetId=old9"))).toBe(true);
  });
});

describe("task tools in chat-activity", () => {
  it("groups task read/edit actions and extracts taskCards while hiding zero-count/needsConfirm", () => {
    const parts: ChatMessagePart[] = [
      makeToolPart(
        "lt1",
        "listTasks",
        { overdueOnly: true },
        { today: "2026-12-01", total: 2, truncated: false, tasks: [{ id: "t1" }, { id: "t2" }] }
      ),
      makeToolPart(
        "ct1",
        "createTask",
        { title: "Nộp báo cáo" },
        { action: "create", task: { id: "t3", title: "Nộp báo cáo", dueDate: "2026-12-03" } }
      ),
      makeToolPart(
        "rt0",
        "rescheduleTasks",
        { mode: "overdue", targetDate: "2026-12-02" },
        { action: "reschedule", targetDate: "2026-12-02", count: 0, updated: [], prevTasks: [] }
      ),
      makeToolPart(
        "dt_confirm",
        "deleteTask",
        { id: "t1" },
        { needsConfirm: true, preview: { id: "t1", title: "Việc cũ" } }
      ),
      makeToolPart(
        "ut1",
        "updateTask",
        { id: "t3", dueTime: "10:00" },
        {
          action: "update",
          task: { id: "t3", title: "Nộp báo cáo", dueDate: "2026-12-03", dueTime: "10:00" },
          prevTask: { id: "t3", title: "Nộp báo cáo", dueDate: "2026-12-03" },
        }
      ),
    ];

    const res = analyzeAssistantMessage({ id: "a-task", role: "assistant", content: "", parts }, false);
    expect(res.groups.map((g) => g.groupKey)).toEqual(["read_tasks", "edit_tasks"]);
    expect(res.confirmParts).toHaveLength(1);
    expect(res.taskCards.map((c) => c.toolInvocation.toolCallId)).toEqual(["ct1", "ut1"]);
  });

  it("formatConfirmCard formats deleteTask and multi-item rescheduleTasks cleanly without [object Object]", () => {
    const delCard = formatConfirmCard({
      state: "result",
      step: 0,
      toolCallId: "d1",
      toolName: "deleteTask",
      args: { id: "t1" },
      result: {
        needsConfirm: true,
        preview: {
          id: "t1",
          title: "Mua cáp USB-C",
          status: "todo",
          dueDate: "2026-12-01",
          dueTime: "14:00",
          pageTitle: "Mua sắm",
        },
      },
    });
    expect(delCard.summary).toContain("xóa công việc");
    expect(delCard.summary).toContain("Mua cáp USB-C");
    expect(delCard.rows.some((r) => r.includes("2026-12-01"))).toBe(true);
    expect(delCard.rows.some((r) => r.includes("Mua sắm"))).toBe(true);

    const previewTasks = Array.from({ length: 10 }, (_, idx) => ({
      id: `t${idx + 1}`,
      title: `Công việc ${idx + 1}`,
      fromDate: "2026-11-30",
      toDate: "2026-12-02",
    }));
    const reschedCard = formatConfirmCard({
      state: "result",
      step: 0,
      toolCallId: "r1",
      toolName: "rescheduleTasks",
      args: { mode: "overdue", targetDate: "2026-12-02" },
      result: {
        needsConfirm: true,
        preview: {
          mode: "overdue",
          targetDate: "2026-12-02",
          targetTime: "09:00",
          count: 10,
          tasks: previewTasks,
        },
      },
    });
    expect(reschedCard.summary).toContain("10 công việc");
    expect(reschedCard.summary).toContain("2026-12-02");
    expect(reschedCard.rows.join("\n")).not.toContain("[object Object]");
    expect(reschedCard.rows.some((r) => r.includes("…và 2 công việc khác"))).toBe(true);
  });

  it("serializeMessagesForAi preserves task confirm parameters and task mutation summaries", () => {
    const history: ChatUiMessage[] = [
      { id: "u1", role: "user", content: "Quản lý task", parts: [{ type: "text", text: "Quản lý task" }] },
      {
        id: "a1",
        role: "assistant",
        content: "",
        parts: [
          makeToolPart(
            "ct1",
            "createTask",
            { title: "Họp nhóm" },
            { action: "create", task: { id: "t1", title: "Họp nhóm", dueDate: "2026-12-02", dueTime: "09:00" } }
          ),
          makeToolPart(
            "rs_conf",
            "rescheduleTasks",
            { mode: "ids", targetDate: "2026-12-05" },
            {
              needsConfirm: true,
              preview: {
                mode: "ids",
                targetDate: "2026-12-05",
                targetTime: "15:00",
                count: 2,
                tasks: [
                  { id: "t1", title: "A", fromDate: "2026-12-01", toDate: "2026-12-05" },
                  { id: "t2", title: "B", fromDate: "2026-12-01", toDate: "2026-12-05" },
                ],
              },
            }
          ),
          makeToolPart(
            "del_conf",
            "deleteTask",
            { id: "t9" },
            { needsConfirm: true, preview: { id: "t9", title: "Xóa thử" } }
          ),
        ],
      },
    ];

    const out = serializeMessagesForAi(history);
    const summaries = (out[1].parts ?? []).filter((p) => p.type === "tool-summary");
    expect(summaries.some((s) => s.summary?.includes("createTask") && s.summary?.includes("t1"))).toBe(true);
    expect(
      summaries.some(
        (s) =>
          s.summary?.includes("rescheduleTasks") &&
          s.summary?.includes("2026-12-05") &&
          s.summary?.includes("targetTime=15:00") &&
          s.summary?.includes("t1,t2")
      )
    ).toBe(true);
    expect(summaries.some((s) => s.summary?.includes("deleteTask") && s.summary?.includes("id=t9"))).toBe(true);
  });

  it("extracts proposalCards for proposeTaskPlan without leaking into taskCards or confirmParts", () => {
    const planPart = makeToolPart(
      "pp1",
      "proposeTaskPlan",
      { summary: "Lập lịch hôm nay" },
      {
        proposal: true,
        kind: "taskPlan",
        summary: "Lập lịch hôm nay",
        conflicts: [],
        suggestedFreeSlots: ["10:30"],
        items: [
          { itemId: "p_0", op: "create", title: "Việc A", dueDate: "2026-12-01" },
          { itemId: "p_1", op: "complete", taskId: "t2", title: "Việc B", done: true },
        ],
      }
    );
    const msg: ChatUiMessage = {
      id: "a-prop",
      role: "assistant",
      content: "",
      parts: [planPart, { type: "text", text: "Đã đề xuất kế hoạch." }],
    };

    const res = analyzeAssistantMessage(msg, false);
    expect(res.proposalCards).toHaveLength(1);
    expect(res.proposalCards[0].toolInvocation.toolCallId).toBe("pp1");
    expect(res.taskCards).toEqual([]);
    expect(res.mutationCards).toEqual([]);
    expect(res.confirmParts).toEqual([]);

    const out = serializeMessagesForAi([msg]);
    const summaries = (out[0].parts ?? []).filter((p) => p.type === "tool-summary");
    expect(
      summaries.some(
        (s) =>
          s.toolName === "proposeTaskPlan" &&
          s.summary?.includes("2") &&
          s.summary?.includes("Lập lịch hôm nay")
      )
    ).toBe(true);
  });

  it("extracts contentDiff proposalCards for updateContent review mode and summarizes as pending approval", () => {
    const diffPart = makeToolPart(
      "cd-1",
      "updateContent",
      { pageId: "pg_x" },
      {
        proposal: true,
        kind: "contentDiff",
        pageId: "pg_x",
        title: "Trang thử",
        baseUpdated: "2026-12-01T10:00:00Z",
        prevBody: "A",
        newBody: "B",
      }
    );
    const msg: ChatUiMessage = {
      id: "a-cd",
      role: "assistant",
      content: "",
      parts: [diffPart],
    };

    const res = analyzeAssistantMessage(msg, false);
    expect(res.proposalCards).toHaveLength(1);
    expect(res.mutationCards).toEqual([]);
    expect(res.groups[0].items[0].doneLabel).toContain("Đề xuất sửa");

    const out = serializeMessagesForAi([msg]);
    const summaries = (out[0].parts ?? []).filter((p) => p.type === "tool-summary");
    expect(
      summaries.some(
        (s) =>
          s.toolName === "updateContent" &&
          s.summary?.includes("chờ người dùng duyệt diff") &&
          s.summary?.includes("pageId=pg_x")
      )
    ).toBe(true);
  });

  it("decideQueuedSelectionAction waits while session is loading and extracts tasks once ready", () => {
    expect(
      decideQueuedSelectionAction({
        hasSelection: false,
        selectionIntent: "extract_tasks",
        loadingSession: false,
        hasKey: true,
        sessionBusy: false,
      })
    ).toBe("noop");

    expect(
      decideQueuedSelectionAction({
        hasSelection: true,
        selectionIntent: "extract_tasks",
        loadingSession: true,
        hasKey: true,
        sessionBusy: false,
      })
    ).toBe("wait");

    expect(
      decideQueuedSelectionAction({
        hasSelection: true,
        selectionIntent: "extract_tasks",
        loadingSession: false,
        hasKey: null,
        sessionBusy: false,
      })
    ).toBe("wait");

    expect(
      decideQueuedSelectionAction({
        hasSelection: true,
        selectionIntent: "extract_tasks",
        loadingSession: false,
        hasKey: true,
        sessionBusy: false,
      })
    ).toBe("send_extract_tasks");

    expect(
      decideQueuedSelectionAction({
        hasSelection: true,
        selectionIntent: "extract_tasks",
        loadingSession: false,
        hasKey: false,
        sessionBusy: false,
      })
    ).toBe("quote");
  });

  it("treats saveDocumentImageToPage contentDiff proposal as proposal card and labels summary accurately", () => {
    const imgDiffPart = makeToolPart(
      "img-cd",
      "saveDocumentImageToPage",
      { page: 4, targetPageId: "pg_x", appendToPage: true },
      {
        proposal: true,
        kind: "contentDiff",
        pageId: "pg_x",
        title: "Trang X",
        sourcePage: 4,
        fileName: "fig.webp",
        relPath: "./assets/fig.webp",
        appended: false,
        baseUpdated: "2026-12-01T10:00:00Z",
        prevBody: "A",
        newBody: "A\n\n![Trang 4](./assets/fig.webp)\n",
      }
    );
    const msg: ChatUiMessage = {
      id: "a-img-cd",
      role: "assistant",
      content: "",
      parts: [imgDiffPart],
    };

    const res = analyzeAssistantMessage(msg, false);
    expect(res.proposalCards).toHaveLength(1);
    expect(res.mutationCards).toEqual([]);
    expect(res.groups[0].items[0].doneLabel).toContain("chờ duyệt chèn");

    const out = serializeMessagesForAi([msg]);
    const summaries = (out[0].parts ?? []).filter((p) => p.type === "tool-summary");
    expect(
      summaries.some(
        (s) =>
          s.toolName === "saveDocumentImageToPage" &&
          s.summary?.includes("chờ người dùng duyệt diff")
      )
    ).toBe(true);
  });

  it("describes, groups, and summarizes listTemplates, createPageFromTemplate, and savePageAsTemplate", () => {
    expect(toolActionGroup("listTemplates")).toBe("read_notes");
    expect(toolActionGroup("createPageFromTemplate")).toBe("edit_notes");
    expect(toolActionGroup("savePageAsTemplate")).toBe("edit_notes");

    const listPart = makeToolPart(
      "t-list",
      "listTemplates",
      {},
      { total: 7, builtinCount: 6, customCount: 1, builtin: [], custom: [] }
    );
    const createPart = makeToolPart(
      "t-create",
      "createPageFromTemplate",
      { templateId: "paper-reading" },
      { id: "p1", title: "Paper — 2026-12-01", parentId: "root" }
    );
    const savePart = makeToolPart(
      "t-save",
      "savePageAsTemplate",
      { pageId: "hub1" },
      { id: "tpl2", title: "Khuôn Dự án", parentId: "root", isTemplate: true }
    );

    expect(describeToolAction(listPart.toolInvocation).doneLabel).toBe("Xem 7 mẫu trang");
    expect(describeToolAction(createPart.toolInvocation).doneLabel).toBe(
      "Tạo trang “Paper — 2026-12-01” từ mẫu"
    );
    expect(describeToolAction(savePart.toolInvocation).doneLabel).toBe("Lưu mẫu “Khuôn Dự án”");

    const out = serializeMessagesForAi([
      {
        id: "a-tpl",
        role: "assistant",
        content: "",
        parts: [listPart, createPart, savePart],
      },
    ]);
    const summaries = (out[0].parts ?? [])
      .filter((p) => p.type === "tool-summary")
      .map((p) => p.summary);
    expect(summaries).toContain("listTemplates: có 7 mẫu (6 dựng sẵn, 1 mẫu của tôi)");
    expect(summaries).toContain(
      "createPageFromTemplate: đã tạo trang “Paper — 2026-12-01” (id=p1) từ mẫu"
    );
    expect(summaries).toContain("savePageAsTemplate: đã lưu mẫu “Khuôn Dự án” (id=tpl2)");
  });
});
