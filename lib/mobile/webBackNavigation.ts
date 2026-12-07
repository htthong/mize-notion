// lib/mobile/webBackNavigation.ts — Pure Browser History (`popstate`) bridge for Web & standalone PWA back gestures.

const MIZE_BACK_KEY = "__mizeBack";
const MIZE_BACK_SEQ_KEY = "__mizeBackSeq";

export interface WebHistoryLike {
  readonly state: unknown;
  readonly length?: number;
  replaceState: (data: unknown, unused: string, url?: string | URL | null) => void;
  pushState: (data: unknown, unused: string, url?: string | URL | null) => void;
  back?: () => void;
}

export interface WebHistoryWindowLike {
  history: WebHistoryLike;
  addEventListener: (
    type: string,
    listener: (e: unknown) => void,
    options?: boolean | AddEventListenerOptions
  ) => void;
  removeEventListener: (
    type: string,
    listener: (e: unknown) => void,
    options?: boolean | AddEventListenerOptions
  ) => void;
}

export interface WebBackBridgeOptions {
  dispatchLayer: () => boolean;
  shouldArmGuard?: () => boolean;
  trapRootExit?: () => boolean;
  hasInitialUserActivation?: boolean;
  onExitHint?: () => void;
  onClearExitHint?: () => void;
  exitHintMs?: number;
  cooldownMs?: number;
  now?: () => number;
  targetWindow?: WebHistoryWindowLike;
}

export interface WebBackBridgeHandle {
  armGuard: () => void;
  syncGuard: () => void;
  triggerInAppBack: () => boolean;
  dispose: () => void;
}

function asPlainRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return { ...(value as Record<string, unknown>) };
  }
  return {};
}

function getMarker(state: unknown): "root" | "guard" | null {
  if (!state || typeof state !== "object") return null;
  const val = (state as Record<string, unknown>)[MIZE_BACK_KEY];
  if (val === "root" || val === "guard") return val;
  return null;
}

function detectInitialUserActivation(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = (navigator as Navigator & { userActivation?: { hasBeenActive?: boolean } })
    .userActivation;
  return Boolean(ua?.hasBeenActive);
}

/**
 * Installs a Chrome-compliant single-guard Browser History bridge so Android system edge-swipe Back,
 * hardware Back, and browser Back close in-app modals / pop page history / return to Tree
 * instead of immediately exiting the standalone PWA.
 *
 * Key invariants:
 * - Never calls `pushState` on cold mount before user activation (avoids Chrome's History
 *   Manipulation Intervention marking `"root"` skippable).
 * - On mobile/standalone (`trapRootExit() === true`), the first Back at root shows a 2-second
 *   exit hint and stays on `"root"` so a second Back within 2s exits natively.
 * - On Desktop browser tabs (`trapRootExit() === false`), the guard is only armed when an
 *   overlay or page history is active and never traps root Back with an invisible toast.
 */
