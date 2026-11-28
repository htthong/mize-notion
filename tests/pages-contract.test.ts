import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { PageService } from "../lib/pages/service";
import type { PageServiceDeps } from "../lib/pages/service";
import { parseMain } from "../lib/pages/frontmatter";
import { pageFolder } from "../lib/pages/types";
import { memoryAdapters } from "./fakes/memory-adapters";

export interface ContractFixture {
  svc: PageService;
  deps: PageServiceDeps;
  cleanup?: () => Promise<void>;
}

export function queueIds(ids: string[], calls?: { n: number }) {
  const q = [...ids];
  return {
    next: () => {
      if (calls) calls.n++;
      const v = q.shift();
      if (v === undefined) throw new Error("ids exhausted");
      return v;
    },
  };
}

export function pagesContract(label: string, make: () => Promise<ContractFixture> | ContractFixture) {
  describe(`pages contract (${label})`, () => {
    let fx: ContractFixture;
    beforeEach(async () => {
      fx = await make();
    });
    afterEach(async () => {
      await fx.cleanup?.();
    });

    it("create then trash then restore", async () => {
      const svc = fx.svc;
      const p = await svc.createPage("Kế hoạch Q4", "root");
      expect((await svc.moveToTrash(p.id)).deletedFrom).toBe("root");
      // (plan asserts t.deletedFrom then restore parentId — keep both asserts)
      const r = await svc.restorePage(p.id);
      expect(r.parentId).toBe("root");
    });

    it("create registers page in index and on disk", async () => {
      const { svc, deps } = fx;
      const p = await svc.createPage("Trang mới", "root");
      expect(p.folder).toBe(pageFolder("Trang mới", p.id));
      const idx = await deps.index.load();
      expect(idx?.pages[p.id]).toMatchObject({ id: p.id, title: "Trang mới", folder: p.folder, parentId: "root" });
      expect(await deps.pages.read(p.folder)).toContain("Trang mới");
    });

    it("updateBody patches linksOut and updated", async () => {
      const { svc, deps } = fx;
      const child = await svc.createPage("Con", "root");
      const parent = await svc.createPage("Cha", "root");
      const before = parent.updated;
      const body = `xem thêm\n[[page:${child.id}|${child.title}]]\nhết`;
      const m = await svc.updateBody(parent.id, body);
      expect(m.linksOut).toEqual([child.id]);
      expect(m.updated >= before).toBe(true);
      const idx = await deps.index.load();
      expect(idx?.pages[parent.id]?.linksOut).toEqual([child.id]);
      expect(await deps.pages.read(parent.folder)).toContain(`[[page:${child.id}|`);
    });

    it("rename title-only keeps folder", async () => {
      const { svc, deps } = fx;
      const p = await svc.createPage("Kế hoạch Q4", "root");
      const folderBefore = p.folder;
      const m = await svc.renamePage(p.id, "Đổi tên", false);
      expect(m.title).toBe("Đổi tên");
      expect(m.folder).toBe(folderBefore);
      const idx = await deps.index.load();
      expect(idx?.pages[p.id]?.folder).toBe(folderBefore);
      const folders = await deps.pages.listFolders();
      expect(folders).toContain(folderBefore);
    });

    it("rename with-folder renames folder and updates index", async () => {
      const { svc, deps } = fx;
      const p = await svc.createPage("Tên cũ", "root");
      const oldFolder = p.folder;
      const m = await svc.renamePage(p.id, "Tên mới hẳn", true);
      expect(m.folder).toBe(pageFolder("Tên mới hẳn", p.id));
      expect(m.title).toBe("Tên mới hẳn");
      const folders = await deps.pages.listFolders();
      expect(folders).toContain(m.folder);
      expect(folders).not.toContain(oldFolder);
      const idx = await deps.index.load();
      expect(idx?.pages[p.id]?.folder).toBe(m.folder);
    });

    it("unlinkChild drops link line and orphans child to root", async () => {
      const { svc, deps } = fx;
      const parent = await svc.createPage("Cha", "root");
      const child = await svc.createPage("Con", parent.id);
      await svc.updateBody(parent.id, `mở đầu\n[[page:${child.id}|${child.title}]]\nkết thúc`);
      const childFolder = (await deps.index.load())?.pages[child.id]?.folder;
      await svc.unlinkChild(parent.id, child.id);
      const parentRaw = await deps.pages.read(parent.folder);
      expect(parentRaw).not.toContain(child.id);
      expect(parentRaw).toContain("mở đầu");
      expect(parentRaw).toContain("kết thúc");
      const idx = await deps.index.load();
      expect(idx?.pages[child.id]?.parentId).toBe("root");
      expect(idx?.pages[child.id]?.folder).toBe(childFolder);
      const childRaw = await deps.pages.read(childFolder!);
      expect(childRaw).toContain("parentId: root");
    });

    it("restore with missing parent falls back to root", async () => {
      const { svc } = fx;
      const parent = await svc.createPage("Cha mất", "root");
      const child = await svc.createPage("Con mồ côi", parent.id);
      await svc.moveToTrash(parent.id);
      await svc.moveToTrash(child.id);
      const r = await svc.restorePage(child.id);
      expect(r.parentId).toBe("root");
      expect(r.folder).toBe(pageFolder(child.title, child.id));
    });

    it("emptyTrash removes trashed pages permanently", async () => {
      const { svc, deps } = fx;
      const p = await svc.createPage("Xóa hẳn", "root");
      await svc.moveToTrash(p.id);
      expect(await deps.trash.list()).toHaveLength(1);
      await svc.emptyTrash();
      expect(await deps.trash.list()).toHaveLength(0);
      expect(await deps.pages.listTrash()).toHaveLength(0);
      const idx = await deps.index.load();
      expect(idx?.pages[p.id]).toBeUndefined();
    });

    it("createPage retries on id collision", async () => {
      const { deps } = fx;
      const first = new PageService({ ...deps, ids: queueIds(["dup"]) });
      const p1 = await first.createPage("Một", "root");
      expect(p1.id).toBe("dup");
      const second = new PageService({ ...deps, ids: queueIds(["dup", "fresh"]) });
      const p2 = await second.createPage("Hai", "root");
      expect(p2.id).toBe("fresh");
    });

    it("createPage throws after repeated collisions", async () => {
      const { deps } = fx;
      const calls = { n: 0 };
      const svc = new PageService({ ...deps, ids: { next: () => { calls.n++; return "dup"; } } });
      await svc.createPage("Một", "root");
      await expect(svc.createPage("Hai", "root")).rejects.toThrow();
      expect(calls.n).toBe(11);
    });

    it("unknown ids throw", async () => {
      const { svc } = fx;
      await expect(svc.updateBody("nope", "x")).rejects.toThrow();
      await expect(svc.renamePage("nope", "t", false)).rejects.toThrow();
      await expect(svc.moveToTrash("nope")).rejects.toThrow();
      await expect(svc.restorePage("nope")).rejects.toThrow();
      await expect(svc.unlinkChild("nope", "nope2")).rejects.toThrow();
    });

    it("setIcon sets and clears optional icon in frontmatter and index", async () => {
      const { svc, deps } = fx;
      const p = await svc.createPage("Icon Page", "root");
      const m1 = await svc.setIcon(p.id, "🎯");
      expect(m1.icon).toBe("🎯");
      expect((await deps.index.load())?.pages[p.id]?.icon).toBe("🎯");
      const rawWithIcon = await deps.pages.read(p.folder);
      expect(rawWithIcon).toContain("icon:");
      expect(parseMain(rawWithIcon!).meta.icon).toBe("🎯");
      const rebuilt = await deps.index.rebuild();
      expect(rebuilt.pages[p.id]?.icon).toBe("🎯");

      const m2 = await svc.setIcon(p.id, null);
      expect(m2.icon).toBeUndefined();
      expect((await deps.index.load())?.pages[p.id]?.icon).toBeUndefined();
      expect(await deps.pages.read(p.folder)).not.toContain("icon:");
    });
  });
}

pagesContract("memory", () => {
  const deps = memoryAdapters();
  return { svc: new PageService(deps), deps };
});
