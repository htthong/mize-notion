"use client";

// lib/mobile/useEdgeSwipeBack.ts — Pure left-edge swipe-back gesture recognizer and passive window hook.

import { useEffect, useRef, useState } from "react";

export const EDGE_SWIPE_ZONE_PX = 28;
export const EDGE_SWIPE_ACTIVATE_DX_PX = 14;
export const EDGE_SWIPE_CANCEL_DY_PX = 14;
export const EDGE_SWIPE_COMMIT_DX_PX = 76;
export const EDGE_SWIPE_FLICK_DX_PX = 44;
export const EDGE_SWIPE_FLICK_VELOCITY = 0.45; // px per ms
export const EDGE_SWIPE_MAX_DY_PX = 72;

export type EdgeSwipePhase = "idle" | "tracking" | "active" | "cancelled";

export interface EdgeSwipeState {
  phase: EdgeSwipePhase;
  startX: number;
  startY: number;
  startTime: number;
  currentX: number;
  currentY: number;
  progress: number;
  ready: boolean;
}

export interface ScrollableElementLike {
  tagName: string;
  scrollWidth: number;
  clientWidth: number;
  scrollLeft: number;
  getAttribute: (name: string) => string | null;
  parentElement: ScrollableElementLike | null;
}

export function createInitialEdgeSwipeState(): EdgeSwipeState {
  return {
    phase: "idle",
    startX: 0,
    startY: 0,
    startTime: 0,
    currentX: 0,
    currentY: 0,
    progress: 0,
    ready: false,
  };
}

function hasTouchActionNone(node: ScrollableElementLike): boolean {
  const cls = node.getAttribute("class") ?? "";
  if (/\btouch-none\b/.test(cls)) return true;
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function" && node instanceof Element) {
    try {
      return window.getComputedStyle(node).touchAction === "none";
    } catch {
      return false;
    }
  }
  return false;
}

export function isInsideHorizontalScroller(target: ScrollableElementLike | null): boolean {
  let node: ScrollableElementLike | null = target;
  while (node) {
    if (node.getAttribute("data-no-swipe-back") !== null) {
      return true;
    }
    if (hasTouchActionNone(node)) {
      return true;
    }
    const tag = node.tagName.toUpperCase();
    if (tag === "INPUT" && node.getAttribute("type")?.toLowerCase() === "range") {
      return true;
    }
    if (node.scrollWidth > node.clientWidth + 2 && node.scrollLeft > 0) {
      return true;
    }
    node = node.parentElement;
  }
  return false;
}

function hasActiveTextSelection(): boolean {
  if (typeof window === "undefined" || typeof window.getSelection !== "function") return false;
  const sel = window.getSelection();
  return Boolean(sel && !sel.isCollapsed && sel.toString().length > 0);
}

/**
 * Normalizes EventTarget (including iOS Safari Text nodes) to the nearest Element-like node
 * so swipe-back guards (`data-no-swipe-back`, `touch-none`, horizontal scrollers) cannot be bypassed.
 */
export function resolveSwipeTargetElement(target: unknown): ScrollableElementLike | null {
  if (!target || typeof target !== "object") return null;
  if ("tagName" in target && typeof (target as { tagName?: unknown }).tagName === "string") {
    return target as ScrollableElementLike;
  }
  if ("parentElement" in target) {
    return resolveSwipeTargetElement((target as { parentElement?: unknown }).parentElement ?? null);
  }
  return null;
}

export function isEdgeSwipeBlocked(target: unknown): boolean {
  return hasActiveTextSelection() || isInsideHorizontalScroller(resolveSwipeTargetElement(target));
}

export function evaluateEdgeSwipeStart(
  _prev: EdgeSwipeState,
  input: {
    clientX: number;
    clientY: number;
    touchCount: number;
    timestamp: number;
    blocked: boolean;
  }
): EdgeSwipeState {
  if (
    input.blocked ||
    input.touchCount !== 1 ||
    input.clientX < 0 ||
    input.clientX > EDGE_SWIPE_ZONE_PX
  ) {
    return createInitialEdgeSwipeState();
  }
  return {
    phase: "tracking",
    startX: input.clientX,
    startY: input.clientY,
    startTime: input.timestamp,
    currentX: input.clientX,
    currentY: input.clientY,
    progress: 0,
    ready: false,
  };
}

export function evaluateEdgeSwipeMove(
  prev: EdgeSwipeState,
  input: { clientX: number; clientY: number }
): EdgeSwipeState {
  if (prev.phase === "idle" || prev.phase === "cancelled") {
    return prev;
  }
  const dx = input.clientX - prev.startX;
  const absDy = Math.abs(input.clientY - prev.startY);

  if (prev.phase === "tracking") {
    if (absDy >= EDGE_SWIPE_CANCEL_DY_PX && absDy >= dx) {
      return { ...prev, phase: "cancelled", progress: 0, ready: false };
    }
    if (dx < -8) {
      return { ...prev, phase: "cancelled", progress: 0, ready: false };
    }
    if (dx >= EDGE_SWIPE_ACTIVATE_DX_PX && dx > absDy * 1.5) {
      const progress = Math.min(1, Math.max(0, dx / EDGE_SWIPE_COMMIT_DX_PX));
      return {
        ...prev,
        phase: "active",
        currentX: input.clientX,
        currentY: input.clientY,
        progress,
        ready: dx >= EDGE_SWIPE_COMMIT_DX_PX,
      };
    }
    return { ...prev, currentX: input.clientX, currentY: input.clientY };
  }

  if (absDy > EDGE_SWIPE_MAX_DY_PX * 1.35 || dx < 0) {
    return { ...prev, phase: "cancelled", progress: 0, ready: false };
  }
  const progress = Math.min(1, Math.max(0, dx / EDGE_SWIPE_COMMIT_DX_PX));
  return {
    ...prev,
    currentX: input.clientX,
    currentY: input.clientY,
    progress,
    ready: dx >= EDGE_SWIPE_COMMIT_DX_PX,
  };
}

