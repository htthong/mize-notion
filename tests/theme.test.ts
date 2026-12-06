import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyThemeToDocument,
  parseThemePref,
  resolveEffectiveTheme,
  THEME_COLOR_DARK,
  THEME_COLOR_LIGHT,
} from "../lib/theme";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("theme helpers", () => {
  it("parses valid theme preferences and falls back to system", () => {
    expect(parseThemePref("light")).toBe("light");
    expect(parseThemePref("dark")).toBe("dark");
    expect(parseThemePref("system")).toBe("system");
    expect(parseThemePref("unknown")).toBe("system");
    expect(parseThemePref(null)).toBe("system");
    expect(parseThemePref(123)).toBe("system");
  });

  it("resolves effective theme from preference and system setting", () => {
    expect(resolveEffectiveTheme("light", true)).toBe("light");
    expect(resolveEffectiveTheme("light", false)).toBe("light");
    expect(resolveEffectiveTheme("dark", false)).toBe("dark");
    expect(resolveEffectiveTheme("dark", true)).toBe("dark");
    expect(resolveEffectiveTheme("system", false)).toBe("light");
    expect(resolveEffectiveTheme("system", true)).toBe("dark");
  });

  it("synchronizes document class, colorScheme, and meta[name=theme-color] on theme change", () => {
    let isDarkClass = false;
    let metaContent = "";
    const docStub = {
      documentElement: {
        classList: {
          toggle: (_name: string, force?: boolean) => {
            isDarkClass = Boolean(force);
          },
        },
        style: { colorScheme: "" },
      },
      querySelector: (sel: string) =>
        sel === 'meta[name="theme-color"]'
          ? {
              setAttribute: (attr: string, val: string) => {
                if (attr === "content") metaContent = val;
              },
            }
          : null,
    };
    vi.stubGlobal("document", docStub);
    vi.stubGlobal("window", {
      matchMedia: () => ({ matches: true }),
    });

    expect(applyThemeToDocument("light")).toBe("light");
    expect(isDarkClass).toBe(false);
    expect(docStub.documentElement.style.colorScheme).toBe("light");
    expect(metaContent).toBe(THEME_COLOR_LIGHT);

    expect(applyThemeToDocument("dark")).toBe("dark");
    expect(isDarkClass).toBe(true);
    expect(docStub.documentElement.style.colorScheme).toBe("dark");
    expect(metaContent).toBe(THEME_COLOR_DARK);

    expect(applyThemeToDocument("system")).toBe("dark");
    expect(metaContent).toBe(THEME_COLOR_DARK);
  });
});
