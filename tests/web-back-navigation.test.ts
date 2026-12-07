import { afterEach, describe, expect, it, vi } from "vitest";
import { bindShellBackNavigation } from "../components/shell/shellLifecycle";
import {
  BACK_PRIORITY,
  dispatchBackLayer,
  hasActiveBackOverlay,
  registerBackHandler,
  resetBackHandlersForTest,
  subscribeBackStackChange,
} from "../lib/mobile/backStack";
import {
  createInitialEdgeSwipeState,
  evaluateEdgeSwipeEnd,
  evaluateEdgeSwipeMove,
  evaluateEdgeSwipeStart,
  isInsideHorizontalScroller,
  resolveSwipeTargetElement,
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
      get length() {
        return stack.length;
      },
      replaceState(data: unknown) {
        stack[idx] = data;
      },
      pushState(data: unknown) {
        stack.splice(idx + 1);
        stack.push(data);
        idx = stack.length - 1;
      },
      back() {
        if (idx <= 0) return;
        idx -= 1;
        emit("popstate", { state: stack[idx] });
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
  it("records previous pages, pops cleanly without re-pushing, skips deleted pages, and supports clearHistory", () => {
    const pages = {
      a: makePage("a", "Trang A"),
      b: makePage("b", "Trang B"),
      c: makePage("c", "Trang C"),
    };
    usePages.setState({ pages, currentId: null, history: [] });

    usePages.getState().select("a");
    usePages.getState().select("b");
    usePages.getState().select("b");
    usePages.getState().select("c");

    expect(usePages.getState().currentId).toBe("c");
    expect(usePages.getState().history).toEqual(["a", "b"]);
    expect(hasValidBackHistory(pages, "c", usePages.getState().history)).toBe(true);

    usePages.getState().removeFromHistory("b");
    expect(usePages.getState().history).toEqual(["a"]);

    expect(usePages.getState().goBack()).toBe("a");
    expect(usePages.getState().currentId).toBe("a");
    expect(usePages.getState().history).toEqual([]);
    expect(usePages.getState().goBack()).toBeNull();

    usePages.getState().select("b");
    expect(usePages.getState().history).toEqual(["a"]);
    usePages.getState().clearHistory();
    expect(usePages.getState().history).toEqual([]);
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

    const { p58: _removed, ...rest } = usePages.getState().pages;
    usePages.setState({ pages: rest });
    expect(usePages.getState().goBack()).toBe("p57");
  });
});

describe("backStack layer dispatch and overlay detection", () => {
  it("evaluates isActive predicate so Shell's permanent modal slot does not falsely report an active overlay", () => {
    let modalOpen = false;
    const unbind = bindShellBackNavigation({
      hasOpenModal: () => modalOpen,
      closeModalsIfOpen: () => {
        if (!modalOpen) return false;
        modalOpen = false;
        return true;
      },
      navigateBackToTree: () => false,
    });

    // At root with no modals open, hasActiveBackOverlay() MUST be false!
    expect(hasActiveBackOverlay()).toBe(false);

    // When Shell modal opens, hasActiveBackOverlay() becomes true and Back closes it.
    modalOpen = true;
    expect(hasActiveBackOverlay()).toBe(true);
    expect(dispatchBackLayer({ dismissKeyboard: false })).toBe(true);
    expect(modalOpen).toBe(false);
    expect(hasActiveBackOverlay()).toBe(false);

    // Ephemeral overlays without isActive still report active while mounted.
    const unregSheet = registerBackHandler(BACK_PRIORITY.TOP_MODAL, () => true);
    expect(hasActiveBackOverlay()).toBe(true);
    unregSheet();
    expect(hasActiveBackOverlay()).toBe(false);

    unbind();
  });
});

