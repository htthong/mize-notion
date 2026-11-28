// lib/ai/extract-server.ts — server-side document text extraction (PDF, DOCX, XLSX, PPTX, text).

import JSZip from "jszip";
import mammoth from "mammoth";
import { extractText as extractPdfPages } from "unpdf";
import {
  classifyFile,
  MAX_UPLOAD_BYTES,
  truncateExtractedText,
  type AttachmentKind,
} from "./attachments";

export interface ExtractedDocument {
  name: string;
  kind: AttachmentKind;
  label: string;
  text: string;
  truncated: boolean;
  originalChars: number;
  sizeBytes: number;
  pageCount?: number;
}

export class ExtractError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ExtractError";
    this.status = status;
  }
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function extractXmlTextRuns(xmlFragment: string, tagRegex: RegExp): string {
  const parts: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = tagRegex.exec(xmlFragment)) !== null) {
    parts.push(decodeXmlEntities(m[1] ?? ""));
  }
  return parts.join("");
}

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  const siRe = /<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g;
  let siMatch: RegExpExecArray | null;
  while ((siMatch = siRe.exec(xml)) !== null) {
    strings.push(extractXmlTextRuns(siMatch[1] ?? "", /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g));
  }
  return strings;
}

function parseWorkbookSheetNames(xml: string): string[] {
  const names: string[] = [];
  const sheetRe = /<sheet\b([^>]*)\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = sheetRe.exec(xml)) !== null) {
    const attrs = m[1] ?? "";
    const nameMatch = /\bname="([^"]*)"/.exec(attrs);
    if (nameMatch?.[1]) {
      names.push(decodeXmlEntities(nameMatch[1]));
    }
  }
  return names;
}

function colLettersToIndex(ref: string): number {
  const lettersMatch = /^[A-Za-z]+/.exec(ref);
  if (!lettersMatch) return -1;
  const letters = lettersMatch[0].toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return col - 1;
}

function parseWorksheetRows(xml: string, sharedStrings: string[]): string {
  const lines: string[] = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rowMatch: RegExpExecArray | null;

  while ((rowMatch = rowRe.exec(xml)) !== null) {
    const rowXml = rowMatch[1] ?? "";
    const cellRe = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g;
    const cells: string[] = [];
    let colCursor = 0;
    let cellMatch: RegExpExecArray | null;

    while ((cellMatch = cellRe.exec(rowXml)) !== null) {
      const attrs = cellMatch[1] ?? "";
      const body = cellMatch[2] ?? "";
      const refMatch = /\br="([^"]+)"/.exec(attrs);
      const colIdx = refMatch ? colLettersToIndex(refMatch[1]) : colCursor;
      const targetCol = colIdx >= 0 ? colIdx : colCursor;
      while (cells.length < targetCol) cells.push("");
      colCursor = targetCol + 1;

      const typeMatch = /\bt="([^"]+)"/.exec(attrs);
      const cellType = typeMatch?.[1] ?? "";

      let val = "";
      if (cellType === "s") {
        const vMatch = /<v[^>]*>([\s\S]*?)<\/v>/.exec(body);
        const idx = vMatch ? Number.parseInt(vMatch[1].trim(), 10) : -1;
        val = idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : "";
      } else if (cellType === "inlineStr") {
        val = extractXmlTextRuns(body, /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g);
      } else if (cellType === "str" || cellType === "e") {
        const vMatch = /<v[^>]*>([\s\S]*?)<\/v>/.exec(body);
        val = vMatch ? decodeXmlEntities(vMatch[1]) : "";
      } else if (cellType === "b") {
        const vMatch = /<v[^>]*>([\s\S]*?)<\/v>/.exec(body);
        val = vMatch?.[1]?.trim() === "1" ? "TRUE" : vMatch?.[1]?.trim() === "0" ? "FALSE" : "";
      } else {
        const vMatch = /<v[^>]*>([\s\S]*?)<\/v>/.exec(body);
        val = vMatch ? decodeXmlEntities(vMatch[1]) : "";
      }

      cells[targetCol] = val.replace(/\r?\n+/g, " ").trim();
    }

    while (cells.length > 0 && cells[cells.length - 1] === "") {
      cells.pop();
    }
    if (cells.some((c) => c.length > 0)) {
      lines.push(cells.join("\t"));
    }
  }

  return lines.join("\n");
}

function trailingNumber(pathStr: string): number {
  const m = /(\d+)\.xml$/i.exec(pathStr);
  return m ? Number.parseInt(m[1], 10) : 0;
}

export async function extractXlsxText(buf: Buffer): Promise<{ text: string; sheetCount: number }> {
  const zip = await JSZip.loadAsync(buf);

  const sharedEntry = zip.file("xl/sharedStrings.xml");
  const sharedStrings = sharedEntry ? parseSharedStrings(await sharedEntry.async("string")) : [];

  const workbookEntry = zip.file("xl/workbook.xml");
  const sheetNames = workbookEntry ? parseWorkbookSheetNames(await workbookEntry.async("string")) : [];

  const sheetPaths = Object.keys(zip.files)
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name) && !zip.files[name].dir)
    .sort((a, b) => trailingNumber(a) - trailingNumber(b));

  const sections: string[] = [];
  for (let i = 0; i < sheetPaths.length; i++) {
    const xml = await zip.file(sheetPaths[i])!.async("string");
    const sheetTitle = sheetNames[i] ?? `Sheet ${i + 1}`;
    const body = parseWorksheetRows(xml, sharedStrings);
    if (body) {
      sections.push(`### Sheet: ${sheetTitle}\n${body}`);
    }
  }

  return { text: sections.join("\n\n"), sheetCount: sheetPaths.length };
}

