// lib/ai/pdf-renderer.ts — Browser/WebView PDF text extraction, page rendering, and coordinate cropping via pdfjs-dist.

import type { PDFDocumentProxy } from "pdfjs-dist";
import {
  getMizeClient,
  getPlatformCapabilities,
  type CachedDocumentPage,
  type DocumentRenderRequest,
  type DocumentRenderResponse,
  type NormalizedCrop,
} from "@/src/client";

const MAX_OPEN_PDFS = 5;
const MAX_CANVAS_EDGE_PX = 3400;
const MOBILE_MAX_OPEN_PDFS = 2;
const MOBILE_MAX_CANVAS_EDGE_PX = 1600;

export interface PdfRenderLimits {
  maxScale: number;
  defaultScale: number;
  maxCanvasEdge: number;
  maxOpenPdfs: number;
}

export function resolvePdfRenderLimits(
  req: Pick<DocumentRenderRequest, "crop">,
  isMobile: boolean
): PdfRenderLimits {
  if (isMobile) {
    return {
      maxScale: 1.5,
      defaultScale: req.crop ? 1.5 : 1.25,
      maxCanvasEdge: MOBILE_MAX_CANVAS_EDGE_PX,
      maxOpenPdfs: MOBILE_MAX_OPEN_PDFS,
    };
  }
  return {
    maxScale: 3.0,
    defaultScale: req.crop ? 2.2 : 1.7,
    maxCanvasEdge: MAX_CANVAS_EDGE_PX,
    maxOpenPdfs: MAX_OPEN_PDFS,
  };
}

interface TextItemLike {
  str?: string;
  hasEOL?: boolean;
}

const openDocs = new Map<string, PDFDocumentProxy>();
const loadingDocs = new Map<string, Promise<PDFDocumentProxy>>();
let pdfjsPromise: Promise<typeof import("pdfjs-dist")> | null = null;

async function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const [pdfjs, workerMod] = await Promise.all([
        import("pdfjs-dist"),
        import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
      ]);
      pdfjs.GlobalWorkerOptions.workerSrc = workerMod.default;
      return pdfjs;
    })();
  }
  return pdfjsPromise;
}

/**
 * Clamp normalized crop ratios into [0..1] while guaranteeing at least 1% area.
 */
export function clampNormalizedCrop(crop: NormalizedCrop): NormalizedCrop {
  const rawX = Number.isFinite(crop.x) ? crop.x : 0;
  const rawY = Number.isFinite(crop.y) ? crop.y : 0;
  const rawW = Number.isFinite(crop.width) ? crop.width : 1;
  const rawH = Number.isFinite(crop.height) ? crop.height : 1;

  const x = Math.min(0.99, Math.max(0, rawX));
  const y = Math.min(0.99, Math.max(0, rawY));
  const width = Math.min(1 - x, Math.max(0.01, rawW));
  const height = Math.min(1 - y, Math.max(0.01, rawH));

  return { x, y, width, height };
}

/**
 * Find the tight bounding box around non-white/non-transparent content in an RGBA buffer.
 */