describe("installWebHistoryBackBridge (Chrome user-activation, mobile/PWA & Desktop scoping)", () => {
  it("waits for user activation on cold load before pushing guard, then handles mobile layers and 2-step native exit", () => {
    vi.useFakeTimers();
    const mock = createMockHistoryWindow({ preserved: "yes" });
    let layerCount = 2; // Modal -> Page -> Tree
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
      shouldArmGuard: () => true,
      trapRootExit: () => true,
      hasInitialUserActivation: false,
      onExitHint,
      onClearExitHint,
      exitHintMs: 2000,
      targetWindow: mock.win,
    });

    // Cold load before user activation: ONLY replaceState("root"), zero unactivated pushState!
    expect(mock.stack).toHaveLength(1);
    expect((mock.stack[0] as Record<string, unknown>).preserved).toBe("yes");
    expect((mock.stack[0] as Record<string, unknown>).__mizeBack).toBe("root");

    // First real tap arms the guard synchronously with user activation
    mock.emit("pointerdown");
    expect(mock.stack).toHaveLength(2);
    expect((mock.stack[1] as Record<string, unknown>).__mizeBack).toBe("guard");

    // 1st Back swipe: closes modal (2 -> 1), re-arms guard
    expect(mock.simulateBrowserBack()).toBe(true);
    expect(layerCount).toBe(1);
    expect(onExitHint).not.toHaveBeenCalled();
    expect((mock.win.history.state as Record<string, unknown>).__mizeBack).toBe("guard");

    // 2nd Back swipe: leaves page to tree (1 -> 0), re-arms guard
    expect(mock.simulateBrowserBack()).toBe(true);
    expect(layerCount).toBe(0);
    expect(onExitHint).not.toHaveBeenCalled();
    expect((mock.win.history.state as Record<string, unknown>).__mizeBack).toBe("guard");

    // 3rd Back swipe at root: shows exit hint and leaves browser at root (index 0)
    expect(mock.simulateBrowserBack()).toBe(true);
    expect(onExitHint).toHaveBeenCalledTimes(1);
    expect(mock.getIndex()).toBe(0);
    expect((mock.win.history.state as Record<string, unknown>).__mizeBack).toBe("root");

    // 4th Back swipe within 2s: exits PWA/site natively
    expect(mock.simulateBrowserBack()).toBe(false);

    // User interaction before exit clears hint and re-arms guard
    mock.emit("pointerdown");
    expect(onClearExitHint).toHaveBeenCalled();
    expect((mock.win.history.state as Record<string, unknown>).__mizeBack).toBe("guard");

    // Browser Forward does not dispatch back
    mock.simulateBrowserForward();
    expect(onExitHint).toHaveBeenCalledTimes(1);

    bridge.dispose();
    expect(mock.listenerCount("popstate")).toBe(0);
    expect(mock.listenerCount("pointerdown")).toBe(0);
    expect(mock.listenerCount("keydown")).toBe(0);
  });

  it("never traps root Back on Desktop browser tabs when no overlays or page history exist", () => {
    const mock = createMockHistoryWindow();
    let hasPageHistory = false;
    const onExitHint = vi.fn();

    const bridge = installWebHistoryBackBridge({
      dispatchLayer: () => {
        if (hasPageHistory) {
          hasPageHistory = false;
          return true;
        }
        return false;
      },
      shouldArmGuard: () => hasPageHistory,
      trapRootExit: () => false,
      hasInitialUserActivation: true,
      onExitHint,
      targetWindow: mock.win,
    });

    // Clicking on Desktop at root does NOT push a guard entry
    mock.emit("pointerdown");
    expect(mock.stack).toHaveLength(1);
    expect(mock.simulateBrowserBack()).toBe(false);

    // Navigating to a second page sets hasPageHistory -> arming pushes guard
    hasPageHistory = true;
    mock.emit("pointerdown");
    expect(mock.stack).toHaveLength(2);

    // Browser Back pops page history and does NOT re-push guard once back at root
    expect(mock.simulateBrowserBack()).toBe(true);
    expect(hasPageHistory).toBe(false);
    expect(onExitHint).not.toHaveBeenCalled();
    expect((mock.win.history.state as Record<string, unknown>).__mizeBack).toBe("root");

    // Next Browser Back exits immediately in 1 click without invisible exit toast
    expect(mock.simulateBrowserBack()).toBe(false);
    expect(onExitHint).not.toHaveBeenCalled();

    // Opening a Desktop modal arms guard, and closing it via Esc/X (syncGuard) disarms it cleanly
    // so the very next Browser Back exits in 1 click instead of being silently swallowed!
    hasPageHistory = true;
    bridge.syncGuard();
    expect(mock.getIndex()).toBe(1);
    expect((mock.win.history.state as Record<string, unknown>).__mizeBack).toBe("guard");
    hasPageHistory = false;
    bridge.syncGuard();
    expect(mock.getIndex()).toBe(0);
    expect((mock.win.history.state as Record<string, unknown>).__mizeBack).toBe("root");
    expect(mock.simulateBrowserBack()).toBe(false);
    expect(onExitHint).not.toHaveBeenCalled();

    bridge.dispose();
  });

  it("auto-arms and disarms Desktop guard for ephemeral backStack overlays and handles single-entry duplicated guard tabs", () => {
    // 1. Ephemeral non-Shell overlay (e.g., SoftDeleteConfirm / EditorHeader menu) opened & closed via Esc
    const mock = createMockHistoryWindow();
    const bridge = installWebHistoryBackBridge({
      dispatchLayer: () => dispatchBackLayer({ dismissKeyboard: false }),
      shouldArmGuard: () => hasActiveBackOverlay(),
      trapRootExit: () => false,
      hasInitialUserActivation: true,
      targetWindow: mock.win,
    });
    const unsub = subscribeBackStackChange(() => bridge.syncGuard());

    // Mounting an ephemeral overlay immediately arms guard
    const unregOverlay = registerBackHandler(BACK_PRIORITY.MODAL, () => true);
    expect(mock.getIndex()).toBe(1);
    expect((mock.win.history.state as Record<string, unknown>).__mizeBack).toBe("guard");

    // Pressing Esc triggers capture keydown first, then bubble unregisters overlay -> guard disarms cleanly!
    mock.emit("keydown");
    unregOverlay();
    expect(mock.getIndex()).toBe(0);
    expect((mock.win.history.state as Record<string, unknown>).__mizeBack).toBe("root");
    expect(mock.simulateBrowserBack()).toBe(false);

    unsub();
    bridge.dispose();

    // 2. Duplicated tab starting with history.length === 1 and stale { __mizeBack: "guard" } must NOT deadlock
    const dupMock = createMockHistoryWindow({ __mizeBack: "guard", __mizeBackSeq: 9 });
    let active = false;
    const dupBridge = installWebHistoryBackBridge({
      dispatchLayer: () => false,
      shouldArmGuard: () => active,
      trapRootExit: () => false,
      hasInitialUserActivation: true,
      targetWindow: dupMock.win,
    });
    expect((dupMock.win.history.state as Record<string, unknown>).__mizeBack).toBe("root");
    dupBridge.syncGuard();
    // Subsequent arming still works (not deadlocked in disarmInFlight)
    active = true;
    dupBridge.syncGuard();
    expect(dupMock.getIndex()).toBe(1);
    expect((dupMock.win.history.state as Record<string, unknown>).__mizeBack).toBe("guard");
    dupBridge.dispose();
  });

  it("deduplicates BOTH popstate->inAppBack AND inAppBack->popstate symmetrically within cooldown", () => {
    vi.useFakeTimers();
    let now = 1000;
    const mock = createMockHistoryWindow();
    const dispatchLayer = vi.fn(() => true);
    const onExitHint = vi.fn();
    const onClearExitHint = vi.fn();

    const bridge = installWebHistoryBackBridge({
      dispatchLayer,
      shouldArmGuard: () => true,
      trapRootExit: () => true,
      hasInitialUserActivation: true,
      onExitHint,
      onClearExitHint,
      exitHintMs: 2000,
      cooldownMs: 300,
      now: () => now,
      targetWindow: mock.win,
    });

    // Direction 1: popstate at t=1000 blocks inAppBack at t=1150
    mock.simulateBrowserBack();
    expect(dispatchLayer).toHaveBeenCalledTimes(1);
    now = 1150;
    expect(bridge.triggerInAppBack()).toBe(false);
    expect(dispatchLayer).toHaveBeenCalledTimes(1);

    // Direction 2: inAppBack at t=1500 blocks reverse popstate at t=1650 (and keeps guard armed)
    now = 1500;
    expect(bridge.triggerInAppBack()).toBe(true);
    expect(dispatchLayer).toHaveBeenCalledTimes(2);
    now = 1650;
    mock.simulateBrowserBack();
    expect(dispatchLayer).toHaveBeenCalledTimes(2);
    expect((mock.win.history.state as Record<string, unknown>).__mizeBack).toBe("guard");

    // At root, exit hint auto-clears after 2000ms
    dispatchLayer.mockReturnValue(false);
    now = 2200;
    mock.simulateBrowserBack();
    expect(onExitHint).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2000);
    expect(onClearExitHint).toHaveBeenCalledTimes(1);

    bridge.dispose();
  });
});

