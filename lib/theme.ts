"use client";

import { useCallback, useEffect, useState } from "react";

export type ThemePref = "system" | "light" | "dark";
export type EffectiveTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "mize:theme";
export const THEME_COLOR_LIGHT = "#ffffff";
export const THEME_COLOR_DARK = "#141416";

export function parseThemePref(v: unknown): ThemePref {
  return v === "light" || v === "dark" || v === "system" ? v : "system";
}

export function resolveEffectiveTheme(pref: ThemePref, systemDark: boolean): EffectiveTheme {
  if (pref === "light" || pref === "dark") return pref;
  return systemDark ? "dark" : "light";
}

function isSystemDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function readThemePref(): ThemePref {
  if (typeof window === "undefined") return "system";
  try {
    return parseThemePref(window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return "system";
  }
}

export function applyThemeToDocument(pref: ThemePref): EffectiveTheme {
  const effective = resolveEffectiveTheme(pref, isSystemDark());
  if (typeof document !== "undefined") {
    document.documentElement.classList.toggle("dark", effective === "dark");
    document.documentElement.style.colorScheme = effective;
    const themeColorMeta = document.querySelector?.('meta[name="theme-color"]');
    if (themeColorMeta) {
      themeColorMeta.setAttribute(
        "content",
        effective === "dark" ? THEME_COLOR_DARK : THEME_COLOR_LIGHT
      );
    }
  }
  return effective;
}

export function setThemePref(pref: ThemePref): EffectiveTheme {
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, pref);
    } catch {
      /* ignore storage errors */
    }
  }
  const effective = applyThemeToDocument(pref);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("mize:theme-changed"));
  }
  return effective;
}

export function nextThemePref(current: ThemePref): ThemePref {
  if (current === "system") return "light";
  if (current === "light") return "dark";
  return "system";
}

export function useTheme(): {
  pref: ThemePref;
  effective: EffectiveTheme;
  setPref: (pref: ThemePref) => void;
} {
  const [pref, setPrefState] = useState<ThemePref>("system");
  const [effective, setEffective] = useState<EffectiveTheme>("light");

  useEffect(() => {
    const sync = () => {
      const p = readThemePref();
      setPrefState(p);
      setEffective(applyThemeToDocument(p));
    };
    sync();

    const mql =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    const onMedia = () => sync();
    const onChanged = () => sync();
    mql?.addEventListener?.("change", onMedia);
    window.addEventListener("mize:theme-changed", onChanged);
    window.addEventListener("storage", onChanged);
    return () => {
      mql?.removeEventListener?.("change", onMedia);
      window.removeEventListener("mize:theme-changed", onChanged);
      window.removeEventListener("storage", onChanged);
    };
  }, []);

  const setPref = useCallback((next: ThemePref) => {
    setPrefState(next);
    setEffective(setThemePref(next));
  }, []);

  return { pref, effective, setPref };
}
