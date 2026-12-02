import { afterEach, describe, expect, it, vi } from "vitest";
import { computeRevertPlan } from "../lib/ai/chat-revert";
import { loadSessionMessages } from "../lib/ai/chat-history";
import { editorRemote } from "../lib/editor/editorRemote";
import type { PageMeta } from "../lib/pages/types";
import {
  resetMizeClient,
  setMizeClient,
  tauriClient,
  type AiStreamEvent,
  type ChatMessageRecord,
  type ChatSessionSummary,
  type ChatUiMessage,
} from "../src/client";
import { usePages } from "../store/usePages";
import { useNotifications } from "../store/useNotifications";
import { useTasks } from "../store/useTasks";
import {
  hasActiveAiStreams,
  isSessionBusy,
  loadPersistedToolDecisions,
  MAX_CACHED_IDLE_SESSIONS,
  savePersistedToolDecisions,
  useChatRuntime,
} from "../store/useChatRuntime";

interface DeferredStream {
  emit: (ev: AiStreamEvent) => void;
  finish: () => void;
  aborted: boolean;
}

function makePageMeta(id: string, title: string, parentId = "root"): PageMeta {
  return {
    id,
    title,
    folder: `${title.toLowerCase()}_${id}`,
    parentId,
    updated: "2026-11-30T00:00:00Z",
    linksOut: [],
  };
}

function createFakeChatBackend(opts?: {
  initialPages?: Record<string, { meta: PageMeta; body: string }>;
  onSave?: (
    sid: string,
    contextKey: string,
    title: string,
    records: ChatMessageRecord[],
    defaultSave: () => Promise<ChatSessionSummary | null>
  ) => Promise<ChatSessionSummary | null>;
}) {
  const streams = new Map<string, DeferredStream>();
  const db = new Map<string, { summary: ChatSessionSummary; records: ChatMessageRecord[] }>();
  const pageStore = new Map<string, { meta: PageMeta; body: string }>(
    Object.entries(opts?.initialPages ?? {})
  );
  const updatePageCalls: { id: string; patch: Record<string, unknown> }[] = [];

  setMizeClient({
    ...tauriClient,
    listPages: async () => ({
      pages: Array.from(pageStore.values()).map((p) => p.meta),
      trash: [],
    }),
    getPage: async (id) => {
      const p = pageStore.get(id);
      if (!p) throw new Error(`Missing page ${id}`);
      return {
        meta: {
          ...p.meta,
          created: "2026-11-30T00:00:00Z",
        },
        body: p.body,
      };
    },
    updatePage: async (id, patch) => {
      updatePageCalls.push({ id, patch: patch as Record<string, unknown> });
      const p = pageStore.get(id);
      if (!p) throw new Error(`Missing page ${id}`);
      const nextMeta: PageMeta = {
        ...p.meta,
        ...(typeof patch.title === "string" ? { title: patch.title } : {}),
        updated: "2026-11-30T00:01:00Z",
      };
      const nextBody = typeof patch.body === "string" ? patch.body : p.body;
      pageStore.set(id, { meta: nextMeta, body: nextBody });
      return nextMeta;
    },
    listChatSessions: async (ctx) =>
      Array.from(db.values())
        .map((x) => x.summary)
        .filter((s) => (ctx ? s.contextKey === ctx : true)),
    loadChatSession: async (sid) => db.get(sid)?.records ?? [],
    saveChatSession: async (sid, contextKey, title, records) => {
      const defaultSave = async () => {
        if (records.length === 0) {
          db.delete(sid);
          return null;
        }
        const prev = db.get(sid)?.summary;
        const summary: ChatSessionSummary = {
          id: sid,
          contextKey,
          title,
          messageCount: records.length,
          createdAt: prev?.createdAt ?? "2026-11-30T00:00:00Z",
          updatedAt: new Date().toISOString(),
        };
        db.set(sid, { summary, records });
        return summary;
      };
      if (opts?.onSave) {
        return opts.onSave(sid, contextKey, title, records, defaultSave);
      }
      return defaultSave();
    },
    deleteChatSession: async (sid) => {
      db.delete(sid);
    },
    startAiChat: async (req, onEvent) => {
      const sid = req.sessionId ?? "default";
      let resolveDone!: () => void;
      const done = new Promise<void>((res) => {
        resolveDone = res;
      });
      const entry: DeferredStream = {
        emit: (ev) => onEvent(ev),
        finish: () => resolveDone(),
        aborted: false,
      };
      streams.set(sid, entry);
      return {
        abort: () => {
          entry.aborted = true;
          resolveDone();
        },
        done,
      };
    },
  });

  return { streams, db, pageStore, updatePageCalls };
}

afterEach(() => {
  useChatRuntime.getState().resetRuntimeForTests();
  editorRemote.setBody = null;
  editorRemote.setTitle = null;
  usePages.setState({ pages: {}, trash: [], currentId: null, loading: false, error: null });
  resetMizeClient();
});

