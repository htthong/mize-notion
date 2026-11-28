import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildContextBlock,
  buildOpenCodeHeaders,
  buildStaticSystemPrompt,
  buildSystemPrompt,
  buildTreeSnapshot,
  CLIENT_USER_AGENT,
  createAiTools,
  injectContextIntoMessages,
  isOpenCodeBaseUrl,
  resolveSessionHeader,
  truncateBody,
} from "../lib/ai/tools";
import { getToolDeps } from "../lib/pages/server";

// R-T8-tests: tool-level tests with the REAL service on explicit tmp roots.
// No LLM call anywhere in this file. No env is read anywhere in the app.

describe("ai tools (T8, real service on tmp root)", () => {
  let tmp = "";

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mize-t8-"));
  });

  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  function tools() {
    return createAiTools(getToolDeps(tmp));
  }

  it("searchPages finds Kepler", async () => {
    const t = tools();
    const parent = await t.createSubPage({ parentId: "root", title: "Thiên văn" });
    expect(parent.parentId).toBe("root");
    await t.createSubPage({ parentId: parent.id, title: "Kepler-452b" });
    const hits = await t.searchPages({ q: "kepler" });
    expect(hits.map((h) => h.title)).toContain("Kepler-452b");
  });

  it("createSubPage creates the folder + index entry with the right parent", async () => {
    const t = tools();
    const hiring = await t.createSubPage({ parentId: "root", title: "Tuyển dụng" });
    const child = await t.createSubPage({ parentId: hiring.id, title: "Designer" });
    expect(child.parentId).toBe(hiring.id);
    // Folder on disk: pages/<slug>_<id>/main.md with valid frontmatter.
    const raw = await fs.readFile(path.join(tmp, "pages", child.folder, "main.md"), "utf8");
    expect(raw).toContain("Designer");
    expect(child.folder.endsWith(`_${child.id}`)).toBe(true);
  });

  it("updateContent changes body and patches linksOut", async () => {
    const t = tools();
    const parent = await t.createSubPage({ parentId: "root", title: "Cha" });
    const kid = await t.createSubPage({ parentId: "root", title: "Con" });
    const before = (await t.getPage({ id: parent.id })).meta;
    const body = `xem thêm\n[[page:${kid.id}|${kid.title}]]\nhết`;
    const out = await t.updateContent({ pageId: parent.id, newBody: body, baseUpdated: before.updated });
    expect(out.meta.linksOut).toEqual([kid.id]);
    expect(out.body).toBe(body);
    const again = await t.getPage({ id: parent.id });
    expect(again.body.trim()).toBe(body);
  });

  it("updateContent with a stale baseUpdated rejects 409 with currentBody", async () => {
    const t = tools();
    const p = await t.createSubPage({ parentId: "root", title: "Stale" });
    const meta = (await t.getPage({ id: p.id })).meta;
    await t.updateContent({ pageId: p.id, newBody: "v2", baseUpdated: meta.updated });
    const err = await t
      .updateContent({ pageId: p.id, newBody: "v3-xung-dot", baseUpdated: meta.updated })
      .then(
        () => null,
        (e) => e as { status?: number; payload?: Record<string, unknown> },
      );
    expect(err?.status).toBe(409);
    expect(err?.payload?.error).toBe("stale");
    expect(typeof err?.payload?.currentBody).toBe("string");
    expect(String(err?.payload?.currentBody)).toContain("v2");
  });

  it("updateContent refuses to silently drop page cards without allowDropCards", async () => {
    const t = tools();
    const parent = await t.createSubPage({ parentId: "root", title: "Cha Card" });
    const kid = await t.createSubPage({ parentId: "root", title: "Con Card" });
    const linkBody = `giữ\n[[page:${kid.id}|${kid.title}]]\nhết`;
    const meta = (await t.getPage({ id: parent.id })).meta;
    await t.updateContent({ pageId: parent.id, newBody: linkBody, baseUpdated: meta.updated });
    const fresh = (await t.getPage({ id: parent.id })).meta;
    const err = await t
      .updateContent({ pageId: parent.id, newBody: "toàn bộ thẻ đã mất", baseUpdated: fresh.updated })
      .then(
        () => null,
        (e) => e as { status?: number; payload?: Record<string, unknown> },
      );
    expect(err?.status).toBe(409);
    expect(err?.payload?.error).toBe("would drop page cards");
    expect(err?.payload?.dropped).toEqual([kid.id]);
    // allowDropCards=true passes (explicit user intent).
    const ok = await t.updateContent({
      pageId: parent.id,
      newBody: "toàn bộ thẻ đã mất",
      baseUpdated: fresh.updated,
      allowDropCards: true,
    });
    expect(ok.body).toBe("toàn bộ thẻ đã mất");
  });

  it("moveToTrash without confirm returns needsConfirm and leaves disk alone", async () => {
    const t = tools();
    const p = await t.createSubPage({ parentId: "root", title: "Xóa tôi?" });
    const foldersBefore = await fs.readdir(path.join(tmp, "pages"));
    const res = await t.moveToTrash({ id: p.id });
    expect(res).toMatchObject({ needsConfirm: true });
    expect(await fs.readdir(path.join(tmp, "pages"))).toEqual(foldersBefore);
    // Still readable — nothing was trashed.
    expect((await t.getPage({ id: p.id })).meta.title).toBe("Xóa tôi?");
  });

  it("moveToTrash with confirm:true trashes the page", async () => {
    const t = tools();
    const p = await t.createSubPage({ parentId: "root", title: "Xóa thật" });
    const entry = await t.moveToTrash({ id: p.id, confirm: true });
    expect(entry).toMatchObject({ id: p.id });
    await expect(t.getPage({ id: p.id })).rejects.toMatchObject({ status: 404 });
    const restored = await t.restorePage({ id: p.id });
    expect(restored.parentId).toBe("root");
  });

  it("renamePage title-only keeps the folder; renameFolder needs confirm", async () => {
    const t = tools();
    const p = await t.createSubPage({ parentId: "root", title: "Tên cũ" });
    const folderBefore = p.folder;
    const renamed = await t.renamePage({ id: p.id, title: "Tên mới" });
    if (!("needsConfirm" in renamed)) {
      expect(renamed.title).toBe("Tên mới");
      expect(renamed.folder).toBe(folderBefore);
    } else {
      throw new Error("title-only rename must not need confirm");
    }
    const need = await t.renamePage({ id: p.id, title: "Tên khác hẳn", renameFolder: true });
    expect(need).toMatchObject({ needsConfirm: true });
    const done = await t.renamePage({ id: p.id, title: "Tên khác hẳn", renameFolder: true, confirm: true });
    if (!("needsConfirm" in done)) {
      expect(done.folder.endsWith(`_${p.id}`)).toBe(true);
      expect(done.folder).not.toBe(folderBefore);
    } else {
      throw new Error("confirmed folder rename must execute");
    }
  });

  it("getPage on an unknown id rejects 404", async () => {
    const t = tools();
    await expect(t.getPage({ id: "nope00" })).rejects.toMatchObject({ status: 404 });
  });

  it("searchContent matches inside body accent-insensitively", async () => {
    const t = tools();
    const p = await t.createSubPage({ parentId: "root", title: "Ghi chú ngẫu nhiên" });
    const meta = (await t.getPage({ id: p.id })).meta;
    await t.updateContent({
      pageId: p.id,
      newBody: "Danh sách thiết bị triển khai hệ thống mới.",
      baseUpdated: meta.updated,
    });
    const hits = await t.searchContent({ q: "trien khai" });
    expect(hits.map((h) => h.id)).toContain(p.id);
    expect(hits[0].snippet.toLowerCase()).toContain("triển khai");
  });

  it("movePage requires confirm and rejects cycles", async () => {
    const t = tools();
    const a = await t.createSubPage({ parentId: "root", title: "Nhánh A" });
    const b = await t.createSubPage({ parentId: a.id, title: "Con B" });
    const c = await t.createSubPage({ parentId: "root", title: "Nhánh C" });

    const preview = await t.movePage({ id: b.id, newParentId: c.id });
    expect(preview).toMatchObject({ needsConfirm: true });
    expect((await t.getPage({ id: b.id })).meta.parentId).toBe(a.id);

    const moved = await t.movePage({ id: b.id, newParentId: c.id, confirm: true });
    if (!("needsConfirm" in moved)) {
      expect(moved.parentId).toBe(c.id);
    } else {
      throw new Error("confirmed movePage must execute");
    }

    await expect(t.movePage({ id: c.id, newParentId: b.id, confirm: true })).rejects.toMatchObject({ status: 400 });
  });
});

