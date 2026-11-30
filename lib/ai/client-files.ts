// lib/ai/client-files.ts — browser-side attachment preparation & image compression.

import { getMizeClient } from "@/src/client";
import {
  classifyFile,
  formatFileSize,
  formatTextAttachmentPayload,
  makeTextDataUrl,
  MAX_UPLOAD_BYTES,
  type AttachmentKind,
  type ChatAttachment,
} from "./attachments";
import { makeCaptureFilename } from "./capture";
import { extractPdfPagesInBrowser } from "./pdf-renderer";

export interface PreparedAttachment {
  id: string;
  name: string;
  kind: AttachmentKind;
  label: string;
  sizeBytes: number;
  originalBytes: number;
  previewUrl?: string;
  attachment: ChatAttachment;
  truncated?: boolean;
}

export interface PrepareChatFileOptions {
  extractImages?: boolean;
  maxImages?: number;
}

const MAX_IMAGE_DIM = 1536;
const PASSTHROUGH_IMAGE_BYTES = 250 * 1024;
const MAX_GIF_PASSTHROUGH_BYTES = 2 * 1024 * 1024;

function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Không đọc được tệp ảnh."));
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Dữ liệu ảnh không hợp lệ."));
    };
    reader.readAsDataURL(file);
  });
}

function loadImageDimensions(file: Blob): Promise<{ img: HTMLImageElement; revoke: () => void }> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    const revoke = () => URL.revokeObjectURL(objectUrl);
    img.onload = () => resolve({ img, revoke });
    img.onerror = () => {
      revoke();
      reject(new Error("Không giải mã được ảnh."));
    };
    img.src = objectUrl;
  });
}

function estimateBase64Bytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return dataUrl.length;
  const b64 = dataUrl.slice(comma + 1);
  return Math.floor((b64.length * 3) / 4);
}

export async function compressImageFile(file: File): Promise<{
  dataUrl: string;
  contentType: string;
  width: number;
  height: number;
  compressedBytes: number;
}> {
  const rawMime = file.type.toLowerCase();
  if (rawMime === "image/gif" && file.size <= MAX_GIF_PASSTHROUGH_BYTES) {
    const dataUrl = await readFileAsDataUrl(file);
    return {
      dataUrl,
      contentType: "image/gif",
      width: 0,
      height: 0,
      compressedBytes: file.size,
    };
  }

  const { img, revoke } = await loadImageDimensions(file);
  try {
    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;
    const scale = Math.min(1, MAX_IMAGE_DIM / Math.max(srcW || 1, srcH || 1));
    const width = Math.max(1, Math.round(srcW * scale));
    const height = Math.max(1, Math.round(srcH * scale));

    const passthroughMime =
      rawMime === "image/png" || rawMime === "image/webp" || rawMime === "image/jpeg"
        ? rawMime
        : rawMime === "image/jpg"
          ? "image/jpeg"
          : null;

    if (scale === 1 && file.size <= PASSTHROUGH_IMAGE_BYTES && passthroughMime) {
      const dataUrl = await readFileAsDataUrl(file);
      return {
        dataUrl,
        contentType: passthroughMime,
        width,
        height,
        compressedBytes: file.size,
      };
    }

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      const dataUrl = await readFileAsDataUrl(file);
      return {
        dataUrl,
        contentType: passthroughMime ?? "image/png",
        width,
        height,
        compressedBytes: file.size,
      };
    }

    ctx.drawImage(img, 0, 0, width, height);
    let dataUrl = canvas.toDataURL("image/webp", 0.84);
    let contentType = "image/webp";
    if (!dataUrl.startsWith("data:image/webp")) {
      dataUrl = canvas.toDataURL("image/jpeg", 0.86);
      contentType = "image/jpeg";
    }
    return {
      dataUrl,
      contentType,
      width,
      height,
      compressedBytes: estimateBase64Bytes(dataUrl),
    };
  } finally {
    revoke();
  }
}

export function createCaptureAttachment(input: {
  dataUrl: string;
  contentType: string;
  width: number;
  height: number;
  name?: string;
  label?: string;
}): PreparedAttachment {
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const name = input.name?.trim() || makeCaptureFilename();
  const bytes = estimateBase64Bytes(input.dataUrl);
  const label =
    input.label?.trim() ||
    (input.width > 0 && input.height > 0 ? `${input.width}×${input.height}` : "Ảnh chụp");

  return {
    id,
    name,
    kind: "image",
    label,
    sizeBytes: bytes,
    originalBytes: bytes,
    previewUrl: input.dataUrl,
    attachment: {
      name,
      contentType: input.contentType,
      url: input.dataUrl,
    },
  };
}

