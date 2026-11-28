// lib/ai/client-files.ts — browser-side attachment preparation & image compression.

import {
  classifyFile,
  formatFileSize,
  formatTextAttachmentPayload,
  makeTextDataUrl,
  MAX_UPLOAD_BYTES,
  type AttachmentKind,
  type ChatAttachment,
} from "./attachments";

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

export async function prepareChatFile(file: File): Promise<PreparedAttachment> {
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new Error(`Tệp “${file.name}” quá lớn (${formatFileSize(file.size)}, tối đa 10 MB).`);
  }

  const kind = classifyFile(file.name, file.type);
  if (kind === "unsupported") {
    throw new Error(
      `Chưa hỗ trợ định dạng tệp “${file.name}”. Hỗ trợ: ảnh (PNG/JPG/WEBP/GIF), PDF, DOCX, XLSX, PPTX, và tệp văn bản/mã nguồn.`
    );
  }

  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  if (kind === "image") {
    const img = await compressImageFile(file);
    const dimLabel = img.width && img.height ? `${img.width}×${img.height}` : "GIF";
    return {
      id,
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
    };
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
    return {
      id,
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
    };
  }

  const form = new FormData();
  form.append("file", file);
  const res = await fetch("/api/ai/extract", { method: "POST", body: form });
  const data = (await res.json().catch(() => null)) as
    | {
        error?: string;
        name?: string;
        label?: string;
        text?: string;
        truncated?: boolean;
        sizeBytes?: number;
      }
    | null;
  if (!res.ok || !data || typeof data.text !== "string") {
    throw new Error(data?.error ?? `Không đọc được tệp “${file.name}” (HTTP ${res.status}).`);
  }

  const label = data.label ?? kind.toUpperCase();
  const payload = formatTextAttachmentPayload({
    name: file.name,
    label,
    sizeBytes: file.size,
    text: data.text,
  });

  return {
    id,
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
  };
}
