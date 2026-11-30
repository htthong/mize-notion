import { describe, expect, it } from "vitest";
import { computeTooltipPosition } from "../components/Tooltip";

describe("computeTooltipPosition", () => {
  const viewport = { width: 800, height: 600 };
  const tooltip = { width: 160, height: 48 };

  it("centers horizontally and places above the anchor by default", () => {
    const pos = computeTooltipPosition(
      { left: 360, top: 300, width: 80, height: 28, right: 440, bottom: 328 },
      tooltip,
      viewport
    );
    expect(pos).toEqual({
      left: 320,
      top: 244,
      side: "top",
    });
  });

  it("clamps horizontal position inside viewport margins", () => {
    const nearLeft = computeTooltipPosition(
      { left: 4, top: 200, width: 24, height: 28, right: 28, bottom: 228 },
      tooltip,
      viewport
    );
    expect(nearLeft.left).toBe(8);

    const nearRight = computeTooltipPosition(
      { left: 770, top: 200, width: 24, height: 28, right: 794, bottom: 228 },
      tooltip,
      viewport
    );
    expect(nearRight.left).toBe(632);
  });

  it("flips between top and bottom when space on preferred side overflows", () => {
    const nearTop = computeTooltipPosition(
      { left: 300, top: 16, width: 60, height: 28, right: 360, bottom: 44 },
      tooltip,
      viewport,
      "top"
    );
    expect(nearTop).toEqual({
      left: 250,
      top: 52,
      side: "bottom",
    });

    const nearBottom = computeTooltipPosition(
      { left: 300, top: 550, width: 60, height: 28, right: 360, bottom: 578 },
      tooltip,
      viewport,
      "bottom"
    );
    expect(nearBottom).toEqual({
      left: 250,
      top: 494,
      side: "top",
    });
  });
});
