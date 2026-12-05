import fs from "node:fs";
import path from "node:path";
import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(async () => undefined),
  listen: vi.fn(async () => () => {}),
  emit: vi.fn(async () => undefined),
}));

vi.mock("@tauri-apps/api/core", async () => {
  const actual = await vi.importActual<typeof import("@tauri-apps/api/core")>(
    "@tauri-apps/api/core"
  );
  return {
    ...actual,
    invoke: tauriMocks.invoke,
  };
});

vi.mock("@tauri-apps/api/event", async () => {
  const actual = await vi.importActual<typeof import("@tauri-apps/api/event")>(
    "@tauri-apps/api/event"
  );
  return {
    ...actual,
    listen: tauriMocks.listen,
    emit: tauriMocks.emit,
  };
});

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
    if (!createState) {
      return (fn: unknown) => attach(createImpl(fn));
    }
    return attach(createImpl(createState));
  }) as unknown as typeof actual.create;
  return {
    ...actual,
    create: wrappedCreate,
  };
});

import { CommandPalette } from "../components/CommandPalette";
import {
  PageHistoryDiffBody,
  PageHistoryFooter,
  PageHistoryInspector,
  PageHistoryListPane,
  PageHistoryModal,
  performPageHistoryRestore,
} from "../components/PageHistoryModal";
import { TreePageRow, type TreePageRowProps } from "../components/tree/TreePageRow";
import { editorRemote } from "../lib/editor/editorRemote";
import type { IndexShape, PageMeta } from "../lib/pages/types";
import {
  createTauriClient,
  resetMizeClient,
  setMizeClient,
  tauriClient,
} from "../src/client";
import type {
  PageDetail,
  PageVersionDiffView,
  PageVersionEntry,
  SyncState,
} from "../src/client/MizeClient";
import { usePages } from "../store/usePages";
import { isSyncConfiguredForHistory, useSync } from "../store/useSync";

function makeSyncState(overrides: Partial<SyncState> = {}): SyncState {
  return {
    status: "idle",
    repo: "owner/notes",
    branch: "main",
    dirtyCount: 0,
    conflicts: [],
    secretWarnings: [],
    ...overrides,
  };
}

function makePage(id: string, title: string, overrides: Partial<PageMeta> = {}): PageMeta {
  return {
    id,
    title,
    folder: `${id}_folder`,
    parentId: "root",
    updated: "2026-12-03T08:00:00.000Z",
    linksOut: [],
    ...overrides,
  };
}

function makePageDetail(id = "p1"): PageDetail {
  return {
    meta: {
      id,
      title: "Ghi chú đã khôi phục",
      parentId: "root",
      created: "2026-12-01T00:00:00.000Z",
      updated: "2026-12-03T12:00:00.000Z",
    },
    body: "# Nội dung cũ\n\nĐã khôi phục thành công.",
  };
}

function makeVersionEntry(overrides: Partial<PageVersionEntry> = {}): PageVersionEntry {
  return {
    commitSha: "abcdef1234567890",
    shortSha: "abcdef1",
    message: "Cập nhật ghi chú nghiên cứu",
    authorName: "Thong Huynh",
    committedAt: "2026-12-03T10:30:00.000Z",
    htmlUrl: "https://github.com/owner/notes/commit/abcdef1234567890",
    ...overrides,
  };
}

function makeVersionDiff(overrides: Partial<PageVersionDiffView> = {}): PageVersionDiffView {
  return {
    commitSha: "abcdef1234567890",
    path: "pages/demo_p1/main.md",
    versionTitle: "Ghi chú nghiên cứu (cũ)",
    versionBody: "# Tiêu đề cũ\n\nNội dung bản trước",
    currentTitle: "Ghi chú nghiên cứu",
    currentBody: "# Tiêu đề mới\n\nNội dung hiện tại",
    diff: [
      { kind: "del", text: "# Tiêu đề mới" },
      { kind: "add", text: "# Tiêu đề cũ" },
      { kind: "same", text: "Đoạn chung" },
    ],
    stats: { added: 1, removed: 1 },
    ...overrides,
  };
}

function installFakeWindowDispatch() {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const dispatched: Array<{ type: string; detail: unknown }> = [];

  (globalThis as { window?: unknown }).window = {
    dispatchEvent(ev: Event & { detail?: unknown }) {
      dispatched.push({ type: ev.type, detail: ev.detail });
      return true;
    },
  };

  return {
    dispatched,
    restore() {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    },
  };
}

