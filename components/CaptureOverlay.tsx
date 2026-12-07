"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { BoxSelect, Check, Crop, Loader2, RotateCcw, Sparkles, X } from "lucide-react";
import {
  captureDomRegion,
  clampRect,
  makeCaptureFilename,
  normalizeRect,
  unionRects,
  type CaptureRect,
} from "@/lib/ai/capture";
import { createCaptureAttachment } from "@/lib/ai/client-files";
import {
  ESCAPE_PRIORITY,
  highestEscapePriority,
  registerEscapeHandler,
} from "@/lib/mobile/backStack";
import { getPlatformCapabilities } from "@/src/client";
import { useAiCapture } from "@/store/useAiCapture";

interface HoveredBlock {
  el: HTMLElement;
  rect: CaptureRect;
  label: string;
}

export interface CaptureOverlayProps {
  containerRef: React.RefObject<HTMLElement | null>;
  pageTitle?: string;
}

function blockLabelFor(el: HTMLElement): string {
  if (el.getAttribute("data-mize-capture-block") === "title") {
    return "Tiêu đề trang";
  }
  const contentType = el.querySelector("[data-content-type]")?.getAttribute("data-content-type");
  switch (contentType) {
    case "image":
      return "Hình ảnh";
    case "heading":
      return "Tiêu đề mục";
    case "bulletListItem":
    case "numberedListItem":
    case "checkListItem":
      return "Danh sách";
    case "codeBlock":
      return "Khối mã";
    case "table":
      return "Bảng dữ liệu";
    case "pageCard":
      return "Thẻ trang";
    default:
      return "Khối nội dung";
  }
}

