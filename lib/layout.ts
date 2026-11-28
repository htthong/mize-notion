export const LEFT_DEFAULT = 264;
export const LEFT_MIN = 200;
export const LEFT_MAX = 480;

export const RIGHT_DEFAULT = 320;
export const RIGHT_MIN = 280;
export const RIGHT_MAX = 480;
export const RIGHT_RAIL_W = 48;

function clampWidth(raw: unknown, min: number, max: number, fallback: number): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function clampLeftWidth(w: unknown): number {
  return clampWidth(w, LEFT_MIN, LEFT_MAX, LEFT_DEFAULT);
}

export function clampRightWidth(w: unknown): number {
  return clampWidth(w, RIGHT_MIN, RIGHT_MAX, RIGHT_DEFAULT);
}