export async function prepareChatFileBundle(
  file: File,
  options?: PrepareChatFileOptions
): Promise<PreparedAttachment[]> {
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new Error(
      `Tệp “${file.name}” quá lớn (${formatFileSize(file.size)}, tối đa ${formatFileSize(MAX_UPLOAD_BYTES)}).`
    );
  }

  const kind = classifyFile(file.name, file.type);
  if (kind === "unsupported") {
    throw new Error(
      `Chưa hỗ trợ định dạng tệp “${file.name}”. Hỗ trợ: ảnh (PNG/JPG/WEBP/GIF), PDF, DOCX, XLSX, PPTX, và tệp văn bản/mã nguồn.`
    );
  }

  const makeId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  if (kind === "image") {
    const img = await compressImageFile(file);
    const dimLabel = img.width && img.height ? `${img.width}×${img.height}` : "GIF";
    return [
      {
        id: makeId(),
        name: file.name,
        kind,
        label: dimLabel,
        sizeBytes: img.compressedBytes,
        originalBytes: file.size,
        previewUrl: img.dataUrl,
        attachment: {
          name: file.name,
          contentType: img.contentType,
          url: img.dataUrl,
        },
      },
    ];
  }

  if (kind === "text") {
    const rawText = await file.text();
    if (rawText.slice(0, 8192).includes("\u0000")) {
      throw new Error(`Tệp “${file.name}” chứa dữ liệu nhị phân, không thể đọc dạng văn bản.`);
    }
    if (!rawText.trim()) {
      throw new Error(`Tệp “${file.name}” trống.`);
    }
    const label = "Văn bản";
    const payload = formatTextAttachmentPayload({
      name: file.name,
      label,
      sizeBytes: file.size,
      text: rawText,
    });
    return [
      {
        id: makeId(),
        name: file.name,
        kind,
        label,
        sizeBytes: file.size,
        originalBytes: file.size,
        truncated: payload.includes("…(tệp dài, đã cắt ở"),
        attachment: {
          name: file.name,
          contentType: "text/plain",
          url: makeTextDataUrl(payload),
        },
      },
    ];
  }

  const client = getMizeClient();
  if (client.cacheChatDocument) {
    if (kind === "pdf") {
      let pdfPages: { pages: { page: number; label: string; text: string }[]; totalPages: number; isScanned: boolean; bytes: Uint8Array } | null = null;
      try {
        pdfPages = await extractPdfPagesInBrowser(file);
      } catch {
        pdfPages = null;
      }

      const bytes = pdfPages?.bytes ?? new Uint8Array(await file.arrayBuffer());
      const cached = await client.cacheChatDocument({
        filename: file.name,
        mimeType: file.type || "application/pdf",
        bytes,
        pages: pdfPages?.pages,
        totalPages: pdfPages?.totalPages,
        isScanned: pdfPages?.isScanned,
      });
      const label = cached.meta.isScanned
        ? `PDF (Scan) · ${cached.meta.totalPages} trang`
        : `PDF · ${cached.meta.totalPages} trang`;
      return [
        {
          id: makeId(),
          name: file.name,
          kind,
          label,
          sizeBytes: file.size,
          originalBytes: file.size,
          attachment: {
            name: file.name,
            contentType: "text/plain",
            url: makeTextDataUrl(cached.manifest),
          },
        },
      ];
    }

    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const cached = await client.cacheChatDocument({
      filename: file.name,
      mimeType: file.type || undefined,
      bytes,
    });
    const unit = kind === "pptx" ? "slide" : kind === "xlsx" ? "sheet" : "phần";
    const kindUpper = kind.toUpperCase();
    const label =
      cached.meta.totalPages > 0 ? `${kindUpper} · ${cached.meta.totalPages} ${unit}` : kindUpper;
    return [
      {
        id: makeId(),
        name: file.name,
        kind,
        label,
        sizeBytes: file.size,
        originalBytes: file.size,
        attachment: {
          name: file.name,
          contentType: "text/plain",
          url: makeTextDataUrl(cached.manifest),
        },
      },
    ];
  }

  const data = await client.extractDocument(file, options);
  const extractedImages = data.images ?? [];
  const baseLabel = data.label ?? kind.toUpperCase();
  const label =
    extractedImages.length > 0 ? `${baseLabel} · ${extractedImages.length} ảnh` : baseLabel;

  const isImageOnlyPlaceholder =
    extractedImages.length > 0 && /^\[Tài liệu .+ không có lớp văn bản/.test(data.text.trim());

  const bundle: PreparedAttachment[] = [];

  if (!isImageOnlyPlaceholder && data.text.trim()) {
    const payload = formatTextAttachmentPayload({
      name: file.name,
      label,
      sizeBytes: file.size,
      text: data.text,
    });
    bundle.push({
      id: makeId(),
      name: file.name,
      kind,
      label,
      sizeBytes: file.size,
      originalBytes: file.size,
      truncated: Boolean(data.truncated) || payload.includes("…(tệp dài, đã cắt ở"),
      attachment: {
        name: file.name,
        contentType: "text/plain",
        url: makeTextDataUrl(payload),
      },
    });
  }

  for (const img of extractedImages) {
    const imgName = img.sourceLabel ? `${file.name} · ${img.sourceLabel}` : `${file.name} · ${img.name}`;
    const imgLabel = img.sourceLabel
      ? `${img.sourceLabel} · ${img.width}×${img.height}`
      : `${img.width}×${img.height}`;
    bundle.push({
      id: makeId(),
      name: imgName,
      kind: "image",
      label: imgLabel,
      sizeBytes: img.sizeBytes,
      originalBytes: img.sizeBytes,
      previewUrl: img.dataUrl,
      attachment: {
        name: imgName,
        contentType: img.mime,
        url: img.dataUrl,
      },
    });
  }

  if (bundle.length === 0) {
    const payload = formatTextAttachmentPayload({
      name: file.name,
      label,
      sizeBytes: file.size,
      text: data.text,
    });
    bundle.push({
      id: makeId(),
      name: file.name,
      kind,
      label,
      sizeBytes: file.size,
      originalBytes: file.size,
      truncated: Boolean(data.truncated) || payload.includes("…(tệp dài, đã cắt ở"),
      attachment: {
        name: file.name,
        contentType: "text/plain",
        url: makeTextDataUrl(payload),
      },
    });
  }

  return bundle;
}

export async function prepareChatFile(
  file: File,
  options?: PrepareChatFileOptions
): Promise<PreparedAttachment> {
  const bundle = await prepareChatFileBundle(file, options);
  return bundle[0];
}
