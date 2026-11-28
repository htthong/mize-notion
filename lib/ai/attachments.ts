// lib/ai/attachments.ts — shared pure attachment helpers (client & server safe).

export const MAX_ATTACHMENTS_PER_MESSAGE = 5;
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_TEXT_CHARS = 30_000;
export const MAX_IMAGE_DATA_URL_BYTES = 6 * 1024 * 1024;
export const STORAGE_KEEP_DATA_URL_BYTES = 24 * 1024;

export interface ChatAttachment {
  name?: string;
  contentType?: string;
  url: string;
}

export type AttachmentKind = "image" | "pdf" | "docx" | "xlsx" | "pptx" | "text" | "unsupported";

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif"]);

const TEXT_EXTS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".csv",
  ".tsv",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".xml",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".less",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".c",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".php",
  ".rb",
  ".sh",
  ".bash",
  ".zsh",
  ".ps1",
  ".sql",
  ".log",
  ".ini",
  ".toml",
  ".conf",
  ".cfg",
  ".svg",
  ".env",
  ".gitignore",
  ".dockerfile",
]);

const TEXT_MIMES = new Set([
  "application/json",
  "application/ld+json",
  "application/xml",
  "application/javascript",
  "application/x-javascript",
  "application/typescript",
  "application/x-yaml",
  "application/yaml",
  "application/sql",
  "application/x-sh",
  "image/svg+xml",
]);

export const ACCEPTED_FILE_INPUT = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  ".pdf",
  ".docx",
  ".xlsx",
  ".pptx",
  ".txt",
  ".md",
  ".markdown",
  ".csv",
  ".tsv",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".xml",
  ".html",
  ".css",
  ".js",
  ".jsx",
  ".ts",
  ".tsx",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".c",
  ".cpp",
  ".cs",
  ".php",
  ".rb",
  ".sh",
  ".ps1",
  ".sql",
  ".log",
  ".ini",
  ".toml",
  ".svg",
  ".env",
].join(",");

function getExtension(fileName: string): string {
  const base = fileName.trim().toLowerCase().split(/[/\\]/).pop() ?? "";
  if (base === "dockerfile") return ".dockerfile";
  const dot = base.lastIndexOf(".");
  if (dot < 0) return "";
  return base.slice(dot);
}

export function classifyFile(fileName: string, mimeType?: string): AttachmentKind {
  const mime = (mimeType ?? "").split(";")[0].trim().toLowerCase();
  const ext = getExtension(fileName);

  if (ALLOWED_IMAGE_MIMES.has(mime) || IMAGE_EXTS.has(ext)) return "image";
  if (ext === ".pdf" || mime === "application/pdf") return "pdf";
  if (
    ext === ".docx" ||
    mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    return "docx";
  }
  if (
    ext === ".xlsx" ||
    mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  ) {
    return "xlsx";
  }
  if (
    ext === ".pptx" ||
    mime === "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  ) {
    return "pptx";
  }
  if (mime.startsWith("text/") || TEXT_MIMES.has(mime) || TEXT_EXTS.has(ext)) return "text";
  return "unsupported";
}

export function utf8ToBase64(text: string): string {
  if (typeof TextEncoder !== "undefined" && typeof btoa === "function") {
    const bytes = new TextEncoder().encode(text);
    const chunkSize = 0x8000;
    let binary = "";
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const slice = bytes.subarray(i, i + chunkSize);
      const codes = new Array<number>(slice.length);
      for (let j = 0; j < slice.length; j++) codes[j] = slice[j];
      binary += String.fromCharCode.apply(null, codes);
    }
    return btoa(binary);
  }
  return Buffer.from(text, "utf8").toString("base64");
}

