import { extractPdfPagesInBrowser } from "@/lib/ai/pdf-renderer";
import type { ExtractedDocumentResult } from "@/src/client/MizeClient";
import { optimizeImageForVision, VISION_MAX_DIM } from "./vision";

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_TEXT_CHARS = 30_000;

const OFFICE_EXTS = new Set(["docx", "xlsx", "xls", "pptx", "doc", "ppt"]);
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif"]);

function extOf(filename: string): string {
  const dot = filename.lastIndexOf(".");
  return dot > 0 ? filename.slice(dot + 1).toLowerCase() : "";
}

export async function extractWebDocument(file: File): Promise<ExtractedDocumentResult> {
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new Error("Tệp vượt quá giới hạn 25 MB.");
  }

  const ext = extOf(file.name);
  if (OFFICE_EXTS.has(ext)) {
    throw new Error(
      "Định dạng Office (.docx/.xlsx/.pptx) hiện chỉ hỗ trợ trên bản Desktop/Android; trên Web hỗ trợ PDF, ảnh và file văn bản/code."
    );
  }

  if (file.type.startsWith("image/") || IMAGE_EXTS.has(ext)) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const mime = file.type || `image/${ext === "jpg" ? "jpeg" : ext || "png"}`;
    const dataUrl = await optimizeImageForVision(bytes, mime, VISION_MAX_DIM);
    return {
      name: file.name,
      label: "image",
      text: `[Ảnh đính kèm: ${file.name}]`,
      sizeBytes: file.size,
      ...(dataUrl
        ? {
            images: [
              {
                name: file.name,
                mime,
                dataUrl,
                width: 0,
                height: 0,
                sizeBytes: file.size,
              },
            ],
            totalImagesFound: 1,
          }
        : {}),
    };
  }

  if (ext === "pdf" || file.type === "application/pdf") {
    const pdf = await extractPdfPagesInBrowser(file);
    const joined = pdf.pages
      .map((p) => `--- Trang ${p.page} ---\n${p.text}`)
      .join("\n\n");
    const truncated = joined.length > MAX_TEXT_CHARS;
    return {
      name: file.name,
      label: "pdf",
      text: truncated ? joined.slice(0, MAX_TEXT_CHARS) : joined,
      truncated,
      sizeBytes: file.size,
      pageCount: pdf.totalPages,
    };
  }

  const rawText = await file.text();
  const truncated = rawText.length > MAX_TEXT_CHARS;
  return {
    name: file.name,
    label: ext || "text",
    text: truncated ? rawText.slice(0, MAX_TEXT_CHARS) : rawText,
    truncated,
    sizeBytes: file.size,
  };
}
