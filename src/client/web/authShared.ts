import type {
  WebAuthBroadcastChannelLike,
  WebAuthStorageLike,
  WebLocksLike,
} from "./auth";

export interface AuthRefreshSyncState {
  refreshedAt: number;
  issuedAt?: number | null;
  expiresAt?: number | null;
  canRefresh?: boolean;
  expiredAt?: number | null;
  senderId?: string;
}

export type AuthSyncBroadcastMessage =
  | {
      type: "refreshed";
      senderId: string;
      refreshedAt: number;
      issuedAt?: number | null;
      expiresAt?: number | null;
      canRefresh?: boolean;
    }
  | {
      type: "expired";
      senderId: string;
      expiredAt: number;
    };

export function getDefaultWebLocks(): WebLocksLike | null {
  if (typeof navigator !== "undefined" && "locks" in navigator) {
    const locks = (navigator as Navigator & { locks?: WebLocksLike }).locks;
    if (locks && typeof locks.request === "function") return locks;
  }
  return null;
}

export function getDefaultStorage(): WebAuthStorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    // Storage access can throw SecurityError in restricted/private browser contexts.
    return null;
  }
}

export function createDefaultBroadcastChannel(name: string): WebAuthBroadcastChannelLike | null {
  if (typeof BroadcastChannel === "undefined") return null;
  try {
    return new BroadcastChannel(name) as unknown as WebAuthBroadcastChannelLike;
  } catch {
    // BroadcastChannel can be unavailable or restricted in some WebView/private contexts.
    return null;
  }
}

export function makeSenderId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function parseOptionalNullableNumber(val: unknown): number | null | undefined {
  if (val === null) return null;
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

export function parseSharedSyncState(raw: string | null): AuthRefreshSyncState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const obj = parsed as Record<string, unknown>;
    const refreshedAt =
      typeof obj.refreshedAt === "number" && Number.isFinite(obj.refreshedAt)
        ? obj.refreshedAt
        : 0;
    const issuedAt = parseOptionalNullableNumber(obj.issuedAt);
    const expiresAt = parseOptionalNullableNumber(obj.expiresAt);
    const expiredAt = parseOptionalNullableNumber(obj.expiredAt);
    const canRefresh = typeof obj.canRefresh === "boolean" ? obj.canRefresh : undefined;
    const senderId = typeof obj.senderId === "string" ? obj.senderId : undefined;
    return {
      refreshedAt,
      ...(issuedAt !== undefined ? { issuedAt } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(canRefresh !== undefined ? { canRefresh } : {}),
      ...(expiredAt !== undefined ? { expiredAt } : {}),
      ...(senderId !== undefined ? { senderId } : {}),
    };
  } catch {
    // Ignore corrupted storage entries written outside our schema.
    return null;
  }
}