describe("ai prompt budget (R-T8-budget)", () => {
  it("tree snapshot cuts at 100 entries with a remainder note", () => {
    const pages = Array.from({ length: 250 }, (_, i) => ({
      id: `p${i}`,
      title: `Trang ${i}`,
      folder: `trang-${i}_p${i}`,
      parentId: "root",
      updated: "2026-01-01T00:00:00.000Z",
      linksOut: [],
    }));
    const snap = buildTreeSnapshot(pages);
    expect(snap.total).toBe(250);
    expect(snap.truncated).toBe(true);
    expect(snap.text).toContain("còn 150");
    // Only 100 compact entries are serialized.
    expect(snap.entries.length).toBe(100);
  });

  it("body truncates at 8000 chars with a note", () => {
    const long = "x".repeat(9000);
    const out = truncateBody(long);
    expect(out.truncated).toBe(true);
    expect(out.text.length).toBeLessThan(long.length);
    expect(out.text).toContain("8000");
    expect(truncateBody("ngắn").truncated).toBe(false);
  });

  it("system prompt is Vietnamese and carries tree + current page + trash count", () => {
    const sys = buildSystemPrompt({
      tree: buildTreeSnapshot([]),
      current: {
        meta: { id: "abc1", title: "Tuyển dụng", parentId: "root", created: "c", updated: "u" },
        body: truncateBody("- todo 1"),
      },
      trashCount: 2,
    });
    expect(sys).toContain("Tuyển dụng");
    expect(sys).toContain("confirm");
    expect(sys).toContain("2");
  });

  it("separates static system prompt from dynamic context and injects context into last user message only", () => {
    const stat = buildStaticSystemPrompt();
    const ctx = buildContextBlock({
      tree: buildTreeSnapshot([]),
      current: {
        meta: { id: "abc1", title: "Tuyển dụng", parentId: "root", created: "c", updated: "u1" },
        body: truncateBody("nội dung cũ"),
      },
      trashCount: 1,
    });
    expect(stat).toContain("QUY TẮC BẮT BUỘC");
    expect(stat).not.toContain("Tuyển dụng");
    expect(ctx).toContain("Tuyển dụng");
    expect(ctx).toContain("u1");

    const orig = [
      { role: "user", content: "câu 1" },
      { role: "assistant", content: "trả lời 1" },
      { role: "user", content: "câu 2", parts: [{ type: "text", text: "câu 2" }] },
    ];
    const injected = injectContextIntoMessages(orig, ctx);
    expect(injected[0]).toEqual(orig[0]);
    expect(injected[1]).toEqual(orig[1]);
    expect(injected[2].content).toContain("[NGỮ CẢNH HIỆN TẠI]");
    expect(injected[2].content).toContain("câu 2");
    expect((injected[2].parts as { type: string; text: string }[])[0].text).toContain("[NGỮ CẢNH HIỆN TẠI]");
    expect(orig[2].content).toBe("câu 2");
  });

  it("detects OpenCode endpoints and resolves session header safely", () => {
    expect(isOpenCodeBaseUrl("https://opencode.ai/zen/go/v1")).toBe(true);
    expect(isOpenCodeBaseUrl("https://opencode.ai/zen/v1")).toBe(true);
    expect(isOpenCodeBaseUrl("https://api.openai.com/v1")).toBe(false);
    expect(isOpenCodeBaseUrl("")).toBe(false);
    expect(resolveSessionHeader("  my-session-1  ", "p1")).toBe("my-session-1");
    expect(resolveSessionHeader("", "p1")).toBe("mize-p1");
    expect(resolveSessionHeader(null, null)).toBe("mize-global");
  });

  it("builds OpenCode headers with x-opencode-session and honest User-Agent only for OpenCode URLs", () => {
    expect(buildOpenCodeHeaders("https://opencode.ai/zen/go/v1", "s-1", "p1")).toEqual({
      "x-opencode-session": "s-1",
      "User-Agent": CLIENT_USER_AGENT,
    });
    expect(buildOpenCodeHeaders("https://opencode.ai/zen/v1", null, "p2")).toEqual({
      "x-opencode-session": "mize-p2",
      "User-Agent": CLIENT_USER_AGENT,
    });
    expect(buildOpenCodeHeaders(undefined, "s-1", "p1")).toBeUndefined();
    expect(buildOpenCodeHeaders("", "s-1", "p1")).toBeUndefined();
    expect(buildOpenCodeHeaders("https://api.openai.com/v1", "s-1", "p1")).toBeUndefined();
  });
});

// Streaming route needs a live LLM key, so it is NOT tested here.
// The only key-independent behavior — BYOK 503 without a key — is safe to assert.
describe("ai chat route without key", () => {
  // Route handlers resolve settings from process.cwd: run them inside an
  // empty tmp dir (vitest isolates files in worker processes, so chdir is
  // file-local). This also keeps a real user key in repo settings.json from
  // breaking the no-key assertion.
  let tmp = "";
  let prevCwd = "";

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mize-t8-route-"));
    prevCwd = process.cwd();
    process.chdir(tmp);
  });

  afterEach(async () => {
    process.chdir(prevCwd);
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("POST without a key returns 503", async () => {
    const { POST } = await import("../app/api/ai/chat/route");
    const res = await POST(
      new Request("http://test/api/ai/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "chào" }] }),
      }),
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "missing API key — thêm trong Cài đặt (⚙)" });
  });

  it("GET reports hasKey:false without a key", async () => {
    const { GET } = await import("../app/api/ai/chat/route");
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ hasKey: false });
  });
});