describe("useChatRuntime background streaming & persistence", () => {
  it("keeps streaming Session A in background when switching conversations or unmounting panel", async () => {
    const { streams } = createFakeChatBackend();
    const runtime = useChatRuntime.getState();

    runtime.ensureSession("sess-a", "page-1", { hydrated: true, messages: [], input: "" });
    runtime.setActiveSessionForThread("page-1", "sess-a", "page-1");

    const pA = runtime.sendMessage({
      sessionId: "sess-a",
      contextKey: "page-1",
      content: "Tóm tắt Unit 6",
      body: { pageId: "page-1", includeTree: true, includePageImages: true, sessionId: "sess-a" },
    });

    await vi.waitFor(() => expect(streams.has("sess-a")).toBe(true));
    streams.get("sess-a")!.emit({ type: "text-delta", delta: "Đang xử lý " });
    expect(hasActiveAiStreams(useChatRuntime.getState().sessions)).toBe(true);

    // Switch active thread / open another conversation while sess-a continues running
    runtime.ensureSession("sess-b", "page-1", { hydrated: true, messages: [], input: "nháp B" });
    runtime.setActiveSessionForThread("page-1", "sess-b", "page-1");

    // Background delta & completion arrive for sess-a after switch
    streams.get("sess-a")!.emit({ type: "text-delta", delta: "hoàn chỉnh." });
    streams.get("sess-a")!.emit({ type: "done", messageId: "msg-a1" });
    streams.get("sess-a")!.finish();
    await pA;

    const sessA = useChatRuntime.getState().sessions["sess-a"];
    expect(sessA.status).toBe("ready");
    expect(sessA.messages).toHaveLength(2);
    expect(sessA.messages[1].content).toBe("Đang xử lý hoàn chỉnh.");
    expect(useChatRuntime.getState().sessions["sess-b"].input).toBe("nháp B");
    expect(hasActiveAiStreams(useChatRuntime.getState().sessions)).toBe(false);

    // Verify SQLite/storage persisted the completed background response
    const savedA = await loadSessionMessages("sess-a");
    expect(savedA).toHaveLength(2);
    expect(savedA[1].content).toBe("Đang xử lý hoàn chỉnh.");
  });

  it("aborts only target session on stopSession and preserves partial reply", async () => {
    const { streams } = createFakeChatBackend();
    const runtime = useChatRuntime.getState();

    runtime.ensureSession("sess-1", "page-1", { hydrated: true });
    runtime.ensureSession("sess-2", "page-2", { hydrated: true });

    const p1 = runtime.sendMessage({
      sessionId: "sess-1",
      contextKey: "page-1",
      content: "Câu 1",
      body: { pageId: "page-1", sessionId: "sess-1" },
    });
    const p2 = runtime.sendMessage({
      sessionId: "sess-2",
      contextKey: "page-2",
      content: "Câu 2",
      body: { pageId: "page-2", sessionId: "sess-2" },
    });

    await vi.waitFor(() => expect(streams.has("sess-1") && streams.has("sess-2")).toBe(true));

    streams.get("sess-1")!.emit({ type: "text-delta", delta: "Một nửa" });
    streams.get("sess-2")!.emit({ type: "text-delta", delta: "Vẫn chạy" });

    useChatRuntime.getState().stopSession("sess-1");
    await p1;

    expect(streams.get("sess-1")!.aborted).toBe(true);
    expect(streams.get("sess-2")!.aborted).toBe(false);
    expect(isSessionBusy(useChatRuntime.getState().sessions["sess-1"])).toBe(false);
    expect(isSessionBusy(useChatRuntime.getState().sessions["sess-2"])).toBe(true);
    expect(useChatRuntime.getState().sessions["sess-1"].messages[1].content).toBe("Một nửa");

    streams.get("sess-2")!.emit({ type: "done", messageId: "m2" });
    streams.get("sess-2")!.finish();
    await p2;
    expect(useChatRuntime.getState().sessions["sess-2"].status).toBe("ready");
  });

  it("aborts stream and cleans storage when reverting back to the first message", async () => {
    const { streams, db } = createFakeChatBackend();
    const runtime = useChatRuntime.getState();
    runtime.ensureSession("sess-rev", "page-1", { hydrated: true });

    const p = runtime.sendMessage({
      sessionId: "sess-rev",
      contextKey: "page-1",
      content: "Prompt sai",
      body: { pageId: "page-1", sessionId: "sess-rev" },
    });
    await vi.waitFor(() => expect(streams.has("sess-rev")).toBe(true));
    streams.get("sess-rev")!.emit({ type: "text-delta", delta: "Đang viết..." });

    const summary = await useChatRuntime
      .getState()
      .revertSession("sess-rev", "page-1", [], "Prompt sửa lại");
    await p;

    expect(streams.get("sess-rev")!.aborted).toBe(true);
    expect(summary).toBeNull();
    expect(db.has("sess-rev")).toBe(false);
    const cur = useChatRuntime.getState().sessions["sess-rev"];
    expect(cur.messages).toEqual([]);
    expect(cur.input).toBe("Prompt sửa lại");
    expect(cur.status).toBe("ready");
  });

  it("applies assistant tool effects (editorRemote sync, createSubPage card, rename, moveToTrash) after completion", async () => {
    const parentMeta = makePageMeta("page-parent", "Parent Note");
    const targetMeta = makePageMeta("page-1", "Current Note", "page-parent");
    const { streams, updatePageCalls } = createFakeChatBackend({
      initialPages: {
        "page-parent": { meta: parentMeta, body: "Intro line" },
        "page-1": { meta: targetMeta, body: "Initial" },
      },
    });

    const setBodySpy = vi.fn();
    const setTitleSpy = vi.fn();
    editorRemote.setBody = setBodySpy;
    editorRemote.setTitle = setTitleSpy;
    usePages.setState({
      pages: { "page-parent": parentMeta, "page-1": targetMeta },
      currentId: "page-1",
    });

    const runtime = useChatRuntime.getState();
    runtime.ensureSession("sess-tools", "page-1", { hydrated: true });
    const p = runtime.sendMessage({
      sessionId: "sess-tools",
      contextKey: "page-1",
      content: "Cập nhật trang và tạo trang con",
      body: { pageId: "page-1", sessionId: "sess-tools" },
    });

    await vi.waitFor(() => expect(streams.has("sess-tools")).toBe(true));
    const s = streams.get("sess-tools")!;

    s.emit({
      type: "tool-call",
      toolCallId: "tc-upd",
      toolName: "updateContent",
      args: {},
    });
    s.emit({
      type: "tool-result",
      toolCallId: "tc-upd",
      toolName: "updateContent",
      result: { meta: { id: "page-1", title: "Current Note" }, body: "Updated body" },
    });

    s.emit({
      type: "tool-call",
      toolCallId: "tc-img-append",
      toolName: "saveDocumentImageToPage",
      args: {},
    });
    s.emit({
      type: "tool-result",
      toolCallId: "tc-img-append",
      toolName: "saveDocumentImageToPage",
      result: { pageId: "page-1", fileName: "fig.png", appended: true, body: "With image" },
    });

    s.emit({
      type: "tool-call",
      toolCallId: "tc-img-saveonly",
      toolName: "saveDocumentImageToPage",
      args: {},
    });
    s.emit({
      type: "tool-result",
      toolCallId: "tc-img-saveonly",
      toolName: "saveDocumentImageToPage",
      result: { pageId: "page-1", fileName: "raw.png", appended: false, body: "Should not overwrite" },
    });

    s.emit({
      type: "tool-call",
      toolCallId: "tc-sub",
      toolName: "createSubPage",
      args: {},
    });
    s.emit({
      type: "tool-result",
      toolCallId: "tc-sub",
      toolName: "createSubPage",
      result: { id: "child-9", parentId: "page-parent", title: "Child Note" },
    });

    s.emit({
      type: "tool-call",
      toolCallId: "tc-ren",
      toolName: "renamePage",
      args: {},
    });
    s.emit({
      type: "tool-result",
      toolCallId: "tc-ren",
      toolName: "renamePage",
      result: { id: "page-1", title: "Renamed Current Note" },
    });

    s.emit({
      type: "tool-call",
      toolCallId: "tc-trash",
      toolName: "moveToTrash",
      args: {},
    });
    s.emit({
      type: "tool-result",
      toolCallId: "tc-trash",
      toolName: "moveToTrash",
      result: { id: "page-1", deletedFrom: "page-parent" },
    });

    s.emit({ type: "done", messageId: "msg-tools" });
    s.finish();
    await p;

    expect(setBodySpy).toHaveBeenCalledTimes(3);
    expect(setBodySpy).toHaveBeenNthCalledWith(1, "Updated body");
    expect(setBodySpy).toHaveBeenNthCalledWith(2, "With image");
    expect(setBodySpy).toHaveBeenNthCalledWith(3, "Intro line\n\n[[page:child-9|Child Note]]\n");
    expect(setTitleSpy).toHaveBeenCalledWith("Renamed Current Note");
    expect(updatePageCalls).toEqual([
      {
        id: "page-parent",
        patch: { body: "Intro line\n\n[[page:child-9|Child Note]]\n" },
      },
    ]);
    expect(usePages.getState().currentId).toBe("page-parent");
  });

  it("preserves subpage card in open editor when createSubPage precedes updateContent on the same page", async () => {
    const openMeta = makePageMeta("page-1", "Open Parent");
    const { streams, pageStore, updatePageCalls } = createFakeChatBackend({
      initialPages: {
        "page-1": { meta: openMeta, body: "Old body" },
      },
    });

    const setBodySpy = vi.fn();
    editorRemote.setBody = setBodySpy;
    usePages.setState({ pages: { "page-1": openMeta }, currentId: "page-1" });

    const runtime = useChatRuntime.getState();
    runtime.ensureSession("sess-sub-order", "page-1", { hydrated: true });
    const p = runtime.sendMessage({
      sessionId: "sess-sub-order",
      contextKey: "page-1",
      content: "Tạo trang con và viết lại trang cha",
      body: { pageId: "page-1", sessionId: "sess-sub-order" },
    });

    await vi.waitFor(() => expect(streams.has("sess-sub-order")).toBe(true));
    const s = streams.get("sess-sub-order")!;

    // Step 0: createSubPage happens first
    s.emit({
      type: "tool-call",
      toolCallId: "tc-sub-1",
      toolName: "createSubPage",
      args: {},
    });
    s.emit({
      type: "tool-result",
      toolCallId: "tc-sub-1",
      toolName: "createSubPage",
      result: { id: "sub-1", parentId: "page-1", title: "Sub Note" },
    });

    // Step 1: updateContent updates parent body cleanly on backend (without [[page:...]] line)
    pageStore.set("page-1", { meta: openMeta, body: "Rewritten body" });
    s.emit({
      type: "tool-call",
      toolCallId: "tc-upd-1",
      toolName: "updateContent",
      args: {},
    });
    s.emit({
      type: "tool-result",
      toolCallId: "tc-upd-1",
      toolName: "updateContent",
      result: { meta: { id: "page-1", title: "Open Parent" }, body: "Rewritten body" },
    });

    s.emit({ type: "done", messageId: "m-order" });
    s.finish();
    await p;

    expect(updatePageCalls).toEqual([
      {
        id: "page-1",
        patch: { body: "Rewritten body\n\n[[page:sub-1|Sub Note]]\n" },
      },
    ]);
    expect(setBodySpy).toHaveBeenCalledTimes(2);
    expect(setBodySpy).toHaveBeenNthCalledWith(1, "Rewritten body");
    expect(setBodySpy).toHaveBeenNthCalledWith(2, "Rewritten body\n\n[[page:sub-1|Sub Note]]\n");
  });

  it("handles SSE error event cleanly and recovers via reloadSession", async () => {
    const { streams } = createFakeChatBackend();
    const runtime = useChatRuntime.getState();
    runtime.ensureSession("sess-err", "page-1", { hydrated: true });

    const p1 = runtime.sendMessage({
      sessionId: "sess-err",
      contextKey: "page-1",
      content: "Hỏi khi mạng lỗi",
      body: { pageId: "page-1", sessionId: "sess-err" },
    });

    await vi.waitFor(() => expect(streams.has("sess-err")).toBe(true));
    const s1 = streams.get("sess-err")!;
    s1.emit({ type: "text-delta", delta: "Dở dang..." });
    s1.emit({ type: "error", message: "API quota exceeded" });
    s1.finish();
    await p1;

    const failed = useChatRuntime.getState().sessions["sess-err"];
    expect(failed.status).toBe("error");
    expect(failed.error).toBe("API quota exceeded");
    expect(failed.messages[0].content).toBe("Hỏi khi mạng lỗi");

    const p2 = useChatRuntime.getState().reloadSession({
      sessionId: "sess-err",
      contextKey: "page-1",
      body: { pageId: "page-1", sessionId: "sess-err" },
    });
    await vi.waitFor(() => expect(streams.get("sess-err")).not.toBe(s1));
    const s2 = streams.get("sess-err")!;
    s2.emit({ type: "text-delta", delta: "Trả lời thành công." });
    s2.emit({ type: "done", messageId: "m-ok" });
    s2.finish();
    await p2;

    const recovered = useChatRuntime.getState().sessions["sess-err"];
    expect(recovered.status).toBe("ready");
    expect(recovered.error).toBeUndefined();
    expect(recovered.messages).toHaveLength(2);
    expect(recovered.messages[1].content).toBe("Trả lời thành công.");
  });

  it("keeps hydrated=false when typing into an unhydrated session, stores revert state, tracks concurrent summaries, and deletes cleanly", async () => {
    const { streams, db } = createFakeChatBackend();
    const runtime = useChatRuntime.getState();

    runtime.setSessionInput("unloaded-sess", "page-1", "nháp chưa load");
    expect(useChatRuntime.getState().sessions["unloaded-sess"]?.hydrated).toBe(false);

    runtime.markToolsUndone(["tc-1", "tc-2"]);
    expect(useChatRuntime.getState().undoneToolCallIds).toEqual({ "tc-1": true, "tc-2": true });
    runtime.unmarkToolsUndone(["tc-1"]);
    expect(useChatRuntime.getState().undoneToolCallIds).toEqual({ "tc-2": true });

    runtime.setRevertBackup({
      sessionId: "sess-c1",
      contextKey: "page-1",
      previousMessages: [{ id: "u1", role: "user", content: "old" }],
    });
    expect(useChatRuntime.getState().revertBackups["sess-c1"]?.sessionId).toBe("sess-c1");

    runtime.ensureSession("sess-c1", "page-1", { hydrated: true });
    runtime.ensureSession("sess-c2", "page-2", { hydrated: true });
    const p1 = runtime.sendMessage({
      sessionId: "sess-c1",
      contextKey: "page-1",
      content: "Song song 1",
      body: { pageId: "page-1", sessionId: "sess-c1" },
    });
    const p2 = runtime.sendMessage({
      sessionId: "sess-c2",
      contextKey: "page-2",
      content: "Song song 2",
      body: { pageId: "page-2", sessionId: "sess-c2" },
    });

    await vi.waitFor(() => expect(streams.has("sess-c1") && streams.has("sess-c2")).toBe(true));
    streams.get("sess-c1")!.emit({ type: "done", messageId: "mc1" });
    streams.get("sess-c1")!.finish();
    streams.get("sess-c2")!.emit({ type: "done", messageId: "mc2" });
    streams.get("sess-c2")!.finish();
    await Promise.all([p1, p2]);

    const { summaryChanges } = useChatRuntime.getState();
    expect(summaryChanges["sess-c1"]?.summary?.id).toBe("sess-c1");
    expect(summaryChanges["sess-c2"]?.summary?.id).toBe("sess-c2");

    // Start new stream on sess-c1 and immediately deleteSessionRuntime
    const prevStream = streams.get("sess-c1");
    const pDel = useChatRuntime.getState().sendMessage({
      sessionId: "sess-c1",
      contextKey: "page-1",
      content: "Sắp xóa",
      body: { pageId: "page-1", sessionId: "sess-c1" },
    });
    await vi.waitFor(() => expect(streams.get("sess-c1")).not.toBe(prevStream));
    const sLive = streams.get("sess-c1")!;
    await useChatRuntime.getState().deleteSessionRuntime("sess-c1");
    await pDel;

    expect(sLive.aborted).toBe(true);
    expect(db.has("sess-c1")).toBe(false);
    expect(useChatRuntime.getState().sessions["sess-c1"]).toBeUndefined();
    expect(useChatRuntime.getState().summaryChanges["sess-c1"]?.summary).toBeNull();
  });

  it("serializes SQLite persistence writes per session so slow writes cannot reorder", async () => {
    const order: string[] = [];
    let releaseFirstSave!: () => void;
    let callCount = 0;

    createFakeChatBackend({
      onSave: async (_sid, _ctx, _title, records, defaultSave) => {
        callCount += 1;
        const myCall = callCount;
        order.push(`start-${myCall}-len${records.length}`);
        if (myCall === 1) {
          await new Promise<void>((res) => {
            releaseFirstSave = res;
          });
        }
        const res = await defaultSave();
        order.push(`end-${myCall}-len${records.length}`);
        return res;
      },
    });

    const runtime = useChatRuntime.getState();
    runtime.ensureSession("sess-seq", "page-1", { hydrated: true });

    const pSend = runtime.sendMessage({
      sessionId: "sess-seq",
      contextKey: "page-1",
      content: "Tin thứ 1",
      body: { pageId: "page-1", sessionId: "sess-seq" },
    });

    await vi.waitFor(() => expect(order).toEqual(["start-1-len1"]));

    // Trigger revert to empty while first save is still in-flight
    const pRev = runtime.revertSession("sess-seq", "page-1", [], "Tin thứ 1");
    // Second save must wait for first save to finish
    await Promise.resolve();
    expect(order).toEqual(["start-1-len1"]);

    releaseFirstSave();
    await Promise.all([pSend, pRev]);

    expect(order).toEqual(["start-1-len1", "end-1-len1", "start-2-len0", "end-2-len0"]);
    expect(await loadSessionMessages("sess-seq")).toEqual([]);
  });

  it("evicts oldest unpinned idle sessions past MAX_CACHED_IDLE_SESSIONS while keeping pinned & streaming sessions", async () => {
    const { streams } = createFakeChatBackend();
    const runtime = useChatRuntime.getState();

    runtime.ensureSession("pinned-sess", "page-p", { hydrated: true });
    runtime.setActiveSessionForThread("page-p", "pinned-sess", "page-p");

    runtime.ensureSession("busy-sess", "page-b", { hydrated: true });
    const pBusy = runtime.sendMessage({
      sessionId: "busy-sess",
      contextKey: "page-b",
      content: "Đang chạy",
      body: { pageId: "page-b", sessionId: "busy-sess" },
    });
    await vi.waitFor(() => expect(streams.has("busy-sess")).toBe(true));

    let tick = 1000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => ++tick);
    try {
      const totalIdle = MAX_CACHED_IDLE_SESSIONS + 5;
      for (let i = 0; i < totalIdle; i++) {
        useChatRuntime.getState().ensureSession(`idle-${i}`, "page-i", { hydrated: true });
      }
    } finally {
      nowSpy.mockRestore();
    }

    const keys = Object.keys(useChatRuntime.getState().sessions);
    expect(keys).toContain("pinned-sess");
    expect(keys).toContain("busy-sess");
    expect(keys).not.toContain("idle-0");
    expect(keys).not.toContain("idle-4");
    expect(keys).toContain(`idle-${MAX_CACHED_IDLE_SESSIONS + 4}`);

    const idleKeys = keys.filter((k) => k.startsWith("idle-"));
    expect(idleKeys).toHaveLength(MAX_CACHED_IDLE_SESSIONS);

    useChatRuntime.getState().stopSession("busy-sess");
    await pBusy;
  });

  it("keeps assistant message id stable across done and skips compactContext in applyAssistantToolEffects", async () => {
    const { streams } = createFakeChatBackend();
    const origRefresh = usePages.getState().refresh;
    const refreshSpy = vi.fn().mockResolvedValue(undefined);
    usePages.setState({ refresh: refreshSpy });

    try {
      const runtime = useChatRuntime.getState();
      runtime.ensureSession("sess-stable", "page-1", { hydrated: true });
      const p = runtime.sendMessage({
        sessionId: "sess-stable",
        contextKey: "page-1",
        content: "Tác vụ dài",
        body: { pageId: "page-1", sessionId: "sess-stable" },
      });

      await vi.waitFor(() => expect(streams.has("sess-stable")).toBe(true));
      const s = streams.get("sess-stable")!;
      s.emit({
        type: "tool-call",
        toolCallId: "cmp-1",
        toolName: "compactContext",
        args: { attempt: 1, maxAttempts: 2 },
      });
      const streamingId = useChatRuntime.getState().sessions["sess-stable"]?.messages[1]?.id;
      expect(streamingId).toBeTruthy();

      s.emit({
        type: "tool-result",
        toolCallId: "cmp-1",
        toolName: "compactContext",
        result: { compacted: true, attempt: 1, maxAttempts: 2, savedImagesCount: 5 },
      });
      s.emit({ type: "text-delta", delta: "Xong hết." });
      s.emit({ type: "done", messageId: "msg_backend_99" });
      s.finish();
      await p;

      const finalMsg = useChatRuntime.getState().sessions["sess-stable"]?.messages[1];
      expect(finalMsg?.id).toBe(streamingId);
      expect(finalMsg?.content).toBe("Xong hết.");
      expect(refreshSpy).not.toHaveBeenCalled();
    } finally {
      usePages.setState({ refresh: origRefresh });
    }
  });

  it("syncs updateContent to open editor immediately on tool-result before done without duplicating at done", async () => {
    const openMeta = makePageMeta("page-1", "Unit 6");
    const { streams } = createFakeChatBackend({
      initialPages: {
        "page-1": { meta: openMeta, body: "Before" },
      },
    });
    const setBodySpy = vi.fn();
    editorRemote.setBody = setBodySpy;
    usePages.setState({ pages: { "page-1": openMeta }, currentId: "page-1" });

    const runtime = useChatRuntime.getState();
    runtime.ensureSession("sess-live-sync", "page-1", { hydrated: true });
    const p = runtime.sendMessage({
      sessionId: "sess-live-sync",
      contextKey: "page-1",
      content: "Chèn hình ngay",
      body: { pageId: "page-1", sessionId: "sess-live-sync" },
    });

    await vi.waitFor(() => expect(streams.has("sess-live-sync")).toBe(true));
    const s = streams.get("sess-live-sync")!;

    s.emit({
      type: "tool-call",
      toolCallId: "tc-live-upd",
      toolName: "updateContent",
      args: { _streaming: true, _streamingBytes: 2048 },
    });
    s.emit({
      type: "tool-result",
      toolCallId: "tc-live-upd",
      toolName: "updateContent",
      result: { meta: { id: "page-1", title: "Unit 6" }, body: "Live updated with 13 images" },
    });

    await vi.waitFor(() => expect(setBodySpy).toHaveBeenCalledTimes(1));
    expect(setBodySpy).toHaveBeenCalledWith("Live updated with 13 images");

    s.emit({ type: "text-delta", delta: "Xong rồi nhé!" });
    s.emit({ type: "done", messageId: "m-live-done" });
    s.finish();
    await p;

    expect(setBodySpy).toHaveBeenCalledTimes(1);
  });

  it("refreshes the page tree immediately when renamePage affects a non-current page", async () => {
    const p1 = makePageMeta("page-1", "Current Page");
    const p2 = makePageMeta("page-2", "Other Page");
    const { streams } = createFakeChatBackend({
      initialPages: {
        "page-1": { meta: p1, body: "B1" },
        "page-2": { meta: p2, body: "B2" },
      },
    });
    const setTitleSpy = vi.fn();
    editorRemote.setTitle = setTitleSpy;
    const origRefresh = usePages.getState().refresh;
    const refreshSpy = vi.fn().mockResolvedValue(undefined);
    usePages.setState({
      pages: { "page-1": p1, "page-2": p2 },
      currentId: "page-1",
      refresh: refreshSpy,
    });

    try {
      const runtime = useChatRuntime.getState();
      runtime.ensureSession("sess-rename-other", "page-1", { hydrated: true });
      const p = runtime.sendMessage({
        sessionId: "sess-rename-other",
        contextKey: "page-1",
        content: "Đổi tên trang phụ",
        body: { pageId: "page-1", sessionId: "sess-rename-other" },
      });

      await vi.waitFor(() => expect(streams.has("sess-rename-other")).toBe(true));
      const s = streams.get("sess-rename-other")!;

      s.emit({
        type: "tool-call",
        toolCallId: "tc-ren",
        toolName: "renamePage",
        args: { pageId: "page-2", newTitle: "Renamed Other" },
      });
      s.emit({
        type: "tool-result",
        toolCallId: "tc-ren",
        toolName: "renamePage",
        result: { id: "page-2", title: "Renamed Other" },
      });

      await vi.waitFor(() => expect(refreshSpy).toHaveBeenCalledTimes(1));
      expect(setTitleSpy).not.toHaveBeenCalled();

      s.emit({ type: "done", messageId: "m-ren-done" });
      s.finish();
      await p;

      expect(refreshSpy).toHaveBeenCalledTimes(1);
    } finally {
      usePages.setState({ refresh: origRefresh });
    }
  });

  it("applies distinct disambiguated rounds sequentially in useChatRuntime", async () => {
    const openMeta = makePageMeta("page-1", "Unit 6");
    const { streams } = createFakeChatBackend({
      initialPages: { "page-1": { meta: openMeta, body: "Initial" } },
    });
    const setBodySpy = vi.fn();
    editorRemote.setBody = setBodySpy;
    usePages.setState({ pages: { "page-1": openMeta }, currentId: "page-1" });

    const runtime = useChatRuntime.getState();
    runtime.ensureSession("sess-multi-round", "page-1", { hydrated: true });
    const p = runtime.sendMessage({
      sessionId: "sess-multi-round",
      contextKey: "page-1",
      content: "Cập nhật 2 vòng",
      body: { pageId: "page-1", sessionId: "sess-multi-round" },
    });

    await vi.waitFor(() => expect(streams.has("sess-multi-round")).toBe(true));
    const s = streams.get("sess-multi-round")!;

    s.emit({
      type: "tool-call",
      toolCallId: "call_1",
      toolName: "updateContent",
      args: { pageId: "page-1" },
    });
    s.emit({
      type: "tool-result",
      toolCallId: "call_1",
      toolName: "updateContent",
      result: { meta: { id: "page-1", title: "Unit 6" }, body: "Round 1" },
    });
    s.emit({
      type: "tool-call",
      toolCallId: "call_1__r2",
      toolName: "updateContent",
      args: { pageId: "page-1" },
    });
    s.emit({
      type: "tool-result",
      toolCallId: "call_1__r2",
      toolName: "updateContent",
      result: { meta: { id: "page-1", title: "Unit 6" }, body: "Round 2" },
    });

    await vi.waitFor(() => expect(setBodySpy).toHaveBeenCalledTimes(2));
    expect(setBodySpy).toHaveBeenNthCalledWith(1, "Round 1");
    expect(setBodySpy).toHaveBeenNthCalledWith(2, "Round 2");

    s.emit({ type: "done", messageId: "m-multi-done" });
    s.finish();
    await p;

    expect(setBodySpy).toHaveBeenCalledTimes(2);
  });

  it("lets an already-committed tool-result finish syncing editor body after stopSession", async () => {
    const openMeta = makePageMeta("page-1", "Unit 6");
    const { streams } = createFakeChatBackend({
      initialPages: { "page-1": { meta: openMeta, body: "Before stop" } },
    });
    const setBodySpy = vi.fn();
    editorRemote.setBody = setBodySpy;
    usePages.setState({ pages: { "page-1": openMeta }, currentId: "page-1" });

    const runtime = useChatRuntime.getState();
    runtime.ensureSession("sess-stop-sync", "page-1", { hydrated: true });
    const p = runtime.sendMessage({
      sessionId: "sess-stop-sync",
      contextKey: "page-1",
      content: "Cập nhật rồi dừng",
      body: { pageId: "page-1", sessionId: "sess-stop-sync" },
    });

    await vi.waitFor(() => expect(streams.has("sess-stop-sync")).toBe(true));
    const s = streams.get("sess-stop-sync")!;

    s.emit({
      type: "tool-call",
      toolCallId: "tc-stop-upd",
      toolName: "updateContent",
      args: { pageId: "page-1" },
    });
    s.emit({
      type: "tool-result",
      toolCallId: "tc-stop-upd",
      toolName: "updateContent",
      result: { meta: { id: "page-1", title: "Unit 6" }, body: "Committed before stop" },
    });

    runtime.stopSession("sess-stop-sync");
    await runtime.waitForSessionEffects("sess-stop-sync");
    await p;

    expect(setBodySpy).toHaveBeenCalledTimes(1);
    expect(setBodySpy).toHaveBeenCalledWith("Committed before stop");
    expect(useChatRuntime.getState().sessions["sess-stop-sync"]?.status).toBe("ready");
  });
});