export function computeAutoTrimBounds(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  whiteThreshold = 246,
  padding = 10
): { x: number; y: number; width: number; height: number } {
  if (width <= 0 || height <= 0) {
    return { x: 0, y: 0, width: Math.max(0, width), height: Math.max(0, height) };
  }

  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    const rowOffset = y * width * 4;
    for (let x = 0; x < width; x++) {
      const idx = rowOffset + x * 4;
      const alpha = pixels[idx + 3];
      if (alpha <= 16) continue;
      const r = pixels[idx];
      const g = pixels[idx + 1];
      const b = pixels[idx + 2];
      if (r < whiteThreshold || g < whiteThreshold || b < whiteThreshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    return { x: 0, y: 0, width, height };
  }

  const x0 = Math.max(0, minX - padding);
  const y0 = Math.max(0, minY - padding);
  const x1 = Math.min(width - 1, maxX + padding);
  const y1 = Math.min(height - 1, maxY + padding);

  return {
    x: x0,
    y: y0,
    width: x1 - x0 + 1,
    height: y1 - y0 + 1,
  };
}

/**
 * Reconstruct clean readable text from pdfjs textContent items.
 */
export function extractPdfTextFromItems(items: ReadonlyArray<TextItemLike>): string {
  const parts: string[] = [];
  for (const item of items) {
    const str = typeof item.str === "string" ? item.str : "";
    if (str) {
      parts.push(str);
      parts.push(item.hasEOL ? "\n" : " ");
    } else if (item.hasEOL) {
      parts.push("\n");
    }
  }
  return parts
    .join("")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/**
 * Heuristic detection for scanned / image-only PDFs with little or no text layer.
 */
export function detectScannedPdf(pages: ReadonlyArray<CachedDocumentPage>): boolean {
  if (pages.length === 0) return false;
  let totalNonWs = 0;
  for (const p of pages) {
    totalNonWs += p.text.replace(/\s+/g, "").length;
  }
  if (totalNonWs === 0) return true;
  if (pages.length >= 2 && totalNonWs / pages.length < 15) return true;
  return totalNonWs < 12;
}

/**
 * Release all cached PDF documents (used when user clears chat file cache).
 */
export function evictPdfDocumentCache(fileId?: string): void {
  if (fileId) {
    const doc = openDocs.get(fileId);
    if (doc) {
      openDocs.delete(fileId);
      void doc.loadingTask.destroy();
    }
    return;
  }
  Array.from(openDocs.values()).forEach((doc) => {
    void doc.loadingTask.destroy();
  });
  openDocs.clear();
}

function touchLru(fileId: string, doc: PDFDocumentProxy, maxOpen = MAX_OPEN_PDFS): void {
  if (openDocs.has(fileId)) {
    openDocs.delete(fileId);
  }
  openDocs.set(fileId, doc);
  while (openDocs.size > maxOpen) {
    const oldestKey = openDocs.keys().next().value;
    if (!oldestKey) break;
    const oldestDoc = openDocs.get(oldestKey);
    openDocs.delete(oldestKey);
    if (oldestDoc) {
      void oldestDoc.loadingTask.destroy();
    }
  }
}

async function getCachedPdfDocument(fileId: string, maxOpen: number): Promise<PDFDocumentProxy> {
  const existing = openDocs.get(fileId);
  if (existing) {
    touchLru(fileId, existing, maxOpen);
    return existing;
  }

  const inflight = loadingDocs.get(fileId);
  if (inflight) return inflight;

  const task = (async () => {
    const client = getMizeClient();
    if (!client.readCachedChatFileBytes) {
      throw new Error("Client không hỗ trợ đọc tệp từ bộ nhớ đệm.");
    }
    const bytes = await client.readCachedChatFileBytes(fileId);
    const pdfjs = await loadPdfJs();
    const loadingTask = pdfjs.getDocument({
      data: bytes.slice(),
      verbosity: pdfjs.VerbosityLevel?.ERRORS ?? 0,
    });
    const doc = await loadingTask.promise;
    touchLru(fileId, doc, maxOpen);
    return doc;
  })();

  loadingDocs.set(fileId, task);
  try {
    return await task;
  } finally {
    loadingDocs.delete(fileId);
  }
}

/**
 * Extract per-page text and page count from a PDF File inside the WebView.
 */
export async function extractPdfPagesInBrowser(file: File): Promise<{
  pages: CachedDocumentPage[];
  totalPages: number;
  isScanned: boolean;
  bytes: Uint8Array;
}> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const pdfjs = await loadPdfJs();
  const loadingTask = pdfjs.getDocument({
    data: bytes.slice(),
    verbosity: pdfjs.VerbosityLevel?.ERRORS ?? 0,
  });
  const doc = await loadingTask.promise;

  try {
    const totalPages = doc.numPages;
    const pages: CachedDocumentPage[] = [];
    for (let i = 1; i <= totalPages; i++) {
      const page = await doc.getPage(i);
      try {
        const textContent = await page.getTextContent();
        const text = extractPdfTextFromItems(textContent.items as TextItemLike[]);
        pages.push({
          page: i,
          label: `Trang ${i}`,
          text,
        });
      } finally {
        page.cleanup();
      }
    }
    return {
      pages,
      totalPages,
      isScanned: detectScannedPdf(pages),
      bytes,
    };
  } finally {
    await loadingTask.destroy();
  }
}

function drawCoordinateGrid(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  ctx.save();
  ctx.font = "600 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
  ctx.textBaseline = "top";

  for (let step = 1; step <= 9; step++) {
    const t = step / 10;
    const isMajor = step === 5;
    const x = Math.round(w * t);
    const y = Math.round(h * t);

    ctx.strokeStyle = isMajor ? "rgba(79, 70, 229, 0.65)" : "rgba(79, 70, 229, 0.36)";
    ctx.lineWidth = isMajor ? 1.5 : 1;

    ctx.beginPath();
    ctx.moveTo(x + 0.5, 0);
    ctx.lineTo(x + 0.5, h);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(w, y + 0.5);
    ctx.stroke();

    const label = t.toFixed(1);
    ctx.fillStyle = "rgba(255, 255, 255, 0.88)";
    ctx.fillRect(x + 2, 2, 24, 15);
    ctx.fillRect(2, y + 2, 24, 15);
    ctx.fillStyle = "rgba(55, 48, 163, 0.95)";
    ctx.fillText(label, x + 4, 4);
    ctx.fillText(label, 4, y + 4);
  }

  ctx.restore();
}

function encodeCanvasBytes(
  canvas: HTMLCanvasElement
): Promise<{ mime: string; bytesBase64: string }> {
  const toBlob = (mime: string, quality?: number) =>
    new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mime, quality));

  return (async () => {
    let mime = "image/webp";
    let blob = await toBlob(mime, 0.92);
    if (!blob || blob.size === 0) {
      mime = "image/png";
      blob = await toBlob(mime);
    }
    if (!blob || blob.size === 0) {
      throw new Error("Không thể mã hóa ảnh từ canvas PDF.");
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return { mime, bytesBase64: uint8ToBase64(bytes) };
  })();
}

