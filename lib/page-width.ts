"use client";

import { useCallback, useEffect, useState } from "react";

export type PageWidthPref = "standard" | "wide" | "full";

export const PAGE_WIDTH_STORAGE_KEY = "mize:pageWidth";
export const PAGE_WIDTH_DEFAULT: PageWidthPref = "standard";

export function parsePageWidthPref(v: unknown): PageWidthPref {
  return v === "standard" || v === "wide" || v === "full" ? v : PAGE_WIDTH_DEFAULT;
}

export function pageWidthContainerClass(pref: PageWidthPref): string {
  if (pref === "wide") return "max-w-[1060px]";
  if (pref === "full") return "max-w-none";
  return "max-w-[740px]";
}

export function nextPageWidthPref(current: PageWidthPref): PageWidthPref {
  if (current === "standard") return "wide";
  if (current === "wide") return "full";
  return "standard";
}

export function pageWidthLabel(pref: PageWidthPref): string {
  if (pref === "wide") return "Rộng";
  if (pref === "full") return "Toàn chiều rộng";
  return "Tiêu chuẩn";
}

export function readPageWidthPref(): PageWidthPref {
  if (typeof window === "undefined") return PAGE_WIDTH_DEFAULT;
  try {
    return parsePageWidthPref(window.localStorage.getItem(PAGE_WIDTH_STORAGE_KEY));
  } catch {
    return PAGE_WIDTH_DEFAULT;
  }
}

export function setPageWidthPref(pref: PageWidthPref): PageWidthPref {
  const next = parsePageWidthPref(pref);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(PAGE_WIDTH_STORAGE_KEY, next);
    } catch {
      /* ignore storage errors */
    }
    window.dispatchEvent(new Event("mize:page-width-changed"));
  }
  return next;
}

export function usePageWidth(): {
  pref: PageWidthPref;
  setPref: (next: PageWidthPref) => void;
} {
  const [pref, setPrefState] = useState<PageWidthPref>(PAGE_WIDTH_DEFAULT);

  useEffect(() => {
    const sync = () => {
      setPrefState(readPageWidthPref());
    };
    sync();

    window.addEventListener("mize:page-width-changed", sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("mize:page-width-changed", sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  const setPref = useCallback((next: PageWidthPref) => {
    setPrefState(setPageWidthPref(next));
  }, []);

  return { pref, setPref };
}
