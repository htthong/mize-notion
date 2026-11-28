import { afterEach, describe, expect, it, vi } from "vitest";
import { applyAiStreamEvent, type AssistantDraft } from "../src/hooks/useMizeChat";
import {
  createHttpClient,
  createTauriClient,
  getMizeClient,
  httpClient,
  isTauriRuntime,
  resetMizeClient,
  setMizeClient,
  type MizeClient,
} from "../src/client";

const originalFetch = globalThis.fetch;

function mockFetchOnce(status: number, body: unknown) {
  const fn = vi.fn(async () => {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  });
  globalThis.fetch = fn as unknown as typeof fetch;
  return fn;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetMizeClient();
});

describe("createHttpClient", () => {
  it("requests pages list with and without encoded query", async () => {
    const client = createHttpClient();
    const fn1 = mockFetchOnce(200, { pages: [], trash: [] });
    await client.listPages();
    expect(fn1).toHaveBeenCalledWith("/api/pages", expect.any(Object));

    const fn2 = mockFetchOnce(200, { pages: [], trash: [] });
    await client.listPages("kế hoạch");
    expect(fn2).toHaveBeenCalledWith(
      "/api/pages?q=k%E1%BA%BF%20ho%E1%BA%A1ch",
      expect.any(Object)
    );
  });

  it("handles page CRUD, restore, rebuild, and search endpoints", async () => {
    const client = createHttpClient();

    const createFn = mockFetchOnce(201, { id: "a1b2", title: "Test", folder: "test_a1b2", parentId: "root", updated: "t1", linksOut: [] });
    await client.createPage("Test", "root");
    expect(createFn).toHaveBeenCalledWith(
      "/api/pages",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ title: "Test", parentId: "root" }),
      })
    );

    const getFn = mockFetchOnce(200, { meta: { id: "a1b2", title: "Test", parentId: "root", created: "t1", updated: "t1" }, body: "hi" });
    const detail = await client.getPage("a1b2");
    expect(detail.body).toBe("hi");
    expect(getFn).toHaveBeenCalledWith("/api/pages/a1b2", expect.any(Object));

    const patchFn = mockFetchOnce(200, { id: "a1b2", title: "New" });
    await client.updatePage("a1b2", { title: "New", renameFolder: true });
    expect(patchFn).toHaveBeenCalledWith(
      "/api/pages/a1b2",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ title: "New", renameFolder: true }),
      })
    );

    const softDelFn = mockFetchOnce(200, { id: "a1b2", title: "New", deletedFrom: "root", deletedAt: "t2" });
    await client.deletePage("a1b2");
    expect(softDelFn).toHaveBeenCalledWith("/api/pages/a1b2", expect.objectContaining({ method: "DELETE" }));

    const permDelFn = mockFetchOnce(200, { deleted: "a1b2" });
    await client.deletePage("a1b2", true);
    expect(permDelFn).toHaveBeenCalledWith("/api/pages/a1b2?permanent=true", expect.objectContaining({ method: "DELETE" }));

    const restoreFn = mockFetchOnce(200, { id: "a1b2" });
    await client.restorePage("a1b2");
    expect(restoreFn).toHaveBeenCalledWith("/api/pages/a1b2/restore", expect.objectContaining({ method: "POST" }));

    const rebuildFn = mockFetchOnce(200, { count: 3, trashCount: 1, rebuiltAt: "t3" });
    const rebuilt = await client.rebuildIndex();
    expect(rebuilt.count).toBe(3);
    expect(rebuildFn).toHaveBeenCalledWith("/api/pages/rebuild", expect.objectContaining({ method: "POST" }));

    const searchFn = mockFetchOnce(200, { hits: [{ id: "a1b2", title: "Test", parentId: "root", updated: "t1", matchIn: "title", snippet: "" }] });
    const searched = await client.searchContent("kế hoạch");
    expect(searched.hits).toHaveLength(1);
    expect(searchFn).toHaveBeenCalledWith("/api/pages/search?q=k%E1%BA%BF%20ho%E1%BA%A1ch", expect.any(Object));
  });

  it("handles media upload, cleanup, and body URL helpers", async () => {
    const client = createHttpClient();

    const saveFn = mockFetchOnce(200, { path: "./assets/img.png" });
    const saved = await client.saveMedia({ pageId: "a1b2", filename: "img.png", mime: "image/png", base64: "AQID" });
    expect(saved.path).toBe("./assets/img.png");
    expect(saveFn).toHaveBeenCalledWith("/api/media", expect.objectContaining({ method: "POST" }));

    const scanFn = mockFetchOnce(200, { items: [], totalBytes: 0 });
    await client.scanUnusedMedia();
    expect(scanFn).toHaveBeenCalledWith("/api/media/cleanup", expect.any(Object));

    const delFn = mockFetchOnce(200, { deletedCount: 1, freedBytes: 100 });
    await client.deleteUnusedMedia([{ pageId: "a1b2", fileName: "old.png" }]);
    expect(delFn).toHaveBeenCalledWith(
      "/api/media/cleanup",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ items: [{ pageId: "a1b2", fileName: "old.png" }] }),
      })
    );

    expect(client.mediaUrl("a1b2", "pic.png")).toBe("/api/media/a1b2/assets/pic.png");
    expect(client.toDisplayBody("![x](./assets/pic.png)", "a1b2")).toBe("![x](/api/media/a1b2/assets/pic.png)");
    expect(client.toStoredBody("![x](/api/media/a1b2/assets/pic.png)", "a1b2")).toBe("![x](./assets/pic.png)");
  });

  it("handles settings, browse, AI key/models, and document extraction", async () => {
    const client = createHttpClient();

    mockFetchOnce(200, { version: 1, ai: { baseUrl: "", model: "gpt-4o-mini" }, aiKeyConfigured: false, dataDir: "" });
    const s = await client.getSettings();
    expect(s.aiKeyConfigured).toBe(false);

    const putFn = mockFetchOnce(200, { version: 1, ai: { baseUrl: "", model: "gpt-4o" }, aiKeyConfigured: true, dataDir: "D:\\Notes" });
    await client.saveSettings({ ai: { model: "gpt-4o" }, dataDir: "D:\\Notes" });
    expect(putFn).toHaveBeenCalledWith("/api/settings", expect.objectContaining({ method: "PUT" }));

    const browseFn = mockFetchOnce(200, { path: "D:\\", parent: null, entries: [], drives: [] });
    await client.browseDir("D:\\");
    expect(browseFn).toHaveBeenCalledWith("/api/settings/browse?path=D%3A%5C", expect.any(Object));

    const mkdirFn = mockFetchOnce(200, { path: "D:\\Notes" });
    await client.makeDir("D:\\", "Notes");
    expect(mkdirFn).toHaveBeenCalledWith(
      "/api/settings/browse",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ action: "mkdir", path: "D:\\", name: "Notes" }),
      })
    );

    mockFetchOnce(200, { hasKey: true });
    expect(await client.hasAiKey()).toBe(true);

    const modelsFn = mockFetchOnce(200, { models: ["gpt-4o-mini", "gpt-4o"] });
    expect(await client.listModels({ baseUrl: "https://example.com/v1", apiKey: " sk-test " })).toEqual([
      "gpt-4o-mini",
      "gpt-4o",
    ]);
    expect(modelsFn).toHaveBeenCalledWith(
      "/api/settings/models",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ baseUrl: "https://example.com/v1", apiKey: "sk-test" }),
      })
    );

    const extractFn = mockFetchOnce(200, { name: "doc.pdf", label: "PDF", text: "extracted text" });
    const file = new File(["dummy"], "doc.pdf", { type: "application/pdf" });
    const extracted = await client.extractDocument(file);
    expect(extracted.text).toBe("extracted text");
    expect(extractFn).toHaveBeenCalledWith(
      "/api/ai/extract",
      expect.objectContaining({ method: "POST", body: expect.any(FormData) })
    );

    expect(client.chatEndpoint()).toBe("/api/ai/chat");
  });

  it("propagates server error messages on non-2xx responses", async () => {
    const client = createHttpClient();
    mockFetchOnce(404, { error: "page not found: xyz" });
    await expect(client.getPage("xyz")).rejects.toThrow("page not found: xyz");

    mockFetchOnce(415, { error: "unsupported file" });
    const file = new File(["x"], "bad.bin", { type: "application/octet-stream" });
    await expect(client.extractDocument(file)).rejects.toThrow("unsupported file");
  });
});

