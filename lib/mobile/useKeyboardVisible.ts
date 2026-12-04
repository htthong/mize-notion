// lib/mobile/useKeyboardVisible.ts — Tracks virtual keyboard visibility via VisualViewport on mobile/tablet touch viewports.

import { useEffect, useState } from "react";

export interface KeyboardState {
  keyboardOpen: boolean;
  keyboardHeight: number;
}

const KEYBOARD_HEIGHT_THRESHOLD_PX = 120;

export function detectKeyboardFromViewport(
  innerHeight: number,
  viewportHeight: number
): KeyboardState {
  if (!Number.isFinite(innerHeight) || !Number.isFinite(viewportHeight) || innerHeight <= 0) {
    return { keyboardOpen: false, keyboardHeight: 0 };
  }
  const diff = Math.max(0, Math.round(innerHeight - viewportHeight));
  const open = diff >= KEYBOARD_HEIGHT_THRESHOLD_PX && viewportHeight < innerHeight * 0.85;
  return { keyboardOpen: open, keyboardHeight: open ? diff : 0 };
}

export function useKeyboardVisible(enabled = true): KeyboardState {
  const [state, setState] = useState<KeyboardState>({
    keyboardOpen: false,
    keyboardHeight: 0,
  });

  useEffect(() => {
    if (!enabled || typeof window === "undefined") {
      setState({ keyboardOpen: false, keyboardHeight: 0 });
      return;
    }

    let baselineHeight = window.innerHeight;
    let lastWidth = window.innerWidth;
    const syncOrientationBaseline = () => {
      lastWidth = window.innerWidth;
      baselineHeight = window.innerHeight;
      setState({ keyboardOpen: false, keyboardHeight: 0 });
    };

    const update = () => {
      const vv = window.visualViewport;
      if (!vv) {
        setState({ keyboardOpen: false, keyboardHeight: 0 });
        return;
      }
      if (Math.abs(window.innerWidth - lastWidth) > 16) {
        // Orientation or viewport width changed — reset portrait baseline height instead of mistaking landscape for keyboard.
        lastWidth = window.innerWidth;
        baselineHeight = window.innerHeight;
      } else if (window.innerHeight > baselineHeight) {
        baselineHeight = window.innerHeight;
      }
      // On adjustResize WebViews, visualViewport shrinks together with innerHeight when OS resizes window;
      // detect via baseline height OR visualViewport diff.
      const effectiveRef = Math.max(baselineHeight, window.innerHeight);
      const next = detectKeyboardFromViewport(effectiveRef, vv.height);
      if (next.keyboardOpen) {
        setState(next);
        return;
      }
      const active = document.activeElement;
      const isTextFocused =
        active instanceof HTMLElement &&
        (active.tagName === "INPUT" ||
          active.tagName === "TEXTAREA" ||
          active.isContentEditable) &&
        window.innerHeight < baselineHeight - KEYBOARD_HEIGHT_THRESHOLD_PX;
      if (isTextFocused) {
        setState({
          keyboardOpen: true,
          keyboardHeight: Math.round(baselineHeight - window.innerHeight),
        });
      } else {
        setState({ keyboardOpen: false, keyboardHeight: 0 });
      }
    };

    const vv = window.visualViewport;
    vv?.addEventListener("resize", update);
    window.addEventListener("resize", update);
    window.addEventListener("orientationchange", syncOrientationBaseline);
    document.addEventListener("focusin", update);
    document.addEventListener("focusout", update);

    return () => {
      vv?.removeEventListener("resize", update);
      window.removeEventListener("resize", update);
      window.removeEventListener("orientationchange", syncOrientationBaseline);
      document.removeEventListener("focusin", update);
      document.removeEventListener("focusout", update);
    };
  }, [enabled]);

  return state;
}
