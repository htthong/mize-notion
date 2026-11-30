"use client";

import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

export interface TooltipRect {
  left: number;
  top: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

export interface TooltipSize {
  width: number;
  height: number;
}

export interface TooltipViewport {
  width: number;
  height: number;
}

export type TooltipSide = "top" | "bottom";

export interface TooltipProps {
  label: string;
  description?: string;
  shortcut?: string;
  side?: TooltipSide;
  delayMs?: number;
  children: ReactNode;
}

/**
 * Compute fixed viewport coordinates for a tooltip centered over its anchor,
 * flipping top/bottom if the preferred side clips past the viewport edge.
 */
export function computeTooltipPosition(
  anchor: TooltipRect,
  tooltip: TooltipSize,
  viewport: TooltipViewport,
  preferredSide: TooltipSide = "top",
  gap = 8,
  margin = 8
): { left: number; top: number; side: TooltipSide } {
  const maxLeft = Math.max(margin, viewport.width - tooltip.width - margin);
  const centeredLeft = anchor.left + anchor.width / 2 - tooltip.width / 2;
  const left = Math.min(maxLeft, Math.max(margin, Math.round(centeredLeft)));

  const topCandidate = anchor.top - tooltip.height - gap;
  const bottomCandidate = anchor.bottom + gap;
  const fitsTop = topCandidate >= margin;
  const fitsBottom = bottomCandidate + tooltip.height <= viewport.height - margin;

  let side: TooltipSide = preferredSide;
  if (preferredSide === "top" && !fitsTop && fitsBottom) {
    side = "bottom";
  } else if (preferredSide === "bottom" && !fitsBottom && fitsTop) {
    side = "top";
  }

  const maxTop = Math.max(margin, viewport.height - tooltip.height - margin);
  const rawTop = side === "top" ? topCandidate : bottomCandidate;
  const top = Math.min(maxTop, Math.max(margin, Math.round(rawTop)));

  return { left, top, side };
}

export function Tooltip({
  label,
  description,
  shortcut,
  side = "top",
  delayMs = 180,
  children,
}: TooltipProps) {
  const tooltipId = useId();
  const anchorRef = useRef<HTMLSpanElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useEffect(() => {
    setMounted(true);
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const scheduleOpen = () => {
    clearTimer();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setOpen(true);
    }, delayMs);
  };

  const closeNow = () => {
    clearTimer();
    setOpen(false);
    setPos(null);
  };

  useLayoutEffect(() => {
    if (!open) return;

    const update = () => {
      const anchorEl = anchorRef.current;
      const tipEl = tooltipRef.current;
      if (!anchorEl || !tipEl) return;
      const anchorRect = anchorEl.getBoundingClientRect();
      const tipRect = tipEl.getBoundingClientRect();
      const next = computeTooltipPosition(
        {
          left: anchorRect.left,
          top: anchorRect.top,
          width: anchorRect.width,
          height: anchorRect.height,
          right: anchorRect.right,
          bottom: anchorRect.bottom,
        },
        { width: tipRect.width, height: tipRect.height },
        { width: window.innerWidth, height: window.innerHeight },
        side
      );
      setPos({ left: next.left, top: next.top });
    };

    update();
    const handleViewportChange = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      setOpen(false);
      setPos(null);
    };
    window.addEventListener("scroll", handleViewportChange, true);
    window.addEventListener("resize", handleViewportChange);
    return () => {
      window.removeEventListener("scroll", handleViewportChange, true);
      window.removeEventListener("resize", handleViewportChange);
    };
  }, [open, side, label, description, shortcut]);

  return (
    <span
      ref={anchorRef}
      className="inline-flex min-w-0"
      aria-describedby={open ? tooltipId : undefined}
      onMouseEnter={scheduleOpen}
      onMouseLeave={closeNow}
      onFocusCapture={scheduleOpen}
      onBlurCapture={closeNow}
      onPointerDownCapture={closeNow}
    >
      {children}
      {mounted &&
        open &&
        createPortal(
          <div
            id={tooltipId}
            ref={tooltipRef}
            role="tooltip"
            style={
              pos
                ? { left: `${pos.left}px`, top: `${pos.top}px`, opacity: 1 }
                : { left: "-9999px", top: "-9999px", opacity: 0 }
            }
            className="pointer-events-none fixed z-[120] max-w-[235px] rounded-xl border border-zinc-800/80 bg-zinc-900/95 px-2.5 py-1.5 text-left text-white shadow-lg backdrop-blur-sm transition-opacity duration-100 dark:border-white/10 dark:bg-zinc-800/95"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11.5px] font-semibold leading-tight text-white">
                {label}
              </span>
              {shortcut && (
                <kbd className="shrink-0 rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-zinc-100">
                  {shortcut}
                </kbd>
              )}
            </div>
            {description && (
              <p className="mt-1 text-[11px] leading-snug text-zinc-300">
                {description}
              </p>
            )}
          </div>,
          document.body
        )}
    </span>
  );
}
