// lib/ai/capture.ts — region & block DOM capture engine (pure geometry + 3-layer renderer).

import { utf8ToBase64 } from "./attachments";

export interface CaptureRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface CaptureResult {
  dataUrl: string;
  contentType: string;
  width: number;
  height: number;
  bytes: number;
  method: "image-crop" | "svg-foreign-object" | "canvas-fallback";
}

export function normalizeRect(x1: number, y1: number, x2: number, y2: number): CaptureRect {
  const left = Math.min(x1, x2);
  const top = Math.min(y1, y2);
  const right = Math.max(x1, x2);
  const bottom = Math.max(y1, y2);
  return {
    left,
    top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

export function clampRect(rect: CaptureRect, bounds: CaptureRect): CaptureRect {
  const left = Math.max(bounds.left, Math.min(rect.left, bounds.left + bounds.width));
  const top = Math.max(bounds.top, Math.min(rect.top, bounds.top + bounds.height));
  const right = Math.max(left, Math.min(rect.left + rect.width, bounds.left + bounds.width));
  const bottom = Math.max(top, Math.min(rect.top + rect.height, bounds.top + bounds.height));
  return {
    left,
    top,
    width: right - left,
    height: bottom - top,
  };
}

export function computeCaptureScale(
  width: number,
  height: number,
  maxDim: number = 1536,
  dpr: number = 2
): number {
  const longest = Math.max(width, height);
  if (!Number.isFinite(longest) || longest <= 0) return 1;
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const safeMax = Number.isFinite(maxDim) && maxDim > 0 ? maxDim : 1536;
  return Math.min(safeDpr, safeMax / longest);
}

export function rectIntersectionArea(a: CaptureRect, b: CaptureRect): number {
  const xOverlap = Math.max(0, Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left));
  const yOverlap = Math.max(0, Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top));
  return xOverlap * yOverlap;
}

export function unionRects(rects: readonly CaptureRect[]): CaptureRect | null {
  if (rects.length === 0) return null;
  let minLeft = Infinity;
  let minTop = Infinity;
  let maxRight = -Infinity;
  let maxBottom = -Infinity;
  for (const r of rects) {
    if (r.width <= 0 && r.height <= 0) continue;
    minLeft = Math.min(minLeft, r.left);
    minTop = Math.min(minTop, r.top);
    maxRight = Math.max(maxRight, r.left + r.width);
    maxBottom = Math.max(maxBottom, r.top + r.height);
  }
  if (!Number.isFinite(minLeft) || !Number.isFinite(minTop)) return null;
  return {
    left: minLeft,
    top: minTop,
    width: Math.max(0, maxRight - minLeft),
    height: Math.max(0, maxBottom - minTop),
  };
}

export function makeCaptureFilename(pageTitle?: string, now: Date = new Date()): string {
  const folded = (pageTitle ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  const slug = folded || "trang";
  return `capture-${slug}-${hh}${mm}${ss}.webp`;
}

export const MAX_SELECTION_CHARS = 8000;

export function formatSelectionPrompt(selectedText: string, question?: string): string {
  const raw = selectedText.trim();
  const clamped =
    raw.length > MAX_SELECTION_CHARS ? `${raw.slice(0, MAX_SELECTION_CHARS).trimEnd()}…` : raw;
  const quoted = clamped
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join("\n");
  const cleanQuestion = question?.trim() || "Giải thích ngắn gọn đoạn nội dung này.";
  return `${quoted}\n\n${cleanQuestion}`;
}

function estimateDataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return dataUrl.length;
  return Math.floor(((dataUrl.length - comma - 1) * 3) / 4);
}

function exportCanvasDataUrl(canvas: HTMLCanvasElement): { dataUrl: string; contentType: string; bytes: number } {
  let dataUrl = canvas.toDataURL("image/webp", 0.88);
  let contentType = "image/webp";
  if (!dataUrl.startsWith("data:image/webp")) {
    dataUrl = canvas.toDataURL("image/png");
    contentType = "image/png";
  }
  return {
    dataUrl,
    contentType,
    bytes: estimateDataUrlBytes(dataUrl),
  };
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Không đọc được dữ liệu ảnh."));
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Dữ liệu ảnh không hợp lệ."));
    };
    reader.readAsDataURL(blob);
  });
}

