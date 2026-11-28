import { describe, expect, it } from "vitest";
import { extractToc } from "../lib/pages/toc";

describe("extractToc", () => {
  it("extracts heading blocks level 1-3 and ignores empty or non-heading blocks", () => {
    const items = extractToc([
      { id: "b1", type: "heading", props: { level: 1 }, content: [{ type: "text", text: "Giới thiệu" }] },
      { id: "b2", type: "paragraph", content: [{ type: "text", text: "Đoạn văn" }] },
      { id: "b3", type: "heading", props: { level: 2 }, content: [{ type: "text", text: "Mục tiêu" }] },
      { id: "b4", type: "heading", props: { level: 3 }, content: [{ type: "text", text: "Chi tiết" }] },
      { id: "b5", type: "heading", props: { level: 2 }, content: [{ type: "text", text: "   " }] },
      { id: "b6", type: "pageCard", props: { pageId: "x1", title: "Con" } },
    ]);
    expect(items).toEqual([
      { id: "b1", text: "Giới thiệu", level: 1 },
      { id: "b3", text: "Mục tiêu", level: 2 },
      { id: "b4", text: "Chi tiết", level: 3 },
    ]);
  });
});