describe("computeRevertPlan pure revert helper", () => {
  it("handles valid, invalid, multi-edit page restore, and already-undone cases", () => {
    const msgs: ChatUiMessage[] = [
      { id: "u0", role: "user", content: "Hỏi ban đầu", parts: [{ type: "text", text: "Hỏi ban đầu" }] },
      { id: "a0", role: "assistant", content: "Đáp 0", parts: [{ type: "text", text: "Đáp 0" }] },
      { id: "u1", role: "user", content: "Sửa giúp ghi chú", parts: [{ type: "text", text: "Sửa giúp ghi chú" }] },
      {
        id: "a1",
        role: "assistant",
        content: "",
        parts: [
          {
            type: "tool-invocation",
            toolInvocation: {
              state: "result",
              step: 0,
              toolCallId: "tc-1",
              toolName: "updateContent",
              args: {},
              result: {
                meta: { id: "p1", title: "Note 1" },
                body: "v2",
                prevBody: "v1-earliest",
              },
            },
          },
          {
            type: "tool-invocation",
            toolInvocation: {
              state: "result",
              step: 1,
              toolCallId: "tc-2",
              toolName: "saveDocumentImageToPage",
              args: {},
              result: {
                pageId: "p1",
                appended: true,
                body: "v3",
                prevBody: "v2",
              },
            },
          },
          {
            type: "tool-invocation",
            toolInvocation: {
              state: "result",
              step: 2,
              toolCallId: "tc-3-save-only",
              toolName: "saveDocumentImageToPage",
              args: {},
              result: {
                pageId: "p2",
                appended: false,
                prevBody: "should-ignore",
              },
            },
          },
        ],
      },
    ];

    expect(computeRevertPlan(msgs, -1)).toBeNull();
    expect(computeRevertPlan(msgs, 1)).toBeNull();
    expect(computeRevertPlan(msgs, 99)).toBeNull();

    const planNormal = computeRevertPlan(msgs.slice(0, 2), 0);
    expect(planNormal).toEqual({
      targetIndex: 0,
      keptMessages: [],
      removedMessages: msgs.slice(0, 2),
      restoredInput: "Hỏi ban đầu",
      pageRestores: [],
      actions: [],
      hasMutations: false,
    });

    const planWithEdits = computeRevertPlan(msgs, 2);
    expect(planWithEdits?.keptMessages.map((m) => m.id)).toEqual(["u0", "a0"]);
    expect(planWithEdits?.restoredInput).toBe("Sửa giúp ghi chú");
    expect(planWithEdits?.pageRestores).toEqual([
      {
        pageId: "p1",
        pageTitle: "Note 1",
        prevBody: "v1-earliest",
        toolCallIds: ["tc-1", "tc-2"],
      },
    ]);

    const skipUndone = computeRevertPlan(msgs, 2, new Set(["tc-1"]));
    expect(skipUndone?.pageRestores).toEqual([
      {
        pageId: "p1",
        pageTitle: undefined,
        prevBody: "v2",
        toolCallIds: ["tc-2"],
      },
    ]);
  });

  it("attaches clientTime and activeReminders to startAiChat request and refreshes tasks/notifications when task tools succeed", async () => {
    const capturedRequests: Array<Record<string, unknown>> = [];
    const listTasksCalls = vi.fn(async () => []);
    const snapshotCalls = vi.fn(async () => ({
      unread: [],
      missedPopup: [],
      scheduled: [],
    }));
    let emitStream!: (ev: AiStreamEvent) => void;
    let finishStream!: () => void;

    setMizeClient({
      ...tauriClient,
      listPages: async () => ({ pages: [], trash: [] }),
      listChatSessions: async () => [],
      loadChatSession: async () => [],
      saveChatSession: async () => null,
      listTasks: listTasksCalls,
      getNotificationSnapshot: snapshotCalls,
      startAiChat: async (req, onEvent) => {
        capturedRequests.push(req as unknown as Record<string, unknown>);
        emitStream = onEvent;
        const done = new Promise<void>((res) => {
          finishStream = res;
        });
        return {
          abort: () => finishStream(),
          done,
        };
      },
    });

    const runtime = useChatRuntime.getState();
    runtime.ensureSession("sess-task", "__none__", { hydrated: true, messages: [], input: "" });
    const sendPromise = runtime.sendMessage({
      sessionId: "sess-task",
      contextKey: "__none__",
      content: "Dời việc này sang 15:00",
      body: {
        pageId: null,
        includeTree: true,
        includePageImages: false,
        sessionId: "sess-task",
        activeReminders: [
          {
            id: "rem_1",
            title: "Nộp báo cáo",
            fireAt: "2026-12-01T02:00:00.000Z",
            targetKind: "task",
            targetId: "t1",
          },
        ],
      },
    });

    await vi.waitFor(() => expect(capturedRequests).toHaveLength(1));
    expect(capturedRequests[0].clientTime).toMatchObject({
      localDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      localTime: expect.stringMatching(/^\d{2}:\d{2}$/),
      utcOffsetMinutes: expect.any(Number),
    });
    expect(capturedRequests[0].activeReminders).toEqual([
      {
        id: "rem_1",
        title: "Nộp báo cáo",
        fireAt: "2026-12-01T02:00:00.000Z",
        targetKind: "task",
        targetId: "t1",
      },
    ]);

    emitStream({
      type: "tool-result",
      toolCallId: "call_1",
      toolName: "createTask",
      result: { action: "create", task: { id: "t2", title: "Việc mới" } },
    });
    emitStream({
      type: "tool-result",
      toolCallId: "call_2",
      toolName: "deleteTask",
      result: { needsConfirm: true, preview: { id: "t1", title: "Cũ" } },
    });
    emitStream({
      type: "tool-result",
      toolCallId: "call_3",
      toolName: "rescheduleTasks",
      result: { action: "reschedule", targetDate: "2026-12-02", count: 1, updated: [{ id: "t1" }] },
    });
    emitStream({ type: "done", messageId: "asst_1" });
    finishStream();
    await sendPromise;

    expect(listTasksCalls).toHaveBeenCalledTimes(2);
    expect(snapshotCalls).toHaveBeenCalledTimes(2);
    useTasks.setState({ tasks: [], loading: false, error: null });
    useNotifications.setState({ unread: [], missedPopup: [], scheduled: [], aiThreadOpen: false, aiPreviewDismissed: false });
  });

  it("ignores proposal:true tool results during stream effects and tracks proposalDecisions cleanly", async () => {
    const listTasksCalls = vi.fn(async () => []);
    const listPagesCalls = vi.fn(async () => ({ pages: [], trash: [] }));
    let emitStream!: (ev: AiStreamEvent) => void;
    let finishStream!: () => void;

    setMizeClient({
      ...tauriClient,
      listPages: listPagesCalls,
      listChatSessions: async () => [],
      loadChatSession: async () => [],
      saveChatSession: async () => null,
      listTasks: listTasksCalls,
      startAiChat: async (_req, onEvent) => {
        emitStream = onEvent;
        const done = new Promise<void>((res) => {
          finishStream = res;
        });
        return { abort: () => finishStream(), done };
      },
    });

    const runtime = useChatRuntime.getState();
    runtime.setProposalDecision("prop_call", { status: "rejected" });
    expect(useChatRuntime.getState().proposalDecisions.prop_call).toEqual({
      status: "rejected",
    });

    runtime.ensureSession("sess-prop", "__none__", { hydrated: true, messages: [], input: "" });
    const sendPromise = runtime.sendMessage({
      sessionId: "sess-prop",
      contextKey: "__none__",
      content: "Sắp lịch hôm nay",
      body: { pageId: null, includeTree: true, includePageImages: false, sessionId: "sess-prop" },
    });
    await vi.waitFor(() => expect(emitStream).toBeTypeOf("function"));

    emitStream({
      type: "tool-result",
      toolCallId: "prop_call",
      toolName: "proposeTaskPlan",
      result: { proposal: true, kind: "taskPlan", summary: "Sắp lịch", items: [] },
    });
    emitStream({
      type: "tool-result",
      toolCallId: "diff_prop",
      toolName: "updateContent",
      result: { proposal: true, kind: "contentDiff", pageId: "p1", prevBody: "a", newBody: "b" },
    });
    emitStream({ type: "done", messageId: "asst_prop" });
    finishStream();
    await sendPromise;

    expect(listTasksCalls).not.toHaveBeenCalled();
    expect(listPagesCalls).not.toHaveBeenCalled();

    useChatRuntime.getState().resetRuntimeForTests();
    expect(useChatRuntime.getState().proposalDecisions).toEqual({});
  });

  it("persists and loads undoneToolCallIds and proposalDecisions with cap limits", () => {
    const map = new Map<string, string>();
    const storage: Storage = {
      get length() {
        return map.size;
      },
      clear: () => map.clear(),
      key: (i) => Array.from(map.keys())[i] ?? null,
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => {
        map.set(k, v);
      },
      removeItem: (k) => {
        map.delete(k);
      },
    };

    const manyUndone: Record<string, true> = {};
    for (let i = 0; i < 305; i++) {
      manyUndone[`u_${i}`] = true;
    }
    const manyDecisions: Record<string, { status: "accepted" | "rejected"; appliedCount?: number }> = {};
    for (let i = 0; i < 105; i++) {
      manyDecisions[`d_${i}`] = { status: i % 2 === 0 ? "accepted" : "rejected", appliedCount: i };
    }

    savePersistedToolDecisions(
      { undoneToolCallIds: manyUndone, proposalDecisions: manyDecisions },
      storage
    );

    const restored = loadPersistedToolDecisions(storage);
    expect(Object.keys(restored.undoneToolCallIds)).toHaveLength(300);
    expect(restored.undoneToolCallIds["u_0"]).toBeUndefined();
    expect(restored.undoneToolCallIds["u_304"]).toBe(true);

    expect(Object.keys(restored.proposalDecisions)).toHaveLength(100);
    expect(restored.proposalDecisions["d_0"]).toBeUndefined();
    expect(restored.proposalDecisions["d_104"]).toEqual({ status: "accepted", appliedCount: 104 });
  });

  it("pins global activeSession against idle eviction and clears it when session is deleted", async () => {
    createFakeChatBackend();
    const runtime = useChatRuntime.getState();

    runtime.ensureSession("global-active", "__none__", { hydrated: true });
    runtime.setActiveSession("global-active", "__none__");
    expect(useChatRuntime.getState().activeSession).toEqual({
      sessionId: "global-active",
      contextKey: "__none__",
    });

    let tick = 2000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => ++tick);
    try {
      for (let i = 0; i < MAX_CACHED_IDLE_SESSIONS + 5; i++) {
        useChatRuntime.getState().ensureSession(`other-${i}`, `p-${i}`, { hydrated: true });
      }
    } finally {
      nowSpy.mockRestore();
    }

    expect(useChatRuntime.getState().sessions["global-active"]).toBeDefined();

    await useChatRuntime.getState().deleteSessionRuntime("global-active");
    expect(useChatRuntime.getState().activeSession).toBeNull();
  });

  it("persists contextMode across remounts and syncs empty session contextKey before first send", () => {
    createFakeChatBackend();
    const runtime = useChatRuntime.getState();

    expect(useChatRuntime.getState().contextMode).toBe("follow");
    runtime.setContextMode("workspace");
    expect(useChatRuntime.getState().contextMode).toBe("workspace");

    runtime.ensureSession("empty-sess", "page-a", { hydrated: true, messages: [] });
    runtime.setActiveSession("empty-sess", "page-a");
    runtime.syncEmptySessionContext("empty-sess", "page-b");

    expect(useChatRuntime.getState().sessions["empty-sess"]?.contextKey).toBe("page-b");
    expect(useChatRuntime.getState().activeSession).toEqual({
      sessionId: "empty-sess",
      contextKey: "page-b",
    });

    // Non-empty session must keep its original contextKey when syncEmptySessionContext is called
    runtime.ensureSession("non-empty-sess", "page-a", {
      hydrated: true,
      force: true,
      messages: [{ id: "u1", role: "user", content: "Đã gửi" }],
    });
    runtime.syncEmptySessionContext("non-empty-sess", "page-c");
    expect(useChatRuntime.getState().sessions["non-empty-sess"]?.contextKey).toBe("page-a");
  });
});