function loadHtmlImage(src: string, crossOrigin?: boolean): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (crossOrigin) img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Không tải được ảnh để chụp."));
    img.src = src;
  });
}

async function resolveImageAsDataUrl(src: string, existingEl?: HTMLImageElement): Promise<string | null> {
  if (!src) return null;
  if (src.startsWith("data:")) return src;

  if (existingEl && existingEl.complete && existingEl.naturalWidth > 0) {
    try {
      const c = document.createElement("canvas");
      c.width = existingEl.naturalWidth;
      c.height = existingEl.naturalHeight;
      const ctx = c.getContext("2d");
      if (ctx) {
        ctx.drawImage(existingEl, 0, 0);
        return c.toDataURL("image/png");
      }
    } catch {
      // Canvas tainted; fall through to fetch.
    }
  }

  try {
    const resp = await fetch(src);
    if (!resp.ok) return null;
    const blob = await resp.blob();
    return await blobToDataUrl(blob);
  } catch {
    return null;
  }
}

export async function cropImageSourceToDataUrl(
  src: string,
  cropRectInEl: CaptureRect,
  elRect: { width: number; height: number },
  maxDim: number = 1536
): Promise<{ dataUrl: string; contentType: string; width: number; height: number; bytes: number }> {
  const safeSrc = (await resolveImageAsDataUrl(src)) ?? src;
  const img = await loadHtmlImage(safeSrc, !safeSrc.startsWith("data:"));

  const natW = img.naturalWidth || img.width;
  const natH = img.naturalHeight || img.height;
  if (!natW || !natH || elRect.width <= 0 || elRect.height <= 0) {
    throw new Error("Ảnh không có kích thước hợp lệ để cắt.");
  }

  const scaleX = natW / elRect.width;
  const scaleY = natH / elRect.height;

  const sx = Math.max(0, Math.min(natW - 1, Math.round(cropRectInEl.left * scaleX)));
  const sy = Math.max(0, Math.min(natH - 1, Math.round(cropRectInEl.top * scaleY)));
  const sw = Math.max(1, Math.min(natW - sx, Math.round(cropRectInEl.width * scaleX)));
  const sh = Math.max(1, Math.min(natH - sy, Math.round(cropRectInEl.height * scaleY)));

  const outScale = Math.min(1, maxDim / Math.max(sw, sh));
  const outW = Math.max(1, Math.round(sw * outScale));
  const outH = Math.max(1, Math.round(sh * outScale));

  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Không khởi tạo được canvas cắt ảnh.");

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, outW, outH);
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, outW, outH);

  const exported = exportCanvasDataUrl(canvas);
  return {
    ...exported,
    width: outW,
    height: outH,
  };
}

function trySingleImageDirectMatch(
  container: HTMLElement,
  viewportRect: CaptureRect
): { img: HTMLImageElement; rect: DOMRect } | null {
  const regionArea = viewportRect.width * viewportRect.height;
  if (regionArea <= 0) return null;

  const imgs = Array.from(container.querySelectorAll("img"));
  let best: { img: HTMLImageElement; rect: DOMRect; area: number } | null = null;
  for (const img of imgs) {
    if (!img.complete || img.naturalWidth === 0) continue;
    const r = img.getBoundingClientRect();
    const area = rectIntersectionArea(r, viewportRect);
    if (area > 0 && (!best || area > best.area)) {
      best = { img, rect: r, area };
    }
  }
  if (!best || best.area / regionArea < 0.9) return null;

  const textSelectors =
    ".bn-block-content:not([data-content-type='image']), [data-mize-capture-block='title'], input, textarea, h1, h2, h3, p, li, blockquote, pre, td, th";
  for (const el of Array.from(container.querySelectorAll(textSelectors))) {
    if (el.contains(best.img)) continue;
    const hasText =
      el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
        ? el.value.trim().length > 0
        : (el.textContent ?? "").trim().length > 0;
    if (!hasText) continue;
    if (rectIntersectionArea(el.getBoundingClientRect(), viewportRect) > 16) {
      return null;
    }
  }

  return { img: best.img, rect: best.rect };
}

