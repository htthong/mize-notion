import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PageService } from "../lib/pages/service";
import { decideBodyApply, decideTitleApply } from "../lib/pages/editor-sync";
import { memoryAdapters } from "./fakes/memory-adapters";
import { DELETE as deletePage, PATCH as patchPage } from "../app/api/pages/[id]/route";
import { POST as restorePage } from "../app/api/pages/[id]/restore/route";
import { GET as serveMedia } from "../app/api/media/[pageId]/[...path]/route";
import { getService } from "../lib/pages/server";

// Task 9 (TDD Step 1: RED) — reparent + permanent delete + restore/permanent
// routes + PATCH parentId guard + race/title decision units + nosniff header.

const JSON_HEADERS = { "content-type": "application/json" };

function req(url: string, method: string, payload?: unknown): Request {
  return new Request(url, {
    method,
    headers: JSON_HEADERS,
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
}

describe("T9 service: reparent", () => {
  it("reparent to root rewrites meta parentId, keeps body + linksOut", async () => {
    const deps = memoryAdapters();
    const svc = new PageService(deps);
    const parent = await svc.createPage("Cha", "root");
    const child = await svc.createPage("Con", parent.id);
    const kid = await svc.createPage("Chau", child.id);
    await svc.updateBody(child.id, `ghi chu\n[[page:${kid.id}|${kid.title}]]\nhet`);
    const before = await deps.pages.read((await deps.index.load())!.pages[child.id].folder);
    const m = await svc.reparent(child.id, "root");
    expect(m.parentId).toBe("root");
    const idx = await deps.index.load();
    expect(idx?.pages[child.id]?.parentId).toBe("root");
    expect(idx?.pages[child.id]?.linksOut).toEqual([kid.id]);
    const after = await deps.pages.read(m.folder);
    expect(after).toContain("parentId: root");
    expect(after).toContain(`[[page:${kid.id}|`);
    expect(before?.replace(/parentId:.*\n/, "").replace(/updated:.*\n/, "")).toBe(
      after?.replace(/parentId:.*\n/, "").replace(/updated:.*\n/, "")
    );
  });

  it("reparent to a new parent updates parentId only", async () => {
    const deps = memoryAdapters();
    const svc = new PageService(deps);
    const a = await svc.createPage("A", "root");
    const b = await svc.createPage("B", "root");
    const c = await svc.createPage("C", a.id);
    const m = await svc.reparent(c.id, b.id);
    expect(m.parentId).toBe(b.id);
    expect((await deps.index.load())?.pages[c.id]?.parentId).toBe(b.id);
  });

  it("reparent rejects unknown parent", async () => {
    const deps = memoryAdapters();
    const svc = new PageService(deps);
    const c = await svc.createPage("C", "root");
    await expect(svc.reparent(c.id, "nope00")).rejects.toThrow();
    await expect(svc.reparent("nope00", "root")).rejects.toThrow();
  });
});

describe("T9 service: trash permanence + orphan restore", () => {
  it("unlink then trash parent then trash+restore child -> root (orphan)", async () => {
    const deps = memoryAdapters();
    const svc = new PageService(deps);
    const parent = await svc.createPage("Cha", "root");
    const child = await svc.createPage("Con", parent.id);
    await svc.updateBody(parent.id, `mo dau\n[[page:${child.id}|${child.title}]]\nket thuc`);
    await svc.unlinkChild(parent.id, child.id);
    expect((await deps.index.load())?.pages[child.id]?.parentId).toBe("root");
    await svc.moveToTrash(parent.id);
    await svc.moveToTrash(child.id);
    const r = await svc.restorePage(child.id);
    expect(r.parentId).toBe("root");
  });

  it("deletePermanently removes trash data + entry; unknown -> throws", async () => {
    const deps = memoryAdapters();
    const svc = new PageService(deps);
    const p = await svc.createPage("Xoa han", "root");
    await svc.moveToTrash(p.id);
    expect(await deps.pages.listTrash()).toHaveLength(1);
    const id = await svc.deletePermanently(p.id);
    expect(id).toBe(p.id);
    expect(await deps.pages.listTrash()).toHaveLength(0);
    expect(await deps.trash.list()).toHaveLength(0);
    await expect(svc.restorePage(p.id)).rejects.toThrow(/trash entry not found/);
    await expect(svc.deletePermanently("nope00")).rejects.toThrow(/trash entry not found/);
  });

  it("restore with entry but no trash data throws trash data missing", async () => {
    const deps = memoryAdapters();
    const svc = new PageService(deps);
    await deps.trash.add({ id: "ghost", title: "Ghost", deletedFrom: "root", deletedAt: new Date().toISOString() });
    await expect(svc.restorePage("ghost")).rejects.toThrow(/trash data missing/);
  });
});

describe("T9 race/title decision units", () => {
  it("dirty editor defers AI body to confirm; clean applies", () => {
    expect(decideBodyApply(true)).toBe("confirm");
    expect(decideBodyApply(false)).toBe("apply");
  });

  it("focused title shows banner; blurred sets directly", () => {
    expect(decideTitleApply(true)).toBe("banner");
    expect(decideTitleApply(false)).toBe("set");
  });
});

describe("T9 routes (tmp cwd)", () => {
  let tmp = "";
  let prevCwd = "";

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mize-t9-"));
    // Route handlers resolve the root from process.cwd(): run them inside tmp.
    prevCwd = process.cwd();
    process.chdir(tmp);
  });

  afterEach(async () => {
    process.chdir(prevCwd);
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("POST restore -> 200; trash-missing -> 404; permanent DELETE -> disk gone", async () => {
    const svc = getService();
    const parent = await svc.createPage("Cha T9", "root");
    const child = await svc.createPage("Con T9", parent.id);
    await svc.moveToTrash(parent.id);
    await svc.moveToTrash(child.id);

    const ok = await restorePage(req(`http://test/api/pages/${child.id}`, "POST"), {
      params: { id: child.id },
    });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { parentId: string }).parentId).toBe("root");

    const missing = await restorePage(req("http://test/api/pages/nope00", "POST"), {
      params: { id: "nope00" },
    });
    expect(missing.status).toBe(404);

    const gone = await deletePage(req(`http://test/api/pages/${parent.id}?permanent=true`, "DELETE"), {
      params: { id: parent.id },
    });
    expect(gone.status).toBe(200);
    expect(((await gone.json()) as { deleted: string }).deleted).toBe(parent.id);
    const trashDir = await fs.readdir(path.join(tmp, ".trash")).catch(() => [] as string[]);
    expect(trashDir.filter((n) => n.startsWith(`${parent.id}_`))).toHaveLength(0);

    const goneMissing = await deletePage(req("http://test/api/pages/nope00?permanent=true", "DELETE"), {
      params: { id: "nope00" },
    });
    expect(goneMissing.status).toBe(404);
  });

  it("PATCH parentId reparents; guards 400/404", async () => {
    const svc = getService();
    const a = await svc.createPage("A T9", "root");
    const b = await svc.createPage("B T9", "root");
    const c = await svc.createPage("C T9", a.id);

    const moved = await patchPage(req(`http://test/api/pages/${c.id}`, "PATCH", { parentId: b.id }), {
      params: { id: c.id },
    });
    expect(moved.status).toBe(200);
    expect(((await moved.json()) as { parentId: string }).parentId).toBe(b.id);

    const back = await patchPage(req(`http://test/api/pages/${c.id}`, "PATCH", { parentId: "root" }), {
      params: { id: c.id },
    });
    expect(back.status).toBe(200);

    const unknownParent = await patchPage(
      req(`http://test/api/pages/${c.id}`, "PATCH", { parentId: "nope00" }),
      { params: { id: c.id } }
    );
    expect(unknownParent.status).toBe(404);

    const badType = await patchPage(req(`http://test/api/pages/${c.id}`, "PATCH", { parentId: 42 }), {
      params: { id: c.id },
    });
    expect(badType.status).toBe(400);

    const unknownPage = await patchPage(req("http://test/api/pages/nope00", "PATCH", { parentId: "root" }), {
      params: { id: "nope00" },
    });
    expect(unknownPage.status).toBe(404);
  });

  it("media serve sets nosniff + inline headers", async () => {
    const svc = getService();
    const p = await svc.createPage("Anh T9", "root");
    await fs.mkdir(path.join(tmp, "pages", p.folder, "assets"), { recursive: true });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await fs.writeFile(path.join(tmp, "pages", p.folder, "assets", "a.png"), png);
    const res = await serveMedia(new Request("http://test/api/media/x"), {
      params: { pageId: p.id, path: ["assets", "a.png"] },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-disposition")).toBe("inline");
  });

  it("POST /api/pages/rebuild picks up external main.md edits", async () => {
    const svc = getService();
    const p = await svc.createPage("Ban đầu", "root");
    const mainPath = path.join(tmp, "pages", p.folder, "main.md");
    const raw = await fs.readFile(mainPath, "utf8");
    await fs.writeFile(mainPath, raw.replace("Ban đầu", "Sửa từ VS Code"), "utf8");

    const { POST: rebuildPost } = await import("../app/api/pages/rebuild/route");
    const res = await rebuildPost();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { count: number };
    expect(body.count).toBe(1);
    const idx = JSON.parse(await fs.readFile(path.join(tmp, ".mize", "index.json"), "utf8")) as {
      pages: Record<string, { title: string }>;
    };
    expect(idx.pages[p.id]?.title).toBe("Sửa từ VS Code");
  });
});
