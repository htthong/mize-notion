import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("zustand", async () => {
  const actual = await vi.importActual<typeof import("zustand")>("zustand");
  const attach = <T,>(store: {
    getState: () => T;
    setState: unknown;
    subscribe: unknown;
    getInitialState: () => T;
  }) => {
    const hook = (selector?: (s: T) => unknown) =>
      selector ? selector(store.getState()) : store.getState();
    return Object.assign(hook, store);
  };
  const wrappedCreate = ((createState?: unknown) => {
    const createImpl = actual.create as unknown as (fn: unknown) => {
      getState: () => unknown;
      setState: unknown;
      subscribe: unknown;
      getInitialState: () => unknown;
    };
    if (!createState) return (fn: unknown) => attach(createImpl(fn));
    return attach(createImpl(createState));
  }) as unknown as typeof actual.create;
  return { ...actual, create: wrappedCreate };
});

import { CommandPalette } from "../components/CommandPalette";
import { EditorHeader } from "../components/editor/EditorHeader";
import { executeSoftDeleteCurrentPage } from "../components/editor/useEditorActions";
import { ShellDeleteAndToast } from "../components/shell/ShellDeleteAndToast";
import { TreeTrashSection } from "../components/tree/TreeAuxSections";
import { EmptyConfirm } from "../components/tree/TreeModals";
import type { PageMeta } from "../lib/pages/types";
import {
  resetMizeClient,
  resetPlatformInfoOverride,
  setPlatformInfoOverride,
  setWebRuntimeBridge,
  type WebRuntimeBridge,
} from "../src/client";
import { useMobileIntent } from "../store/useMobileIntent";
import { usePages } from "../store/usePages";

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

const dummyWebBridge = {} as WebRuntimeBridge;

afterEach(() => {
  resetMizeClient();
  resetPlatformInfoOverride();
  setWebRuntimeBridge(null);
  usePages.setState({ pages: {}, trash: [], currentId: null, history: [], loading: false, error: null });
  useMobileIntent.getState().setBackExitHintVisible(false);
});