const INLINED_STYLE_PROPS = [
  "color",
  "backgroundColor",
  "backgroundImage",
  "borderTopColor",
  "borderRightColor",
  "borderBottomColor",
  "borderLeftColor",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "borderTopStyle",
  "borderRightStyle",
  "borderBottomStyle",
  "borderLeftStyle",
  "borderRadius",
  "fontFamily",
  "fontSize",
  "fontWeight",
  "fontStyle",
  "lineHeight",
  "letterSpacing",
  "textAlign",
  "textDecoration",
  "whiteSpace",
  "wordBreak",
  "display",
  "flexDirection",
  "alignItems",
  "justifyContent",
  "gap",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "marginTop",
  "marginRight",
  "marginBottom",
  "marginLeft",
  "width",
  "maxWidth",
  "boxSizing",
  "opacity",
  "listStyleType",
] as const;

async function buildPreparedClone(
  container: HTMLElement,
  viewportRect: CaptureRect
): Promise<{
  clone: HTMLElement;
  inlinedImages: Map<HTMLImageElement, string>;
}> {
  const clone = container.cloneNode(true) as HTMLElement;
  const origElements = [container, ...Array.from(container.querySelectorAll("*"))];
  const cloneElements = [clone, ...Array.from(clone.querySelectorAll("*"))];
  const inlinedImages = new Map<HTMLImageElement, string>();

  const len = Math.min(origElements.length, cloneElements.length);
  const pendingImgTasks: Promise<void>[] = [];

  for (let i = 0; i < len; i++) {
    const origEl = origElements[i];
    const cloneEl = cloneElements[i];
    if (!(origEl instanceof HTMLElement) || !(cloneEl instanceof HTMLElement)) {
      if (origEl instanceof SVGElement && cloneEl instanceof SVGElement) {
        const cs = window.getComputedStyle(origEl);
        cloneEl.style.color = cs.color;
        cloneEl.style.width = cs.width;
        cloneEl.style.height = cs.height;
      }
      continue;
    }

    const cs = window.getComputedStyle(origEl);
    for (const prop of INLINED_STYLE_PROPS) {
      cloneEl.style[prop] = cs[prop];
    }

    if (origEl instanceof HTMLInputElement || origEl instanceof HTMLTextAreaElement) {
      const replacement = document.createElement("div");
      replacement.setAttribute("style", cloneEl.getAttribute("style") ?? "");
      replacement.style.display = "flex";
      replacement.style.alignItems = "center";
      replacement.style.whiteSpace = origEl instanceof HTMLTextAreaElement ? "pre-wrap" : "nowrap";
      replacement.style.overflow = "hidden";
      replacement.textContent = origEl.value || origEl.placeholder || "";
      if (!origEl.value && origEl.placeholder) {
        replacement.style.opacity = "0.45";
      }
      cloneEl.replaceWith(replacement);
      continue;
    }

    if (origEl instanceof HTMLImageElement && cloneEl instanceof HTMLImageElement) {
      const rect = origEl.getBoundingClientRect();
      if (rectIntersectionArea(rect, viewportRect) > 0) {
        const src = origEl.currentSrc || origEl.src;
        pendingImgTasks.push(
          resolveImageAsDataUrl(src, origEl).then((dataUrl) => {
            if (dataUrl) {
              inlinedImages.set(origEl, dataUrl);
              cloneEl.src = dataUrl;
              cloneEl.removeAttribute("srcset");
            }
          })
        );
      }
    }
  }

  await Promise.all(pendingImgTasks);

  for (const ignored of Array.from(
    clone.querySelectorAll(
      '[data-capture-ignore="true"], .bn-side-menu, .bn-formatting-toolbar, .bn-slash-menu, .mantine-Menu-dropdown'
    )
  )) {
    ignored.remove();
  }

  return { clone, inlinedImages };
}

