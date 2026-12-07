// lib/mobile/webBackNavigation.ts — Pure Browser History (`popstate`) bridge for Web & standalone PWA back gestures.

const MIZE_BACK_KEY = "__mizeBack";
const MIZE_BACK_SEQ_KEY = "__mizeBackSeq";

export interface WebHistoryLike {
  readonly state: unknown;
  replaceState: (data: unknown, unused: string, url?: string | URL | null) => void;
  pushState: (data: unknown, unused: string, url?: string | URL | null) => void;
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
  onExitHint?: () => void;
  onClearExitHint?: () => void;
  exitHintMs?: number;
  cooldownMs?: number;
  now?: () => number;
  targetWindow?: WebHistoryWindowLike;
}

export interface WebBackBridgeHandle {
  armGuard: () => void;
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

/**
 * Installs a single-guard Browser History bridge so Android system edge-swipe Back,
 * hardware Back, and browser Back close in-app modals / pop page history / return to Tree
 * instead of immediately exiting the standalone PWA.
 *
 * At root (no layers left to pop), the first Back shows a 2-second exit hint and leaves
 * history on `"root"` without re-arming the guard, so a second Back within 2s exits natively
 * with zero back-button trapping.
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
  let lastHandledMs = -Infinity;

  if (!win || !win.history) {
    return {
      armGuard: () => {},
      triggerInAppBack: () => {
        const t = now();
        if (t - lastHandledMs < cooldownMs) return false;
        const consumed = options.dispatchLayer();
        if (consumed) lastHandledMs = t;
        return consumed;
      },
      dispose: () => {},
    };
  }

  let seq = 1;
  let exitPending = false;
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

  const pushGuard = () => {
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

  const armGuard = () => {
    clearExitPending();
    pushGuard();
  };

  // Seed [root, guard] immediately; re-arming on pointerdown/keydown guarantees Chrome
  // user-activation compliance even after cold reloads.
  pushGuard();

  const onUserActivation = () => {
    if (exitPending) {
      clearExitPending();
    }
    if (getMarker(win.history.state) !== "guard") {
      pushGuard();
    }
  };

  const onPopState = (rawEvent: unknown) => {
    const state =
      rawEvent && typeof rawEvent === "object" && "state" in rawEvent
        ? (rawEvent as { state?: unknown }).state
        : win.history.state;

    // Browser Forward landing back on guard entry is not a Back action.
    if (getMarker(state) === "guard") {
      return;
    }

    const t = now();
    lastHandledMs = t;

    if (options.dispatchLayer()) {
      clearExitPending();
      pushGuard();
      return;
    }

    // Already at root: show exit toast and stay on "root" so a second Back exits natively.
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
    if (t - lastHandledMs < cooldownMs) return false;
    const consumed = options.dispatchLayer();
    if (consumed) {
      lastHandledMs = t;
      clearExitPending();
      if (getMarker(win.history.state) !== "guard") {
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
    triggerInAppBack,
    dispose: () => {
      if (exitTimer !== null) {
        clearTimeout(exitTimer);
        exitTimer = null;
      }
      exitPending = false;
      win.removeEventListener("popstate", onPopState);
      win.removeEventListener("pointerdown", onUserActivation, { capture: true });
      win.removeEventListener("keydown", onUserActivation, { capture: true });
    },
  };
}
