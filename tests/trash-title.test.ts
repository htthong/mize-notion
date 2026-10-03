import { describe, expect, it, afterEach } from "vitest";
import os from "os";
import path from "path";
import { promises as fs } from "fs";
import { PageService } from "../lib/pages/service";
import { memoryAdapters } from "./fakes/memory-adapters";
import { createFsIndexStore } from "../lib/pages/fs-index";
import { stringifyMain } from "../lib/pages/frontmatter";

const tmpRoots: string[] = [];
afterEach(async () => {
  while (tmpRoots.length) await fs.rm(tmpRoots.pop()!, { recursive: true, force: true });
});

describe("trash entries carry titles", () => {
  it("moveToTrash snapshots the page title", async () => {
    const svc = new PageService(memoryAdapters());
    const p = await svc.createPage("Kế hoạch Q4", "root");
    const entry = await svc.moveToTrash(p.id);
    expect(entry.title).toBe("Kế hoạch Q4");
  });

  it("rebuild backfills titles for legacy entries from trash folders", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "mize-trash-title-"));
    tmpRoots.push(root);
    const trashName = "x9y0_20261004-103000";
    await fs.mkdir(path.join(root, ".trash", trashName), { recursive: true });
    await fs.writeFile(
      path.join(root, ".trash", trashName, "main.md"),
      stringifyMain(
        { id: "x9y0", title: "Event cũ", parentId: "root", created: "2026-08-01T00:00:00Z", updated: "2026-09-01T00:00:00Z" },
        "old"
      ),
      "utf8"
    );
    await fs.mkdir(path.join(root, "pages"), { recursive: true });
    await fs.mkdir(path.join(root, ".mize"), { recursive: true });
    await fs.writeFile(
      path.join(root, ".mize", "index.json"),
      JSON.stringify({
        version: 1,
        updatedAt: "2026-10-04T00:00:00Z",
        pages: {},
        trash: [{ id: "x9y0", deletedFrom: "root", deletedAt: "2026-10-04T00:00:00Z" }],
      }),
      "utf8"
    );
    const rebuilt = await createFsIndexStore(root).rebuild();
    expect(rebuilt.trash).toHaveLength(1);
    expect(rebuilt.trash[0].title).toBe("Event cũ");
  });
});