function makeTreeRowProps(
  page: PageMeta,
  overrides: Partial<TreePageRowProps> = {}
): TreePageRowProps {
  const pages: Record<string, PageMeta> = { [page.id]: page };
  const idx: IndexShape = { version: 1, updatedAt: "", pages, trash: [] };
  return {
    page,
    depth: 0,
    idx,
    pages,
    searching: false,
    queryText: "",
    collapsed: new Set<string>(),
    workspaceView: "page",
    currentId: page.id,
    menuOpen: page.id,
    renaming: null,
    draft: "",
    draggingId: null,
    dragOverId: null,
    draggingIdRef: createRef<string | null>(),
    dragRafRef: createRef<number | null>(),
    onSetDraggingId: () => {},
    onSetDragOverId: () => {},
    onClearDragState: () => {},
    onMovePageTo: () => {},
    onPick: () => {},
    onRowKeyDown: () => {},
    onToggleCollapse: () => {},
    onSetDraft: () => {},
    onCommitRename: () => {},
    onCancelRename: () => {},
    onStartRename: () => {},
    onSetMenuOpen: () => {},
    onCreateChild: () => {},
    onSetMoveTarget: () => {},
    onSaveAsTemplate: () => {},
    onToggleNoSync: () => {},
    onCopyId: () => {},
    onSetSoftDeleteTarget: () => {},
    ...overrides,
  };
}

function resetStores() {
  resetMizeClient();
  vi.clearAllMocks();
  usePages.setState({
    pages: {},
    trash: [],
    currentId: null,
    loading: false,
    error: null,
  });
  useSync.setState({
    state: null,
    busy: false,
    conflictModalOpen: false,
    secretModalOpen: false,
    historyPageId: null,
    closeBlocked: false,
    closeBlockedReason: null,
    error: null,
  });
}

afterEach(() => {
  resetStores();
});