export function base64ToUtf8(b64: string): string {
  if (typeof TextDecoder !== "undefined" && typeof atob === "function") {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
  return Buffer.from(b64, "base64").toString("utf8");
}

export function truncateExtractedText(
  text: string,
  limit: number = MAX_TEXT_CHARS
): { text: string; truncated: boolean; originalChars: number } {
  const normalized = text.replace(/\r\n?/g, "\n").replace(/\n{4,}/g, "\n\n\n").trimEnd();
  const originalChars = normalized.length;
  if (originalChars <= limit) {
    return { text: normalized, truncated: false, originalChars };
  }
  const omitted = originalChars - limit;
  const sliced = normalized.slice(0, limit);
  return {
    text: `${sliced}\n…(tệp dài, đã cắt ở ${limit.toLocaleString("vi-VN")} ký tự, còn ${omitted.toLocaleString("vi-VN")} ký tự)`,
    truncated: true,
    originalChars,
  };
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatTextAttachmentPayload(args: {
  name: string;
  label: string;
  sizeBytes?: number;
  text: string;
}): string {
  const { text: body } = truncateExtractedText(args.text);
  const sizePart = typeof args.sizeBytes === "number" ? ` | ${formatFileSize(args.sizeBytes)}` : "";
  return `[TỆP ĐÍNH KÈM: ${args.name} | loại: ${args.label}${sizePart}]\n${body}\n[/TỆP ĐÍNH KÈM]`;
}

export function makeTextDataUrl(payload: string): string {
  return `data:text/plain;base64,${utf8ToBase64(payload)}`;
}

const DATA_IMAGE_RE = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\r\n]+)$/i;
const DATA_TEXT_RE = /^data:text\/[a-z0-9.+-]+(?:;[a-z0-9=+.-]+)*;base64,([A-Za-z0-9+/=\r\n]+)$/i;

function sanitizeAttachment(raw: unknown): ChatAttachment | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as { name?: unknown; contentType?: unknown; url?: unknown };
  if (typeof rec.url !== "string" || !rec.url.startsWith("data:")) return null;

  const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim().slice(0, 200) : undefined;
  const mime = typeof rec.contentType === "string" ? rec.contentType.split(";")[0].trim().toLowerCase() : "";

  if (mime.startsWith("image/")) {
    if (!ALLOWED_IMAGE_MIMES.has(mime)) return null;
    if (rec.url.length > MAX_IMAGE_DATA_URL_BYTES) return null;
    const match = DATA_IMAGE_RE.exec(rec.url);
    if (!match) return null;
    const normalizedMime = mime === "image/jpg" ? "image/jpeg" : mime;
    return {
      ...(name ? { name } : {}),
      contentType: normalizedMime,
      url: rec.url,
    };
  }

  if (mime.startsWith("text/")) {
    const match = DATA_TEXT_RE.exec(rec.url);
    if (!match) return null;
    try {
      const cleanB64 = match[1].replace(/\s+/g, "");
      const decoded = base64ToUtf8(cleanB64);
      const maxServerText = MAX_TEXT_CHARS + 2000;
      const url =
        decoded.length > maxServerText
          ? makeTextDataUrl(truncateExtractedText(decoded, MAX_TEXT_CHARS + 500).text)
          : `data:text/plain;base64,${cleanB64}`;
      return {
        ...(name ? { name } : {}),
        contentType: "text/plain",
        url,
      };
    } catch {
      return null;
    }
  }

  return null;
}

export function sanitizeMessagesAttachments<T extends { experimental_attachments?: unknown }>(
  messages: readonly T[]
): T[] {
  return messages.map((msg) => {
    if (!Array.isArray(msg.experimental_attachments)) return msg;
    const cleaned: ChatAttachment[] = [];
    for (const item of msg.experimental_attachments) {
      if (cleaned.length >= MAX_ATTACHMENTS_PER_MESSAGE) break;
      const valid = sanitizeAttachment(item);
      if (valid) cleaned.push(valid);
    }
    const next = { ...msg };
    if (cleaned.length > 0) {
      next.experimental_attachments = cleaned;
    } else {
      delete next.experimental_attachments;
    }
    return next;
  });
}

export function prepareMessagesForStorage<T extends { experimental_attachments?: ChatAttachment[] }>(
  messages: readonly T[]
): T[] {
  return messages.map((msg) => {
    const atts = msg.experimental_attachments;
    if (!Array.isArray(atts) || atts.length === 0) return msg;
    const compacted: ChatAttachment[] = atts.map((att) => {
      const mime = (att.contentType ?? "").toLowerCase();
      if (mime.startsWith("text/") && typeof att.url === "string" && att.url.length <= STORAGE_KEEP_DATA_URL_BYTES) {
        return att;
      }
      const stub = `[Tệp đính kèm trước đó: ${att.name ?? "tệp"} (${att.contentType ?? "file"}) — dữ liệu gốc đã được lược bớt khi lưu lịch sử]`;
      return {
        ...(att.name ? { name: att.name } : {}),
        contentType: "text/plain",
        url: makeTextDataUrl(stub),
      };
    });
    return { ...msg, experimental_attachments: compacted };
  });
}
