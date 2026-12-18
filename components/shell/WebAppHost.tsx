"use client";

import { useEffect, useRef, useState } from "react";
import {
  getWebRuntimeBridge,
  loadWebRuntime,
  type WebAuthSnapshot,
  type WebRuntimeBridge,
} from "@/src/client";
import { resetWorkspaceStores } from "@/store/resetWorkspaceStores";
import { useSync } from "@/store/useSync";
import { Shell } from "../Shell";
import { shouldWarnBeforeUnload, WebAuthGate } from "./WebAuthGate";

const INITIAL_SNAPSHOT: WebAuthSnapshot = {
  status: "loading",
  user: null,
  repos: [],
  selectedRepo: "",
  selectedBranch: "main",
};

const IMAGE_RECOVERY_EXPIRY_MARGIN_MS = 5 * 60 * 1000;
const ME_PROBE_CACHE_TTL_MS = 5_000;

export type MediaRecoveryAction = "refresh_and_reload" | "reload_only" | "ignore";

export interface MediaAuthProbeMe {
  authenticated?: boolean;
  expiresAt?: number | null;
  canRefresh?: boolean;
}

/**
 * Revision-aware retry gate for private `/api/media/*` image recovery.
 * Allows an `<img>` element to retry once per media recovery epoch so a long-lived
 * tab survives multiple token expiries or offline recoveries without infinite error loops.
 */
export function shouldRetryMediaImage(
  retriedAtRev: WeakMap<object, number>,
  img: object,
  currentRev: number
): boolean {
  const lastRev = retriedAtRev.get(img);
  if (lastRev === currentRev) return false;
  retriedAtRev.set(img, currentRev);
  return true;
}

/**
 * Classifies how an `<img>` load failure on `/api/media/*` should be handled:
 * - `"refresh_and_reload"`: session can refresh and is near/past expiry, or media probe confirms 401 `TOKEN_EXPIRED`.
 * - `"reload_only"`: media probe already returned 200 OK (e.g. another tab rotated the cookie concurrently).
 * - `"ignore"`: offline, 404/403/5xx, unauthenticated, or non-refreshable session (never trigger spurious refresh).
 */
