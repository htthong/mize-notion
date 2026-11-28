import { describe, expect, it } from "vitest";
import { PageService } from "../lib/pages/service";
import { makeSnippet, searchFullTextWithDeps } from "../lib/pages/search";
import { memoryAdapters } from "./fakes/memory-adapters";

describe("full-text search", () => {
  it("matches accent-insensitively across title and body, prioritizing title hits", async () => {
    const deps = memoryAdapters();
    const svc = new PageService(deps);
    const pBody = await svc.createPage("Ghi chú chung", "root");
    await svc.updateBody(pBody.id, "Lịch họp triển khai sản phẩm mới vào thứ năm.\nChi tiết ngân sách quý.");
    const pTitle = await svc.createPage("Triển khai Q4", "root");
    await svc.updateBody(pTitle.id, "Nội dung tổng quan.");
    const pBoth = await svc.createPage("Kế hoạch triển khai", "root");
    await svc.updateBody(pBoth.id, "Mục tiêu triển khai trong tháng 11.");

    const hits = await searchFullTextWithDeps({ pages: deps.pages, index: deps.index }, "trien khai");
    expect(hits.map((h) => h.id)).toEqual([pBoth.id, pTitle.id, pBody.id]);
    expect(hits[0].matchIn).toBe("both");
    expect(hits[1].matchIn).toBe("title");
    expect(hits[2].matchIn).toBe("body");
    expect(hits[2].snippet.toLowerCase()).toContain("triển khai");
  });

  it("returns empty array for blank query", async () => {
    const deps = memoryAdapters();
    const svc = new PageService(deps);
    await svc.createPage("Test", "root");
    expect(await searchFullTextWithDeps({ pages: deps.pages, index: deps.index }, "   ")).toEqual([]);
  });

  it("extracts readable snippet from long body around match", () => {
    const prefix = "a ".repeat(80);
    const body = `${prefix}Báo cáo ngân sách marketing quý bốn.${" z".repeat(60)}`;
    const out = makeSnippet(body, "ngan sach", 90);
    expect(out.matched).toBe(true);
    expect(out.snippet).toContain("ngân sách");
    expect(out.snippet.length).toBeLessThanOrEqual(100);
  });
});
