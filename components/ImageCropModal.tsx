"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Crop, Loader2, Plus, RotateCcw, X } from "lucide-react";
import {
  clampRect,
  cropImageSourceToDataUrl,
  normalizeRect,
  type CaptureRect,
} from "@/lib/ai/capture";
import { createCaptureAttachment, type PreparedAttachment } from "@/lib/ai/client-files";

export interface ImageCropModalProps {
  item: PreparedAttachment;
  onReplace: (id: string, next: PreparedAttachment) => void;
  onAdd: (next: PreparedAttachment) => void;
  onClose: () => void;
}

export function ImageCropModal({ item, onReplace, onAdd, onClose }: ImageCropModalProps) {
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [cropRect, setCropRect] = useState<CaptureRect | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const src = item.previewUrl || item.attachment.url;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const toRelativePoint = (clientX: number, clientY: number) => {
    const el = imgRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(rect.width, clientX - rect.left)),
      y: Math.max(0, Math.min(rect.height, clientY - rect.top)),
      elWidth: rect.width,
      elHeight: rect.height,
    };
  };

  const applyCrop = async (mode: "replace" | "add") => {
    const el = imgRef.current;
    if (!el || !cropRect || cropRect.width < 12 || cropRect.height < 12 || busy) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    setBusy(true);
    setErrorMsg(null);
    try {
      const clipped = clampRect(cropRect, {
        left: 0,
        top: 0,
        width: rect.width,
        height: rect.height,
      });
      const out = await cropImageSourceToDataUrl(
        src,
        clipped,
        { width: rect.width, height: rect.height },
        1536
      );
      const baseName = item.name.replace(/\.[^.]+$/, "");
      const next = createCaptureAttachment({
        dataUrl: out.dataUrl,
        contentType: out.contentType,
        width: out.width,
        height: out.height,
        name: `${baseName}-crop.webp`,
      });
      if (mode === "replace") onReplace(item.id, next);
      else onAdd(next);
      onClose();
    } catch (e) {
      setBusy(false);
      setErrorMsg(e instanceof Error ? e.message : "Không thể cắt vùng ảnh này.");
    }
  };

  const hasCrop = Boolean(cropRect && cropRect.width >= 12 && cropRect.height >= 12);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Xem và cắt ảnh ${item.name}`}
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[90vh] w-full max-w-3xl animate-pop-in flex-col overflow-hidden rounded-2xl border border-zinc-200/80 bg-white shadow-popover dark:border-white/[0.1] dark:bg-[#18181c]"
      >
        <header className="flex items-center justify-between gap-2 border-b border-zinc-200/70 px-4 py-2.5 dark:border-white/[0.08]">
          <div className="flex min-w-0 items-center gap-2">
            <Crop className="h-4 w-4 shrink-0 text-indigo-500" strokeWidth={1.85} />
            <span className="truncate text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">
              {item.name}
            </span>
            <span className="shrink-0 text-[11px] text-zinc-400">{item.label}</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng"
            className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08]"
          >
            <X className="h-4 w-4" strokeWidth={1.85} />
          </button>
        </header>

        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-zinc-100/80 p-4 dark:bg-[#0e0e11]">
          <div
            className="relative inline-block cursor-crosshair select-none"
            onPointerDown={(e) => {
              if (e.button !== 0 || busy) return;
              const pt = toRelativePoint(e.clientX, e.clientY);
              if (!pt) return;
              setErrorMsg(null);
              setDragStart({ x: pt.x, y: pt.y });
              setCropRect({ left: pt.x, top: pt.y, width: 0, height: 0 });
            }}
            onPointerMove={(e) => {
              if (!dragStart) return;
              const pt = toRelativePoint(e.clientX, e.clientY);
              if (!pt) return;
              setCropRect(normalizeRect(dragStart.x, dragStart.y, pt.x, pt.y));
            }}
            onPointerUp={(e) => {
              if (!dragStart) return;
              const pt = toRelativePoint(e.clientX, e.clientY);
              setDragStart(null);
              if (!pt) return;
              const next = normalizeRect(dragStart.x, dragStart.y, pt.x, pt.y);
              setCropRect(next.width >= 12 && next.height >= 12 ? next : null);
            }}
          >
            <img
              ref={imgRef}
              src={src}
              alt={item.name}
              draggable={false}
              className="block max-h-[62vh] max-w-full rounded-lg object-contain shadow-sm"
            />
            {cropRect && (cropRect.width > 2 || cropRect.height > 2) && (
              <div
                className="pointer-events-none absolute rounded-sm border-2 border-indigo-500 bg-indigo-500/10 shadow-[0_0_0_9999px_rgba(0,0,0,0.38)]"
                style={{
                  left: cropRect.left,
                  top: cropRect.top,
                  width: cropRect.width,
                  height: cropRect.height,
                }}
              >
                <span className="absolute -top-6 left-0 whitespace-nowrap rounded bg-indigo-600 px-1.5 py-0.5 font-mono text-[10px] font-medium text-white">
                  {Math.round(cropRect.width)} × {Math.round(cropRect.height)}
                </span>
              </div>
            )}
          </div>
        </div>

        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-200/70 px-4 py-2.5 text-xs dark:border-white/[0.08]">
          <div className="text-[11.5px] text-zinc-500 dark:text-zinc-400">
            {errorMsg ? (
              <span className="text-red-600 dark:text-red-400">{errorMsg}</span>
            ) : (
              "Kéo chuột trên ảnh để chọn vùng muốn cắt."
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {hasCrop && (
              <button
                type="button"
                disabled={busy}
                onClick={() => setCropRect(null)}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs font-medium text-zinc-600 transition hover:bg-zinc-50 dark:border-white/[0.1] dark:text-zinc-300 dark:hover:bg-white/[0.06]"
              >
                <RotateCcw className="h-3 w-3" />
                <span>Chọn lại</span>
              </button>
            )}
            <button
              type="button"
              disabled={!hasCrop || busy}
              onClick={() => void applyCrop("add")}
              className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50/70 px-2.5 py-1.5 text-xs font-medium text-indigo-700 transition hover:bg-indigo-100 disabled:opacity-40 dark:border-indigo-500/40 dark:bg-indigo-500/15 dark:text-indigo-300"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Thêm vùng cắt</span>
            </button>
            <button
              type="button"
              disabled={!hasCrop || busy}
              onClick={() => void applyCrop("replace")}
              className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-500 disabled:opacity-40"
            >
              {busy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Check className="h-3.5 w-3.5" />
              )}
              <span>Thay bằng vùng cắt</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-white/[0.1] dark:text-zinc-200 dark:hover:bg-white/[0.06]"
            >
              Đóng
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
