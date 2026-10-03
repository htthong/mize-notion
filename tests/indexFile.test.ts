import { describe, expect, it } from "vitest";
import { searchPages, treeChildren } from "../lib/pages/fs-index";
import type { IndexShape } from "../lib/pages/types";
describe("index selectors", () => {
  const idx = { version: 1, updatedAt: "", pages: { a: { id: "a", title: "Kế hoạch Q4", folder: "ke-hoach-q4_a", parentId: "root", updated: "", linksOut: [] } }, trash: [] } as unknown as IndexShape;
  it("search accent-insensitive", () => { expect(searchPages(idx, "ke hoach")[0].id).toBe("a"); });
  it("tree", () => { expect(treeChildren(idx, "root")[0].id).toBe("a"); });
});