function rectFromDom(r: DOMRect): CaptureRect {
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

function findCaptureBlockAt(
  x: number,
  y: number,
  container: HTMLElement | null
): HoveredBlock | null {
  if (!container) return null;
  const under = document.elementsFromPoint(x, y);
  for (const node of under) {
    if (!(node instanceof HTMLElement)) continue;
    if (node.closest('[data-capture-ignore="true"]')) continue;
    if (!container.contains(node)) continue;
    const candidate = node.closest('[data-mize-capture-block], .bn-block-outer');
    if (!(candidate instanceof HTMLElement) || !container.contains(candidate)) continue;
    const rect = rectFromDom(candidate.getBoundingClientRect());
    if (rect.width < 12 || rect.height < 12) continue;
    return {
      el: candidate,
      rect,
      label: blockLabelFor(candidate),
    };
  }
  return null;
}

export function CaptureOverlay(props: CaptureOverlayProps) {
  if (!getPlatformCapabilities().supportsScreenCapture) {
    return null;
  }
  return <CaptureOverlayInner {...props} />;
}

function CaptureOverlayInner({ containerRef, pageTitle }: CaptureOverlayProps) {
  const active = useAiCapture((s) => s.active);
  const mode = useAiCapture((s) => s.mode);
  const setMode = useAiCapture((s) => s.setMode);
  const cancelCapture = useAiCapture((s) => s.cancelCapture);
  const enqueueAttachment = useAiCapture((s) => s.enqueueAttachment);

  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [draftRect, setDraftRect] = useState<CaptureRect | null>(null);
  const [hoverBlock, setHoverBlock] = useState<HoveredBlock | null>(null);
  const [selectedBlocks, setSelectedBlocks] = useState<HTMLElement[]>([]);
  const [capturing, setCapturing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const capturingRef = useRef(false);
  capturingRef.current = capturing;

  const resetLocalState = useCallback(() => {
    setDragStart(null);
    setDraftRect(null);
    setHoverBlock(null);
    setSelectedBlocks([]);
    setCapturing(false);
    setErrorMsg(null);
  }, []);

  const handleCancel = useCallback(() => {
    resetLocalState();
    const shouldReopen = cancelCapture();
    if (shouldReopen) {
      window.dispatchEvent(new Event("mize:open-ai"));
    }
  }, [cancelCapture, resetLocalState]);

  const performCapture = useCallback(
    async (rawRect: CaptureRect) => {
      const container = containerRef.current;
      if (!container || capturingRef.current) return;
      const bounds = rectFromDom(container.getBoundingClientRect());
      const clipped = clampRect(rawRect, bounds);
      const targetRect = clipped.width >= 16 && clipped.height >= 16 ? clipped : rawRect;
      if (targetRect.width < 16 || targetRect.height < 16) {
        setErrorMsg("Vùng chụp quá nhỏ (tối thiểu 16×16 px).");
        return;
      }

      setCapturing(true);
      setErrorMsg(null);
      try {
        const res = await captureDomRegion(container, targetRect, { maxDim: 1536 });
        const att = createCaptureAttachment({
          dataUrl: res.dataUrl,
          contentType: res.contentType,
          width: res.width,
          height: res.height,
          name: makeCaptureFilename(pageTitle),
        });
        resetLocalState();
        enqueueAttachment(att);
        window.dispatchEvent(new Event("mize:open-ai"));
      } catch (e) {
        setCapturing(false);
        setErrorMsg(e instanceof Error ? e.message : "Không thể chụp vùng đã chọn.");
      }
    },
    [containerRef, enqueueAttachment, pageTitle, resetLocalState]
  );

  useEffect(() => {
    if (!active) {
      resetLocalState();
      return;
    }
    const unregEsc = registerEscapeHandler(ESCAPE_PRIORITY.OVERLAY, () => {
      handleCancel();
      return true;
    });
    const onKey = (e: KeyboardEvent) => {
      if (highestEscapePriority() >= ESCAPE_PRIORITY.LOCK) return;
      if (e.key === "Enter" && !capturingRef.current) {
        if (mode === "region" && draftRect && draftRect.width >= 16 && draftRect.height >= 16) {
          e.preventDefault();
          void performCapture(draftRect);
        } else if (mode === "block" && selectedBlocks.length > 0) {
          e.preventDefault();
          const u = unionRects(selectedBlocks.map((el) => rectFromDom(el.getBoundingClientRect())));
          if (u) void performCapture(u);
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      unregEsc();
      window.removeEventListener("keydown", onKey, true);
    };
  }, [active, draftRect, handleCancel, mode, performCapture, resetLocalState, selectedBlocks]);

  if (!active) return null;

  const isDragging = dragStart !== null;
  const activeRegion =
    draftRect && draftRect.width >= 16 && draftRect.height >= 16 ? draftRect : null;

  const selectedUnion =
    mode === "block" && selectedBlocks.length > 0
      ? unionRects(selectedBlocks.map((el) => rectFromDom(el.getBoundingClientRect())))
      : null;

  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 820;

  return (
    <div data-capture-ignore="true" className="fixed inset-0 z-50 select-none">
      {/* Top Floating Toolbar */}
      <div
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        className="fixed left-1/2 top-3 z-[60] flex max-w-[calc(100vw-1.5rem)] -translate-x-1/2 flex-wrap items-center gap-1.5 rounded-2xl border border-zinc-200/90 bg-white/95 px-2.5 py-1.5 text-xs shadow-popover backdrop-blur-md dark:border-white/[0.12] dark:bg-[#1a1a1f]/95"
      >
        <div className="inline-flex rounded-xl bg-zinc-100 p-0.5 dark:bg-white/[0.06]">
          <button
            type="button"
            disabled={capturing}
            onClick={() => {
              setMode("region");
              setHoverBlock(null);
              setSelectedBlocks([]);
              setErrorMsg(null);
            }}
            className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition ${
              mode === "region"
                ? "bg-white text-zinc-900 ring-1 ring-zinc-200/80 dark:bg-zinc-800 dark:text-zinc-100 dark:ring-white/[0.12]"
                : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
            }`}
          >
            <Crop className="h-3.5 w-3.5" strokeWidth={1.85} />
            <span>Khoanh vùng</span>
          </button>
          <button
            type="button"
            disabled={capturing}
            onClick={() => {
              setMode("block");
              setDragStart(null);
              setDraftRect(null);
              setErrorMsg(null);
            }}
            className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition ${
              mode === "block"
                ? "bg-white text-zinc-900 ring-1 ring-zinc-200/80 dark:bg-zinc-800 dark:text-zinc-100 dark:ring-white/[0.12]"
                : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
            }`}
          >
            <BoxSelect className="h-3.5 w-3.5" strokeWidth={1.85} />
            <span>Chọn block</span>
          </button>
        </div>

        <span className="hidden px-1.5 text-[11px] text-zinc-500 dark:text-zinc-400 sm:inline">
          {mode === "region"
            ? "Kéo chuột khoanh vùng nội dung cần gửi AI"
            : "Bấm chọn khối để chụp (Shift+Click chọn nhiều khối)"}
        </span>

        {errorMsg && (
          <span className="rounded-md bg-red-50 px-2 py-0.5 text-[11px] text-red-700 dark:bg-red-950/60 dark:text-red-300">
            {errorMsg}
          </span>
        )}

        <button
          type="button"
          onClick={handleCancel}
          className="inline-flex items-center gap-1 rounded-lg border border-zinc-200/80 px-2 py-1 text-[11px] font-medium text-zinc-600 transition hover:bg-zinc-100 hover:text-zinc-900 dark:border-white/[0.1] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
        >
          <X className="h-3 w-3" strokeWidth={2} />
          <span>Hủy (Esc)</span>
        </button>
      </div>

      {mode === "region" ? (
        <div
          data-no-swipe-back="true"
          className="fixed inset-0 z-50 cursor-crosshair touch-none"
          onPointerDown={(e) => {
            if (e.button !== 0 || capturing) return;
            setErrorMsg(null);
            const pt = { x: e.clientX, y: e.clientY };
            setDragStart(pt);
            setDraftRect({ left: pt.x, top: pt.y, width: 0, height: 0 });
          }}
          onPointerMove={(e) => {
            if (!dragStart) return;
            setDraftRect(normalizeRect(dragStart.x, dragStart.y, e.clientX, e.clientY));
          }}
          onPointerUp={(e) => {
            if (!dragStart) return;
            const next = normalizeRect(dragStart.x, dragStart.y, e.clientX, e.clientY);
            setDragStart(null);
            if (next.width >= 16 && next.height >= 16) {
              setDraftRect(next);
            } else {
              setDraftRect(null);
            }
          }}
        >
          {draftRect && (draftRect.width > 2 || draftRect.height > 2) ? (
            <>
              {/* 4-strip darkened mask leaving selection bright */}
              <div
                className="pointer-events-none fixed left-0 right-0 top-0 bg-black/35"
                style={{ height: Math.max(0, draftRect.top) }}
              />
              <div
                className="pointer-events-none fixed left-0 bg-black/35"
                style={{
                  top: draftRect.top,
                  width: Math.max(0, draftRect.left),
                  height: draftRect.height,
                }}
              />
              <div
                className="pointer-events-none fixed right-0 bg-black/35"
                style={{
                  top: draftRect.top,
                  left: draftRect.left + draftRect.width,
                  height: draftRect.height,
                }}
              />
              <div
                className="pointer-events-none fixed bottom-0 left-0 right-0 bg-black/35"
                style={{ top: draftRect.top + draftRect.height }}
              />

              {/* Selection frame + size badge */}
              <div
                className="pointer-events-none fixed rounded-sm border-2 border-zinc-900 shadow-[0_0_0_1px_rgba(255,255,255,0.6)] dark:border-zinc-100"
                style={{
                  left: draftRect.left,
                  top: draftRect.top,
                  width: draftRect.width,
                  height: draftRect.height,
                }}
              >
                <span className="absolute -top-6 left-0 whitespace-nowrap rounded-md bg-zinc-900 px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-white shadow-sm dark:bg-zinc-100 dark:text-zinc-900">
                  {Math.round(draftRect.width)} × {Math.round(draftRect.height)} px
                </span>
              </div>
            </>
          ) : (
            <div className="pointer-events-none fixed inset-0 bg-black/20" />
          )}

          {!isDragging && activeRegion && (
            <div
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
              className="fixed z-[60] flex items-center gap-1.5 rounded-xl border border-zinc-200/90 bg-white/95 p-1.5 text-xs shadow-popover backdrop-blur-md dark:border-white/[0.12] dark:bg-[#1a1a1f]/95"
              style={{
                left: Math.min(vw - 260, Math.max(12, activeRegion.left)),
                top:
                  activeRegion.top + activeRegion.height + 52 < vh
                    ? activeRegion.top + activeRegion.height + 8
                    : Math.max(56, activeRegion.top - 46),
              }}
            >
              <button
                type="button"
                disabled={capturing}
                onClick={() => void performCapture(activeRegion)}
                className="inline-flex items-center gap-1 rounded-lg bg-zinc-900 px-2.5 py-1 text-[11.5px] font-medium text-white transition hover:bg-zinc-800 disabled:opacity-60 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
              >
                {capturing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Sparkles className="h-3.5 w-3.5" strokeWidth={2} />
                )}
                <span>{capturing ? "Đang chụp…" : "Gửi sang AI (↵)"}</span>
              </button>
              <button
                type="button"
                disabled={capturing}
                onClick={() => setDraftRect(null)}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] font-medium text-zinc-600 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-300 dark:hover:bg-white/[0.08]"
              >
                <RotateCcw className="h-3 w-3" strokeWidth={1.85} />
                <span>Vẽ lại</span>
              </button>
              <button
                type="button"
                disabled={capturing}
                onClick={handleCancel}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-800 dark:text-zinc-400 dark:hover:bg-white/[0.08]"
              >
                <span>Hủy</span>
              </button>
            </div>
          )}
        </div>
      ) : (
        <div
          className="fixed inset-0 z-50 cursor-pointer bg-black/15"
          onPointerMove={(e) => {
            if (capturing) return;
            setHoverBlock(findCaptureBlockAt(e.clientX, e.clientY, containerRef.current));
          }}
          onPointerLeave={() => setHoverBlock(null)}
          onClick={(e) => {
            if (capturing) return;
            const hit = findCaptureBlockAt(e.clientX, e.clientY, containerRef.current);
            if (!hit) return;
            if (e.shiftKey) {
              setSelectedBlocks((prev) =>
                prev.includes(hit.el) ? prev.filter((item) => item !== hit.el) : [...prev, hit.el]
              );
              return;
            }
            const targets =
              selectedBlocks.length > 0 && selectedBlocks.includes(hit.el)
                ? selectedBlocks
                : [hit.el];
            const u = unionRects(targets.map((el) => rectFromDom(el.getBoundingClientRect())));
            if (u) void performCapture(u);
          }}
        >
          {hoverBlock && !selectedBlocks.includes(hoverBlock.el) && (
            <div
              className="pointer-events-none fixed rounded-lg border-2 border-zinc-700 bg-zinc-900/10 transition-[top,left,width,height] duration-75 dark:border-zinc-200 dark:bg-zinc-100/10"
              style={{
                left: hoverBlock.rect.left - 3,
                top: hoverBlock.rect.top - 3,
                width: hoverBlock.rect.width + 6,
                height: hoverBlock.rect.height + 6,
              }}
            >
              <span className="absolute -top-6 left-0 whitespace-nowrap rounded-md bg-zinc-900 px-1.5 py-0.5 text-[10.5px] font-medium text-white shadow-sm dark:bg-zinc-100 dark:text-zinc-900">
                {hoverBlock.label}
              </span>
            </div>
          )}

          {selectedBlocks.map((el, idx) => {
            const r = rectFromDom(el.getBoundingClientRect());
            return (
              <div
                key={idx}
                className="pointer-events-none fixed rounded-lg border-2 border-emerald-500 bg-emerald-500/10"
                style={{
                  left: r.left - 3,
                  top: r.top - 3,
                  width: r.width + 6,
                  height: r.height + 6,
                }}
              />
            );
          })}

          {selectedUnion && (
            <div
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
              className="fixed bottom-5 left-1/2 z-[60] flex -translate-x-1/2 items-center gap-2 rounded-2xl border border-zinc-200/90 bg-white/95 px-3 py-1.5 text-xs shadow-popover backdrop-blur-md dark:border-white/[0.12] dark:bg-[#1a1a1f]/95"
            >
              <button
                type="button"
                disabled={capturing}
                onClick={() => void performCapture(selectedUnion)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-zinc-900 px-3 py-1 text-xs font-medium text-white transition hover:bg-zinc-800 disabled:opacity-60 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
              >
                {capturing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Check className="h-3.5 w-3.5" strokeWidth={2} />
                )}
                <span>
                  {capturing ? "Đang chụp…" : `Chụp ${selectedBlocks.length} khối gửi AI`}
                </span>
              </button>
              <button
                type="button"
                disabled={capturing}
                onClick={() => setSelectedBlocks([])}
                className="rounded-lg px-2 py-1 text-xs text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-800 dark:text-zinc-400 dark:hover:bg-white/[0.08]"
              >
                Bỏ chọn
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
