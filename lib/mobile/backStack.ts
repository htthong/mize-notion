// lib/mobile/backStack.ts — Pure priority back-handler stack for Android hardware Back button (no @/src/client runtime imports).

export const BACK_PRIORITY = {
  TOP_MODAL: 115,
  HIGH_MODAL: 105,
  MODAL: 100,
  SHEET: 90,
  PALETTE: 85,
  CARD: 80,
  KEYBOARD: 60,
  NAVIGATION: 40,
} as const;

export const ESCAPE_PRIORITY = {
  LOCK: BACK_PRIORITY.MODAL + 30,
  OVERLAY: BACK_PRIORITY.MODAL + 20,
  TOP_MODAL: BACK_PRIORITY.TOP_MODAL,
  HIGH_MODAL: BACK_PRIORITY.HIGH_MODAL,
  MODAL: BACK_PRIORITY.MODAL,
  POPOVER: BACK_PRIORITY.PALETTE,
  CARD: BACK_PRIORITY.CARD,
  NAVIGATION: BACK_PRIORITY.NAVIGATION,
} as const;

export type BackHandler = () => boolean;

interface StackEntry {
  id: number;
  priority: number;
  handler: BackHandler;
  isActive?: () => boolean;
}

export interface RegisterBackHandlerOptions {
  isActive?: () => boolean;
}

let nextId = 1;
const entries: StackEntry[] = [];
const escapeEntries: StackEntry[] = [];
const backStackListeners = new Set<() => void>();
let lastRootBackMs = 0;
let escapeWindowAttached = false;

function notifyBackStackChange(): void {
  backStackListeners.forEach((cb) => cb());
}

export function subscribeBackStackChange(cb: () => void): () => void {
  backStackListeners.add(cb);
  return () => {
    backStackListeners.delete(cb);
  };
}

declare global {
  interface Window {
    __mizeHandleAndroidBack?: () => boolean;
  }
}

function insertEntry(
  list: StackEntry[],
  priority: number,
  handler: BackHandler,
  opts?: RegisterBackHandlerOptions
): () => void {
  const id = nextId++;
  list.push({ id, priority, handler, ...(opts?.isActive ? { isActive: opts.isActive } : {}) });
  return () => {
    const idx = list.findIndex((e) => e.id === id);
    if (idx !== -1) list.splice(idx, 1);
  };
}

function orderedEntries(list: readonly StackEntry[]): StackEntry[] {
  return [...list].sort((a, b) =>
    b.priority !== a.priority ? b.priority - a.priority : b.id - a.id
  );
}

function handleWindowEscape(e: KeyboardEvent): void {
  if (e.key !== "Escape" || e.defaultPrevented) return;
  if (dispatchEscapeKey()) {
    e.preventDefault();
    e.stopPropagation();
  }
}

function syncEscapeWindowListener(): void {
  if (typeof window === "undefined") return;
  if (escapeEntries.length > 0 && !escapeWindowAttached) {
    window.addEventListener("keydown", handleWindowEscape);
    escapeWindowAttached = true;
  } else if (escapeEntries.length === 0 && escapeWindowAttached) {
    window.removeEventListener("keydown", handleWindowEscape);
    escapeWindowAttached = false;
  }
}

export function registerBackHandler(
  priority: number,
  handler: BackHandler,
  opts?: RegisterBackHandlerOptions
): () => void {
  const remove = insertEntry(entries, priority, handler, opts);
  notifyBackStackChange();
  return () => {
    remove();
    notifyBackStackChange();
  };
}

export function resetBackHandlersForTest(): void {
  entries.length = 0;
  backStackListeners.clear();
  lastRootBackMs = 0;
}

export function registerEscapeHandler(priority: number, handler: BackHandler): () => void {
  const remove = insertEntry(escapeEntries, priority, handler);
  syncEscapeWindowListener();
  return () => {
    remove();
    syncEscapeWindowListener();
  };
}

export function dispatchEscapeKey(): boolean {
  for (const entry of orderedEntries(escapeEntries)) {
    if (entry.handler()) {
      return true;
    }
  }
  return false;
}

export function highestEscapePriority(): number {
  let max = -Infinity;
  for (const entry of escapeEntries) {
    if (entry.priority > max) max = entry.priority;
  }
  return max;
}

export function resetEscapeHandlersForTest(): void {
  escapeEntries.length = 0;
  syncEscapeWindowListener();
}

export function shouldExitOnDoubleBack(
  nowMs: number,
  prevMs: number,
  windowMs = 2000
): { exit: boolean; nextLastPressedMs: number } {
  if (prevMs > 0 && nowMs - prevMs <= windowMs) {
    return { exit: true, nextLastPressedMs: 0 };
  }
  return { exit: false, nextLastPressedMs: nowMs };
}

function dismissFocusedKeyboard(): boolean {
  if (typeof document === "undefined") return false;
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return false;
  const tag = active.tagName;
  const editable =
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    active.isContentEditable;
  if (!editable) return false;
  active.blur();
  return true;
}

export interface BackDispatchOptions {
  nowMs?: number;
  onExitHint?: () => void;
  dismissKeyboard?: boolean;
}

export function hasActiveBackOverlay(): boolean {
  return entries.some(
    (entry) =>
      entry.priority > BACK_PRIORITY.NAVIGATION &&
      (entry.isActive ? entry.isActive() : true)
  );
}

/**
 * Runs registered back handlers from highest priority (and newest within equal priority) downward
 * without invoking root double-back exit handling.
 * Returns `true` when any overlay, focused keyboard, or navigation layer consumed Back.
 */
export function dispatchBackLayer(
  options: Pick<BackDispatchOptions, "dismissKeyboard"> = {}
): boolean {
  const ordered = orderedEntries(entries);

  for (const entry of ordered) {
    if (entry.priority > BACK_PRIORITY.KEYBOARD && entry.handler()) {
      return true;
    }
  }

  if (options.dismissKeyboard !== false && dismissFocusedKeyboard()) {
    return true;
  }

  for (const entry of ordered) {
    if (entry.priority <= BACK_PRIORITY.KEYBOARD && entry.handler()) {
      return true;
    }
  }

  return false;
}

/**
 * Runs registered back handlers from highest priority (and newest within equal priority) downward.
 * Returns `true` when Mize consumed the Back press, or `false` when the OS should exit/minimize.
 */
export function dispatchAndroidBack(options: BackDispatchOptions = {}): boolean {
  if (dispatchBackLayer({ dismissKeyboard: options.dismissKeyboard })) {
    lastRootBackMs = 0;
    return true;
  }

  const now = options.nowMs ?? Date.now();
  const res = shouldExitOnDoubleBack(now, lastRootBackMs);
  lastRootBackMs = res.nextLastPressedMs;
  if (res.exit) {
    return false;
  }
  options.onExitHint?.();
  return true;
}

export function installAndroidBackBridge(options: BackDispatchOptions = {}): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }
  const fn = () => dispatchAndroidBack(options);
  window.__mizeHandleAndroidBack = fn;
  return () => {
    if (window.__mizeHandleAndroidBack === fn) {
      delete window.__mizeHandleAndroidBack;
    }
  };
}
