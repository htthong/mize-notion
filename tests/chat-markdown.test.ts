import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChatMarkdown } from "../components/ChatMarkdown";
import {
  isSafeMarkdownHref,
  parseMarkdownBlocks,
  parseMarkdownInline,
} from "../lib/ai/markdown";

describe("lib/ai/markdown & ChatMarkdown", () => {
  it("renders user screenshot snippet with list, bold, italic, and inline code", () => {
    const sample =
      "Có 1 việc còn treo:\n\n- **Testing** — hạn 30/11 03:48 (đã quá hạn 1 ngày), gắn trang *Unit 6 – Association Analysis* (`zc3e`), có nhắc hẹn trước đó.";
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text: sample }));

    expect(html).toContain("<p");
    expect(html).toContain("Có 1 việc còn treo:");
    expect(html).toContain("<ul");
    expect(html).toContain("<li");
    expect(html).toContain("<strong");
    expect(html).toContain("Testing</strong>");
    expect(html).toContain("<em");
    expect(html).toContain("Unit 6 – Association Analysis</em>");
    expect(html).toContain("<code");
    expect(html).toContain("zc3e</code>");
  });

  it("parses headings, blockquotes, hr, ordered/nested/checkbox lists, fenced code, and aligned GFM tables", () => {
    const md = [
      "# Tiêu đề chính",
      "## Mục phụ",
      "> Trích dẫn dòng 1",
      "> Trích dẫn dòng 2",
      "---",
      "2. Bước hai",
      "3. Bước ba",
      "",
      "- [ ] Chưa làm",
      "- [x] Đã hoàn thành",
      "  - Mục con lồng nhau",
      "",
      "```ts",
      "const task_id = 't_1';",
      "```",
      "",
      "| Cột trái | Giữa | Phải |",
      "| :--- | :---: | ---: |",
      "| **A** | `b` | 42 |",
    ].join("\n");

    const blocks = parseMarkdownBlocks(md);
    expect(blocks.some((b) => b.type === "heading" && b.level === 1)).toBe(true);
    expect(blocks.some((b) => b.type === "heading" && b.level === 2)).toBe(true);
    expect(blocks.some((b) => b.type === "blockquote" && b.lines.length === 2)).toBe(true);
    expect(blocks.some((b) => b.type === "hr")).toBe(true);
    expect(blocks.some((b) => b.type === "list" && b.ordered && b.start === 2)).toBe(true);
    expect(blocks.some((b) => b.type === "code" && b.lang === "ts")).toBe(true);
    const tbl = blocks.find((b) => b.type === "table");
    expect(tbl).toBeDefined();
    if (tbl?.type === "table") {
      expect(tbl.alignments).toEqual(["left", "center", "right"]);
    }

    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text: md }));
    expect(html).toContain("<h1");
    expect(html).toContain("<h2");
    expect(html).toContain("<blockquote");
    expect(html).toContain("<hr");
    expect(html).toContain('start="2"');
    expect(html).toContain("Mục con lồng nhau");
    expect(html).toContain("line-through");
    expect(html).toContain("<pre");
    expect(html).toContain("ts</span>");
    expect(html).toContain("<table");
    expect(html).toContain("text-center");
    expect(html).toContain("text-right");
  });

  it("keeps snake_case underscore identifiers literal while italicizing/bolding word-bounded underscores", () => {
    const inline = parseMarkdownInline("Cần giữ base_updated và task_123_abc, còn _nghiêng_ và __đậm__.");
    expect(inline.some((n) => n.type === "text" && n.text.includes("base_updated"))).toBe(true);
    expect(inline.some((n) => n.type === "text" && n.text.includes("task_123_abc"))).toBe(true);

    const html = renderToStaticMarkup(
      createElement(ChatMarkdown, {
        text: "Kiểm tra base_updated và task_123_abc, nhấn _chú ý_ và __quan trọng__.",
      })
    );
    expect(html).toContain("base_updated");
    expect(html).toContain("task_123_abc");
    expect(html).toContain("<em");
    expect(html).toContain("chú ý</em>");
    expect(html).toContain("<strong");
    expect(html).toContain("quan trọng</strong>");
  });

  it("prevents XSS from raw HTML tags and unsafe link schemes while keeping safe links and pageRefs", () => {
    expect(isSafeMarkdownHref("javascript:alert(1)")).toBeNull();
    expect(isSafeMarkdownHref("DATA:text/html,<script>1</script>")).toBeNull();
    expect(isSafeMarkdownHref("vbscript:msgbox(1)")).toBeNull();
    expect(isSafeMarkdownHref("https://example.com/docs?q=1")).toBe("https://example.com/docs?q=1");
    expect(isSafeMarkdownHref("mailto:hi@example.com")).toBe("mailto:hi@example.com");

    const xssInput = [
      "<script>alert(1)</script>",
      "[Độc hại](javascript:alert(1))",
      "[Ảnh nhúng](data:text/html,<script>)",
      "[Tài liệu](https://example.com/docs)",
      "[Email](mailto:hi@example.com)",
      "Xem [[page:zc3e|Unit 6]] ngay.",
    ].join(" ");

    const html = renderToStaticMarkup(
      createElement(ChatMarkdown, { text: xssInput, onOpenPage: () => {} })
    );
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("href=\"javascript:");
    expect(html).not.toContain("href=\"data:");
    expect(html).toContain('href="https://example.com/docs"');
    expect(html).toContain('href="mailto:hi@example.com"');
    expect(html).toContain("<button");
    expect(html).toContain("Unit 6");
  });

  it("handles unclosed streaming code fences and incomplete inline delimiters gracefully", () => {
    const partial = "Đang gõ **chưa đóng và `code_mo\n\n```rust\nfn main() {";
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text: partial }));
    expect(html).toContain("Đang gõ **chưa đóng");
    expect(html).toContain("code_mo");
    expect(html).toContain("fn main() {");
  });

  it("does not emit nested anchor elements for nested markdown link labels", () => {
    const html = renderToStaticMarkup(
      createElement(ChatMarkdown, {
        text: "[outer [inner](https://a.com)](https://b.com)",
      })
    );
    const anchorMatches = html.match(/<a\s/g) ?? [];
    expect(anchorMatches).toHaveLength(1);
    expect(html).toContain('href="https://b.com"');
    expect(html).not.toContain('href="https://a.com"');
  });
});