describe("edge swipe-back gesture recognizer", () => {
  it("tracks left-edge horizontal drag (<=28px) and commits past threshold or fast flick", () => {
    const started = evaluateEdgeSwipeStart(createInitialEdgeSwipeState(), {
      clientX: 18,
      clientY: 220,
      touchCount: 1,
      timestamp: 100,
      blocked: false,
    });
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

    // Fast flick past 44px within 60ms also commits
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

  it("ignores >28px content drags, vertical scrolls, short drags, horizontal scrollers, and touch-action: none", () => {
    // 34px overlaps Editor/ImageCropModal content area -> must be ignored
    const inset = evaluateEdgeSwipeStart(createInitialEdgeSwipeState(), {
      clientX: 34,
      clientY: 200,
      touchCount: 1,
      timestamp: 100,
      blocked: false,
    });
    expect(inset.phase).toBe("idle");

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

    // Horizontal scroller, data-no-swipe-back, and touch-none class/style block swipe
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
        scrollWidth: 300,
        clientWidth: 300,
        scrollLeft: 0,
        getAttribute: (name: string) => (name === "class" ? "relative touch-none select-none" : null),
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

    // iOS Safari Text node touch target (no tagName, has parentElement) resolves parentElement for guards
    const parentNoSwipe = {
      tagName: "DIV",
      scrollWidth: 300,
      clientWidth: 300,
      scrollLeft: 0,
      getAttribute: (name: string) => (name === "data-no-swipe-back" ? "true" : null),
      parentElement: null,
    };
    const fakeTextNode = { nodeType: 3, parentElement: parentNoSwipe };
    expect(isInsideHorizontalScroller(resolveSwipeTargetElement(fakeTextNode))).toBe(true);
  });
});
