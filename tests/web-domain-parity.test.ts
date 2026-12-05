import { describe, expect, it } from "vitest";
import {
  extractAssetNames,
  extractLinks,
  foldVi,
  newShortId,
  pageFolder,
  slugify,
  taskFileName,
  trashNameFor,
} from "../src/client/web/domain/text";
import {
  parseMain,
  parseTask,
  stringifyMain,
  stringifyTask,
} from "../src/client/web/domain/frontmatter";
import {
  DEFAULT_GITIGNORE,
  gitBlobSha1,
  isMediaAssetRelPath,
  isSyncedRelPath,
  isTextRelPath,
  normalizeForHash,
} from "../src/client/web/domain/gitSha";
import { scanBytesForSecrets } from "../src/client/web/domain/secretScan";
import { searchWorkspaceContent } from "../src/client/web/domain/search";
import { BUILTIN_TEMPLATES, expandTemplateText } from "../src/client/web/domain/templates";

describe("web domain text parity", () => {
  it("folds Vietnamese diacritics and generates exact slugs/folders/task names", () => {
    expect(foldVi("Đà Nẵng — Kế hoạch Q4")).toBe("da nang — ke hoach q4");
    expect(slugify("Đà Nẵng: Kế hoạch Q4!")).toBe("da-nang-ke-hoach-q4");
    expect(slugify("   ")).toBe("untitled");
    expect(pageFolder("Kế hoạch Q4", "a1b2")).toBe("ke-hoach-q4_a1b2");
    expect(taskFileName("Gọi bác sĩ", "x9y8")).toBe("goi-bac-si_x9y8.md");
    expect(trashNameFor("a1b2", "2026-12-05T10:11:12Z")).toBe("a1b2_20261205T101112Z");
    expect(newShortId()).toMatch(/^[0-9a-z]{4}$/);
  });

  it("extracts [[page:id|title]] links and ./assets/ references", () => {
    const body = "See [[page:a1b2|Kế hoạch]] and ![chart](./assets/loss%20curve.png)";
    expect(extractLinks(body)).toEqual([{ id: "a1b2", title: "Kế hoạch" }]);
    expect(extractAssetNames(body)).toEqual(["loss curve.png"]);
  });
});

describe("web domain frontmatter parity", () => {
  it("round-trips main.md YAML with colons, quotes, hashes, Vietnamese, and optional flags", () => {
    const meta = {
      id: "a1b2",
      title: 'Đọc paper: "LoRA" #1',
      parentId: "root",
      created: "2026-12-05T10:00:00.000Z",
      updated: "2026-12-05T10:05:00.000Z",
      icon: "book-open",
      noSync: true,
      isTemplate: false,
    };
    const md = stringifyMain(meta, "# Xin chào\n\nNội dung bài viết.\n");
    const parsed = parseMain(md);
    expect(parsed.meta).toEqual(meta);
    expect(parsed.body).toBe("# Xin chào\n\nNội dung bài viết.\n");
  });

  it("round-trips task YAML frontmatter including repeat, dueDate, reminderAt, pageId", () => {
    const fm = {
      id: "t1a2",
      title: "Ôn tập: Chương 3",
      status: "todo" as const,
      dueDate: "2026-12-06",
      dueTime: "09:30",
      reminderAt: "2026-12-06T02:30:00.000Z",
      repeat: "weekdays" as const,
      pageId: "a1b2",
      created: "2026-12-05T10:00:00.000Z",
      updated: "2026-12-05T10:00:00.000Z",
    };
    const raw = stringifyTask(fm, "Ghi chú chi tiết.");
    const parsed = parseTask(raw);
    expect(parsed.meta).toEqual(fm);
    expect(parsed.notes).toBe("Ghi chú chi tiết.");
  });
});

describe("web domain git SHA-1 and synced paths", () => {
  it("computes Git blob SHA-1 identically across CRLF and LF for text files", async () => {
    const known = new TextEncoder().encode("hello world\n");
    expect(await gitBlobSha1("pages/a_1234/main.md", known)).toBe(
      "3b18e512dba79e4c8300dd08aeb37f8e728b8dad"
    );
    const lf = new TextEncoder().encode("hello\nworld\n");
    const crlf = new TextEncoder().encode("hello\r\nworld\r\n");
    expect(normalizeForHash("pages/a_1234/main.md", crlf)).toEqual(lf);
    const shaLf = await gitBlobSha1("pages/a_1234/main.md", lf);
    const shaCrlf = await gitBlobSha1("pages/a_1234/main.md", crlf);
    expect(shaCrlf).toBe(shaLf);
    expect(isTextRelPath("pages/a_1234/main.md")).toBe(true);
    expect(isSyncedRelPath("pages/a_1234/main.md")).toBe(true);
    expect(isSyncedRelPath("tasks/foo_a1b2.md")).toBe(true);
    expect(isSyncedRelPath(".mize/cache.db")).toBe(false);
    expect(isMediaAssetRelPath("pages/a_1234/assets/img.png")).toBe(true);
    expect(new TextDecoder().decode(DEFAULT_GITIGNORE)).toContain(".mize/");
  });
});

describe("web domain secret scanner, search, and templates", () => {
  it("detects leaked API keys and PEM private keys before push", () => {
    const raw = new TextEncoder().encode(
      "notes\nsk-proj-1234567890abcdefghij123456\ngithub_pat_1234567890abcdefghijklm\n-----BEGIN PRIVATE KEY-----\n"
    );
    const findings = scanBytesForSecrets("pages/x_a1b2/main.md", raw, "a1b2", "Test");
    expect(findings.length).toBeGreaterThanOrEqual(3);
    expect(findings.map((f) => f.kind)).toContain("OpenAI API Key");
    expect(findings.map((f) => f.kind)).toContain("GitHub Fine-grained PAT");
    expect(findings.map((f) => f.kind)).toContain("Private Key (PEM)");
  });

  it("performs Vietnamese accent-insensitive full-text search with snippets", () => {
    const hits = searchWorkspaceContent(
      [
        {
          id: "a1b2",
          title: "Kế hoạch nghiên cứu",
          parentId: "root",
          updated: "2026-12-05T10:00:00.000Z",
          body: "Thử nghiệm tối ưu hóa bộ nhớ GPU bằng QLoRA trong tuần này.",
        },
      ],
      "bo nho gpu"
    );
    expect(hits).toHaveLength(1);
    expect(hits[0].matchIn).toBe("body");
    expect(hits[0].snippet.toLowerCase()).toContain("gpu");
  });

  it("provides built-in templates and expands date placeholders", () => {
    expect(BUILTIN_TEMPLATES.length).toBeGreaterThanOrEqual(4);
    const expanded = expandTemplateText("Ngày {{date}} · Tuần {{week}}", {
      localDate: "2026-12-05",
      weekLabel: "2026-W49",
    });
    expect(expanded).toBe("Ngày 2026-12-05 · Tuần 2026-W49");
  });
});
