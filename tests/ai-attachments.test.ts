import { describe, expect, it } from "vitest";
import {
  base64ToUtf8,
  classifyFile,
  formatTextAttachmentPayload,
  makeTextDataUrl,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_TEXT_CHARS,
  prepareMessagesForStorage,
  sanitizeMessagesAttachments,
  truncateExtractedText,
  utf8ToBase64,
} from "../lib/ai/attachments";

describe("ai attachments (shared client helpers)", () => {
  it("classifies images, office docs, pdf, text/code, and unsupported files accurately", () => {
    expect(classifyFile("photo.PNG", "image/png")).toBe("image");
    expect(classifyFile("shot.webp")).toBe("image");
    expect(classifyFile("report.pdf")).toBe("pdf");
    expect(classifyFile("spec.docx")).toBe("docx");
    expect(classifyFile("data.xlsx")).toBe("xlsx");
    expect(classifyFile("deck.pptx")).toBe("pptx");
    expect(classifyFile("notes.md")).toBe("text");
    expect(classifyFile("app.tsx")).toBe("text");
    expect(classifyFile("Dockerfile")).toBe("text");
    expect(classifyFile("unknown.bin", "application/json")).toBe("text");
    expect(classifyFile("archive.exe", "application/octet-stream")).toBe("unsupported");
  });

  it("round-trips UTF-8 Vietnamese text through base64", () => {
    const sample = "Xin chào Mize — Tiếng Việt có dấu 🎯 & ký tự đặc biệt";
    const b64 = utf8ToBase64(sample);
    expect(base64ToUtf8(b64)).toBe(sample);
  });

  it("truncates long extracted text with Vietnamese notice and wraps payload", () => {
    const long = "a".repeat(MAX_TEXT_CHARS + 500);
    const res = truncateExtractedText(long);
    expect(res.truncated).toBe(true);
    expect(res.text).toContain("tệp dài, đã cắt ở");
    const wrapped = formatTextAttachmentPayload({
      name: "readme.md",
      label: "Văn bản",
      sizeBytes: 2048,
      text: "Nội dung mẫu",
    });
    expect(wrapped).toContain("[TỆP ĐÍNH KÈM: readme.md | loại: Văn bản | 2 KB]");
    expect(wrapped).toContain("Nội dung mẫu");
    expect(wrapped).toContain("[/TỆP ĐÍNH KÈM]");
  });

  it("sanitizes attachments against SSRF URLs, unsupported binary MIME, and caps count at 5", () => {
    const many = Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE + 2 }, (_, i) => ({
      name: `f${i}.txt`,
      contentType: "text/plain",
      url: makeTextDataUrl(`line ${i}`),
    }));
    const cleaned = sanitizeMessagesAttachments([
      {
        role: "user",
        content: "hi",
        experimental_attachments: [
          { name: "evil", contentType: "image/png", url: "http://169.254.169.254/secret.png" },
          { name: "rawpdf", contentType: "application/pdf", url: "data:application/pdf;base64,AAAA" },
          { name: "okimg", contentType: "image/webp", url: "data:image/webp;base64,AAAA" },
          ...many,
        ],
      },
    ]);
    const atts = cleaned[0].experimental_attachments!;
    expect(atts.length).toBe(MAX_ATTACHMENTS_PER_MESSAGE);
    expect(atts[0].name).toBe("okimg");
    expect(atts.some((a) => a.name === "evil")).toBe(false);
    expect(atts.some((a) => a.name === "rawpdf")).toBe(false);
  });

  it("compacts large attachments for storage while keeping small text data URLs", () => {
    const largeImg = `data:image/webp;base64,${"A".repeat(40_000)}`;
    const smallText = makeTextDataUrl("ghi chú ngắn");
    const msgs = prepareMessagesForStorage([
      {
        id: "u1",
        role: "user" as const,
        content: "phân tích 2 tệp này",
        experimental_attachments: [
          { name: "screen.webp", contentType: "image/webp", url: largeImg },
          { name: "note.txt", contentType: "text/plain", url: smallText },
        ],
      },
    ]);

    const compacted = msgs[0].experimental_attachments!;
    expect(compacted[0].contentType).toBe("text/plain");
    expect(compacted[0].url.length).toBeLessThan(1000);
    expect(compacted[1].url).toBe(smallText);
  });
});
