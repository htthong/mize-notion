import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  MIZE_PAGE_DND_MIME,
  canDropPageOnRoot,
  canDropPageOnRow,
  extractDraggedPageId,
  hasExternalFiles,
  installExternalFileDropGuard,
  type DragDataLike,
  type DragEventLike,
  type DragEventTargetLike,
} from "../lib/drag-drop";
import type { PageMeta } from "../lib/pages/types";

function createFakeTarget() {
  const listeners = {
    dragover: new Set<(e: DragEventLike) => void>(),
    drop: new Set<(e: DragEventLike) => void>(),
  };
  const registrations: Array<{ action: "add" | "remove"; type: "dragover" | "drop"; options: boolean | undefined }> = [];

  const target: DragEventTargetLike = {
    addEventListener(type, listener, options) {
      listeners[type].add(listener);
      registrations.push({ action: "add", type, options });
    },
    removeEventListener(type, listener, options) {
      listeners[type].delete(listener);
      registrations.push({ action: "remove", type, options });
    },
  };

  const dispatch = (type: "dragover" | "drop", event: DragEventLike) => {
    listeners[type].forEach((listener) => {
      listener(event);
    });
  };

  return { target, listeners, registrations, dispatch };
}

function createFakeEvent(
  dataTransfer: DragDataLike | null | undefined,
  opts: { defaultPrevented?: boolean; target?: unknown } = {}
): DragEventLike & { preventDefaultCount: number } {
  const evt: DragEventLike & { preventDefaultCount: number } = {
    defaultPrevented: opts.defaultPrevented ?? false,
    dataTransfer,
    target: opts.target,
    preventDefaultCount: 0,
    preventDefault() {
      evt.defaultPrevented = true;
      evt.preventDefaultCount += 1;
    },
  };
  return evt;
}

function makePage(id: string, parentId = "root", title = id): PageMeta {
  return {
    id,
    title,
    folder: `${title}_${id}`,
    parentId,
    updated: "2026-11-30T00:00:00Z",
    linksOut: [],
  };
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

  it("returns null for external file drops even if stale draggingId state exists", () => {
    const dtFiles: DragDataLike = {
      types: ["Files"],
      getData: () => "stale-page-id",
    };
    expect(extractDraggedPageId("stale-page-id", dtFiles)).toBeNull();
  });

  it("returns null for whitespace or missing values", () => {
    expect(extractDraggedPageId("   ", { getData: () => "   " })).toBeNull();
    expect(extractDraggedPageId(undefined, null)).toBeNull();
  });
});

describe("canDropPageOnRow and canDropPageOnRoot", () => {
  const pages: Record<string, PageMeta> = {
    rootA: makePage("rootA", "root"),
    rootB: makePage("rootB", "root"),
    childA1: makePage("childA1", "rootA"),
    grandA1: makePage("grandA1", "childA1"),
  };

  it("validates row reparenting eligibility", () => {
    expect(canDropPageOnRow(pages, null, "rootB")).toBe(false);
    expect(canDropPageOnRow(pages, "missing", "rootB")).toBe(false);
    expect(canDropPageOnRow(pages, "rootA", "rootA")).toBe(false);
    expect(canDropPageOnRow(pages, "rootA", "childA1")).toBe(false);
    expect(canDropPageOnRow(pages, "rootA", "grandA1")).toBe(false);
    expect(canDropPageOnRow(pages, "childA1", "rootA")).toBe(false);
    expect(canDropPageOnRow(pages, "childA1", "rootB")).toBe(true);
    expect(canDropPageOnRow(pages, "rootA", "rootB")).toBe(true);
  });

  it("validates root dropzone eligibility", () => {
    expect(canDropPageOnRoot(pages, null)).toBe(false);
    expect(canDropPageOnRoot(pages, "missing")).toBe(false);
    expect(canDropPageOnRoot(pages, "rootA")).toBe(false);
    expect(canDropPageOnRoot(pages, "childA1")).toBe(true);
    expect(canDropPageOnRoot(pages, "grandA1")).toBe(true);
  });
});

describe("installExternalFileDropGuard", () => {
  it("registers listeners in bubble phase (useCapture = false) so inner dropzones run first", () => {
    const { target, registrations } = createFakeTarget();
    const dispose = installExternalFileDropGuard(target);

    expect(registrations).toEqual([
      { action: "add", type: "dragover", options: false },
      { action: "add", type: "drop", options: false },
    ]);

    dispose();
    expect(registrations.slice(2)).toEqual([
      { action: "remove", type: "dragover", options: false },
      { action: "remove", type: "drop", options: false },
    ]);
  });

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

  it("blocks unhandled text/uri-list drops on non-editable targets but allows editable targets", () => {
    const { target, dispatch } = createFakeTarget();
    const dispose = installExternalFileDropGuard(target);

    const sidebarTarget = { tagName: "DIV", isContentEditable: false };
    const blockedOver = createFakeEvent({ types: ["text/uri-list"], dropEffect: "link" }, { target: sidebarTarget });
    dispatch("dragover", blockedOver);
    expect(blockedOver.defaultPrevented).toBe(true);
    expect(blockedOver.dataTransfer?.dropEffect).toBe("none");

    const blockedDrop = createFakeEvent({ types: ["text/uri-list"] }, { target: sidebarTarget });
    dispatch("drop", blockedDrop);
    expect(blockedDrop.defaultPrevented).toBe(true);

    for (const editableTarget of [
      { tagName: "INPUT" },
      { tagName: "TEXTAREA" },
      { tagName: "DIV", isContentEditable: true },
    ]) {
      const allowedDrop = createFakeEvent({ types: ["text/uri-list"] }, { target: editableTarget });
      dispatch("drop", allowedDrop);
      expect(allowedDrop.defaultPrevented).toBe(false);
    }

    dispose();
  });

  it("respects events already handled by inner dropzones", () => {
    const { target, dispatch } = createFakeTarget();
    const dispose = installExternalFileDropGuard(target);

    const dtOver: DragDataLike = { types: ["Files"], dropEffect: "copy" };
    const overEvt = createFakeEvent(dtOver, { defaultPrevented: true });
    dispatch("dragover", overEvt);
    expect(overEvt.preventDefaultCount).toBe(0);
    expect(dtOver.dropEffect).toBe("copy");

    const dropEvt = createFakeEvent({ types: ["Files"] }, { defaultPrevented: true });
    dispatch("drop", dropEvt);
    expect(dropEvt.preventDefaultCount).toBe(0);

    dispose();
  });

  it("ignores missing dataTransfer and internal page or plain-text drags", () => {
    const { target, dispatch } = createFakeTarget();
    const dispose = installExternalFileDropGuard(target);

    for (const dt of [null, undefined, { types: [MIZE_PAGE_DND_MIME], dropEffect: "move" as const }, { types: ["text/plain"], dropEffect: "move" as const }]) {
      const overEvt = createFakeEvent(dt);
      dispatch("dragover", overEvt);
      expect(overEvt.defaultPrevented).toBe(false);

      const dropEvt = createFakeEvent(dt);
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
