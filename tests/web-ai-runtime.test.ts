import { describe, expect, it, vi } from "vitest";
import type { AiStreamEvent } from "../src/client/MizeClient";
import { createMemoryKVStore } from "../src/client/web/storage/idb";
import { createWebSettingsStore } from "../src/client/web/storage/settingsStore";
import { createWorkspaceStore } from "../src/client/web/storage/workspaceStore";
import { createWebMediaManager } from "../src/client/web/media";
import {
  MAX_AUTO_COMPACTS,
  MAX_AUTO_PAGE_IMAGES,
  MAX_RAW_ROUNDS,
  MAX_RECENT_TOOL_IMAGE_TURNS,
  MAX_SAME_GROUP_MERGE,
  MAX_STEP_INJECTED_IMAGES,
  MAX_STEPS,
  StallDetector,
  StepBudget,
  toolActionGroup,
} from "../src/client/web/ai/budget";
import { ProgressLedger, buildCompactedContinuation } from "../src/client/web/ai/compaction";
import { pruneOldToolImages, VISION_DOC_MAX_DIM, VISION_MAX_DIM } from "../src/client/web/ai/vision";
import { WEB_AI_TOOL_DEFINITIONS, executeWebTool } from "../src/client/web/ai/tools";
import { extractWebDocument } from "../src/client/web/ai/docExtract";
import { startWebAiChat } from "../src/client/web/ai/chatRunner";

