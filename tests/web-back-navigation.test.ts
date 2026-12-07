import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BACK_PRIORITY,
  dispatchBackLayer,
  hasActiveBackOverlay,
  registerBackHandler,
  resetBackHandlersForTest,
} from "../lib/mobile/backStack";
import {
  createInitialEdgeSwipeState,
  evaluateEdgeSwipeEnd,
  evaluateEdgeSwipeMove,
  evaluateEdgeSwipeStart,
  isInsideHorizontalScroller,
} from "../lib/mobile/useEdgeSwipeBack";
import {
  installWebHistoryBackBridge,
  type WebHistoryWindowLike,
} from "../lib/mobile/webBackNavigation";
import type { PageMeta } from "../lib/pages/types";
import { hasValidBackHistory, usePages } from "../store/usePages";

function makePage(id: string, title: string): PageMeta {
  return {
    id,
    title,
    folder: `${id}_folder`,
    parentId: "root",
    updated: "2026-12-07T00:00:00.000Z",
    linksOut: [],
  };
}

function createMockHistoryWindow(initialState: unknown = null) {
  const stack: unknown[] = [initialState];
  let idx = 0;
  const listeners = new Map<string, Set<(e: unknown) => void>>();

  const win: WebHistoryWindowLike = {
    history: {
      get state() {
        return stack[idx];
      },
      replaceState(data: unknown) {
        stack[idx] = data;
      },
      pushState(data: unknown) {
        stack.splice(idx + 1);
        stack.push(data);
        idx = stack.length - 1;
      },
    },
    addEventListener(type: string, fn: (e: unknown) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      listeners.get(type)?.delete(fn);
    },
  };

  function emit(type: string, event: unknown = {}) {
    listeners.get(type)?.forEach((fn) => fn(event));
  }

  function simulateBrowserBack(): boolean {
    if (idx <= 0) return false; // browser exits PWA / leaves origin
    idx -= 1;
    emit("popstate", { state: stack[idx] });
    return true;
  }

  function simulateBrowserForward(): boolean {
    if (idx >= stack.length - 1) return false;
    idx += 1;
    emit("popstate", { state: stack[idx] });
    return true;
  }

  return {
    win,
    stack,
    getIndex: () => idx,
    emit,
    simulateBrowserBack,
    simulateBrowserForward,
    listenerCount: (type: string) => listeners.get(type)?.size ?? 0,
  };
}

afterEach(() => {
  resetBackHandlersForTest();
  usePages.setState({ pages: {}, trash: [], currentId: null, history: [], loading: false, error: null });
  vi.useRealTimers();
});

describe("usePages navigation history", () => {
  it("records previous pages, pops cleanly without re-pushing, and skips deleted/missing pages", () => {
    const pages = {
      a: makePage("a", "Trang A"),
      b: makePage("b", "Trang B"),
      c: makePage("c", "Trang C"),
    };
    usePages.setState({ pages, currentId: null, history: [] });

    usePages.getState().select("a");
    usePages.getState().select("b");
    usePages.getState().select("b"); // duplicate select should not push
    usePages.getState().select("c");

    expect(usePages.getState().currentId).toBe("c");
    expect(usePages.getState().history).toEqual(["a", "b"]);
    expect(hasValidBackHistory(pages, "c", usePages.getState().history)).toBe(true);

    // Deleting page B removes it from history so Back jumps straight from C -> A
    usePages.getState().removeFromHistory("b");
    expect(usePages.getState().history).toEqual(["a"]);

    expect(usePages.getState().goBack()).toBe("a");
    expect(usePages.getState().currentId).toBe("a");
    expect(usePages.getState().history).toEqual([]);
    expect(usePages.getState().goBack()).toBeNull();
  });

  it("caps history length at 50 entries and skips pages removed from pages map", () => {
    const pages: Record<string, PageMeta> = {};
    for (let i = 0; i < 60; i += 1) {
      pages[`p${i}`] = makePage(`p${i}`, `Page ${i}`);
    }
    usePages.setState({ pages, currentId: null, history: [] });
    for (let i = 0; i < 60; i += 1) {
      usePages.getState().select(`p${i}`);
    }
    expect(usePages.getState().history.length).toBeLessThanOrEqual(50);

    // Delete p58 from pages map without calling removeFromHistory; goBack still skips it cleanly
    const { p58: _removed, ...rest } = usePages.getState().pages;
    usePages.setState({ pages: rest });
    expect(usePages.getState().goBack()).toBe("p57");
  });
});

