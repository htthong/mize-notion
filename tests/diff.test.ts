import { describe, expect, it } from "vitest";
import { computeLineDiff, diffStats } from "../lib/pages/diff";

describe("line diff", () => {
  it("detects added, removed, and unchanged lines", () => {
    const oldText = ["Dòng 1", "Dòng 2 cũ", "Dòng 3"].join("\n");
    const newText = ["Dòng 1", "Dòng 2 mới", "Dòng 3", "Dòng 4"].join("\n");
    const lines = computeLineDiff(oldText, newText);
    expect(diffStats(lines)).toEqual({ added: 2, removed: 1 });
    expect(lines.some((l) => l.kind === "del" && l.text === "Dòng 2 cũ")).toBe(true);
    expect(lines.some((l) => l.kind === "add" && l.text === "Dòng 2 mới")).toBe(true);
    expect(lines.some((l) => l.kind === "add" && l.text === "Dòng 4")).toBe(true);
    expect(lines.filter((l) => l.kind === "same").map((l) => l.text)).toEqual(["Dòng 1", "Dòng 3"]);
  });

  it("reports zero changes for identical strings", () => {
    const lines = computeLineDiff("a\r\nb", "a\nb");
    expect(diffStats(lines)).toEqual({ added: 0, removed: 0 });
  });
});