export async function extractPptxText(buf: Buffer): Promise<{ text: string; slideCount: number }> {
  const zip = await JSZip.loadAsync(buf);
  const slidePaths = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name) && !zip.files[name].dir)
    .sort((a, b) => trailingNumber(a) - trailingNumber(b));

  const sections: string[] = [];
  for (let i = 0; i < slidePaths.length; i++) {
    const xml = await zip.file(slidePaths[i])!.async("string");
    const paraRe = /<a:p(?:\s[^>]*)?>([\s\S]*?)<\/a:p>/g;
    const paragraphs: string[] = [];
    let pMatch: RegExpExecArray | null;
    while ((pMatch = paraRe.exec(xml)) !== null) {
      const line = extractXmlTextRuns(pMatch[1] ?? "", /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g).trim();
      if (line) paragraphs.push(line);
    }
    if (paragraphs.length > 0) {
      sections.push(`### Slide ${i + 1}\n${paragraphs.join("\n")}`);
    }
  }

  return { text: sections.join("\n\n"), slideCount: slidePaths.length };
}

export async function extractPdfText(buf: Buffer): Promise<{ text: string; pageCount: number }> {
  const res = await extractPdfPages(new Uint8Array(buf), { mergePages: false });
  const pages = Array.isArray(res.text) ? res.text : [String(res.text ?? "")];
  const nonEmpty: string[] = [];
  for (let i = 0; i < pages.length; i++) {
    const pageText = (pages[i] ?? "").trim();
    if (pageText) {
      nonEmpty.push(pages.length > 1 ? `--- Trang ${i + 1} ---\n${pageText}` : pageText);
    }
  }
  return {
    text: nonEmpty.join("\n\n"),
    pageCount: typeof res.totalPages === "number" ? res.totalPages : pages.length,
  };
}

export async function extractDocxText(buf: Buffer): Promise<string> {
  const res = await mammoth.extractRawText({ buffer: buf });
  return res.value ?? "";
}

export async function extractFileBuffer(args: {
  buffer: Buffer;
  fileName: string;
  mimeType?: string;
}): Promise<ExtractedDocument> {
  const { buffer, fileName, mimeType } = args;
  const sizeBytes = buffer.byteLength;
  if (sizeBytes > MAX_UPLOAD_BYTES) {
    throw new ExtractError(413, "Tệp quá lớn (tối đa 10 MB).");
  }

  const kind = classifyFile(fileName, mimeType);
  if (kind === "unsupported" || kind === "image") {
    throw new ExtractError(
      415,
      kind === "image"
        ? "Ảnh được gửi trực tiếp ở client, không cần trích xuất văn bản."
        : `Chưa hỗ trợ định dạng tệp “${fileName}”.`
    );
  }

  let rawText = "";
  let label = "Văn bản";
  let pageCount: number | undefined;

  if (kind === "pdf") {
    const pdf = await extractPdfText(buffer);
    rawText = pdf.text;
    pageCount = pdf.pageCount;
    label = pageCount > 0 ? `PDF · ${pageCount} trang` : "PDF";
  } else if (kind === "docx") {
    rawText = await extractDocxText(buffer);
    label = "Word (.docx)";
  } else if (kind === "xlsx") {
    const xlsx = await extractXlsxText(buffer);
    rawText = xlsx.text;
    pageCount = xlsx.sheetCount;
    label = xlsx.sheetCount > 0 ? `Excel · ${xlsx.sheetCount} sheet` : "Excel (.xlsx)";
  } else if (kind === "pptx") {
    const pptx = await extractPptxText(buffer);
    rawText = pptx.text;
    pageCount = pptx.slideCount;
    label = pptx.slideCount > 0 ? `PowerPoint · ${pptx.slideCount} slide` : "PowerPoint (.pptx)";
  } else {
    const sample = buffer.subarray(0, Math.min(8192, buffer.byteLength));
    if (sample.includes(0)) {
      throw new ExtractError(422, `Tệp “${fileName}” chứa dữ liệu nhị phân, không thể đọc dạng văn bản.`);
    }
    rawText = buffer.toString("utf8");
    label = "Văn bản";
  }

  if (!rawText.trim()) {
    if (kind === "pdf") {
      throw new ExtractError(
        422,
        "PDF này không có lớp văn bản (có thể là file scan/ảnh) — hãy chụp ảnh trang cần hỏi rồi dán trực tiếp vào chat."
      );
    }
    throw new ExtractError(422, "Tệp không có nội dung văn bản để đọc.");
  }

  const { text, truncated, originalChars } = truncateExtractedText(rawText);
  return {
    name: fileName,
    kind,
    label,
    text,
    truncated,
    originalChars,
    sizeBytes,
    ...(pageCount !== undefined ? { pageCount } : {}),
  };
}
