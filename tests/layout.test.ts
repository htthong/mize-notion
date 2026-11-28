import { describe, expect, it } from "vitest";
import {
  LEFT_DEFAULT,
  LEFT_MAX,
  LEFT_MIN,
  RIGHT_DEFAULT,
  RIGHT_MAX,
  RIGHT_MIN,
  clampLeftWidth,
  clampRightWidth,
} from "../lib/layout";

describe("layout clamp helpers", () => {
  it("clamps left sidebar width within bounds and falls back on invalid values", () => {
    expect(clampLeftWidth(LEFT_MIN - 50)).toBe(LEFT_MIN);
    expect(clampLeftWidth(LEFT_MAX + 100)).toBe(LEFT_MAX);
    expect(clampLeftWidth(320)).toBe(320);
    expect(clampLeftWidth(NaN)).toBe(LEFT_DEFAULT);
    expect(clampLeftWidth("abc")).toBe(LEFT_DEFAULT);
    expect(clampLeftWidth(null)).toBe(LEFT_DEFAULT);
  });

  it("clamps right AI panel width within bounds and falls back on invalid values", () => {
    expect(clampRightWidth(RIGHT_MIN - 40)).toBe(RIGHT_MIN);
    expect(clampRightWidth(RIGHT_MAX + 80)).toBe(RIGHT_MAX);
    expect(clampRightWidth(360)).toBe(360);
    expect(clampRightWidth(undefined)).toBe(RIGHT_DEFAULT);
    expect(clampRightWidth(Infinity)).toBe(RIGHT_DEFAULT);
  });
});
