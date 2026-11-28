import { describe, expect, it } from "vitest";
import JSZip from "jszip";
import { convertToCoreMessages } from "ai";
import {
  base64ToUtf8,
  classifyFile,
  formatTextAttachmentPayload,
  makeTextDataUrl,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_TEXT_CHARS,
  MAX_UPLOAD_BYTES,
  prepareMessagesForStorage,
  sanitizeMessagesAttachments,
  truncateExtractedText,
  utf8ToBase64,
} from "../lib/ai/attachments";
import { ExtractError, extractFileBuffer, extractPptxText, extractXlsxText } from "../lib/ai/extract-server";
import { POST as extractPost } from "../app/api/ai/extract/route";

async function buildSampleXlsx(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    "xl/sharedStrings.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
    <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <si><t>Sản phẩm</t></si>
      <si><t>Số lượng &amp; Giá</t></si>
      <si><t>Bút bi</t></si>
    </sst>`
  );
  zip.file(
    "xl/workbook.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
    <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <sheets>
        <sheet name="Báo cáo Q4" sheetId="1" r:id="rId1"/>
      </sheets>
    </workbook>`
  );
  zip.file(
    "xl/worksheets/sheet1.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
    <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <sheetData>
        <row r="1">
          <c r="A1" t="s"><v>0</v></c>
          <c r="B1" t="s"><v>1</v></c>
        </row>
        <row r="2">
          <c r="A2" t="s"><v>2</v></c>
          <c r="B2"><v>42000</v></c>
          <c r="C2" t="inlineStr"><is><t>Còn hàng</t></is></c>
        </row>
      </sheetData>
    </worksheet>`
  );
  return zip.generateAsync({ type: "nodebuffer" });
}

async function buildSamplePptx(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    "ppt/slides/slide1.xml",
    `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
      <p:cSld><p:spTree><p:sp><p:txBody>
        <a:p><a:r><a:t>Kế hoạch Q1</a:t></a:r></a:p>
        <a:p><a:r><a:t>Mục tiêu: Tăng 20%</a:t></a:r></a:p>
      </p:txBody></p:sp></p:spTree></p:cSld>
    </p:sld>`
  );
  zip.file(
    "ppt/slides/slide2.xml",
    `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
      <p:cSld><p:spTree><p:sp><p:txBody>
        <a:p><a:r><a:t>Tổng kết</a:t></a:r></a:p>
      </p:txBody></p:sp></p:spTree></p:cSld>
    </p:sld>`
  );
  return zip.generateAsync({ type: "nodebuffer" });
}

describe("ai attachments (shared + server extraction)", () => {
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

  it("extracts XLSX sheets and shared strings from real zip buffer", async () => {
    const buf = await buildSampleXlsx();
    const out = await extractXlsxText(buf);
    expect(out.sheetCount).toBe(1);
    expect(out.text).toContain("### Sheet: Báo cáo Q4");
    expect(out.text).toContain("Sản phẩm\tSố lượng & Giá");
    expect(out.text).toContain("Bút bi\t42000\tCòn hàng");
  });

  it("extracts PPTX slides in slide order from real zip buffer", async () => {
    const buf = await buildSamplePptx();
    const out = await extractPptxText(buf);
    expect(out.slideCount).toBe(2);
    expect(out.text).toContain("### Slide 1");
    expect(out.text).toContain("Kế hoạch Q1");
    expect(out.text).toContain("### Slide 2");
    expect(out.text).toContain("Tổng kết");
  });

  it("validates upload size, binary NUL rejection, and unsupported file types in extractFileBuffer", async () => {
    const big = Buffer.alloc(MAX_UPLOAD_BYTES + 1, 65);
    await expect(extractFileBuffer({ buffer: big, fileName: "big.txt" })).rejects.toMatchObject({ status: 413 });

    const binaryTxt = Buffer.from([72, 105, 0, 1, 2]);
    await expect(extractFileBuffer({ buffer: binaryTxt, fileName: "bad.txt" })).rejects.toBeInstanceOf(ExtractError);

    await expect(
      extractFileBuffer({ buffer: Buffer.from("abc"), fileName: "run.exe", mimeType: "application/octet-stream" })
    ).rejects.toMatchObject({ status: 415 });
  });

  it("sanitizes attachments against SSRF URLs, unsupported binary MIME, and caps count at 5", () => {
    const many = Array.from({ length: 7 }, (_, i) => ({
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

  it("compacts large attachments for localStorage while staying valid for AI SDK convertToCoreMessages", () => {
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

    const core = convertToCoreMessages(msgs);
    expect(core[0].role).toBe("user");
    expect(Array.isArray(core[0].content)).toBe(true);
  });
});

describe("/api/ai/extract route", () => {
  it("returns 400 when missing file, 415 for unsupported ext, and 200 for xlsx/csv", async () => {
    const emptyForm = new FormData();
    const res400 = await extractPost(new Request("http://test/api/ai/extract", { method: "POST", body: emptyForm }));
    expect(res400.status).toBe(400);

    const badForm = new FormData();
    badForm.append("file", new File(["bin"], "app.exe", { type: "application/octet-stream" }));
    const res415 = await extractPost(new Request("http://test/api/ai/extract", { method: "POST", body: badForm }));
    expect(res415.status).toBe(415);

    const xlsxBuf = await buildSampleXlsx();
    const okForm = new FormData();
    okForm.append(
      "file",
      new File([new Uint8Array(xlsxBuf)], "bao-cao.xlsx", {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      })
    );
    const res200 = await extractPost(new Request("http://test/api/ai/extract", { method: "POST", body: okForm }));
    expect(res200.status).toBe(200);
    const json = (await res200.json()) as { kind: string; text: string; pageCount?: number };
    expect(json.kind).toBe("xlsx");
    expect(json.pageCount).toBe(1);
    expect(json.text).toContain("Báo cáo Q4");
    expect(json.text).toContain("Bút bi");
  });
});
