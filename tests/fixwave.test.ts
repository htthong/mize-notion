import { describe, expect, it } from "vitest";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { rebuildIndex } from "../lib/pages/fs-index";
import { createFsPages } from "../lib/pages/fs-pages";
import { memoryAdapters } from "./fakes/memory-adapters";

const BAD = (tag: string) => `---\nid: [unclosed\ntitle: ${tag}\n---\nbody ${tag}\n`;
const GOOD = (id: string, title: string) =>
  `---\nid: ${id}\ntitle: ${title}\nparentId: root\ncreated: 2026-10-04T00:00:00Z\nupdated: 2026-10-04T00:00:00Z\n---\nbody\n`;

describe("fix wave: rebuild skips broken-YAML files instead of aborting", () => {
  it("fs rebuildIndex returns the valid sibling", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mize-fix-badyaml-"));
    try {
      await fs.mkdir(path.join(tmp, "pages", "bad_bad1"), { recursive: true });
      await fs.writeFile(path.join(tmp, "pages", "bad_bad1", "main.md"), BAD("fs-bad"), "utf8");
      await fs.mkdir(path.join(tmp, "pages", "good_ok01"), { recursive: true });
      await fs.writeFile(path.join(tmp, "pages", "good_ok01", "main.md"), GOOD("ok01", "Good"), "utf8");
      const rebuilt = await rebuildIndex(tmp);
      expect(rebuilt.pages["ok01"]?.title).toBe("Good");
      expect(rebuilt.pages["bad1"]).toBeUndefined();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("memory rebuild returns the valid sibling", async () => {
    const deps = memoryAdapters();
    await deps.pages.write("bad_bad1", BAD("mem-bad"));
    await deps.pages.write("good_ok01", GOOD("ok01", "Good"));
    const rebuilt = await deps.index.rebuild();
    expect(rebuilt.pages["ok01"]?.title).toBe("Good");
    expect(rebuilt.pages["bad1"]).toBeUndefined();
  });
});

describe("fix wave: restore shares the busy-safe move path", () => {
  it("trash -> restore roundtrip on tmp FS preserves content", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mize-fix-restore-"));
    try {
      const pages = createFsPages(tmp);
      const raw = GOOD("r1ab", "Roundtrip");
      await pages.write("roundtrip_r1ab", raw);
      await pages.moveToTrash("roundtrip_r1ab", "roundtrip_r1ab TrashHasNoSpaces");
      const trashNames = await pages.listTrash();
      expect(trashNames).toHaveLength(1);
      await pages.restoreFromTrash(trashNames[0], "roundtrip_r1ab");
      expect(await pages.read("roundtrip_r1ab")).toBe(raw);
      expect(await pages.listTrash()).toHaveLength(0);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
