import { describe, expect, it } from "vitest";
import {
  PAGE_WIDTH_DEFAULT,
  nextPageWidthPref,
  pageWidthContainerClass,
  pageWidthLabel,
  parsePageWidthPref,
} from "../lib/page-width";

describe("page width helpers", () => {
  it("parses valid page width preferences and falls back to standard", () => {
    expect(parsePageWidthPref("standard")).toBe("standard");
    expect(parsePageWidthPref("wide")).toBe("wide");
    expect(parsePageWidthPref("full")).toBe("full");
    expect(parsePageWidthPref("unknown")).toBe(PAGE_WIDTH_DEFAULT);
    expect(parsePageWidthPref(null)).toBe(PAGE_WIDTH_DEFAULT);
    expect(parsePageWidthPref(undefined)).toBe(PAGE_WIDTH_DEFAULT);
    expect(parsePageWidthPref(123)).toBe(PAGE_WIDTH_DEFAULT);
  });

  it("maps preferences to Tailwind max-width classes", () => {
    expect(pageWidthContainerClass("standard")).toBe("max-w-[740px]");
    expect(pageWidthContainerClass("wide")).toBe("max-w-[1060px]");
    expect(pageWidthContainerClass("full")).toBe("max-w-none");
  });

  it("cycles preferences in order standard -> wide -> full -> standard", () => {
    expect(nextPageWidthPref("standard")).toBe("wide");
    expect(nextPageWidthPref("wide")).toBe("full");
    expect(nextPageWidthPref("full")).toBe("standard");
  });

  it("returns non-empty Vietnamese labels", () => {
    expect(pageWidthLabel("standard").length).toBeGreaterThan(0);
    expect(pageWidthLabel("wide").length).toBeGreaterThan(0);
    expect(pageWidthLabel("full").length).toBeGreaterThan(0);
  });
});