describe("active client registry", () => {
  it("switches and resets the active MizeClient", () => {
    expect(getMizeClient()).toBe(httpClient);
    const fake = { ...httpClient, chatEndpoint: () => "/custom/chat" } satisfies MizeClient;
    setMizeClient(fake);
    expect(getMizeClient().chatEndpoint()).toBe("/custom/chat");
    resetMizeClient();
    expect(getMizeClient()).toBe(httpClient);
  });
});

describe("tauri client helpers", () => {
  it("reports non-tauri runtime in Node and rewrites mize-media URLs", () => {
    expect(isTauriRuntime()).toBe(false);
    const client = createTauriClient();
    expect(client.mediaUrl("a1b2", "pic.webp")).toBe("http://mize-media.localhost/a1b2/assets/pic.webp");
    expect(client.toDisplayBody("![x](./assets/pic.webp)", "a1b2")).toBe(
      "![x](http://mize-media.localhost/a1b2/assets/pic.webp)"
    );
    expect(client.toStoredBody("![x](http://mize-media.localhost/a1b2/assets/pic.webp)", "a1b2")).toBe(
      "![x](./assets/pic.webp)"
    );
  });

  it("accumulates AiStreamEvent text and tool parts cleanly", () => {
    let draft: AssistantDraft = { id: "draft-1", content: "", parts: [] };
    draft = applyAiStreamEvent(draft, { type: "text-delta", delta: "Xin " });
    draft = applyAiStreamEvent(draft, { type: "text-delta", delta: "chào" });
    draft = applyAiStreamEvent(draft, {
      type: "tool-call",
      toolCallId: "tc1",
      toolName: "updateContent",
      args: { pageId: "a1b2" },
    });
    draft = applyAiStreamEvent(draft, {
      type: "tool-result",
      toolCallId: "tc1",
      toolName: "updateContent",
      result: { body: "mới", prevBody: "cũ" },
    });
    draft = applyAiStreamEvent(draft, { type: "done", messageId: "msg-final" });

    expect(draft.id).toBe("msg-final");
    expect(draft.content).toBe("Xin chào");
    expect(draft.parts).toHaveLength(2);
    expect(draft.parts[0]).toEqual({ type: "text", text: "Xin chào" });
    expect(draft.parts[1]).toMatchObject({
      type: "tool-invocation",
      toolInvocation: {
        state: "result",
        toolCallId: "tc1",
        toolName: "updateContent",
        result: { body: "mới", prevBody: "cũ" },
      },
    });
  });
});
