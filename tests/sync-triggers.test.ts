import { createElement } from "react";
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

import { SyncConflictModal } from "../components/SyncConflictModal";
import { SyncSecretWarningModal } from "../components/SyncSecretWarningModal";
import {
  reconcilePagesSyncedDetail,
  triggerSaveAndSync,
} from "../components/editor/useEditorSync";
import {
  buildShellEventHandlers,
  subscribeShellRuntimeEvents,
} from "../components/shell/shellLifecycle";
import {
  createTauriClient,
  resetMizeClient,
  setMizeClient,
  tauriClient,
} from "../src/client";
import type {
  MizeEventHandlers,
  PageDetail,
  PagesChangedEvent,
  SecretFinding,
  SyncConflict,
  SyncState,
} from "../src/client/MizeClient";
import { usePages } from "../store/usePages";
import { useSync } from "../store/useSync";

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

function makeConflict(path = "pages/demo_a1b2/main.md"): SyncConflict {
  return {
    pageId: "a1b2",
    path,
    title: "Trang xung đột",
    localSha: "local-sha-1",
    remoteSha: "remote-sha-2",
    remotePreview: "Nội dung trên GitHub",
  };
}

function makeSecretFinding(path = "pages/secret_c3d4/main.md"): SecretFinding {
  return {
    pageId: "c3d4",
    path,
    title: "Trang chứa key",
    kind: "OpenAI API Key",
    maskedMatch: "sk-proj-****1234",
    line: 4,
  };
}

function installFakeDomGlobals() {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;

  const winListeners = new Map<string, Set<(ev: Event) => void>>();
  const docListeners = new Map<string, Set<(ev: Event) => void>>();
  const dispatchedWindowEvents: Event[] = [];

  const fakeWindow = {
    addEventListener(type: string, fn: (ev: Event) => void) {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (ev: Event) => void) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev: Event) {
      dispatchedWindowEvents.push(ev);
      winListeners.get(ev.type)?.forEach((fn) => {
        fn(ev);
      });
      return true;
    },
  };

  const fakeDocument = {
    visibilityState: "visible" as DocumentVisibilityState,
    addEventListener(type: string, fn: (ev: Event) => void) {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (ev: Event) => void) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev: Event) {
      docListeners.get(ev.type)?.forEach((fn) => {
        fn(ev);
      });
      return true;
    },
  };

  (globalThis as { window?: unknown }).window = fakeWindow;
  (globalThis as { document?: unknown }).document = fakeDocument;

  return {
    fakeWindow,
    fakeDocument,
    dispatchedWindowEvents,
    restore() {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
      if (prevDocument === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        (globalThis as { document?: unknown }).document = prevDocument;
      }
    },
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
    closeBlocked: false,
    closeBlockedReason: null,
    error: null,
  });
}

afterEach(() => {
  resetStores();
});

