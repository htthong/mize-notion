import { extractAssetRefs } from "../domain/text";
import type { WebMediaManager } from "../media";
import { MAX_AUTO_PAGE_IMAGES } from "./budget";

export const VISION_MAX_DIM = 1536;
export const VISION_DOC_MAX_DIM = 1280;
export const VISION_PASSTHROUGH_BYTES = 300 * 1024;
export const VISION_MAX_RAW_BYTES = 20 * 1024 * 1024;
export const VISION_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export interface OpenAiChatMessage {
  role: string;
  content: unknown;
  tool_call_id?: string;
  tool_calls?: unknown[];
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    const end = Math.min(i + chunk, bytes.length);
    const chars: string[] = [];
    for (let j = i; j < end; j += 1) chars.push(String.fromCharCode(bytes[j]));
    binary += chars.join("");
  }
  return btoa(binary);
}

export function bytesToDataUrl(bytes: Uint8Array, mime: string): string {
  return `data:${mime || "image/png"};base64,${bytesToBase64(bytes)}`;
}

export async function optimizeImageForVision(
  bytes: Uint8Array,
  mime: string,
  maxDim = VISION_MAX_DIM
): Promise<string | null> {
  if (bytes.byteLength === 0 || bytes.byteLength > VISION_MAX_RAW_BYTES) return null;
  if (bytes.byteLength <= VISION_PASSTHROUGH_BYTES) {
    return bytesToDataUrl(bytes, mime);
  }
  if (
    typeof document === "undefined" ||
    typeof createImageBitmap !== "function"
  ) {
    return bytes.byteLength <= VISION_MAX_OUTPUT_BYTES ? bytesToDataUrl(bytes, mime) : null;
  }
  try {
    const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
    copy.set(bytes);
    const bmp = await createImageBitmap(new Blob([copy], { type: mime }));
    try {
      const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height, 1));
      const w = Math.max(1, Math.round(bmp.width * scale));
      const h = Math.max(1, Math.round(bmp.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return bytesToDataUrl(bytes, mime);
      ctx.drawImage(bmp, 0, 0, w, h);
      const dataUrl = canvas.toDataURL("image/jpeg", 0.84);
      if (dataUrl.length <= VISION_MAX_OUTPUT_BYTES * 1.4) return dataUrl;
      return canvas.toDataURL("image/jpeg", 0.65);
    } finally {
      bmp.close();
    }
  } catch {
    return bytes.byteLength <= VISION_MAX_OUTPUT_BYTES ? bytesToDataUrl(bytes, mime) : null;
  }
}

export async function preloadPageImagesForVision(
  pageId: string,
  body: string,
  media: WebMediaManager,
  limit = MAX_AUTO_PAGE_IMAGES
): Promise<Array<{ fileName: string; alt?: string; dataUrl: string }>> {
  const refs = extractAssetRefs(body).slice(0, limit);
  const out: Array<{ fileName: string; alt?: string; dataUrl: string }> = [];
  for (const ref of refs) {
    try {
      const asset = await media.readAssetBytes(pageId, ref.fileName);
      if (!asset || !asset.mime.startsWith("image/")) continue;
      const dataUrl = await optimizeImageForVision(asset.bytes, asset.mime, VISION_MAX_DIM);
      if (dataUrl) {
        out.push({ fileName: ref.fileName, ...(ref.alt ? { alt: ref.alt } : {}), dataUrl });
      }
    } catch {
      // Skip unreadable image so AI turn still proceeds.
    }
  }
  return out;
}

function containsImagePart(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some(
    (p) => p && typeof p === "object" && (p as { type?: string }).type === "image_url"
  );
}

export function pruneOldToolImages<T extends { role: string; content: unknown }>(
  messages: T[],
  keepRecentImageTurns: number
): T[] {
  const imageTurnIndices: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i].role === "user" && containsImagePart(messages[i].content)) {
      imageTurnIndices.push(i);
    }
  }
  if (imageTurnIndices.length <= keepRecentImageTurns) return messages;

  const toPrune = new Set(
    imageTurnIndices.slice(0, imageTurnIndices.length - keepRecentImageTurns)
  );
  return messages.map((msg, idx) => {
    if (!toPrune.has(idx) || !Array.isArray(msg.content)) return msg;
    const prunedParts = msg.content.map((part) => {
      if (part && typeof part === "object" && (part as { type?: string }).type === "image_url") {
        return {
          type: "text",
          text: "[Ảnh từ bước trước đã được rút gọn để tiết kiệm ngữ cảnh]",
        };
      }
      return part;
    });
    return { ...msg, content: prunedParts };
  });
}
