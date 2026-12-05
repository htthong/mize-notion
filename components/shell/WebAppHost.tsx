"use client";

import { useEffect, useRef, useState } from "react";
import {
  getWebRuntimeBridge,
  loadWebRuntime,
  type WebAuthSnapshot,
  type WebRuntimeBridge,
} from "@/src/client";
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

export function WebAppHost() {
  const [bridge, setBridge] = useState<WebRuntimeBridge | null>(() => getWebRuntimeBridge());
  const [snapshot, setSnapshot] = useState<WebAuthSnapshot>(
    () => getWebRuntimeBridge()?.getSnapshot() ?? INITIAL_SNAPSHOT
  );
  const syncState = useSync((s) => s.state);
  const syncBusy = useSync((s) => s.busy);
  const dirtyCountRef = useRef(0);
  const syncingRef = useRef(false);
  dirtyCountRef.current = syncState?.dirtyCount ?? 0;
  syncingRef.current = syncBusy || syncState?.status === "syncing";

  useEffect(() => {
    let active = true;
    let unsub: (() => void) | null = null;
    void loadWebRuntime()
      .then(({ bridge: loaded }) => {
        if (!active) return;
        setBridge(loaded);
        setSnapshot(loaded.getSnapshot());
        unsub = loaded.subscribe((next) => {
          if (active) setSnapshot(next);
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

  // Warn before closing tab if unsynced local drafts exist in IndexedDB
  useEffect(() => {
    if (snapshot.status !== "ready") return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (shouldWarnBeforeUnload(dirtyCountRef.current, syncingRef.current || Boolean(bridge?.isSyncing()))) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [snapshot.status, bridge]);

  // Recover private /api/media/* <img> loads if token expired while tab was sleeping
  useEffect(() => {
    if (snapshot.status !== "ready" || !bridge) return;
    const retriedAtRev = new WeakMap<object, number>();
    let recoveryEpoch = 0;
    const onImgError = (e: Event) => {
      const target = e.target;
      if (!(target instanceof HTMLImageElement)) return;
      const src = target.getAttribute("src") ?? "";
      if (!src.startsWith("/api/media/")) return;
      const attemptEpoch = recoveryEpoch;
      if (!shouldRetryMediaImage(retriedAtRev, target, attemptEpoch)) return;
      void bridge.recoverImageLoadError().then((ok) => {
        if (!ok) return;
        const base = src.split("?", 1)[0];
        target.src = `${base}?rev=${Date.now()}`;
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
      }
    };
    window.addEventListener("error", onImgError, true);
    window.addEventListener("load", onImgLoad, true);
    window.addEventListener("online", onOnlineOrVisible);
    document.addEventListener("visibilitychange", onOnlineOrVisible);
    return () => {
      window.removeEventListener("error", onImgError, true);
      window.removeEventListener("load", onImgLoad, true);
      window.removeEventListener("online", onOnlineOrVisible);
      document.removeEventListener("visibilitychange", onOnlineOrVisible);
    };
  }, [snapshot.status, bridge]);

  if (snapshot.status !== "ready") {
    return (
      <WebAuthGate
        snapshot={snapshot}
        onLogin={() => bridge?.startLogin()}
        onSelectRepo={async (repo, branch) => {
          await bridge?.selectRepo(repo, branch);
        }}
      />
    );
  }

  return <Shell />;
}