describe("BL-03 sync triggers", () => {
  it("opens conflict or secret modal with closeBlocked=true on sync:close-blocked and resets only when cleared", async () => {
    const resetCloseHold = vi.fn(async () => {});
    const forceCloseApp = vi.fn(async () => {});
    const conflict = makeConflict();
    const resolveSyncConflict = vi.fn(async () =>
      makeSyncState({ status: "idle", conflicts: [], secretWarnings: [] })
    );

    setMizeClient({
      ...tauriClient,
      listPages: async () => ({ pages: [], trash: [] }),
      resetCloseHold,
      forceCloseApp,
      resolveSyncConflict,
    });

    // 1. Conflict close-blocked flow
    useSync.getState().applyState(
      makeSyncState({ status: "conflict", conflicts: [conflict] })
    );
    buildShellEventHandlers().onSyncCloseBlocked?.({ reason: "conflict" });

    expect(useSync.getState().closeBlocked).toBe(true);
    expect(useSync.getState().closeBlockedReason).toBe("conflict");
    expect(useSync.getState().conflictModalOpen).toBe(true);

    const conflictBlockedHtml = renderToStaticMarkup(createElement(SyncConflictModal));
    expect(conflictBlockedHtml).toContain("Thoát luôn, xử lý sau");

    // 2. Dismissing modal without resolving MUST NOT reset close hold
    useSync.getState().closeConflicts();
    expect(useSync.getState().conflictModalOpen).toBe(false);
    expect(useSync.getState().closeBlocked).toBe(true);
    expect(useSync.getState().closeBlockedReason).toBe("conflict");
    expect(resetCloseHold).not.toHaveBeenCalled();

    // Non-blocked modal should NOT show "Thoát luôn, xử lý sau"
    useSync.getState().setCloseBlocked(false);
    useSync.getState().openConflicts();
    const conflictUnblockedHtml = renderToStaticMarkup(createElement(SyncConflictModal));
    expect(conflictUnblockedHtml).not.toContain("Thoát luôn, xử lý sau");

    // Re-arm closeBlocked, then verify partial clear (secretWarnings remain) keeps closeBlocked
    const finding = makeSecretFinding();
    useSync.getState().setCloseBlocked(true, "conflict");
    useSync.getState().applyState(
      makeSyncState({
        status: "blockedSecrets",
        conflicts: [],
        secretWarnings: [finding],
      })
    );
    expect(useSync.getState().closeBlocked).toBe(true);
    expect(resetCloseHold).not.toHaveBeenCalled();

    // 3. Clearing both conflicts & secretWarnings via resolveConflict resets hold
    useSync.getState().applyState(
      makeSyncState({ status: "conflict", conflicts: [conflict], secretWarnings: [] })
    );
    useSync.getState().setCloseBlocked(true, "conflict");
    await useSync.getState().resolveConflict(conflict.path, "reload");

    expect(useSync.getState().closeBlocked).toBe(false);
    expect(useSync.getState().closeBlockedReason).toBeNull();
    expect(resetCloseHold).toHaveBeenCalledTimes(1);

    // 4. Secret warning close-blocked flow + forceClose
    const syncNow = vi.fn(async () =>
      makeSyncState({ status: "idle", conflicts: [], secretWarnings: [] })
    );
    setMizeClient({
      ...tauriClient,
      listPages: async () => ({ pages: [], trash: [] }),
      resetCloseHold,
      forceCloseApp,
      syncNow,
    });

    useSync.getState().applyState(
      makeSyncState({ status: "blockedSecrets", secretWarnings: [finding] })
    );
    buildShellEventHandlers().onSyncCloseBlocked?.({ reason: "secrets" });

    expect(useSync.getState().closeBlocked).toBe(true);
    expect(useSync.getState().closeBlockedReason).toBe("secrets");
    expect(useSync.getState().secretModalOpen).toBe(true);

    const secretBlockedHtml = renderToStaticMarkup(
      createElement(SyncSecretWarningModal)
    );
    expect(secretBlockedHtml).toContain("Thoát luôn, xử lý sau");

    // Dismissing secret modal without clearing keeps hold active
    useSync.getState().closeSecretWarnings();
    expect(useSync.getState().secretModalOpen).toBe(false);
    expect(useSync.getState().closeBlocked).toBe(true);
    expect(useSync.getState().closeBlockedReason).toBe("secrets");
    expect(resetCloseHold).toHaveBeenCalledTimes(1);

    // Non-blocked secret modal hides force-close button
    useSync.getState().setCloseBlocked(false);
    useSync.getState().openSecretWarnings();
    const secretUnblockedHtml = renderToStaticMarkup(
      createElement(SyncSecretWarningModal)
    );
    expect(secretUnblockedHtml).not.toContain("Thoát luôn, xử lý sau");

    // forceClose calls forceCloseApp
    useSync.getState().setCloseBlocked(true, "secrets");
    await useSync.getState().forceClose();
    expect(forceCloseApp).toHaveBeenCalledTimes(1);

    // Clearing via syncNow resets hold
    await useSync.getState().syncNow(true);
    expect(useSync.getState().closeBlocked).toBe(false);
    expect(useSync.getState().closeBlockedReason).toBeNull();
    expect(resetCloseHold).toHaveBeenCalledTimes(2);
  });

  it("Ctrl+S helper runs saveNow first and only triggers syncNow when save succeeds and sync is configured", async () => {
    const order: string[] = [];
    const syncNow = vi.fn(async () => {
      order.push("sync");
      return makeSyncState({ status: "idle" });
    });
    setMizeClient({
      ...tauriClient,
      syncNow,
    });

    // 1. saveNow() -> false => MUST NOT call syncNow()
    useSync.getState().applyState(makeSyncState({ status: "dirty", dirtyCount: 1 }));
    await triggerSaveAndSync(async () => {
      order.push("save-fail");
      return false;
    });
    expect(syncNow).not.toHaveBeenCalled();

    // 2. saveNow() -> true, sync.status === "unconfigured" => MUST NOT call syncNow()
    useSync.getState().applyState(makeSyncState({ status: "unconfigured" }));
    await triggerSaveAndSync(async () => {
      order.push("save-unconfigured");
      return true;
    });
    expect(syncNow).not.toHaveBeenCalled();

    // 3. saveNow() -> true, sync.status === "dirty" => runs save first, then calls syncNow()
    order.length = 0;
    useSync.getState().applyState(makeSyncState({ status: "dirty", dirtyCount: 1 }));
    await triggerSaveAndSync(async () => {
      order.push("save");
      return true;
    });
    expect(order).toEqual(["save", "sync"]);
    expect(syncNow).toHaveBeenCalledTimes(1);

    // 4. saveNow() -> true, sync.status === "conflict" => opens ConflictModal instead of syncNow()
    useSync.getState().applyState(
      makeSyncState({ status: "conflict", conflicts: [makeConflict()] })
    );
    await triggerSaveAndSync(async () => true);
    expect(syncNow).toHaveBeenCalledTimes(1);
    expect(useSync.getState().conflictModalOpen).toBe(true);

    // 5. saveNow() -> true, sync.status === "blockedSecrets" => opens SecretWarningModal instead of syncNow()
    useSync.getState().applyState(
      makeSyncState({
        status: "blockedSecrets",
        secretWarnings: [makeSecretFinding()],
      })
    );
    await triggerSaveAndSync(async () => true);
    expect(syncNow).toHaveBeenCalledTimes(1);
    expect(useSync.getState().secretModalOpen).toBe(true);
  });

  it("focus/visibility listeners call syncOnFocus, emit mize:pages-synced on sync changes, and dispose cleanly", async () => {
    const dom = installFakeDomGlobals();
    try {
      const syncOnFocus = vi.fn(async () => null);
      const listPages = vi.fn(async () => ({ pages: [], trash: [] }));
      const unsubClient = vi.fn();
      let capturedHandlers: MizeEventHandlers | undefined;

      const fakeClient = {
        ...tauriClient,
        listPages,
        getSyncState: undefined,
        getNotificationSnapshot: undefined,
        consumeTrayOpenNotifications: undefined,
        getSettings: vi.fn(async () => ({
          version: 2 as const,
          ai: { baseUrl: "", model: "" },
          aiKeyConfigured: false,
          dataDir: "",
        })),
        listTasks: vi.fn(async () => []),
        syncOnFocus,
        subscribeEvents: (handlers: MizeEventHandlers) => {
          capturedHandlers = handlers;
          return unsubClient;
        },
      };
      setMizeClient(fakeClient);

      const dispose = subscribeShellRuntimeEvents(fakeClient, vi.fn());
      expect(typeof dispose).toBe("function");

      // Window focus calls syncOnFocus
      dom.fakeWindow.dispatchEvent({ type: "focus" } as Event);
      expect(syncOnFocus).toHaveBeenCalledTimes(1);

      // Document visibilitychange when hidden does NOT call syncOnFocus
      dom.fakeDocument.visibilityState = "hidden";
      dom.fakeDocument.dispatchEvent({ type: "visibilitychange" } as Event);
      expect(syncOnFocus).toHaveBeenCalledTimes(1);

      // Document visibilitychange when visible DOES call syncOnFocus
      dom.fakeDocument.visibilityState = "visible";
      dom.fakeDocument.dispatchEvent({ type: "visibilitychange" } as Event);
      expect(syncOnFocus).toHaveBeenCalledTimes(2);

      // onPagesChanged({ reason: "sync", touchedIds: [] }) dispatches window event "mize:pages-synced"
      dom.dispatchedWindowEvents.length = 0;
      const syncChangedPayload: PagesChangedEvent = {
        reason: "sync",
        touchedIds: [],
      };
      capturedHandlers?.onPagesChanged?.(syncChangedPayload);
      expect(dom.dispatchedWindowEvents.map((e) => e.type)).toEqual([
        "mize:pages-synced",
      ]);
      expect(
        (dom.dispatchedWindowEvents[0] as CustomEvent<PagesChangedEvent>).detail
      ).toEqual(syncChangedPayload);

      // Non-sync or omitted payload does NOT emit "mize:pages-synced"
      capturedHandlers?.onPagesChanged?.({ reason: "local", touchedIds: ["p1"] });
      (capturedHandlers?.onPagesChanged as (() => void) | undefined)?.();
      expect(dom.dispatchedWindowEvents.map((e) => e.type)).toEqual([
        "mize:pages-synced",
      ]);

      // Cleanup removes client subscription and DOM listeners
      dispose?.();
      expect(unsubClient).toHaveBeenCalledTimes(1);

      dom.fakeWindow.dispatchEvent({ type: "focus" } as Event);
      dom.fakeDocument.dispatchEvent({ type: "visibilitychange" } as Event);
      expect(syncOnFocus).toHaveBeenCalledTimes(2);
    } finally {
      dom.restore();
    }
  });

  it("reconciles mize:pages-synced updates smoothly when clean and shows DiskChangeBanner when dirty", () => {
    const baseDetail: PageDetail = {
      meta: {
        id: "p1",
        title: "Tiêu đề mới",
        parentId: "root",
        created: "2026-12-01T00:00:00.000Z",
        updated: "2026-12-03T10:00:00.000Z",
        icon: "sparkles",
      },
      body: "Nội dung đã sync",
    };

    // Clean editor: updates title/icon/updated and applies body
    let title = "Tiêu đề cũ";
    let titleRefVal = "Tiêu đề cũ";
    let lastSavedTitle = "Tiêu đề cũ";
    let lastSavedUpdated = "2026-12-02T00:00:00.000Z";
    let icon: string | undefined;
    const applyBody = vi.fn();
    const setDiskChange = vi.fn();

    const cleanResult = reconcilePagesSyncedDetail("p1", baseDetail, {
      currentPageId: "p1",
      lastSaved: {
        title: lastSavedTitle,
        body: "Nội dung cũ",
        updated: lastSavedUpdated,
      },
      dirty: false,
      setTitle: (v) => {
        title = v;
      },
      setTitleRef: (v) => {
        titleRefVal = v;
      },
      setLastSavedTitle: (v) => {
        lastSavedTitle = v;
      },
      setLastSavedUpdated: (v) => {
        lastSavedUpdated = v;
      },
      setIcon: (v) => {
        icon = v;
      },
      applyBody,
      setDiskChange,
    });

    expect(cleanResult).toBe("applied");
    expect(title).toBe("Tiêu đề mới");
    expect(titleRefVal).toBe("Tiêu đề mới");
    expect(lastSavedTitle).toBe("Tiêu đề mới");
    expect(lastSavedUpdated).toBe("2026-12-03T10:00:00.000Z");
    expect(icon).toBe("sparkles");
    expect(applyBody).toHaveBeenCalledWith("Nội dung đã sync");
    expect(setDiskChange).not.toHaveBeenCalled();

    // Dirty editor: MUST NOT overwrite unsaved edits, MUST trigger DiskChangeBanner
    const dirtyApplyBody = vi.fn();
    const dirtySetDiskChange = vi.fn();
    const dirtyResult = reconcilePagesSyncedDetail("p1", baseDetail, {
      currentPageId: "p1",
      lastSaved: {
        title: "Tiêu đề cũ",
        body: "Nội dung cũ",
        updated: "2026-12-02T00:00:00.000Z",
      },
      dirty: true,
      setTitle: vi.fn(),
      setTitleRef: vi.fn(),
      setLastSavedTitle: vi.fn(),
      setLastSavedUpdated: vi.fn(),
      setIcon: vi.fn(),
      applyBody: dirtyApplyBody,
      setDiskChange: dirtySetDiskChange,
    });

    expect(dirtyResult).toBe("deferred");
    expect(dirtyApplyBody).not.toHaveBeenCalled();
    expect(dirtySetDiskChange).toHaveBeenCalledWith({
      title: "Tiêu đề mới",
      body: "Nội dung đã sync",
      updated: "2026-12-03T10:00:00.000Z",
      icon: "sparkles",
    });

    // Unchanged body & title or mismatched pageId: ignored
    expect(
      reconcilePagesSyncedDetail("p2", baseDetail, {
        currentPageId: "p1",
        lastSaved: {
          title: "Tiêu đề cũ",
          body: "Nội dung cũ",
          updated: "2026-12-02T00:00:00.000Z",
        },
        dirty: false,
        setTitle: vi.fn(),
        setTitleRef: vi.fn(),
        setLastSavedTitle: vi.fn(),
        setLastSavedUpdated: vi.fn(),
        setIcon: vi.fn(),
        applyBody: vi.fn(),
        setDiskChange: vi.fn(),
      })
    ).toBe("ignored");
  });

  it("wires tauriClient sync_on_focus, app_force_close, app_reset_close_hold, and sync:close-blocked", async () => {
    const client = createTauriClient();
    await client.syncOnFocus?.();
    await client.forceCloseApp?.();
    await client.resetCloseHold?.();

    expect(tauriMocks.invoke).toHaveBeenCalledWith("sync_on_focus");
    expect(tauriMocks.invoke).toHaveBeenCalledWith("app_force_close");
    expect(tauriMocks.invoke).toHaveBeenCalledWith("app_reset_close_hold");

    const onSyncCloseBlocked = vi.fn();
    const unsub = client.subscribeEvents?.({ onSyncCloseBlocked });
    expect(tauriMocks.listen).toHaveBeenCalledWith(
      "sync:close-blocked",
      expect.any(Function)
    );

    const call = tauriMocks.listen.mock.calls.find(
      (c) => (c as unknown[])[0] === "sync:close-blocked"
    ) as unknown as [string, (ev: { payload: { reason: "conflict" | "secrets" } }) => void];
    call[1]({ payload: { reason: "conflict" } });
    expect(onSyncCloseBlocked).toHaveBeenCalledWith({ reason: "conflict" });

    unsub?.();
  });

  it("does not clear closeBlocked, open modals, or reset close hold on transient syncing/error/offline statuses", async () => {
    const resetCloseHold = vi.fn(async () => {});
    const handlers = buildShellEventHandlers();
    let resolveInFlightSync: ((state: SyncState) => void) | undefined;
    const syncNow = vi.fn(
      () =>
        new Promise<SyncState>((resolve) => {
          resolveInFlightSync = resolve;
        })
    );

    setMizeClient({
      ...tauriClient,
      resetCloseHold,
      syncNow,
    });

    // 1. Arm closeBlocked + secretModalOpen via blockedSecrets + sync:close-blocked
    handlers.onSyncStatus?.(
      makeSyncState({
        status: "blockedSecrets",
        conflicts: [],
        secretWarnings: [makeSecretFinding()],
      })
    );
    handlers.onSyncCloseBlocked?.({ reason: "secrets" });

    expect(useSync.getState().closeBlocked).toBe(true);
    expect(useSync.getState().closeBlockedReason).toBe("secrets");
    expect(useSync.getState().secretModalOpen).toBe(true);

    // 2. Simulate in-flight syncNow emitting transient SyncStatus::Syncing with cleared secretWarnings
    const syncPromise = useSync.getState().syncNow(true);
    handlers.onSyncStatus?.(
      makeSyncState({ status: "syncing", conflicts: [], secretWarnings: [] })
    );

    expect(useSync.getState().closeBlocked).toBe(true);
    expect(useSync.getState().closeBlockedReason).toBe("secrets");
    expect(useSync.getState().secretModalOpen).toBe(true);
    expect(resetCloseHold).not.toHaveBeenCalled();

    const transientSyncingHtml = renderToStaticMarkup(
      createElement(SyncSecretWarningModal)
    );
    expect(transientSyncingHtml).toContain("Thoát luôn, xử lý sau");
    expect(transientSyncingHtml).toContain("Đang đồng bộ lên GitHub");

    // 3. Transient failure statuses ("error" and "offline") with empty arrays MUST NOT clear hold or close modal
    handlers.onSyncStatus?.(
      makeSyncState({
        status: "error",
        conflicts: [],
        secretWarnings: [],
        lastError: "GitHub 500",
      })
    );
    expect(useSync.getState().closeBlocked).toBe(true);
    expect(useSync.getState().closeBlockedReason).toBe("secrets");
    expect(useSync.getState().secretModalOpen).toBe(true);
    expect(resetCloseHold).not.toHaveBeenCalled();

    const transientErrorHtml = renderToStaticMarkup(
      createElement(SyncSecretWarningModal)
    );
    expect(transientErrorHtml).toContain("Thoát luôn, xử lý sau");
    expect(transientErrorHtml).toContain("GitHub 500");
    expect(transientErrorHtml).not.toContain(
      "Tất cả các trang có cảnh báo đã được chuyển sang chế độ chỉ lưu máy"
    );

    handlers.onSyncStatus?.(
      makeSyncState({
        status: "offline",
        conflicts: [],
        secretWarnings: [],
        lastError: "Offline",
      })
    );
    expect(useSync.getState().closeBlocked).toBe(true);
    expect(useSync.getState().closeBlockedReason).toBe("secrets");
    expect(useSync.getState().secretModalOpen).toBe(true);
    expect(resetCloseHold).not.toHaveBeenCalled();

    // 4. Settled "idle" state clears closeBlocked, closes secretModalOpen, and calls resetCloseHold once
    const settledIdle = makeSyncState({ status: "idle", conflicts: [], secretWarnings: [] });
    handlers.onSyncStatus?.(settledIdle);
    resolveInFlightSync?.(settledIdle);
    await syncPromise;

    expect(useSync.getState().closeBlocked).toBe(false);
    expect(useSync.getState().closeBlockedReason).toBeNull();
    expect(useSync.getState().secretModalOpen).toBe(false);
    expect(resetCloseHold).toHaveBeenCalledTimes(1);

    // 5. Also verify conflictModalOpen preservation on syncing and settled "dirty"/"unconfigured" clear hold
    handlers.onSyncStatus?.(
      makeSyncState({ status: "conflict", conflicts: [makeConflict()], secretWarnings: [] })
    );
    handlers.onSyncCloseBlocked?.({ reason: "conflict" });
    expect(useSync.getState().conflictModalOpen).toBe(true);

    handlers.onSyncStatus?.(
      makeSyncState({ status: "syncing", conflicts: [], secretWarnings: [] })
    );
    expect(useSync.getState().closeBlocked).toBe(true);
    expect(useSync.getState().conflictModalOpen).toBe(true);
    expect(resetCloseHold).toHaveBeenCalledTimes(1);

    handlers.onSyncStatus?.(
      makeSyncState({ status: "dirty", dirtyCount: 1, conflicts: [], secretWarnings: [] })
    );
    expect(useSync.getState().closeBlocked).toBe(false);
    expect(useSync.getState().closeBlockedReason).toBeNull();
    expect(useSync.getState().conflictModalOpen).toBe(false);
    expect(resetCloseHold).toHaveBeenCalledTimes(2);

    handlers.onSyncStatus?.(
      makeSyncState({ status: "conflict", conflicts: [makeConflict()], secretWarnings: [] })
    );
    handlers.onSyncCloseBlocked?.({ reason: "conflict" });
    handlers.onSyncStatus?.(
      makeSyncState({ status: "unconfigured", conflicts: [], secretWarnings: [] })
    );
    expect(useSync.getState().closeBlocked).toBe(false);
    expect(useSync.getState().closeBlockedReason).toBeNull();
    expect(useSync.getState().conflictModalOpen).toBe(false);
    expect(resetCloseHold).toHaveBeenCalledTimes(3);
  });

  it("preserves secretModalOpen & closeBlocked when syncNow(true) resolves offline and renders empty SyncConflictModal fallbacks", async () => {
    const resetCloseHold = vi.fn(async () => {});
    const handlers = buildShellEventHandlers();
    const offlineState = makeSyncState({
      status: "offline",
      conflicts: [],
      secretWarnings: [],
      lastError: "Offline",
    });
    const syncNow = vi.fn(async () => offlineState);

    setMizeClient({
      ...tauriClient,
      resetCloseHold,
      syncNow,
    });

    handlers.onSyncStatus?.(
      makeSyncState({
        status: "blockedSecrets",
        conflicts: [],
        secretWarnings: [makeSecretFinding()],
      })
    );
    handlers.onSyncCloseBlocked?.({ reason: "secrets" });
    expect(useSync.getState().secretModalOpen).toBe(true);
    expect(useSync.getState().closeBlocked).toBe(true);

    await useSync.getState().syncNow(true);
    expect(useSync.getState().secretModalOpen).toBe(true);
    expect(useSync.getState().closeBlocked).toBe(true);
    expect(resetCloseHold).not.toHaveBeenCalled();

    useSync.setState({
      conflictModalOpen: true,
      closeBlocked: true,
      closeBlockedReason: "conflict",
      state: makeSyncState({
        status: "syncing",
        conflicts: [],
        secretWarnings: [],
      }),
    });
    const syncingConflictHtml = renderToStaticMarkup(createElement(SyncConflictModal));
    expect(syncingConflictHtml).toContain("Đang đồng bộ lên GitHub");
    expect(syncingConflictHtml).not.toContain("0 tệp");

    useSync.setState({
      conflictModalOpen: true,
      closeBlocked: true,
      closeBlockedReason: "conflict",
      state: offlineState,
    });
    const offlineConflictHtml = renderToStaticMarkup(createElement(SyncConflictModal));
    expect(offlineConflictHtml).toContain("Thử đồng bộ lại");
    expect(offlineConflictHtml).not.toContain("0 tệp");

    useSync.setState({
      secretModalOpen: true,
      closeBlocked: true,
      closeBlockedReason: "secrets",
      state: offlineState,
    });
    const offlineSecretHtml = renderToStaticMarkup(createElement(SyncSecretWarningModal));
    expect(offlineSecretHtml).toContain("Thử đồng bộ lại");
    expect(offlineSecretHtml).toContain("Vẫn đồng bộ (bỏ qua cảnh báo)");
  });

  it("preserves string IPC rejection messages in useSync error state", async () => {
    setMizeClient({
      ...tauriClient,
      syncNow: vi.fn(async () => Promise.reject("GitHub 401: Bad credentials")),
    });
    await useSync.getState().syncNow(false);
    expect(useSync.getState().busy).toBe(false);
    expect(useSync.getState().error).toBe("GitHub 401: Bad credentials");
  });

  it("keeps force-sync action visible when SyncSecretWarningModal contains non-page findings", () => {
    useSync.setState({
      secretModalOpen: true,
      busy: false,
      state: makeSyncState({
        status: "blockedSecrets",
        conflicts: [],
        secretWarnings: [
          {
            path: "tasks/demo_t1.md",
            title: "Task chứa token",
            kind: "GitHub Token",
            maskedMatch: "ghp_****1234",
            line: 6,
          },
        ],
      }),
    });
    const html = renderToStaticMarkup(createElement(SyncSecretWarningModal));
    expect(html).toContain("Vẫn đồng bộ (bỏ qua cảnh báo)");
    expect(html).toContain("Task chứa token");
  });

  it("keeps SyncSecretWarningModal visible with retry CTA when pre-flight sync fails after excluding all pages", () => {
    useSync.setState({
      secretModalOpen: true,
      busy: false,
      error: "Chưa cấu hình GitHub token",
      state: makeSyncState({
        status: "dirty",
        dirtyCount: 1,
        conflicts: [],
        secretWarnings: [],
      }),
    });
    const html = renderToStaticMarkup(createElement(SyncSecretWarningModal));
    expect(html).toContain("Chưa cấu hình GitHub token");
    expect(html).toContain("Thử đồng bộ lại");
  });
});