export function evaluateEdgeSwipeEnd(
  prev: EdgeSwipeState,
  input: { clientX: number; clientY: number; timestamp: number }
): { next: EdgeSwipeState; shouldGoBack: boolean } {
  const idle = createInitialEdgeSwipeState();
  if (prev.phase !== "active") {
    return { next: idle, shouldGoBack: false };
  }
  const dx = input.clientX - prev.startX;
  const absDy = Math.abs(input.clientY - prev.startY);
  const dt = Math.max(1, input.timestamp - prev.startTime);
  const velocity = dx / dt;

  const passedDistance = dx >= EDGE_SWIPE_COMMIT_DX_PX && absDy < EDGE_SWIPE_MAX_DY_PX;
  const passedFlick =
    dx >= EDGE_SWIPE_FLICK_DX_PX &&
    velocity >= EDGE_SWIPE_FLICK_VELOCITY &&
    absDy < EDGE_SWIPE_MAX_DY_PX;

  return { next: idle, shouldGoBack: passedDistance || passedFlick };
}

export interface EdgeSwipeIndicatorState {
  active: boolean;
  progress: number;
  ready: boolean;
  touchY: number;
}

const INITIAL_INDICATOR: EdgeSwipeIndicatorState = {
  active: false,
  progress: 0,
  ready: false,
  touchY: 0,
};

/**
 * Listens passively on `window` for left-edge right-swipes on mobile Web/PWA so swiping back
 * works cleanly across Editor, Tasks, AI, and portaled modals/bottom sheets (including iOS PWA).
 */
export function useEdgeSwipeBack({
  enabled,
  canGoBack,
  onSwipeBack,
}: {
  enabled: boolean;
  canGoBack: () => boolean;
  onSwipeBack: () => void;
}): EdgeSwipeIndicatorState {
  const [indicator, setIndicator] = useState<EdgeSwipeIndicatorState>(INITIAL_INDICATOR);
  const stateRef = useRef<EdgeSwipeState>(createInitialEdgeSwipeState());
  const canGoBackRef = useRef(canGoBack);
  canGoBackRef.current = canGoBack;
  const onSwipeBackRef = useRef(onSwipeBack);
  onSwipeBackRef.current = onSwipeBack;

  useEffect(() => {
    if (!enabled || typeof window === "undefined") {
      stateRef.current = createInitialEdgeSwipeState();
      setIndicator(INITIAL_INDICATOR);
      return;
    }

    const clearIndicator = () => {
      setIndicator((cur) => (cur.active ? INITIAL_INDICATOR : cur));
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1 || !canGoBackRef.current()) {
        stateRef.current = createInitialEdgeSwipeState();
        clearIndicator();
        return;
      }
      const touch = e.touches[0];
      if (!touch) return;
      const next = evaluateEdgeSwipeStart(stateRef.current, {
        clientX: touch.clientX,
        clientY: touch.clientY,
        touchCount: e.touches.length,
        timestamp: Date.now(),
        blocked: isEdgeSwipeBlocked(e.target),
      });
      stateRef.current = next;
      if (next.phase === "idle") {
        clearIndicator();
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        stateRef.current = createInitialEdgeSwipeState();
        clearIndicator();
        return;
      }
      if (stateRef.current.phase === "idle" || stateRef.current.phase === "cancelled") return;
      const touch = e.touches[0];
      if (!touch) return;
      const next = evaluateEdgeSwipeMove(stateRef.current, {
        clientX: touch.clientX,
        clientY: touch.clientY,
      });
      stateRef.current = next;
      if (next.phase === "active") {
        setIndicator({
          active: true,
          progress: next.progress,
          ready: next.ready,
          touchY: next.startY,
        });
      } else {
        clearIndicator();
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (stateRef.current.phase === "idle") return;
      const touch = e.changedTouches[0];
      const { next, shouldGoBack } = evaluateEdgeSwipeEnd(stateRef.current, {
        clientX: touch ? touch.clientX : stateRef.current.currentX,
        clientY: touch ? touch.clientY : stateRef.current.currentY,
        timestamp: Date.now(),
      });
      stateRef.current = next;
      clearIndicator();
      if (shouldGoBack) {
        onSwipeBackRef.current();
      }
    };

    const onTouchCancel = () => {
      stateRef.current = createInitialEdgeSwipeState();
      clearIndicator();
    };

    window.addEventListener("touchstart", onTouchStart, { passive: true });
    window.addEventListener("touchmove", onTouchMove, { passive: true });
    window.addEventListener("touchend", onTouchEnd, { passive: true });
    window.addEventListener("touchcancel", onTouchCancel, { passive: true });
    return () => {
      window.removeEventListener("touchstart", onTouchStart);
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("touchend", onTouchEnd);
      window.removeEventListener("touchcancel", onTouchCancel);
      stateRef.current = createInitialEdgeSwipeState();
    };
  }, [enabled]);

  return indicator;
}