async function renderViaSvgForeignObject(
  container: HTMLElement,
  clone: HTMLElement,
  viewportRect: CaptureRect,
  bgColor: string,
  outW: number,
  outH: number
): Promise<CaptureResult> {
  const containerRect = container.getBoundingClientRect();
  const viewW = Math.max(1, Math.ceil(viewportRect.width));
  const viewH = Math.max(1, Math.ceil(viewportRect.height));

  const wrapper = document.createElement("div");
  wrapper.setAttribute("xmlns", "http://www.w3.org/1999/xhtml");
  wrapper.style.width = `${viewW}px`;
  wrapper.style.height = `${viewH}px`;
  wrapper.style.overflow = "hidden";
  wrapper.style.position = "relative";
  wrapper.style.backgroundColor = bgColor;
  wrapper.style.margin = "0";
  wrapper.style.padding = "0";

  clone.style.position = "absolute";
  clone.style.left = `${-(viewportRect.left - containerRect.left)}px`;
  clone.style.top = `${-(viewportRect.top - containerRect.top)}px`;
  clone.style.width = `${containerRect.width}px`;
  clone.style.minHeight = `${containerRect.height}px`;
  clone.style.margin = "0";
  wrapper.appendChild(clone);

  const xhtml = new XMLSerializer().serializeToString(wrapper);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${viewW}" height="${viewH}" viewBox="0 0 ${viewW} ${viewH}">` +
    `<foreignObject x="0" y="0" width="100%" height="100%">${xhtml}</foreignObject>` +
    `</svg>`;
  const svgDataUrl = `data:image/svg+xml;base64,${utf8ToBase64(svg)}`;

  const svgImg = await loadHtmlImage(svgDataUrl);
  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Không tạo được canvas.");

  ctx.fillStyle = bgColor;
  ctx.fillRect(0, 0, outW, outH);
  ctx.drawImage(svgImg, 0, 0, outW, outH);

  const exported = exportCanvasDataUrl(canvas);
  return {
    ...exported,
    width: outW,
    height: outH,
    method: "svg-foreign-object",
  };
}

async function renderViaCanvasFallback(
  container: HTMLElement,
  viewportRect: CaptureRect,
  inlinedImages: Map<HTMLImageElement, string>,
  bgColor: string,
  scale: number,
  outW: number,
  outH: number
): Promise<CaptureResult> {
  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Không tạo được canvas.");

  ctx.scale(scale, scale);
  ctx.fillStyle = bgColor;
  ctx.fillRect(0, 0, viewportRect.width, viewportRect.height);

  // 1. Draw visible block backgrounds & borders (cards, code, callouts, quotes)
  for (const el of Array.from(
    container.querySelectorAll("[data-page-card], pre, code, blockquote, .bn-block-content")
  )) {
    if (!(el instanceof HTMLElement)) continue;
    if (el.closest('[data-capture-ignore="true"]')) continue;
    const rect = el.getBoundingClientRect();
    if (rectIntersectionArea(rect, viewportRect) <= 0) continue;
    const cs = window.getComputedStyle(el);
    const x = rect.left - viewportRect.left;
    const y = rect.top - viewportRect.top;
    if (cs.backgroundColor && cs.backgroundColor !== "rgba(0, 0, 0, 0)" && cs.backgroundColor !== "transparent") {
      ctx.fillStyle = cs.backgroundColor;
      ctx.fillRect(x, y, rect.width, rect.height);
    }
    const bw = parseFloat(cs.borderTopWidth) || 0;
    if (bw > 0 && cs.borderTopStyle !== "none") {
      ctx.strokeStyle = cs.borderTopColor;
      ctx.lineWidth = bw;
      ctx.strokeRect(x, y, rect.width, rect.height);
    }
  }

  // 2. Draw visible images
  for (const imgEl of Array.from(container.querySelectorAll("img"))) {
    const rect = imgEl.getBoundingClientRect();
    if (rectIntersectionArea(rect, viewportRect) <= 0) continue;
    const src = inlinedImages.get(imgEl) ?? (imgEl.src.startsWith("data:") ? imgEl.src : null);
    if (!src) continue;
    try {
      const loaded = await loadHtmlImage(src);
      ctx.drawImage(
        loaded,
        rect.left - viewportRect.left,
        rect.top - viewportRect.top,
        rect.width,
        rect.height
      );
    } catch {
      // Skip unreadable image in fallback
    }
  }

  // 3. Draw input/textarea values (e.g. page title)
  ctx.textBaseline = "top";
  for (const field of Array.from(container.querySelectorAll("input, textarea"))) {
    if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) continue;
    const val = field.value;
    if (!val.trim()) continue;
    const rect = field.getBoundingClientRect();
    if (rectIntersectionArea(rect, viewportRect) <= 0) continue;
    const cs = window.getComputedStyle(field);
    ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    ctx.fillStyle = cs.color;
    ctx.fillText(val, rect.left - viewportRect.left, rect.top - viewportRect.top + 2);
  }

  // 4. Draw visible text lines via Range geometry
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const text = node.textContent ?? "";
    if (!text.trim()) continue;
    const parent = node.parentElement;
    if (!parent || parent.closest('[data-capture-ignore="true"], .bn-side-menu, .bn-formatting-toolbar')) {
      continue;
    }
    const cs = window.getComputedStyle(parent);
    if (cs.visibility === "hidden" || cs.display === "none") continue;

    ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    ctx.fillStyle = cs.color;

    const range = document.createRange();
    let lineStart = 0;
    let curLineTop: number | null = null;
    let curLineLeft = 0;

    const flushSegment = (endIdx: number) => {
      if (curLineTop === null || endIdx <= lineStart) return;
      const seg = text.slice(lineStart, endIdx);
      if (!seg.trim()) return;
      ctx.fillText(seg, curLineLeft - viewportRect.left, curLineTop - viewportRect.top);
    };

    for (let i = 0; i < text.length; i++) {
      range.setStart(node, i);
      range.setEnd(node, i + 1);
      const r = range.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      if (rectIntersectionArea(r, viewportRect) <= 0) {
        if (curLineTop !== null) {
          flushSegment(i);
          curLineTop = null;
        }
        lineStart = i + 1;
        continue;
      }
      if (curLineTop === null) {
        curLineTop = r.top;
        curLineLeft = r.left;
        lineStart = i;
      } else if (Math.abs(r.top - curLineTop) > 4) {
        flushSegment(i);
        curLineTop = r.top;
        curLineLeft = r.left;
        lineStart = i;
      }
    }
    flushSegment(text.length);
  }

  const exported = exportCanvasDataUrl(canvas);
  return {
    ...exported,
    width: outW,
    height: outH,
    method: "canvas-fallback",
  };
}

