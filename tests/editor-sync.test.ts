import { describe, expect, it } from "vitest";
import { decideBodyApply, decideTitleApply } from "../lib/pages/editor-sync";

describe("editor-sync decision units", () => {
  it("dirty editor defers AI body to confirm; clean applies", () => {
    expect(decideBodyApply(true)).toBe("confirm");
    expect(decideBodyApply(false)).toBe("apply");
  });

  it("focused title shows banner; blurred sets directly", () => {
    expect(decideTitleApply(true)).toBe("banner");
    expect(decideTitleApply(false)).toBe("set");
  });
});
