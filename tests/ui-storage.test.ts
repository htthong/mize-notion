import { afterEach, describe, expect, it, vi } from "vitest";
import { readUiStorage, writeUiStorage } from "../lib/ui-storage";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ui-storage", () => {
  it("returns null/false safely in non-browser Node environments", () => {
    expect(readUiStorage("mize:leftW")).toBeNull();
    expect(writeUiStorage("mize:leftW", "280")).toBe(false);
  });

  it("reads and writes via window.localStorage when available", () => {
    const map = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => map.get(key) ?? null,
        setItem: (key: string, value: string) => {
          map.set(key, value);
        },
      },
    });

    expect(writeUiStorage("mize:reviewEdits", "1")).toBe(true);
    expect(readUiStorage("mize:reviewEdits")).toBe("1");
    expect(readUiStorage("mize:missing")).toBeNull();
  });

  it("returns null/false safely if localStorage throws", () => {
    vi.stubGlobal("window", {
      localStorage: {
        getItem: () => {
          throw new Error("SecurityError");
        },
        setItem: () => {
          throw new Error("QuotaExceededError");
        },
      },
    });

    expect(readUiStorage("mize:leftOpen")).toBeNull();
    expect(writeUiStorage("mize:leftOpen", "1")).toBe(false);
  });
});