export function installWebHistoryBackBridge(
  options: WebBackBridgeOptions
): WebBackBridgeHandle {
  const win =
    options.targetWindow ??
    (typeof window !== "undefined" ? (window as unknown as WebHistoryWindowLike) : null);

  const now = options.now ?? (() => Date.now());
  const exitHintMs = options.exitHintMs ?? 2000;
  const cooldownMs = options.cooldownMs ?? 300;
  const shouldArmGuard = options.shouldArmGuard ?? (() => true);
  const trapRootExit = options.trapRootExit ?? (() => true);
  let lastPopStateHandledMs = -Infinity;
  let lastInAppHandledMs = -Infinity;

  if (!win || !win.history) {
    return {
      armGuard: () => {},
      syncGuard: () => {},
      triggerInAppBack: () => {
        const t = now();
        if (t - lastPopStateHandledMs < cooldownMs) return false;
        const consumed = options.dispatchLayer();
        if (consumed) lastInAppHandledMs = t;
        return consumed;
      },
      dispose: () => {},
    };
  }

  let seq = 1;
  let hasUserActivation =
    options.hasInitialUserActivation ?? detectInitialUserActivation();
  let exitPending = false;
  let disarmInFlight = false;
  let exitTimer: ReturnType<typeof setTimeout> | null = null;

  const clearExitPending = () => {
    if (exitTimer !== null) {
      clearTimeout(exitTimer);
      exitTimer = null;
    }
    if (exitPending) {
      exitPending = false;
      options.onClearExitHint?.();
    }
  };

  const isSingleEntryHistory = (): boolean =>
    typeof win.history.length === "number" && win.history.length <= 1;

  const replaceWithRoot = (current: unknown) => {
    const base = asPlainRecord(current);
    delete base[MIZE_BACK_SEQ_KEY];
    win.history.replaceState({ ...base, [MIZE_BACK_KEY]: "root" }, "");
  };

  const ensureRootMarked = () => {
    try {
      const current = win.history.state;
      const marker = getMarker(current);
      if (marker === "guard" && isSingleEntryHistory()) {
        // Duplicated tab starting with a single stale "guard" entry cannot pop via history.back().
        replaceWithRoot(current);
      } else if (marker !== "root" && marker !== "guard") {
        replaceWithRoot(current);
      }
    } catch {
      // Restricted history contexts (opaque origins / sandboxed frames) fail safely.
    }
  };

  const pushGuard = () => {
    if (!hasUserActivation || !shouldArmGuard() || disarmInFlight) return;
    try {
      const current = win.history.state;
      if (getMarker(current) === "guard") return;
      const base = asPlainRecord(current);
      if (getMarker(current) !== "root") {
        win.history.replaceState({ ...base, [MIZE_BACK_KEY]: "root" }, "");
      }
      win.history.pushState(
        { ...base, [MIZE_BACK_KEY]: "guard", [MIZE_BACK_SEQ_KEY]: seq++ },
        ""
      );
    } catch {
      // Restricted history contexts (opaque origins / sandboxed frames) fail safely.
    }
  };

  const disarmGuard = () => {
    if (disarmInFlight) return;
    try {
      const current = win.history.state;
      if (getMarker(current) !== "guard") return;
      if (isSingleEntryHistory() || typeof win.history.back !== "function") {
        replaceWithRoot(current);
        return;
      }
      disarmInFlight = true;
      win.history.back();
    } catch {
      disarmInFlight = false;
    }
  };

  const armGuard = () => {
    clearExitPending();
    pushGuard();
  };

  const syncGuard = () => {
    if (exitPending) return;
    if (shouldArmGuard()) {
      pushGuard();
    } else {
      disarmGuard();
    }
  };

  // Normalize current entry to "root" immediately without an unactivated pushState.
  ensureRootMarked();
  if (hasUserActivation && shouldArmGuard()) {
    pushGuard();
  }

  const onUserActivation = () => {
    hasUserActivation = true;
    if (exitPending) {
      clearExitPending();
    }
    if (shouldArmGuard() && getMarker(win.history.state) !== "guard") {
      pushGuard();
    }
  };

  const onPopState = (rawEvent: unknown) => {
    // Programmatic disarm back to "root" (e.g., Desktop modal closed via Esc/X or history emptied).
    // Re-push immediately if a new layer became active before this popstate arrived.
    if (disarmInFlight) {
      disarmInFlight = false;
      if (hasUserActivation && shouldArmGuard()) {
        pushGuard();
      }
      return;
    }

    const state =
      rawEvent && typeof rawEvent === "object" && "state" in rawEvent
        ? (rawEvent as { state?: unknown }).state
        : win.history.state;

    // Browser Forward landing back on guard entry is not a Back action.
    if (getMarker(state) === "guard") {
      return;
    }

    const t = now();
    // Cross-source dedupe: if an in-app edge swipe already popped a layer within cooldownMs,
    // ignore the trailing browser popstate (while still allowing rapid consecutive popstate taps).
    if (t - lastInAppHandledMs < cooldownMs) {
      if (shouldArmGuard()) {
        pushGuard();
      }
      return;
    }
    lastPopStateHandledMs = t;

    if (options.dispatchLayer()) {
      clearExitPending();
      if (shouldArmGuard()) {
        pushGuard();
      }
      return;
    }

    // Already at root: only run 2-step exit hint when root exit trapping is enabled (mobile/PWA).
    if (!trapRootExit()) {
      clearExitPending();
      return;
    }

    exitPending = true;
    options.onExitHint?.();
    if (exitTimer !== null) clearTimeout(exitTimer);
    exitTimer = setTimeout(() => {
      exitTimer = null;
      exitPending = false;
      options.onClearExitHint?.();
    }, exitHintMs);
  };

  const triggerInAppBack = (): boolean => {
    const t = now();
    if (t - lastPopStateHandledMs < cooldownMs) return false;
    hasUserActivation = true;
    const consumed = options.dispatchLayer();
    if (consumed) {
      lastInAppHandledMs = t;
      clearExitPending();
      if (shouldArmGuard() && getMarker(win.history.state) !== "guard") {
        pushGuard();
      }
    }
    return consumed;
  };

  win.addEventListener("popstate", onPopState);
  win.addEventListener("pointerdown", onUserActivation, { capture: true, passive: true });
  win.addEventListener("keydown", onUserActivation, { capture: true, passive: true });

  return {
    armGuard,
    syncGuard,
    triggerInAppBack,
    dispose: () => {
      if (exitTimer !== null) {
        clearTimeout(exitTimer);
        exitTimer = null;
      }
      exitPending = false;
      disarmInFlight = false;
      win.removeEventListener("popstate", onPopState);
      win.removeEventListener("pointerdown", onUserActivation, { capture: true });
      win.removeEventListener("keydown", onUserActivation, { capture: true });
    },
  };
}