export async function resolveMediaAuthRecoveryAction(
  src: string,
  opts: {
    fetchImpl?: typeof fetch;
    isOnline?: () => boolean;
    now?: () => number;
    probeMe?: () => Promise<MediaAuthProbeMe | null>;
  } = {}
): Promise<MediaRecoveryAction> {
  const isOnline =
    opts.isOnline ?? (() => typeof navigator === "undefined" || navigator.onLine !== false);
  if (!isOnline()) return "ignore";

  const fetchFn = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  const nowFn = opts.now ?? (() => Date.now());

  const defaultProbeMe = async (): Promise<MediaAuthProbeMe | null> => {
    try {
      const res = await fetchFn("/api/auth/me", {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      if (!res.ok) return null;
      const data = (await res.json()) as unknown;
      return data && typeof data === "object" ? (data as MediaAuthProbeMe) : null;
    } catch {
      // Transient error while probing auth state: avoid triggering destructive refresh.
      return null;
    }
  };

  const me = await (opts.probeMe ? opts.probeMe() : defaultProbeMe());
  if (!me || !me.authenticated || !me.canRefresh) {
    return "ignore";
  }

  if (
    typeof me.expiresAt === "number" &&
    nowFn() >= me.expiresAt - IMAGE_RECOVERY_EXPIRY_MARGIN_MS
  ) {
    return "refresh_and_reload";
  }

  // Session cookie still appears valid: probe the failing media URL to distinguish 401 TOKEN_EXPIRED,
  // concurrent-refresh 200 OK, and ordinary 404/network errors.
  try {
    const res = await fetchFn(src, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
    });
    if (res.status === 401) {
      const body = (await res.json().catch(() => null)) as
        | { code?: string; canRefresh?: boolean }
        | null;
      return body?.code === "TOKEN_EXPIRED" && Boolean(body.canRefresh)
        ? "refresh_and_reload"
        : "ignore";
    }
    if (res.body && typeof res.body.cancel === "function") {
      await res.body.cancel().catch(() => {
        // Ignore stream cancellation errors on already-closed or synthetic Response bodies.
      });
    }
    return res.ok ? "reload_only" : "ignore";
  } catch {
    // Network failure probing media URL: do not trigger auth refresh.
    return "ignore";
  }
}

export function buildWebShellSessionKey(snapshot: WebAuthSnapshot): string | null {
  if (snapshot.status !== "ready") return null;
  return `${snapshot.authMode ?? "github"}:${snapshot.selectedRepo}@${snapshot.selectedBranch}`;
}

export function WebAppHost() {
  const [bridge, setBridge] = useState<WebRuntimeBridge | null>(() => getWebRuntimeBridge());
  const [snapshot, setSnapshot] = useState<WebAuthSnapshot>(
    () => getWebRuntimeBridge()?.getSnapshot() ?? INITIAL_SNAPSHOT
  );
  const syncState = useSync((s) => s.state);
  const syncBusy = useSync((s) => s.busy);
  const dirtyCountRef = useRef(0);
  const syncingRef = useRef(false);
  const lastReadySessionRef = useRef<string | null>(null);
  dirtyCountRef.current = syncState?.dirtyCount ?? 0;
  syncingRef.current = syncBusy || syncState?.status === "syncing";

  useEffect(() => {
    let active = true;
    let unsub: (() => void) | null = null;
    const resetOnSessionBoundary = (next: WebAuthSnapshot) => {
      const nextKey = buildWebShellSessionKey(next);
      if (next.status === "unauthenticated") {
        if (lastReadySessionRef.current !== null) {
          lastReadySessionRef.current = null;
          resetWorkspaceStores();
          void import("@/lib/ai/pdf-renderer")
            .then(({ evictPdfDocumentCache }) => evictPdfDocumentCache())
            .catch(() => {
              // PDF module may not be loaded yet; eviction is best-effort.
            });
        }
        return;
      }
      if (nextKey !== null) {
        if (lastReadySessionRef.current !== null && lastReadySessionRef.current !== nextKey) {
          resetWorkspaceStores();
          void import("@/lib/ai/pdf-renderer")
            .then(({ evictPdfDocumentCache }) => evictPdfDocumentCache())
            .catch(() => {
              // PDF module may not be loaded yet; eviction is best-effort.
            });
        }
        lastReadySessionRef.current = nextKey;
      }
    };

    void loadWebRuntime()
      .then(({ bridge: loaded }) => {
        if (!active) return;
        const initial = loaded.getSnapshot();
        resetOnSessionBoundary(initial);
        setBridge(loaded);
        setSnapshot(initial);
        unsub = loaded.subscribe((next) => {
          if (!active) return;
          resetOnSessionBoundary(next);
          setSnapshot(next);
        });
      })
      .catch((err) => {
        console.error("[WebAppHost] Failed initializing web runtime:", err);
        if (active) {
          setSnapshot({ ...INITIAL_SNAPSHOT, status: "unauthenticated", authError: "oauth_failed" });
        }
      });
    return () => {
      active = false;
      unsub?.();
    };
  }, []);

  // Warn before closing tab if unsynced local drafts exist in IndexedDB (GitHub mode only)
  useEffect(() => {
    if (snapshot.status !== "ready" || snapshot.authMode === "guest") return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (shouldWarnBeforeUnload(dirtyCountRef.current, syncingRef.current || Boolean(bridge?.isSyncing()))) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [snapshot.status, snapshot.authMode, bridge]);

  // Recover private /api/media/* <img> loads only when token expiry is confirmed (GitHub mode only)
  useEffect(() => {
    if (snapshot.status !== "ready" || snapshot.authMode === "guest" || !bridge) return;
    let disposed = false;
    const retriedAtRev = new WeakMap<object, number>();
    let recoveryEpoch = 0;
    let cachedMe: { value: MediaAuthProbeMe | null; at: number } | null = null;
    let inFlightMe: Promise<MediaAuthProbeMe | null> | null = null;

    const invalidateMeCache = () => {
      cachedMe = null;
    };

    const probeMeCoalesced = async (): Promise<MediaAuthProbeMe | null> => {
      const now = Date.now();
      if (cachedMe && now - cachedMe.at < ME_PROBE_CACHE_TTL_MS) {
        return cachedMe.value;
      }
      if (inFlightMe) return inFlightMe;
      const run = (async () => {
        try {
          const res = await fetch("/api/auth/me", {
            method: "GET",
            credentials: "same-origin",
            cache: "no-store",
            headers: { Accept: "application/json" },
          });
          if (!res.ok) return null;
          const data = (await res.json()) as unknown;
          return data && typeof data === "object" ? (data as MediaAuthProbeMe) : null;
        } catch {
          // Transient error probing /api/auth/me: ignore image recovery instead of forcing refresh.
          return null;
        }
      })();
      inFlightMe = run;
      try {
        const value = await run;
        cachedMe = { value, at: Date.now() };
        return value;
      } finally {
        if (inFlightMe === run) {
          inFlightMe = null;
        }
      }
    };

    const reloadImg = (target: HTMLImageElement, src: string) => {
      if (disposed || !target.isConnected) return;
      const base = src.split("?", 1)[0];
      target.src = `${base}?rev=${Date.now()}`;
    };

    const onImgError = (e: Event) => {
      const target = e.target;
      if (!(target instanceof HTMLImageElement)) return;
      const src = target.getAttribute("src") ?? "";
      if (!src.startsWith("/api/media/")) return;
      const attemptEpoch = recoveryEpoch;
      if (!shouldRetryMediaImage(retriedAtRev, target, attemptEpoch)) return;
      void resolveMediaAuthRecoveryAction(src, { probeMe: probeMeCoalesced }).then((action) => {
        if (disposed || action === "ignore") return;
        if (action === "reload_only") {
          reloadImg(target, src);
          return;
        }
        return bridge.recoverImageLoadError().then((ok) => {
          invalidateMeCache();
          if (!ok) return;
          reloadImg(target, src);
        });
      });
    };
    const onImgLoad = (e: Event) => {
      const target = e.target;
      if (!(target instanceof HTMLImageElement)) return;
      const src = target.getAttribute("src") ?? "";
      if (!src.startsWith("/api/media/")) return;
      // Successful reload advances this image past prior failure epoch so future expiries retry cleanly.
      retriedAtRev.delete(target);
    };
    const onOnlineOrVisible = () => {
      if (document.visibilityState !== "hidden") {
        recoveryEpoch += 1;
        invalidateMeCache();
      }
    };
    window.addEventListener("error", onImgError, true);
    window.addEventListener("load", onImgLoad, true);
    window.addEventListener("online", onOnlineOrVisible);
    document.addEventListener("visibilitychange", onOnlineOrVisible);
    return () => {
      disposed = true;
      window.removeEventListener("error", onImgError, true);
      window.removeEventListener("load", onImgLoad, true);
      window.removeEventListener("online", onOnlineOrVisible);
      document.removeEventListener("visibilitychange", onOnlineOrVisible);
    };
  }, [snapshot.status, snapshot.authMode, bridge]);

  if (snapshot.status !== "ready") {
    return (
      <WebAuthGate
        snapshot={snapshot}
        onLogin={() => {
          if (bridge) {
            bridge.startLogin();
          } else if (typeof window !== "undefined") {
            window.location.assign("/api/auth/login");
          }
        }}
        onGuestLogin={bridge ? (code) => bridge.loginAsGuest(code) : undefined}
        onSelectRepo={async (repo, branch) => {
          await bridge?.selectRepo(repo, branch);
        }}
      />
    );
  }

  const shellSessionKey = buildWebShellSessionKey(snapshot) ?? "default";
  return <Shell key={shellSessionKey} />;
}
