import { describe, expect, it } from "vitest";
import {
  PAGE_LINK_LINE_RE,
  cardIdsInBody,
  diffRemovedCards,
  formatPageLinkLine,
  joinBody,
  parsePageLinkLine,
  resolveCardDisplay,
  sanitizeCardTitle,
  splitBody,
  stripFirstLinkLine,
} from "../lib/pages/pagecard";

// R-T6-codec: pageCard block <-> exactly one `[[page:id|title]]` line.
// Load rule: only a FULL-LINE match becomes a card; everything else goes
// through the default markdown path ("md" sections here).

describe("parsePageLinkLine", () => {
  it("matches a full link line", () => {
    expect(parsePageLinkLine("[[page:abc12|Thiết kế]]")).toEqual({ id: "abc12", title: "Thiết kế" });
  });

  it("rejects inline links (must be the whole line)", () => {
    expect(parsePageLinkLine("xem [[page:abc12|Thiết kế]] nhé")).toBeNull();
    expect(parsePageLinkLine("[[page:abc12|Thiết kế]] trailing")).toBeNull();
    expect(parsePageLinkLine("  [[page:abc12|Thiết kế]]")).toBeNull();
  });

  it("rejects empty title and non-alphanumeric ids", () => {
    expect(parsePageLinkLine("[[page:abc12|]]")).toBeNull();
    expect(parsePageLinkLine("[[page:ab-cd|X]]")).toBeNull();
    expect(parsePageLinkLine("[[page:|X]]")).toBeNull();
  });

  it("exposes the anchored regex used on load", () => {
    expect(PAGE_LINK_LINE_RE.source).toContain("^");
    expect(PAGE_LINK_LINE_RE.source).toContain("$");
  });
});

describe("formatPageLinkLine", () => {
  it("serializes a card to exactly one line", () => {
    const line = formatPageLinkLine("abc12", "Thiết kế");
    expect(line).toBe("[[page:abc12|Thiết kế]]");
    expect(line.split("\n")).toHaveLength(1);
  });
});

describe("splitBody / joinBody roundtrip", () => {
  it("roundtrips a single card line", () => {
    const body = "[[page:abc12|Thiết kế]]";
    expect(joinBody(splitBody(body))).toBe(body);
  });

  it("roundtrips multi-card bodies with surrounding markdown", () => {
    const body = ["# Tuyển dụng", "", "[[page:aaa11|Designer]]", "", "ghi chú *nhấn mạnh*", "[[page:bbb22|Dev]]"].join("\n");
    const sections = splitBody(body);
    expect(sections.filter((s) => s.kind === "card")).toHaveLength(2);
    expect(joinBody(sections)).toBe(body);
  });

  it("keeps consecutive cards as separate cards and preserves trailing newline", () => {
    const body = "[[page:aaa11|A]]\n[[page:bbb22|B]]\n";
    const sections = splitBody(body);
    expect(sections.filter((s) => s.kind === "card")).toHaveLength(2);
    expect(joinBody(sections)).toBe(body);
  });

  it("roundtrips plain markdown untouched", () => {
    const body = "# T\n\n- a\n- b\n\n> quote";
    expect(joinBody(splitBody(body))).toBe(body);
    expect(splitBody("")).toEqual([{ kind: "md", markdown: "" }]);
  });

  it("normalizes CRLF before splitting", () => {
    expect(joinBody(splitBody("a\r\n[[page:aaa11|A]]\r\nb"))).toBe("a\n[[page:aaa11|A]]\nb");
  });
});

describe("title edge cases (documented limits)", () => {
  it("title containing | roundtrips (| is not the terminator, ] is)", () => {
    const line = formatPageLinkLine("aaa11", "A|B");
    expect(parsePageLinkLine(line)).toEqual({ id: "aaa11", title: "A|B" });
  });

  it("title containing ] falls back to markdown (no crash, no card)", () => {
    // `]` terminates the title by format design; the line no longer matches
    // the full-line pattern, so on load it stays plain markdown text.
    // LIMITATION (by design): avoid `]` in page titles used with /page cards.
    const line = formatPageLinkLine("aaa11", "A]B");
    expect(parsePageLinkLine(line)).toBeNull();
    expect(splitBody(`x\n${line}\ny`)).toEqual([{ kind: "md", markdown: `x\n${line}\ny` }]);
  });
});