function uint8ToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    const end = Math.min(i + chunk, bytes.length);
    const chars: string[] = [];
    for (let j = i; j < end; j++) {
      chars.push(String.fromCharCode(bytes[j]));
    }
    binary += chars.join("");
  }
  return btoa(binary);
}

/**
 * Render one page (optionally cropped, auto-trimmed, and overlaid with 0..1 ruler grid)
 * and return base64 image payload for Rust AI tools.
 */
export async function handlePdfRenderRequest(
  req: DocumentRenderRequest
): Promise<DocumentRenderResponse> {
  try {
    const limits = resolvePdfRenderLimits(req, getPlatformCapabilities().isMobile);
    const doc = await getCachedPdfDocument(req.fileId, limits.maxOpenPdfs);
    const totalPages = doc.numPages;
    if (req.page < 1 || req.page > totalPages) {
      return {
        requestId: req.requestId,
        ok: false,
        error: `Số trang ${req.page} vượt quá phạm vi tài liệu (1..${totalPages}).`,
      };
    }

    const page = await doc.getPage(req.page);
    let fullCanvas: HTMLCanvasElement | null = null;
    let croppedCanvas: HTMLCanvasElement | null = null;
    let trimmedCanvas: HTMLCanvasElement | null = null;
    try {
      const requestedScale = Math.max(
        1.0,
        Math.min(limits.maxScale, req.scale ?? limits.defaultScale)
      );
      const baseViewport = page.getViewport({ scale: 1.0 });
      const maxEdge = Math.max(baseViewport.width, baseViewport.height, 1);
      const safeScale = Math.min(requestedScale, limits.maxCanvasEdge / maxEdge);
      const viewport = page.getViewport({ scale: safeScale });

      fullCanvas = document.createElement("canvas");
      fullCanvas.width = Math.max(1, Math.round(viewport.width));
      fullCanvas.height = Math.max(1, Math.round(viewport.height));
      const fullCtx = fullCanvas.getContext("2d");
      if (!fullCtx) {
        throw new Error("Không tạo được context 2D để render PDF.");
      }

      fullCtx.fillStyle = "#ffffff";
      fullCtx.fillRect(0, 0, fullCanvas.width, fullCanvas.height);

      await page.render({
        canvas: fullCanvas,
        viewport,
      }).promise;

      let workCanvas = fullCanvas;
      if (req.crop) {
        const clamped = clampNormalizedCrop(req.crop);
        const sx = Math.max(0, Math.floor(clamped.x * fullCanvas.width));
        const sy = Math.max(0, Math.floor(clamped.y * fullCanvas.height));
        const sw = Math.max(1, Math.min(fullCanvas.width - sx, Math.round(clamped.width * fullCanvas.width)));
        const sh = Math.max(1, Math.min(fullCanvas.height - sy, Math.round(clamped.height * fullCanvas.height)));

        croppedCanvas = document.createElement("canvas");
        croppedCanvas.width = sw;
        croppedCanvas.height = sh;
        const croppedCtx = croppedCanvas.getContext("2d");
        if (!croppedCtx) {
          throw new Error("Không tạo được canvas cắt vùng PDF.");
        }
        croppedCtx.fillStyle = "#ffffff";
        croppedCtx.fillRect(0, 0, sw, sh);
        croppedCtx.drawImage(fullCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
        workCanvas = croppedCanvas;
      }

      if (req.autoTrim && workCanvas.width > 8 && workCanvas.height > 8) {
        const workCtx = workCanvas.getContext("2d");
        if (workCtx) {
          const imgData = workCtx.getImageData(0, 0, workCanvas.width, workCanvas.height);
          const bounds = computeAutoTrimBounds(imgData.data, workCanvas.width, workCanvas.height);
          if (
            bounds.width > 0 &&
            bounds.height > 0 &&
            (bounds.width < workCanvas.width || bounds.height < workCanvas.height)
          ) {
            trimmedCanvas = document.createElement("canvas");
            trimmedCanvas.width = bounds.width;
            trimmedCanvas.height = bounds.height;
            const trimmedCtx = trimmedCanvas.getContext("2d");
            if (trimmedCtx) {
              trimmedCtx.fillStyle = "#ffffff";
              trimmedCtx.fillRect(0, 0, bounds.width, bounds.height);
              trimmedCtx.drawImage(
                workCanvas,
                bounds.x,
                bounds.y,
                bounds.width,
                bounds.height,
                0,
                0,
                bounds.width,
                bounds.height
              );
              workCanvas = trimmedCanvas;
            }
          }
        }
      }

      if (req.showGrid) {
        const outCtx = workCanvas.getContext("2d");
        if (outCtx) {
          drawCoordinateGrid(outCtx, workCanvas.width, workCanvas.height);
        }
      }

      const encoded = await encodeCanvasBytes(workCanvas);
      return {
        requestId: req.requestId,
        ok: true,
        mime: encoded.mime,
        bytesBase64: encoded.bytesBase64,
        width: workCanvas.width,
        height: workCanvas.height,
        page: req.page,
        totalPages,
      };
    } finally {
      if (trimmedCanvas) {
        trimmedCanvas.width = 0;
        trimmedCanvas.height = 0;
      }
      if (croppedCanvas) {
        croppedCanvas.width = 0;
        croppedCanvas.height = 0;
      }
      if (fullCanvas) {
        fullCanvas.width = 0;
        fullCanvas.height = 0;
      }
      page.cleanup();
    }
  } catch (err) {
    return {
      requestId: req.requestId,
      ok: false,
      error: err instanceof Error ? err.message : "Render trang PDF thất bại.",
    };
  }
}
