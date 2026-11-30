import { describe, expect, it } from "vitest";
import { analyzeAssistantMessage, serializeMessagesForAi } from "../lib/ai/chat-activity";
import type { ChatMessagePart, ChatUiMessage } from "../src/client";

function makeToolPart(
  toolCallId: string,
  toolName: string,
  args: Record<string, unknown>,
  result?: unknown,
  state: "call" | "result" = "result"
): ChatMessagePart {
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
