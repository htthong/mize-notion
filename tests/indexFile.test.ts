import { describe, expect, it } from "vitest";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { rebuildIndex, searchPages, treeChildren } from "../lib/pages/fs-index";
import type { IndexShape } from "../lib/pages/types";
describe("index selectors", () => {
  const idx = { version: 1, updatedAt: "", pages: { a: { id: "a", title: "Kế hoạch Q4", folder: "ke-hoach-q4_a", parentId: "root", updated: "", linksOut: [] } }, trash: [] } as unknown as IndexShape;
  it("search accent-insensitive", () => { expect(searchPages(idx, "ke hoach")[0].id).toBe("a"); });
  it("tree", () => { expect(treeChildren(idx, "root")[0].id).toBe("a"); });
});
describe("rebuild", () => {
  it("preserves trash from a corrupt-but-trash-bearing index", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mize-t3-trash-"));
    try {
      await fs.mkdir(path.join(tmp, "pages", "good_ab12"), { recursive: true });
      await fs.writeFile(path.join(tmp, "pages", "good_ab12", "main.md"), "---\nid: ab12\ntitle: Good\nparentId: root\ncreated: 2026-10-04T00:00:00Z\nupdated: 2026-10-04T00:00:00Z\n---\nbody\n", "utf8");
      await fs.mkdir(path.join(tmp, ".mize"), { recursive: true });
      await fs.writeFile(path.join(tmp, ".mize", "index.json"), `{ broken json, "trash": [{"id": "x1", "deletedFrom": "ab12", "deletedAt": "2026-10-04T00:00:00Z"}]`, "utf8");
      const rebuilt = await rebuildIndex(tmp);
      expect(rebuilt.pages["ab12"].title).toBe("Good");
      expect(rebuilt.trash).toEqual([{ id: "x1", title: "", deletedFrom: "ab12", deletedAt: "2026-10-04T00:00:00Z" }]);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
  it("skips a title-less main.md (no junk entry)", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mize-t3-validate-"));
    try {
      await fs.mkdir(path.join(tmp, "pages", "notitle_nt01"), { recursive: true });
      await fs.writeFile(path.join(tmp, "pages", "notitle_nt01", "main.md"), "---\nid: nt01\nparentId: root\ncreated: 2026-10-04T00:00:00Z\nupdated: 2026-10-04T00:00:00Z\n---\nbody\n", "utf8");
      const rebuilt = await rebuildIndex(tmp);
      expect(rebuilt.pages["nt01"]).toBeUndefined();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