describe("backStack layer dispatch and overlay detection", () => {
  it("dispatches layers without double-back exit timer and accurately detects active overlays", () => {
    expect(hasActiveBackOverlay()).toBe(false);
    const unregNav = registerBackHandler(BACK_PRIORITY.NAVIGATION, () => false);
    expect(hasActiveBackOverlay()).toBe(false);

    const unregSheet = registerBackHandler(BACK_PRIORITY.TOP_MODAL, () => true);
    expect(hasActiveBackOverlay()).toBe(true);
    expect(dispatchBackLayer({ dismissKeyboard: false })).toBe(true);

    unregSheet();
    expect(hasActiveBackOverlay()).toBe(false);
    expect(dispatchBackLayer({ dismissKeyboard: false })).toBe(false);
    unregNav();
  });
});

describe("installWebHistoryBackBridge (Android/Browser swipe-back & History API)", () => {
  it("intercepts popstate to close layers, re-arms guard, and lets second back at root exit natively", () => {
    vi.useFakeTimers();
    const mock = createMockHistoryWindow({ preserved: "yes" });
    let layerCount = 2; // e.g., Modal -> Page -> Root (Tree)
    const onExitHint = vi.fn();
    const onClearExitHint = vi.fn();

    const bridge = installWebHistoryBackBridge({
      dispatchLayer: () => {
        if (layerCount > 0) {
          layerCount -= 1;
          return true;
        }
        return false;
      },
      onExitHint,
      onClearExitHint,
      exitHintMs: 2000,
      targetWindow: mock.win,
    });

    // Stack should have [root, guard], preserving original non-Mize state fields
    expect(mock.stack).toHaveLength(2);
    expect((mock.stack[0] as Record<string, unknown>).preserved).toBe("yes");
    expect((mock.stack[0] as Record<string, unknown>).__mizeBack).toBe("root");
    expect((mock.stack[1] as Record<string, unknown>).__mizeBack).toBe("guard");

    // 1st Back swipe: closes modal (layer 2 -> 1), re-arms guard
    expect(mock.simulateBrowserBack()).toBe(true);
    expect(layerCount).toBe(1);
    expect(onExitHint).not.toHaveBeenCalled();
    expect((mock.win.history.state as Record<string, unknown>).__mizeBack).toBe("guard");

    // 2nd Back swipe: leaves page to tree (layer 1 -> 0), re-arms guard
    expect(mock.simulateBrowserBack()).toBe(true);
    expect(layerCount).toBe(0);
    expect(onExitHint).not.toHaveBeenCalled();
    expect((mock.win.history.state as Record<string, unknown>).__mizeBack).toBe("guard");

    // 3rd Back swipe at root: shows exit hint and leaves browser at root (index 0)
    expect(mock.simulateBrowserBack()).toBe(true);
    expect(onExitHint).toHaveBeenCalledTimes(1);
    expect(mock.getIndex()).toBe(0);
    expect((mock.win.history.state as Record<string, unknown>).__mizeBack).toBe("root");

    // 4th Back swipe within 2s: no guard remains -> exits PWA/site natively (returns false)
    expect(mock.simulateBrowserBack()).toBe(false);

    // Simulate user interacting again before exit (e.g., tapping a page after first root hint)
    mock.emit("pointerdown");
    expect(onClearExitHint).toHaveBeenCalled();
    expect((mock.win.history.state as Record<string, unknown>).__mizeBack).toBe("guard");

    // Pressing browser Forward to guard does not dispatch back
    mock.simulateBrowserForward();
    expect(onExitHint).toHaveBeenCalledTimes(1);

    bridge.dispose();
    expect(mock.listenerCount("popstate")).toBe(0);
    expect(mock.listenerCount("pointerdown")).toBe(0);
    expect(mock.listenerCount("keydown")).toBe(0);
  });

  it("clears exit hint after timeout and deduplicates rapid external back events within cooldown", () => {
    vi.useFakeTimers();
    let now = 1000;
    const mock = createMockHistoryWindow();
    const dispatchLayer = vi.fn(() => true);
    const onExitHint = vi.fn();
    const onClearExitHint = vi.fn();

    const bridge = installWebHistoryBackBridge({
      dispatchLayer,
      onExitHint,
      onClearExitHint,
      exitHintMs: 2000,
      cooldownMs: 300,
      now: () => now,
      targetWindow: mock.win,
    });

    // OS popstate handles back at t=1000
    mock.simulateBrowserBack();
    expect(dispatchLayer).toHaveBeenCalledTimes(1);
    // In-app gesture within 300ms cooldown is ignored so it never double-pops
    now = 1150;
    expect(bridge.triggerInAppBack()).toBe(false);
    expect(dispatchLayer).toHaveBeenCalledTimes(1);

    // After cooldown expires, in-app gesture works cleanly
    now = 1400;
    expect(bridge.triggerInAppBack()).toBe(true);
    expect(dispatchLayer).toHaveBeenCalledTimes(2);

    // At root, exit hint auto-clears after 2000ms
    dispatchLayer.mockReturnValue(false);
    now = 2000;
    mock.simulateBrowserBack();
    expect(onExitHint).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2000);
    expect(onClearExitHint).toHaveBeenCalledTimes(1);

    bridge.dispose();
  });
});

