import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  MIZE_PAGE_DND_MIME,
  extractDraggedPageId,
  hasExternalFiles,
  installExternalFileDropGuard,
  type DragDataLike,
  type DragEventLike,
  type DragEventTargetLike,
} from "../lib/drag-drop";

function createFakeTarget() {
  const listeners = {
    dragover: new Set<(e: DragEventLike) => void>(),
    drop: new Set<(e: DragEventLike) => void>(),
  };

  const target: DragEventTargetLike = {
    addEventListener(type, listener) {
      listeners[type].add(listener);
    },
    removeEventListener(type, listener) {
      listeners[type].delete(listener);
    },
  };

  const dispatch = (type: "dragover" | "drop", event: DragEventLike) => {
    listeners[type].forEach((listener) => {
      listener(event);
    });
  };

  return { target, listeners, dispatch };
}

function createFakeEvent(
  dataTransfer: DragDataLike | null | undefined,
  defaultPrevented = false
): DragEventLike & { preventDefaultCount: number } {
  const evt: DragEventLike & { preventDefaultCount: number } = {
    defaultPrevented,
    dataTransfer,
    preventDefaultCount: 0,
    preventDefault() {
      evt.defaultPrevented = true;
      evt.preventDefaultCount += 1;
    },
  };
  return evt;
}

describe("hasExternalFiles", () => {
  it("detects Files in array and DOMStringList-like types", () => {
    expect(hasExternalFiles({ types: ["Files"] })).toBe(true);
    expect(hasExternalFiles({ types: { length: 2, 0: "text/plain", 1: "Files" } })).toBe(true);
  });

  it("returns false for internal/text drags and missing dataTransfer", () => {
    expect(hasExternalFiles({ types: [MIZE_PAGE_DND_MIME] })).toBe(false);
    expect(hasExternalFiles({ types: ["text/plain"] })).toBe(false);
    expect(hasExternalFiles({ types: [] })).toBe(false);
    expect(hasExternalFiles(null)).toBe(false);
    expect(hasExternalFiles(undefined)).toBe(false);
  });
});

describe("extractDraggedPageId", () => {
  it("prefers explicit draggingId state over DataTransfer", () => {
    const dt: DragDataLike = {
      getData: (mime) => (mime === MIZE_PAGE_DND_MIME ? "from-mime" : "from-plain"),
    };
    expect(extractDraggedPageId("from-state", dt)).toBe("from-state");
    expect(extractDraggedPageId("  p123  ", dt)).toBe("p123");
  });

  it("falls back to custom Mize page MIME type and ignores text/plain", () => {
    const dtWithMime: DragDataLike = {
      getData: (mime) => (mime === MIZE_PAGE_DND_MIME ? "  ab12  " : "plain-text"),
    };
    expect(extractDraggedPageId(null, dtWithMime)).toBe("ab12");

    const dtPlainOnly: DragDataLike = {
      getData: (mime) => (mime === "text/plain" ? "arbitrary-text" : ""),
    };
    expect(extractDraggedPageId(null, dtPlainOnly)).toBeNull();
  });

  it("returns null for whitespace or missing values", () => {
    expect(extractDraggedPageId("   ", { getData: () => "   " })).toBeNull();
    expect(extractDraggedPageId(undefined, null)).toBeNull();
  });
});

describe("installExternalFileDropGuard", () => {
  it("prevents default and sets dropEffect=none on unhandled external file dragover/drop", () => {
    const { target, dispatch } = createFakeTarget();
    const dispose = installExternalFileDropGuard(target);

    const dtOver: DragDataLike = { types: ["Files"], dropEffect: "copy" };
    const overEvt = createFakeEvent(dtOver);
    dispatch("dragover", overEvt);
    expect(overEvt.defaultPrevented).toBe(true);
    expect(overEvt.preventDefaultCount).toBe(1);
    expect(dtOver.dropEffect).toBe("none");

    const dropEvt = createFakeEvent({ types: ["Files"] });
    dispatch("drop", dropEvt);
    expect(dropEvt.defaultPrevented).toBe(true);
    expect(dropEvt.preventDefaultCount).toBe(1);

    dispose();
  });

  it("respects events already handled by inner dropzones", () => {
    const { target, dispatch } = createFakeTarget();
    const dispose = installExternalFileDropGuard(target);

    const dtOver: DragDataLike = { types: ["Files"], dropEffect: "copy" };
    const overEvt = createFakeEvent(dtOver, true);
    dispatch("dragover", overEvt);
    expect(overEvt.preventDefaultCount).toBe(0);
    expect(dtOver.dropEffect).toBe("copy");

    const dropEvt = createFakeEvent({ types: ["Files"] }, true);
    dispatch("drop", dropEvt);
    expect(dropEvt.preventDefaultCount).toBe(0);

    dispose();
  });

  it("does not interfere with internal page or text drags", () => {
    const { target, dispatch } = createFakeTarget();
    const dispose = installExternalFileDropGuard(target);

    for (const types of [[MIZE_PAGE_DND_MIME], ["text/plain"]]) {
      const dt: DragDataLike = { types, dropEffect: "move" };
      const overEvt = createFakeEvent(dt);
      dispatch("dragover", overEvt);
      expect(overEvt.defaultPrevented).toBe(false);
      expect(dt.dropEffect).toBe("move");

      const dropEvt = createFakeEvent({ types });
      dispatch("drop", dropEvt);
      expect(dropEvt.defaultPrevented).toBe(false);
    }

    dispose();
  });

  it("removes both listeners when disposed", () => {
    const { target, listeners, dispatch } = createFakeTarget();
    const dispose = installExternalFileDropGuard(target);
    expect(listeners.dragover.size).toBe(1);
    expect(listeners.drop.size).toBe(1);

    dispose();
    expect(listeners.dragover.size).toBe(0);
    expect(listeners.drop.size).toBe(0);

    const dropEvt = createFakeEvent({ types: ["Files"] });
    dispatch("drop", dropEvt);
    expect(dropEvt.defaultPrevented).toBe(false);
  });
});

describe("Tauri window dragDropEnabled regression", () => {
  it("disables Tauri native drag-drop interception on the main window so HTML5 DnD works", () => {
    const confPath = path.resolve(__dirname, "../src-tauri/tauri.conf.json");
    const conf = JSON.parse(fs.readFileSync(confPath, "utf8")) as {
      app?: { windows?: Array<{ label?: string; dragDropEnabled?: boolean }> };
    };
    const mainWindow = conf.app?.windows?.find((w) => w.label === "main");
    expect(mainWindow).toBeDefined();
    expect(mainWindow?.dragDropEnabled).toBe(false);
  });
});
