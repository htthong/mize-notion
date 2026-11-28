import { describe, expect, it } from "vitest";
import { parseThemePref, resolveEffectiveTheme } from "../lib/theme";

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
});