describe("edge swipe-back gesture recognizer", () => {
  it("tracks left-edge horizontal drag and commits past threshold or fast flick", () => {
    const started = evaluateEdgeSwipeStart(
      createInitialEdgeSwipeState(),
      { clientX: 18, clientY: 220, touchCount: 1, timestamp: 100, blocked: false }
    );
    expect(started.phase).toBe("tracking");

    const moved = evaluateEdgeSwipeMove(started, { clientX: 60, clientY: 226 });
    expect(moved.phase).toBe("active");
    expect(moved.progress).toBeGreaterThan(0.4);
    expect(moved.ready).toBe(false);

    const ready = evaluateEdgeSwipeMove(moved, { clientX: 102, clientY: 230 });
    expect(ready.ready).toBe(true);
    expect(ready.progress).toBe(1);

    const committed = evaluateEdgeSwipeEnd(ready, { clientX: 102, clientY: 230, timestamp: 350 });
    expect(committed.shouldGoBack).toBe(true);

    // Fast flick past 44px within 70ms also commits
    const flickStart = evaluateEdgeSwipeStart(createInitialEdgeSwipeState(), {
      clientX: 12,
      clientY: 200,
      touchCount: 1,
      timestamp: 1000,
      blocked: false,
    });
    const flickMove = evaluateEdgeSwipeMove(flickStart, { clientX: 62, clientY: 205 });
    expect(
      evaluateEdgeSwipeEnd(flickMove, { clientX: 62, clientY: 205, timestamp: 1060 }).shouldGoBack
    ).toBe(true);
  });

  it("ignores middle-of-screen swipes, vertical scrolls, short slow drags, and horizontal scrollers", () => {
    // Middle of screen
    const mid = evaluateEdgeSwipeStart(createInitialEdgeSwipeState(), {
      clientX: 120,
      clientY: 200,
      touchCount: 1,
      timestamp: 100,
      blocked: false,
    });
    expect(mid.phase).toBe("idle");

    // Vertical scroll cancels before activation
    const vertStart = evaluateEdgeSwipeStart(createInitialEdgeSwipeState(), {
      clientX: 16,
      clientY: 200,
      touchCount: 1,
      timestamp: 100,
      blocked: false,
    });
    const vertMove = evaluateEdgeSwipeMove(vertStart, { clientX: 22, clientY: 230 });
    expect(vertMove.phase).toBe("cancelled");
    expect(
      evaluateEdgeSwipeEnd(vertMove, { clientX: 120, clientY: 235, timestamp: 200 }).shouldGoBack
    ).toBe(false);

    // Slow short drag does not commit
    const shortStart = evaluateEdgeSwipeStart(createInitialEdgeSwipeState(), {
      clientX: 15,
      clientY: 200,
      touchCount: 1,
      timestamp: 100,
      blocked: false,
    });
    const shortMove = evaluateEdgeSwipeMove(shortStart, { clientX: 48, clientY: 202 });
    expect(
      evaluateEdgeSwipeEnd(shortMove, { clientX: 48, clientY: 202, timestamp: 500 }).shouldGoBack
    ).toBe(false);

    // Horizontal scroller guard blocks swipe when ancestor has scrollLeft > 0 or data-no-swipe-back
    expect(
      isInsideHorizontalScroller({
        tagName: "DIV",
        scrollWidth: 600,
        clientWidth: 300,
        scrollLeft: 40,
        getAttribute: () => null,
        parentElement: null,
      })
    ).toBe(true);
    expect(
      isInsideHorizontalScroller({
        tagName: "DIV",
        scrollWidth: 300,
        clientWidth: 300,
        scrollLeft: 0,
        getAttribute: (name: string) => (name === "data-no-swipe-back" ? "true" : null),
        parentElement: null,
      })
    ).toBe(true);
    expect(
      isInsideHorizontalScroller({
        tagName: "DIV",
        scrollWidth: 600,
        clientWidth: 300,
        scrollLeft: 0,
        getAttribute: () => null,
        parentElement: null,
      })
    ).toBe(false);
  });
});