describe("BL-14 Page Version History frontend", () => {
  it("invokes Tauri IPC commands with exact payload keys for list, diff, and restore", async () => {
    const client = createTauriClient();

    await client.listPageVersions?.("p1");
    expect(tauriMocks.invoke).toHaveBeenCalledWith("sync_list_page_versions", {
      pageId: "p1",
      limit: null,
    });

    await client.listPageVersions?.("p1", 15);
    expect(tauriMocks.invoke).toHaveBeenCalledWith("sync_list_page_versions", {
      pageId: "p1",
      limit: 15,
    });

    await client.getPageVersionDiff?.("p1", "abcdef1234567");
    expect(tauriMocks.invoke).toHaveBeenCalledWith("sync_get_page_version_diff", {
      pageId: "p1",
      commitSha: "abcdef1234567",
    });

    await client.restorePageVersion?.("p1", "abcdef1234567");
    expect(tauriMocks.invoke).toHaveBeenCalledWith("sync_restore_page_version", {
      pageId: "p1",
      commitSha: "abcdef1234567",
    });
  });

  it("manages historyPageId state and isSyncConfiguredForHistory gating in useSync", () => {
    expect(useSync.getState().historyPageId).toBeNull();
    useSync.getState().openPageHistory("p42");
    expect(useSync.getState().historyPageId).toBe("p42");
    useSync.getState().closePageHistory();
    expect(useSync.getState().historyPageId).toBeNull();

    expect(isSyncConfiguredForHistory(null)).toBe(false);
    expect(isSyncConfiguredForHistory(undefined)).toBe(false);
    expect(
      isSyncConfiguredForHistory(makeSyncState({ status: "unconfigured", repo: "owner/notes" }))
    ).toBe(false);
    expect(
      isSyncConfiguredForHistory(makeSyncState({ status: "idle", repo: undefined }))
    ).toBe(false);
    expect(
      isSyncConfiguredForHistory(makeSyncState({ status: "idle", repo: "   " }))
    ).toBe(false);
    expect(
      isSyncConfiguredForHistory(makeSyncState({ status: "idle", repo: "owner/notes" }))
    ).toBe(true);
    expect(
      isSyncConfiguredForHistory(makeSyncState({ status: "dirty", repo: "owner/notes" }))
    ).toBe(true);
  });

  it("performPageHistoryRestore dispatches restoring -> restored and awaits onRestored", async () => {
    const dom = installFakeWindowDispatch();
    try {
      const detail = makePageDetail("p1");
      const order: string[] = [];
      const restorePageVersion = vi.fn(async () => {
        order.push("ipc");
        return detail;
      });
      const onRestored = vi.fn(async (d: PageDetail) => {
        await Promise.resolve();
        order.push(`callback:${d.meta.id}`);
      });

      setMizeClient({
        ...tauriClient,
        restorePageVersion,
      });

      const result = await performPageHistoryRestore("p1", "sha1234", onRestored);

      expect(result).toEqual(detail);
      expect(restorePageVersion).toHaveBeenCalledWith("p1", "sha1234");
      expect(onRestored).toHaveBeenCalledWith(detail);
      expect(order).toEqual(["ipc", "callback:p1"]);
      expect(dom.dispatched).toEqual([
        { type: "mize:page-history-restoring", detail: { pageId: "p1" } },
        { type: "mize:page-history-restored", detail },
      ]);
    } finally {
      dom.restore();
    }
  });

  it("performPageHistoryRestore dispatches restore-failed and rethrows cleanly on error", async () => {
    const dom = installFakeWindowDispatch();
    try {
      const restorePageVersion = vi.fn(async () => {
        throw new Error("Không tải được commit từ GitHub");
      });
      const onRestored = vi.fn();

      setMizeClient({
        ...tauriClient,
        restorePageVersion,
      });

      await expect(
        performPageHistoryRestore("p1", "deadbeef", onRestored)
      ).rejects.toThrow("Không tải được commit từ GitHub");

      expect(onRestored).not.toHaveBeenCalled();
      expect(dom.dispatched).toEqual([
        { type: "mize:page-history-restoring", detail: { pageId: "p1" } },
        { type: "mize:page-history-restore-failed", detail: { pageId: "p1" } },
      ]);
    } finally {
      dom.restore();
    }
  });

  it("performPageHistoryRestore throws clear error when restorePageVersion is missing", async () => {
    setMizeClient({
      ...tauriClient,
      restorePageVersion: undefined,
    });

    await expect(performPageHistoryRestore("p1", "sha1234")).rejects.toThrow(
      "Tính năng khôi phục phiên bản chưa sẵn sàng"
    );
  });

  it("renders PageHistoryModal loading dialog cleanly and gates TreePageRow / CommandPalette history actions", () => {
    const modalHtml = renderToStaticMarkup(
      createElement(PageHistoryModal, {
        pageId: "p1",
        pageTitle: "Ghi chú nghiên cứu",
        onClose: () => {},
      })
    );
    expect(modalHtml).toContain('role="dialog"');
    expect(modalHtml).toContain('aria-modal="true"');
    expect(modalHtml).toContain("safe-pt");
    expect(modalHtml).toContain("max-h-[34%]");
    expect(modalHtml).toContain("Lịch sử phiên bản");
    expect(modalHtml).toContain("Ghi chú nghiên cứu");

    const regularPage = makePage("p1", "Ghi chú nghiên cứu");
    const noSyncPage = makePage("p2", "Ghi chú riêng tư", { noSync: true });
    const templatePage = makePage("tpl1", "Mẫu ghi chú", { isTemplate: true });

    const visibleRowHtml = renderToStaticMarkup(
      createElement(
        TreePageRow,
        makeTreeRowProps(regularPage, {
          canShowHistory: true,
          onOpenHistory: () => {},
        })
      )
    );
    expect(visibleRowHtml).toContain("Lịch sử phiên bản");

    const unconfiguredRowHtml = renderToStaticMarkup(
      createElement(
        TreePageRow,
        makeTreeRowProps(regularPage, {
          canShowHistory: false,
          onOpenHistory: () => {},
        })
      )
    );
    expect(unconfiguredRowHtml).not.toContain("Lịch sử phiên bản");

    const noSyncRowHtml = renderToStaticMarkup(
      createElement(
        TreePageRow,
        makeTreeRowProps(noSyncPage, {
          canShowHistory: true,
          onOpenHistory: () => {},
        })
      )
    );
    expect(noSyncRowHtml).not.toContain("Lịch sử phiên bản");

    const templateRowHtml = renderToStaticMarkup(
      createElement(
        TreePageRow,
        makeTreeRowProps(templatePage, {
          canShowHistory: true,
          onOpenHistory: () => {},
        })
      )
    );
    expect(templateRowHtml).not.toContain("Lịch sử phiên bản");

    usePages.setState({
      pages: {
        p1: regularPage,
        p2: noSyncPage,
        tpl1: templatePage,
      },
      currentId: "p1",
    });
    useSync.getState().applyState(makeSyncState({ status: "idle", repo: "owner/notes" }));

    const paletteVisibleHtml = renderToStaticMarkup(
      createElement(CommandPalette, {
        onClose: () => {},
        onSelectPage: () => {},
        onCreatePage: () => {},
        onOpenSettings: () => {},
        onToggleAI: () => {},
        onCycleTheme: () => {},
      })
    );
    expect(paletteVisibleHtml).toContain("Xem lịch sử phiên bản trang này");

    usePages.setState({ currentId: "p2" });
    const paletteNoSyncHtml = renderToStaticMarkup(
      createElement(CommandPalette, {
        onClose: () => {},
        onSelectPage: () => {},
        onCreatePage: () => {},
        onOpenSettings: () => {},
        onToggleAI: () => {},
        onCycleTheme: () => {},
      })
    );
    expect(paletteNoSyncHtml).not.toContain("Xem lịch sử phiên bản trang này");

    usePages.setState({ currentId: "p1" });
    useSync.getState().applyState(makeSyncState({ status: "unconfigured" }));
    const paletteUnconfiguredHtml = renderToStaticMarkup(
      createElement(CommandPalette, {
        onClose: () => {},
        onSelectPage: () => {},
        onCreatePage: () => {},
        onOpenSettings: () => {},
        onToggleAI: () => {},
        onCycleTheme: () => {},
      })
    );
    expect(paletteUnconfiguredHtml).not.toContain("Xem lịch sử phiên bản trang này");
  });

  it("displays unsaved editor warning banner in PageHistoryModal only when editorRemote.isDirty is true", () => {
    const prevIsDirty = editorRemote.isDirty;
    try {
      editorRemote.isDirty = (id: string) => id === "p1";
      const dirtyHtml = renderToStaticMarkup(
        createElement(PageHistoryModal, {
          pageId: "p1",
          pageTitle: "Ghi chú nghiên cứu",
          onClose: () => {},
        })
      );
      expect(dirtyHtml).toContain(
        "Trang đang có nội dung chưa lưu sẽ bị thay thế khi khôi phục (diff hiện tại so với bản đã lưu trên máy)."
      );

      editorRemote.isDirty = () => false;
      const cleanHtml = renderToStaticMarkup(
        createElement(PageHistoryModal, {
          pageId: "p1",
          pageTitle: "Ghi chú nghiên cứu",
          onClose: () => {},
        })
      );
      expect(cleanHtml).not.toContain("Trang đang có nội dung chưa lưu sẽ bị thay thế");
    } finally {
      editorRemote.isDirty = prevIsDirty;
    }
  });

  it("renders PageHistoryListPane empty state, populated commits, and disabled commit buttons while restoring", () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(PageHistoryListPane, {
        commits: [],
        selectedSha: null,
        loadingList: false,
        listError: null,
        restoring: false,
        onSelectSha: () => {},
        onRetryList: () => {},
      })
    );
    expect(emptyHtml).toContain(
      "Chưa có lịch sử trên GitHub cho đường dẫn hiện tại (hoặc trang vừa được đổi tên thư mục)."
    );

    const commits: PageVersionEntry[] = [
      makeVersionEntry(),
      makeVersionEntry({
        commitSha: "1234567890abcdef",
        shortSha: "1234567",
        message: "Khởi tạo trang",
        htmlUrl: undefined,
      }),
    ];

    const populatedHtml = renderToStaticMarkup(
      createElement(PageHistoryListPane, {
        commits,
        selectedSha: "abcdef1234567890",
        loadingList: false,
        listError: null,
        restoring: true,
        onSelectSha: () => {},
        onRetryList: () => {},
      })
    );
    expect(populatedHtml).toContain("Các mốc đã đồng bộ (2)");
    expect(populatedHtml).toContain("abcdef1");
    expect(populatedHtml).toContain("Cập nhật ghi chú nghiên cứu");
    expect(populatedHtml).toContain("Thong Huynh");
    expect(populatedHtml).toContain('aria-current="true"');
    expect(populatedHtml).toContain("disabled");
    expect(populatedHtml).toContain("disabled:cursor-not-allowed disabled:opacity-60");
  });

  it("renders PageHistoryInspector diff view, preview view, and dirty confirm restore banner cleanly", () => {
    const commit = makeVersionEntry();
    const diff = makeVersionDiff();

    const diffInspectorHtml = renderToStaticMarkup(
      createElement(PageHistoryInspector, {
        selectedCommit: commit,
        selectedDiff: diff,
        loadingList: false,
        listError: null,
        loadingDiff: false,
        diffError: null,
        viewMode: "diff",
        confirmRestore: false,
        restoring: false,
        restoreError: null,
        hasUnsavedEditorChanges: false,
        onChangeViewMode: () => {},
        onRetryDiff: () => {},
        onStartConfirm: () => {},
        onCancelConfirm: () => {},
        onConfirmRestore: () => {},
        onClose: () => {},
      })
    );
    expect(diffInspectorHtml).toContain("So sánh với bản hiện tại");
    expect(diffInspectorHtml).toContain("+1 / −1");
    expect(diffInspectorHtml).toContain("# Tiêu đề mới");
    expect(diffInspectorHtml).toContain("# Tiêu đề cũ");
    expect(diffInspectorHtml).toContain("Đoạn chung");
    expect(diffInspectorHtml).toContain(">+<");
    expect(diffInspectorHtml).toContain(">−<");
    expect(diffInspectorHtml).toContain("Khôi phục phiên bản này");
    expect(diffInspectorHtml).toContain("overflow-y-auto");
    expect(diffInspectorHtml).toContain("[@media(min-width:768px)_and_(min-height:600px)]:overflow-hidden");
    expect(diffInspectorHtml).toContain("[@media(min-width:768px)_and_(min-height:600px)]:overflow-y-auto");
    expect(diffInspectorHtml).not.toContain("md:overflow-hidden");

    const previewBodyHtml = renderToStaticMarkup(
      createElement(PageHistoryDiffBody, {
        selectedDiff: diff,
        loadingDiff: false,
        diffError: null,
        viewMode: "preview",
        onRetryDiff: () => {},
      })
    );
    expect(previewBodyHtml).toContain("Ghi chú nghiên cứu (cũ)");
    expect(previewBodyHtml).toContain("# Tiêu đề cũ");
    expect(previewBodyHtml).toContain("Nội dung bản trước");

    const dirtyConfirmHtml = renderToStaticMarkup(
      createElement(PageHistoryFooter, {
        selectedCommit: commit,
        loadingList: false,
        confirmRestore: true,
        restoring: false,
        restoreError: null,
        hasUnsavedEditorChanges: true,
        onStartConfirm: () => {},
        onCancelConfirm: () => {},
        onConfirmRestore: () => {},
        onClose: () => {},
      })
    );
    expect(dirtyConfirmHtml).toContain("Khôi phục phiên bản");
    expect(dirtyConfirmHtml).toContain("Xác nhận khôi phục");
    expect(dirtyConfirmHtml).toContain(
      "Trang đang có nội dung chưa lưu sẽ bị thay thế khi khôi phục (diff hiện tại so với bản đã lưu trên máy)."
    );
    expect(dirtyConfirmHtml).toContain(
      "Nội dung hiện tại trên máy sẽ được thay thế (có thể đồng bộ tiếp lên GitHub). Trang đang có nội dung chưa lưu sẽ bị thay thế."
    );

    const cleanConfirmHtml = renderToStaticMarkup(
      createElement(PageHistoryFooter, {
        selectedCommit: commit,
        loadingList: false,
        confirmRestore: true,
        restoring: false,
        restoreError: null,
        hasUnsavedEditorChanges: false,
        onStartConfirm: () => {},
        onCancelConfirm: () => {},
        onConfirmRestore: () => {},
        onClose: () => {},
      })
    );
    expect(cleanConfirmHtml).toContain(
      "Nội dung hiện tại trên máy sẽ được thay thế (có thể đồng bộ tiếp lên GitHub)."
    );
    expect(cleanConfirmHtml).not.toContain("Trang đang có nội dung chưa lưu sẽ bị thay thế");
  });

  it("keeps components free of @tauri-apps/*, deep tauriClient, and direct localStorage", () => {
    const componentFiles = [
      "components/PageHistoryModal.tsx",
      "components/shell/ShellOverlays.tsx",
      "components/Tree.tsx",
      "components/tree/TreePageRow.tsx",
      "components/CommandPalette.tsx",
      "components/editor/useEditorSync.ts",
    ];
    for (const rel of componentFiles) {
      const content = fs.readFileSync(path.resolve(process.cwd(), rel), "utf8");
      expect(content).not.toMatch(/@tauri-apps\//);
      expect(content).not.toMatch(/src\/client\/tauriClient/);
      expect(content).not.toMatch(/\blocalStorage\b/);
    }
  });
});
