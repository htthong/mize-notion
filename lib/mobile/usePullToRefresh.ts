// lib/mobile/usePullToRefresh.ts — Lightweight vertical touch pull-to-refresh hook when scrollTop <= 0.

import { useCallback, useRef, useState, type TouchEvent } from "react";

const PULL_TRIGGER_PX = 64;
const MAX_PULL_PX = 96;

function isScrolledToTop(root: HTMLElement, target?: HTMLElement | null): boolean {
  let inner = target ?? null;
  while (inner && inner !== root) {
    if (inner.scrollTop > 2) return false;
    inner = inner.parentElement;
  }
  let cur: HTMLElement | null = root;
  while (cur) {
    if (cur.scrollTop > 2) return false;
    cur = cur.parentElement;
  }
  return true;
}

export interface PullToRefreshState {
  pullDistance: number;
  isRefreshing: boolean;
  readyToRefresh: boolean;
  bind: {
    onTouchStart: (e: TouchEvent<HTMLElement>) => void;
    onTouchMove: (e: TouchEvent<HTMLElement>) => void;
    onTouchEnd: () => void;
    onTouchCancel: () => void;
  };
}

export function usePullToRefresh(
  enabled: boolean,
  onRefresh: () => Promise<void> | void
): PullToRefreshState {
  const [pullDistance, setPullDistance] = useState(0);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const pullDistanceRef = useRef(0);
  const startYRef = useRef<number | null>(null);
  const startXRef = useRef<number | null>(null);
  const pullingRef = useRef(false);

  const resetGesture = useCallback(() => {
    startYRef.current = null;
    startXRef.current = null;
    pullingRef.current = false;
    pullDistanceRef.current = 0;
    setPullDistance(0);
  }, []);

  const onTouchStart = useCallback(
    (e: TouchEvent<HTMLElement>) => {
      if (!enabled || isRefreshing || e.touches.length !== 1) return;
      if (!isScrolledToTop(e.currentTarget, e.target as HTMLElement | null)) return;
      startYRef.current = e.touches[0].clientY;
      startXRef.current = e.touches[0].clientX;
      pullingRef.current = false;
    },
    [enabled, isRefreshing]
  );

  const onTouchMove = useCallback(
    (e: TouchEvent<HTMLElement>) => {
      if (!enabled || isRefreshing || startYRef.current === null || startXRef.current === null) {
        return;
      }
      if (!isScrolledToTop(e.currentTarget, e.target as HTMLElement | null)) {
        resetGesture();
        return;
      }
      const dy = e.touches[0].clientY - startYRef.current;
      const dx = Math.abs(e.touches[0].clientX - startXRef.current);
      if (dy <= 4 || (!pullingRef.current && dx > dy)) {
        if (dy < 0) {
          resetGesture();
        } else if (pullingRef.current) {
          pullDistanceRef.current = 0;
          setPullDistance(0);
        }
        return;
      }
      pullingRef.current = true;
      const nextDist = Math.min(MAX_PULL_PX, Math.round(dy * 0.55));
      pullDistanceRef.current = nextDist;
      setPullDistance(nextDist);
    },
    [enabled, isRefreshing, resetGesture]
  );

  const onTouchEnd = useCallback(() => {
    if (!pullingRef.current) {
      resetGesture();
      return;
    }
    const triggered = pullDistanceRef.current >= PULL_TRIGGER_PX && !isRefreshing;
    resetGesture();
    if (triggered) {
      setIsRefreshing(true);
      Promise.resolve(onRefresh())
        .catch((err) => {
          console.error("Pull-to-refresh failed:", err);
        })
        .finally(() => {
          setIsRefreshing(false);
        });
    }
  }, [isRefreshing, onRefresh, resetGesture]);

  return {
    pullDistance,
    isRefreshing,
    readyToRefresh: pullDistance >= PULL_TRIGGER_PX,
    bind: {
      onTouchStart,
      onTouchMove,
      onTouchEnd,
      onTouchCancel: resetGesture,
    },
  };
}