describe("Delete page UI across EditorHeader, CommandPalette, TreeTrashSection, and EmptyConfirm", () => {
  it("renders EditorHeader mobile back button and desktop/mobile page options menu when onDeletePage is provided", () => {
    const html = renderToStaticMarkup(
      createElement(EditorHeader, {
        leftCollapsed: false,
        crumbs: [],
        title: "Trang thử nghiệm",
        saveStatus: "saved",
        savedTimeText: "08:30",
        noSync: false,
        togglingNoSync: false,
        pageWidthPref: "standard",
        tocItems: [],
        tocOpen: false,
        onSelectCrumb: () => {},
        onToggleNoSync: () => {},
        onChangePageWidth: () => {},
        onSetTocOpen: () => {},
        onDeletePage: () => {},
      })
    );
    expect(html).toContain('aria-label="Quay lại"');
    expect(html).toContain('aria-label="Tùy chọn trang"');
    expect(html).toContain('data-testid="editor-desktop-menu-btn"');
  });

  it("includes 'Xóa trang này' action in CommandPalette when an active page is open", () => {
    usePages.setState({
      pages: { p1: makePage("p1", "Nháp cần xóa") },
      currentId: "p1",
    });
    const html = renderToStaticMarkup(
      createElement(CommandPalette, {
        onClose: () => {},
        onSelectPage: () => {},
        onCreatePage: () => {},
        onOpenSettings: () => {},
        onToggleAI: () => {},
        onCycleTheme: () => {},
        onDeleteCurrentPage: () => {},
      })
    );
    expect(html).toContain("Xóa trang này");
    expect(html).toContain("Nháp cần xóa");
  });

  it("adapts EmptyConfirm wording for Webapp vs Desktop and gives TreeTrashSection mobile touch targets", () => {
    const entry = {
      id: "t1",
      title: "Ghi chú cũ",
      deletedFrom: "root",
      deletedAt: "2026-12-07T00:00:00.000Z",
    };

    setWebRuntimeBridge(dummyWebBridge);
    const webHtml = renderToStaticMarkup(
      createElement(EmptyConfirm, {
        entry,
        affected: 0,
        understood: false,
        onToggleUnderstood: () => {},
        onCancel: () => {},
        onConfirm: () => {},
      })
    );
    expect(webHtml).toContain("xóa vĩnh viễn");
    expect(webHtml).not.toContain("khỏi đĩa");

    setWebRuntimeBridge(null);
    const desktopHtml = renderToStaticMarkup(
      createElement(EmptyConfirm, {
        entry,
        affected: 0,
        understood: false,
        onToggleUnderstood: () => {},
        onCancel: () => {},
        onConfirm: () => {},
      })
    );
    expect(desktopHtml).toContain("khỏi đĩa");

    setPlatformInfoOverride({ isMobile: true, os: "android" });
    setWebRuntimeBridge(dummyWebBridge);
    const trashHtml = renderToStaticMarkup(
      createElement(TreeTrashSection, {
        trash: [entry],
        pages: {},
        trashOpen: true,
        onToggleOpen: () => {},
        onRestore: () => {},
        onOpenEmpty: () => {},
      })
    );
    expect(trashHtml).toContain("h-9 w-9");
    expect(trashHtml).toContain("Xóa hẳn Ghi chú cũ");
  });

  it("executeSoftDeleteCurrentPage cancels autosave, deletes page, navigates to previous history or Tree, and handles errors", async () => {
    const pages = {
      a: makePage("a", "Trang trước"),
      b: makePage("b", "Trang đang mở"),
    };
    usePages.setState({ pages, currentId: "b", history: ["a"] });

    const cancelPendingSave = vi.fn();
    const deletePage = vi.fn(async () => ({
      id: "b",
      title: "Trang đang mở",
      deletedFrom: "root",
      deletedAt: "2026-12-07T00:00:00.000Z",
    }));
    const refreshPages = vi.fn(async () => {});
    const refreshSync = vi.fn();
    const onOpenTree = vi.fn();
    const onError = vi.fn();

    // Case 1: has valid previous page in history -> deletes B and navigates back to A
    const ok1 = await executeSoftDeleteCurrentPage({
      pageId: "b",
      cancelPendingSave,
      deletePage,
      refreshPages,
      refreshSync,
      onOpenTree,
      onError,
    });
    expect(ok1).toBe(true);
    expect(cancelPendingSave).toHaveBeenCalledTimes(1);
    expect(deletePage).toHaveBeenCalledWith("b");
    expect(usePages.getState().currentId).toBe("a");
    expect(onOpenTree).not.toHaveBeenCalled();
    expect(refreshPages).toHaveBeenCalledTimes(1);
    expect(refreshSync).toHaveBeenCalledTimes(1);

    // Case 2: no history left -> deletes A, clears currentId, and navigates back to Tree
    usePages.setState({ pages: { a: pages.a }, currentId: "a", history: [] });
    const ok2 = await executeSoftDeleteCurrentPage({
      pageId: "a",
      cancelPendingSave,
      deletePage,
      refreshPages,
      refreshSync,
      onOpenTree,
      onError,
    });
    expect(ok2).toBe(true);
    expect(usePages.getState().currentId).toBeNull();
    expect(onOpenTree).toHaveBeenCalledTimes(1);

    // Case 3: deletePage rejects -> calls restoreSaveOnError, reports error, and preserves currentId
    usePages.setState({ pages: { a: pages.a }, currentId: "a", history: [] });
    const restoreSaveOnError = vi.fn();
    const ok3 = await executeSoftDeleteCurrentPage({
      pageId: "a",
      cancelPendingSave,
      restoreSaveOnError,
      deletePage: async () => {
        throw new Error("Mất kết nối lưu trữ");
      },
      refreshPages,
      refreshSync,
      onOpenTree,
      onError,
    });
    expect(ok3).toBe(false);
    expect(restoreSaveOnError).toHaveBeenCalledTimes(1);
    expect(usePages.getState().currentId).toBe("a");
    expect(onError).toHaveBeenCalledWith("Mất kết nối lưu trữ");
  });

  it("awaits async in-flight save settlement before calling deletePage", async () => {
    const order: string[] = [];
    usePages.setState({
      pages: { p1: makePage("p1", "Đang lưu") },
      currentId: "p1",
      history: [],
    });

    const ok = await executeSoftDeleteCurrentPage({
      pageId: "p1",
      cancelPendingSave: async () => {
        order.push("cancel:start");
        await new Promise((r) => setTimeout(r, 15));
        order.push("cancel:done");
      },
      deletePage: async () => {
        order.push("deletePage");
        return { id: "p1", title: "Đang lưu", deletedFrom: "root", deletedAt: "" };
      },
      refreshPages: async () => {},
      refreshSync: () => {},
      onOpenTree: () => {},
      onError: () => {},
    });

    expect(ok).toBe(true);
    expect(order).toEqual(["cancel:start", "cancel:done", "deletePage"]);

    // If user switched to another page while deletePage was awaiting, do NOT clobber the new currentId
    usePages.setState({
      pages: {
        p1: makePage("p1", "Đang xóa"),
        p2: makePage("p2", "Trang mới chọn"),
      },
      currentId: "p1",
      history: ["p2"],
    });
    const onOpenTree = vi.fn();
    await executeSoftDeleteCurrentPage({
      pageId: "p1",
      cancelPendingSave: () => {},
      deletePage: async () => {
        usePages.getState().select("p2", { recordHistory: false });
        return { id: "p1", title: "Đang xóa", deletedFrom: "root", deletedAt: "" };
      },
      refreshPages: async () => {},
      refreshSync: () => {},
      onOpenTree,
      onError: () => {},
    });
    expect(usePages.getState().currentId).toBe("p2");
    expect(onOpenTree).not.toHaveBeenCalled();
  });

  it("renders Command Palette SoftDeleteConfirm independently of mounted Editor and displays global exit hint toast", () => {
    usePages.setState({
      pages: { p1: makePage("p1", "Trang từ Palette") },
      currentId: "p1",
    });
    useMobileIntent.getState().setBackExitHintVisible(true);
    setWebRuntimeBridge(dummyWebBridge);

    const html = renderToStaticMarkup(
      createElement(ShellDeleteAndToast, {
        deletePageId: "p1",
        onCloseDelete: () => {},
        onRefreshPages: async () => {},
      })
    );
    expect(html).toContain("Chuyển “Trang từ Palette” vào thùng rác?");
    expect(html).toContain("Vuốt hoặc nhấn Back lần nữa để thoát");
  });
});