describe("stripFirstLinkLine", () => {
  it("removes exactly the first line linking the child", () => {
    const body = ["mở", "[[page:aaa11|A]]", "giữa", "[[page:aaa11|A]] (bản 2)", "[[page:bbb22|B]]", "hết"].join("\n");
    const out = stripFirstLinkLine(body, "aaa11");
    expect(out.split("\n")).toEqual(["mở", "giữa", "[[page:aaa11|A]] (bản 2)", "[[page:bbb22|B]]", "hết"]);
  });

  it("leaves the body untouched when the child is not linked", () => {
    expect(stripFirstLinkLine("a\nb", "zzz99")).toBe("a\nb");
  });

  it("prefers the full-line card and preserves an inline mention line", () => {
    const body = ["xem thêm [[page:aaa11|A]] nhé", "[[page:aaa11|A]]", "hết"].join("\n");
    expect(stripFirstLinkLine(body, "aaa11")).toBe(["xem thêm [[page:aaa11|A]] nhé", "hết"].join("\n"));
  });

  it("falls back to includes only when no full-line card exists", () => {
    const body = ["xem thêm [[page:aaa11|A]] nhé", "hết"].join("\n");
    expect(stripFirstLinkLine(body, "aaa11")).toBe("hết");
  });
});

describe("sanitizeCardTitle / formatPageLinkLine newline guard", () => {
  it("strips newlines to a single space and trims", () => {
    expect(sanitizeCardTitle("L1\nL2")).toBe("L1 L2");
    expect(sanitizeCardTitle("A\r\n\r\nB")).toBe("A B");
    expect(sanitizeCardTitle("A\rb")).toBe("A b");
    expect(sanitizeCardTitle("  tên  ")).toBe("tên");
  });

  it("formatPageLinkLine never emits a multi-line link", () => {
    const line = formatPageLinkLine("aaa11", "L1\nL2");
    expect(line.split("\n")).toHaveLength(1);
    expect(line).toBe("[[page:aaa11|L1 L2]]");
    expect(parsePageLinkLine(line)).toEqual({ id: "aaa11", title: "L1 L2" });
  });
});

describe("diffRemovedCards", () => {
  it("dedupes duplicate cards pointing at the same child", () => {
    expect(diffRemovedCards(["x01", "x01"], [])).toEqual(["x01"]);
  });

  it("reports removed ids in first-seen order and ignores survivors", () => {
    expect(diffRemovedCards(["a01", "b02", "c03"], ["b02"])).toEqual(["a01", "c03"]);
    expect(diffRemovedCards(["a01"], ["a01"])).toEqual([]);
    expect(diffRemovedCards([], [])).toEqual([]);
  });
});

describe("cardIdsInBody", () => {
  it("lists linked ids in order", () => {
    expect(cardIdsInBody("[[page:aaa11|A]]\nx [[page:bbb22|B]]")).toEqual(["aaa11", "bbb22"]);
  });
});

describe("resolveCardDisplay", () => {
  it("prefers live page title and icon when page exists", () => {
    const out = resolveCardDisplay(
      "a1",
      "Old Title",
      { a1: { title: "New Title", icon: "🚀" } },
      []
    );
    expect(out).toEqual({ title: "New Title", icon: "🚀", status: "live" });
  });

  it("detects trashed target page and keeps trash title or fallback", () => {
    const out = resolveCardDisplay("t1", "Snapshot", {}, [{ id: "t1", title: "Trashed Page" }]);
    expect(out).toEqual({ title: "Trashed Page", status: "trashed" });
  });

  it("falls back to missing when page is neither live nor in trash", () => {
    const out = resolveCardDisplay("m1", "Gone", {}, []);
    expect(out).toEqual({ title: "Gone", status: "missing" });
  });
});