export async function captureDomRegion(
  container: HTMLElement,
  viewportRect: CaptureRect,
  options?: { maxDim?: number }
): Promise<CaptureResult> {
  const maxDim = options?.maxDim ?? 1536;
  const safeRect: CaptureRect = {
    left: viewportRect.left,
    top: viewportRect.top,
    width: Math.max(16, viewportRect.width),
    height: Math.max(16, viewportRect.height),
  };

  // Layer 1: Direct full-res image crop when capturing inside a single image
  const direct = trySingleImageDirectMatch(container, safeRect);
  if (direct) {
    try {
      const cropInEl: CaptureRect = {
        left: Math.max(0, safeRect.left - direct.rect.left),
        top: Math.max(0, safeRect.top - direct.rect.top),
        width: Math.min(direct.rect.width, safeRect.width),
        height: Math.min(direct.rect.height, safeRect.height),
      };
      const cropped = await cropImageSourceToDataUrl(
        direct.img.currentSrc || direct.img.src,
        cropInEl,
        { width: direct.rect.width, height: direct.rect.height },
        maxDim
      );
      return {
        ...cropped,
        method: "image-crop",
      };
    } catch {
      // Fall through to DOM layers
    }
  }

  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  const scale = computeCaptureScale(safeRect.width, safeRect.height, maxDim, Math.min(2, dpr));
  const outW = Math.max(1, Math.round(safeRect.width * scale));
  const outH = Math.max(1, Math.round(safeRect.height * scale));
  const isDark =
    typeof document !== "undefined" && document.documentElement.classList.contains("dark");
  const bgColor = isDark ? "#141416" : "#ffffff";

  const { clone, inlinedImages } = await buildPreparedClone(container, safeRect);

  // Layer 2: SVG <foreignObject>
  try {
    return await renderViaSvgForeignObject(container, clone, safeRect, bgColor, outW, outH);
  } catch {
    // Layer 3: Pure Canvas2D fallback when WebKit taints foreignObject
    return renderViaCanvasFallback(container, safeRect, inlinedImages, bgColor, scale, outW, outH);
  }
}