describe("web AI budget, compaction, and vision parity with Desktop", () => {
  it("matches Desktop constants and merges same-group rounds up to MAX_SAME_GROUP_MERGE", () => {
    expect(MAX_STEPS).toBe(24);
    expect(MAX_RAW_ROUNDS).toBe(48);
    expect(MAX_SAME_GROUP_MERGE).toBe(6);
    expect(MAX_AUTO_COMPACTS).toBe(2);
    expect(MAX_RECENT_TOOL_IMAGE_TURNS).toBe(2);
    expect(MAX_STEP_INJECTED_IMAGES).toBe(8);
    expect(MAX_AUTO_PAGE_IMAGES).toBe(4);
    expect(VISION_MAX_DIM).toBe(1536);
    expect(VISION_DOC_MAX_DIM).toBe(1280);

    const budget = new StepBudget();
    expect(toolActionGroup("getPage")).toBe("read_notes");
    expect(budget.recordToolRound(["getPage"])).toBe(1);
    for (let i = 0; i < MAX_SAME_GROUP_MERGE; i += 1) {
      expect(budget.recordToolRound(["searchContent"])).toBe(1);
    }
    expect(budget.recordToolRound(["searchContent"])).toBe(2);
  });

  it("detects repeated identical tool stalls and compacts progress cleanly", () => {
    const stall = new StallDetector();
    expect(stall.recordRound([{ name: "getPage", args: { id: "a1" } }])).toBe(false);
    expect(stall.recordRound([{ name: "getPage", args: { id: "a1" } }])).toBe(false);
    expect(stall.recordRound([{ name: "getPage", args: { id: "a1" } }])).toBe(true);

    const ledger = new ProgressLedger();
    ledger.recordRound("Đang đối chiếu số liệu", [
      { name: "createTask", args: { title: "Kiểm tra" }, result: { id: "t1", title: "Kiểm tra" } },
    ]);
    const summary = buildCompactedContinuation(ledger, "Tóm tắt và tạo việc");
    expect(summary).toContain("Kiểm tra");
    expect(summary).toContain("Tóm tắt và tạo việc");
  });

  it("prunes old tool image data URLs beyond MAX_RECENT_TOOL_IMAGE_TURNS", () => {
    const msgs: Array<{ role: string; content: unknown }> = [
      { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAA" } }] },
      { role: "assistant", content: "ok 1" },
      { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,BBB" } }] },
      { role: "assistant", content: "ok 2" },
      { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,CCC" } }] },
    ];
    const pruned = pruneOldToolImages(msgs, MAX_RECENT_TOOL_IMAGE_TURNS);
    expect(JSON.stringify(pruned[0])).not.toContain("data:image/png;base64,AAA");
    expect(JSON.stringify(pruned[2])).toContain("data:image/png;base64,BBB");
    expect(JSON.stringify(pruned[4])).toContain("data:image/png;base64,CCC");
  });
});

describe("web AI 25 tools, doc extraction, and streaming runner", () => {
  it("registers all 25 Mize tools and enforces card protection + reviewEditsBeforeApply", async () => {
    expect(WEB_AI_TOOL_DEFINITIONS).toHaveLength(25);

    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");
    const media = createWebMediaManager({
      store,
      getRepoRef: () => ({ owner: "htthong", repo: "mize-notes", branch: "main" }),
    });

    const p = await store.createPage("Ghi chú gốc", "root");
    const child = await store.createPage("Trang con", p.id);
    await store.updatePage(p.id, { body: `Đầu trang\n\n[[page:${child.id}|${child.title}]]\n` });
    const detail = await store.getPage(p.id);

    // Dropping a [[page:...]] card without allowDropCards must fail
    const dropErr = await executeWebTool(
      "updateContent",
      { pageId: p.id, newBody: "Mất thẻ con", baseUpdated: detail.meta.updated },
      { store, media, reviewEditsBeforeApply: false }
    );
    expect((dropErr.result as { error?: string }).error).toContain("[[page:");

    // reviewEditsBeforeApply returns a diff proposal without mutating the page
    const prop = await executeWebTool(
      "updateContent",
      {
        pageId: p.id,
        newBody: `Mới cập nhật\n\n[[page:${child.id}|${child.title}]]\n`,
        baseUpdated: detail.meta.updated,
      },
      { store, media, reviewEditsBeforeApply: true }
    );
    expect((prop.result as { proposal?: boolean; kind?: string }).proposal).toBe(true);
    expect((prop.result as { kind?: string }).kind).toBe("contentDiff");
    expect((await store.getPage(p.id)).body).toContain("Đầu trang");

    // Task tool mutates store directly and returns ChatTaskCard-compatible shape
    const taskRes = await executeWebTool(
      "createTask",
      { title: "Học Rust", dueDate: "2026-12-06" },
      { store, media, reviewEditsBeforeApply: false }
    );
    expect((taskRes.result as { action?: string; task?: { title?: string } }).action).toBe("create");
    expect((taskRes.result as { task?: { title?: string } }).task?.title).toBe("Học Rust");
    expect(await store.listTasks()).toHaveLength(1);
  });

  it("extracts text/code files and returns a clear Vietnamese notice for Office binaries on Web", async () => {
    const mdFile = new File(["# Ghi chú\nNội dung"], "notes.md", { type: "text/markdown" });
    const extracted = await extractWebDocument(mdFile);
    expect(extracted.text).toContain("Nội dung");

    const docxFile = new File([new Uint8Array([0x50, 0x4b])], "report.docx", {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
    await expect(extractWebDocument(docxFile)).rejects.toThrow(/Desktop\/Android/);
  });

  it("streams SSE deltas, executes tool calls across rounds, and emits done", async () => {
    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");
    const media = createWebMediaManager({
      store,
      getRepoRef: () => ({ owner: "htthong", repo: "mize-notes", branch: "main" }),
    });
    const settings = createWebSettingsStore(undefined, { repo: "htthong/mize-notes", branch: "main" });
    await settings.saveSettings({
      ai: { baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini", apiKey: "sk-test-123" },
    });

    let callIndex = 0;
    const fetchAuth = vi.fn(async () => {
      callIndex += 1;
      if (callIndex === 1) {
        const sse = [
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_1","type":"function","function":{"name":"createTask","arguments":"{\\"title\\":\\""}}]}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"Việc từ AI\\"}"}}]}}]}\n\n',
          'data: {"choices":[{"finish_reason":"tool_calls","delta":{}}]}\n\n',
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      const sse = [
        'data: {"choices":[{"delta":{"content":"Đã tạo xong "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"việc cho bạn."}}]}\n\n',
        'data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\n',
        "data: [DONE]\n\n",
      ].join("");
      return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    });

    const events: AiStreamEvent[] = [];
    const handle = await startWebAiChat(
      {
        pageId: null,
        includeTree: true,
        messages: [{ role: "user", content: "Tạo việc từ AI giúp mình" }],
      },
      (ev) => events.push(ev),
      { store, media, settings, fetchAuth }
    );
    await handle.done;

    expect(events.some((e) => e.type === "tool-call" && e.toolName === "createTask")).toBe(true);
    expect(events.some((e) => e.type === "tool-result" && e.toolName === "createTask")).toBe(true);
    expect(
      events
        .filter((e): e is Extract<AiStreamEvent, { type: "text-delta" }> => e.type === "text-delta")
        .map((e) => e.delta)
        .join("")
    ).toBe("Đã tạo xong việc cho bạn.");
    expect(events.some((e) => e.type === "done")).toBe(true);
    expect((await store.listTasks()).map((t) => t.title)).toContain("Việc từ AI");
  });
});
