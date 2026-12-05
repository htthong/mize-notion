// lib/mobile/imageCompress.ts — Normalizes camera photo filenames and shrinks oversized mobile captures before upload.

import { isMediaExtAllowed, mediaContentType, mediaExtOf } from "@/lib/media/shared";

const DEFAULT_MAX_EDGE = 2048;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

function canonicalMime(mimeType: string): string {
  return mimeType.split(";", 1)[0].trim().toLowerCase();
}

export function isImageMimeType(mimeType: string): boolean {
  return canonicalMime(mimeType).startsWith("image/");
}

export function isSupportedImageMime(mimeType: string): boolean {
  const clean = canonicalMime(mimeType);
  return (
    clean === "image/png" ||
    clean === "image/jpeg" ||
    clean === "image/jpg" ||
    clean === "image/webp" ||
    clean === "image/gif"
  );
}

function extFromImageMime(mimeType: string): string | null {
  const clean = canonicalMime(mimeType);
  if (clean === "") return "jpg";
  if (!isSupportedImageMime(clean)) return null;
  if (clean === "image/png") return "png";
  if (clean === "image/webp") return "webp";
  if (clean === "image/gif") return "gif";
  return "jpg";
}

const CONVERTIBLE_RASTER_EXT = /\.(?:heic|heif|avif|bmp|tif|tiff|jfif|ico|cur)$/i;

function compressedJpegName(name: string, stamp = Date.now()): string {
  if (isMediaExtAllowed(name)) {
    const stem = name.replace(/\.[^/\\.]+$/, "");
    if (stem) return `${stem}.jpg`;
  }
  const clean = name.replace(/\.+$/, "");
  return `${clean || `camera-${stamp}`}.jpg`;
}

export function normalizeCameraFilename(
  rawName: string,
  mimeType: string,
  stamp = Date.now()
): string {
  const base = (rawName.trim().split(/[\\/]/).pop() ?? "").trim();
  if (base && isMediaExtAllowed(base)) {
    return base;
  }
  const ext = extFromImageMime(mimeType);
  if (!ext) {
    const fallback = base.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
    return fallback || `shared-${stamp}`;
  }
  const stem = base
    .replace(CONVERTIBLE_RASTER_EXT, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${stem || `camera-${stamp}`}.${ext}`;
}

export async function prepareMobileImageFile(
  file: File,
  maxEdge = DEFAULT_MAX_EDGE,
  targetMaxBytes = DEFAULT_MAX_BYTES
): Promise<File> {
  const normalizedName = normalizeCameraFilename(file.name, file.type);
  const ext = mediaExtOf(normalizedName);
  const inferredMime = ext ? mediaContentType(ext) : "image/jpeg";
  const safeMime =
    file.type || (inferredMime === "application/octet-stream" ? "image/jpeg" : inferredMime);

  if (
    file.size <= targetMaxBytes ||
    typeof document === "undefined" ||
    typeof createImageBitmap !== "function" ||
    safeMime === "image/gif"
  ) {
    if (normalizedName === file.name && file.type === safeMime) return file;
    return new File([file], normalizedName, { type: safeMime });
  }

  let bitmap: ImageBitmap | null = null;
  let canvas: HTMLCanvasElement | null = null;
  try {
    bitmap = await createImageBitmap(file);
    const largest = Math.max(bitmap.width, bitmap.height, 1);
    const scale = largest > maxEdge ? maxEdge / largest : 1;
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));

    canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return new File([file], normalizedName, { type: safeMime });
    }
    ctx.drawImage(bitmap, 0, 0, width, height);

    const outMime = "image/jpeg";
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas?.toBlob(resolve, outMime, 0.86)
    );
    if (!blob || blob.size === 0 || blob.size >= file.size) {
      return new File([file], normalizedName, { type: safeMime });
    }
    const compressedName = compressedJpegName(normalizedName);
    return new File([blob], compressedName, { type: outMime });
  } catch {
    return new File([file], normalizedName, { type: safeMime });
  } finally {
    bitmap?.close();
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}
