import { describe, expect, it } from "vitest";
import { slugify, pageFolder } from "../lib/pages/types";
describe("slug", () => {
  it("vietnamese safe", () => {
    expect(slugify("Kế hoạch: Q4/2026 *hot*?")).toBe("ke-hoach-q4-2026-hot");
  });
  it("folder keeps id", () => {
    expect(pageFolder("Tuyển dụng", "t5r6")).toBe("tuyen-dung_t5r6");
  });
});
