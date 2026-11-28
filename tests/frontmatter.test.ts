import { describe, expect, it } from "vitest";
import { stringifyMain, parseMain, extractLinks } from "../lib/pages/frontmatter";
describe("main.md", () => {
  it("roundtrip + links", () => {
    const raw = stringifyMain({ id: "a1b2", title: "Cha", parentId: "root", created: "2026-10-01T00:00:00Z", updated: "2026-10-04T00:00:00Z" } as any, "Hi\n[[page:m3n4|Marketing]]");
    const p = parseMain(raw);
    expect(p.meta.title).toBe("Cha");
    expect(p.meta.icon).toBeUndefined();
    expect(raw).not.toContain("icon:");
    expect(extractLinks(p.body)[0].id).toBe("m3n4");
  });

  it("roundtrips optional icon when set", () => {
    const raw = stringifyMain(
      { id: "a1b2", title: "Cha", parentId: "root", created: "2026-10-01T00:00:00Z", updated: "2026-10-04T00:00:00Z", icon: "🚀" },
      "Body"
    );
    const p = parseMain(raw);
    expect(p.meta.icon).toBe("🚀");
  });
});
