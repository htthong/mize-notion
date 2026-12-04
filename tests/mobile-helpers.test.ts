import { describe, expect, it, vi } from "vitest";
import { resolvePdfRenderLimits } from "../lib/ai/pdf-renderer";
import {
  BACK_PRIORITY,
  ESCAPE_PRIORITY,
  dispatchAndroidBack,
  dispatchEscapeKey,
  highestEscapePriority,
  registerBackHandler,
  registerEscapeHandler,
  resetBackHandlersForTest,
  resetEscapeHandlersForTest,
  shouldExitOnDoubleBack,
} from "../lib/mobile/backStack";
import {
  normalizeCameraFilename,
  prepareMobileImageFile,
  isImageMimeType,
  isSupportedImageMime,
} from "../lib/mobile/imageCompress";
import { detectKeyboardFromViewport } from "../lib/mobile/useKeyboardVisible";
import {
  buildPlatformCapabilities,
  canUsePageWidthPref,
  detectMobileUserAgent,
} from "../src/client";
import { useMobileIntent } from "../store/useMobileIntent";

describe("mobile helpers", () => {
  it("keeps supportsPageWidthPref false on mobile capabilities while allowing tablet UI", () => {
    const androidCaps = buildPlatformCapabilities({ isMobile: true, os: "android" }, true);
    expect(androidCaps.supportsPageWidthPref).toBe(false);
    expect(canUsePageWidthPref(androidCaps, "mobile")).toBe(false);
    expect(canUsePageWidthPref(androidCaps, "tablet")).toBe(true);
    expect(canUsePageWidthPref(androidCaps, "desktop")).toBe(true);
  });

  it("caps PDF render DPI, canvas edge, and open doc count on mobile", () => {
    const mobileCrop = resolvePdfRenderLimits({ crop: { x: 0, y: 0, width: 0.5, height: 0.5 } }, true);
    expect(mobileCrop).toEqual({
      maxScale: 1.5,
      defaultScale: 1.5,
      maxCanvasEdge: 1600,
      maxOpenPdfs: 2,
    });

    const mobileFull = resolvePdfRenderLimits({}, true);
    expect(mobileFull.defaultScale).toBe(1.25);

    const desktopCrop = resolvePdfRenderLimits({ crop: { x: 0, y: 0, width: 0.5, height: 0.5 } }, false);
    expect(desktopCrop).toEqual({
      maxScale: 3.0,
      defaultScale: 2.2,
      maxCanvasEdge: 3400,
      maxOpenPdfs: 5,
    });
  });

  it("prioritizes modals over navigation and requires double-back within 2s to exit", () => {
    resetBackHandlersForTest();
    const calls: string[] = [];
    const unregNav = registerBackHandler(BACK_PRIORITY.NAVIGATION, () => {
      calls.push("nav");
      return true;
    });
    const unregModal = registerBackHandler(BACK_PRIORITY.MODAL, () => {
      calls.push("modal");
      return true;
    });

    expect(dispatchAndroidBack({ dismissKeyboard: false })).toBe(true);
    expect(calls).toEqual(["modal"]);

    unregModal();
    expect(dispatchAndroidBack({ dismissKeyboard: false })).toBe(true);
    expect(calls).toEqual(["modal", "nav"]);

    unregNav();
    const hints = vi.fn();
    expect(dispatchAndroidBack({ nowMs: 1000, onExitHint: hints, dismissKeyboard: false })).toBe(true);
    expect(hints).toHaveBeenCalledTimes(1);
    expect(dispatchAndroidBack({ nowMs: 2500, onExitHint: hints, dismissKeyboard: false })).toBe(false);

    // Full-screen sheet/crop beat blocking modals and passive PendingAi card on Android Back.
    resetBackHandlersForTest();
    const backClosed: string[] = [];
    const unregCardBack = registerBackHandler(BACK_PRIORITY.CARD, () => {
      backClosed.push("card");
      return true;
    });
    const unregHighBack = registerBackHandler(BACK_PRIORITY.HIGH_MODAL, () => {
      backClosed.push("high");
      return true;
    });
    const unregSheetBack = registerBackHandler(BACK_PRIORITY.TOP_MODAL, () => {
      backClosed.push("sheet");
      return true;
    });
    expect(dispatchAndroidBack({ dismissKeyboard: false })).toBe(true);
    unregSheetBack();
    expect(dispatchAndroidBack({ dismissKeyboard: false })).toBe(true);
    unregHighBack();
    expect(dispatchAndroidBack({ dismissKeyboard: false })).toBe(true);
    unregCardBack();
    expect(backClosed).toEqual(["sheet", "high", "card"]);

    // Expired gap resets window cleanly.
    const first = shouldExitOnDoubleBack(10_000, 0);
    expect(first.exit).toBe(false);
    const expired = shouldExitOnDoubleBack(13_000, first.nextLastPressedMs);
    expect(expired.exit).toBe(false);
    const second = shouldExitOnDoubleBack(14_000, expired.nextLastPressedMs);
    expect(second.exit).toBe(true);
  });

  it("dispatches Escape by priority descending then LIFO across stacked layers", () => {
    resetEscapeHandlersForTest();
    expect(highestEscapePriority()).toBe(-Infinity);
    const closed: string[] = [];

    const unregNav = registerEscapeHandler(ESCAPE_PRIORITY.NAVIGATION, () => {
      closed.push("nav");
      return true;
    });
    const unregCard = registerEscapeHandler(ESCAPE_PRIORITY.CARD, () => {
      closed.push("card");
      return true;
    });
    const unregPopover = registerEscapeHandler(ESCAPE_PRIORITY.POPOVER, () => {
      closed.push("popover");
      return true;
    });
    const unregModalA = registerEscapeHandler(ESCAPE_PRIORITY.MODAL, () => {
      closed.push("modal-a");
      return true;
    });
    const unregModalB = registerEscapeHandler(ESCAPE_PRIORITY.MODAL, () => {
      closed.push("modal-b");
      return true;
    });
    const unregHigh = registerEscapeHandler(ESCAPE_PRIORITY.HIGH_MODAL, () => {
      closed.push("high");
      return true;
    });

    expect(highestEscapePriority()).toBe(ESCAPE_PRIORITY.HIGH_MODAL);
    expect(dispatchEscapeKey()).toBe(true);
    expect(closed).toEqual(["high"]);

    unregHigh();
    expect(dispatchEscapeKey()).toBe(true);
    expect(closed).toEqual(["high", "modal-b"]);

    unregModalB();
    unregModalA();
    expect(dispatchEscapeKey()).toBe(true);
    expect(closed).toEqual(["high", "modal-b", "popover"]);

    const unregLock = registerEscapeHandler(ESCAPE_PRIORITY.LOCK, () => {
      closed.push("lock");
      return true;
    });
    expect(highestEscapePriority()).toBe(ESCAPE_PRIORITY.LOCK);
    expect(dispatchEscapeKey()).toBe(true);
    expect(closed).toEqual(["high", "modal-b", "popover", "lock"]);

    unregLock();
    unregPopover();
    unregCard();
    unregNav();
    expect(dispatchEscapeKey()).toBe(false);
    expect(highestEscapePriority()).toBe(-Infinity);
  });

  it("attaches and detaches window Escape listener safely", () => {
    resetEscapeHandlersForTest();
    const listeners = new Map<string, Set<(e: unknown) => void>>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (e: unknown) => void) => {
        listeners.get(type)?.delete(fn);
      },
    };
    try {
      const handled = vi.fn(() => true);
      const unreg = registerEscapeHandler(ESCAPE_PRIORITY.MODAL, handled);
      const keyListeners = Array.from(listeners.get("keydown") ?? []);
      expect(keyListeners).toHaveLength(1);

      const preventEnter = vi.fn();
      const stopEnter = vi.fn();
      keyListeners[0]({
        key: "Enter",
        defaultPrevented: false,
        preventDefault: preventEnter,
        stopPropagation: stopEnter,
      });
      expect(handled).not.toHaveBeenCalled();

      const preventHandled = vi.fn();
      keyListeners[0]({
        key: "Escape",
        defaultPrevented: true,
        preventDefault: preventHandled,
        stopPropagation: stopEnter,
      });
      expect(handled).not.toHaveBeenCalled();

      const preventEsc = vi.fn();
      const stopEsc = vi.fn();
      keyListeners[0]({
        key: "Escape",
        defaultPrevented: false,
        preventDefault: preventEsc,
        stopPropagation: stopEsc,
      });
      expect(handled).toHaveBeenCalledTimes(1);
      expect(preventEsc).toHaveBeenCalledTimes(1);
      expect(stopEsc).toHaveBeenCalledTimes(1);

      unreg();
      expect(listeners.get("keydown")?.size ?? 0).toBe(0);
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
      resetEscapeHandlersForTest();
    }
  });

  it("normalizes extensionless Android camera filenames and detects keyboard height", () => {
    expect(normalizeCameraFilename("image", "image/jpeg", 42)).toBe("image.jpg");
    expect(normalizeCameraFilename("", "image/png", 42)).toBe("camera-42.png");
    expect(normalizeCameraFilename("IMG_1234.webp", "image/webp", 42)).toBe("IMG_1234.webp");
    expect(normalizeCameraFilename("notes.txt", "text/plain", 42)).toBe("notes.txt");
    expect(normalizeCameraFilename("report.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", 42)).toBe("report.docx");
    expect(normalizeCameraFilename("diagram.svg", "image/svg+xml", 42)).toBe("diagram.svg");
    expect(normalizeCameraFilename("clip", "image/svg+xml", 42)).toBe("clip");
    expect(normalizeCameraFilename("dir.v1/photo.png", "image/png", 42)).toBe("photo.png");
    expect(normalizeCameraFilename("C:\\fakepath\\photo.heic", "image/jpeg", 42)).toBe("photo.jpg");
    expect(normalizeCameraFilename("my.photo", "image/jpeg", 42)).toBe("my.photo.jpg");
    expect(normalizeCameraFilename("dir.v1/photo", "image/heic", 42)).toBe("photo");
    expect(isImageMimeType("image/png")).toBe(true);
    expect(isImageMimeType("text/plain")).toBe(false);
    expect(isSupportedImageMime("image/png; charset=utf-8")).toBe(true);
    expect(isSupportedImageMime("image/svg+xml")).toBe(false);
    expect(isSupportedImageMime("image/heic")).toBe(false);

    expect(detectKeyboardFromViewport(800, 780)).toEqual({ keyboardOpen: false, keyboardHeight: 0 });
    expect(detectKeyboardFromViewport(800, 480)).toEqual({ keyboardOpen: true, keyboardHeight: 320 });
  });

  it("preserves image/gif MIME for extension-only GIFs in prepareMobileImageFile", async () => {
    const gifFile = new File([new Uint8Array([0x47, 0x49, 0x46])], "anim.gif", { type: "" });
    const prepared = await prepareMobileImageFile(gifFile);
    expect(prepared.name).toBe("anim.gif");
    expect(prepared.type).toBe("image/gif");
  });

  it("manages pending share intent state cleanly in useMobileIntent", () => {
    const store = useMobileIntent.getState();
    store.setPendingShare({ kind: "text", text: "https://example.com" });
    expect(useMobileIntent.getState().pendingShare).toEqual({
      kind: "text",
      text: "https://example.com",
    });
    store.clearPendingShare();
    expect(useMobileIntent.getState().pendingShare).toBeNull();
  });

  it("detects iPadOS desktop-style Safari UA when maxTouchPoints > 1", () => {
    const macDesktop = detectMobileUserAgent(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
      0
    );
    expect(macDesktop).toEqual({ isMobile: false, os: "macos" });

    const ipadOs = detectMobileUserAgent(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
      5
    );
    expect(ipadOs).toEqual({ isMobile: true, os: "ios" });
  });
});
