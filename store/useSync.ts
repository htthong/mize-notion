import { create } from "zustand";
import { getMizeClient } from "@/src/client";
import type { SyncConflictResolution, SyncState } from "@/src/client/MizeClient";
import { usePages } from "./usePages";

export type CloseBlockedReason = "conflict" | "secrets";

export function isSyncConfiguredForHistory(state: SyncState | null | undefined): boolean {
  return Boolean(state && state.status !== "unconfigured" && state.repo?.trim());
}

interface SyncStore {
  state: SyncState | null;
  busy: boolean;
  conflictModalOpen: boolean;
  secretModalOpen: boolean;
  historyPageId: string | null;
  closeBlocked: boolean;
  closeBlockedReason: CloseBlockedReason | null;
  error: string | null;
  refresh: () => Promise<void>;
  applyState: (next: SyncState) => void;
  syncNow: (allowSecrets?: boolean) => Promise<void>;
  resolveConflict: (path: string, resolution: SyncConflictResolution) => Promise<void>;
  setCloseBlocked: (blocked: boolean, reason?: CloseBlockedReason | null) => void;
  forceClose: () => Promise<void>;
  openConflicts: () => void;
  closeConflicts: () => void;
  openSecretWarnings: () => void;
  closeSecretWarnings: () => void;
  openPageHistory: (pageId: string) => void;
  closePageHistory: () => void;
  reset: () => void;
}

let syncGen = 0;

function isTransientOrFailedStatus(status: SyncState["status"]): boolean {
  return status === "syncing" || status === "error" || status === "offline";
}

function isSyncClear(next: SyncState): boolean {
  return (
    !isTransientOrFailedStatus(next.status) &&
    next.status !== "conflict" &&
    next.status !== "blockedSecrets" &&
    next.conflicts.length === 0 &&
    (next.secretWarnings?.length ?? 0) === 0
  );
}

function formatSyncError(e: unknown, fallback: string): string {
  if (e instanceof Error && e.message.trim()) return e.message;
  if (typeof e === "string" && e.trim()) return e;
  return fallback;
}

function resetCloseHoldQuietly(): void {
  const fn = getMizeClient().resetCloseHold;
  if (!fn) return;
  void Promise.resolve(fn()).catch((e) => {
    console.warn("[useSync] resetCloseHold failed:", e);
  });
}

function applyNextSyncState(
  set: (fn: (prev: SyncStore) => Partial<SyncStore>) => void,
  next: SyncState,
  opts: { busy: boolean; openConflictModal: boolean; openSecretModal: boolean }
): void {
  let shouldResetHold = false;
  set((prev) => {
    const cleared = isSyncClear(next);
    if (cleared && prev.closeBlocked) {
      shouldResetHold = true;
    }
    const hasConflicts = next.conflicts.length > 0;
    const hasSecrets = (next.secretWarnings?.length ?? 0) > 0;
    const preserveModals = isTransientOrFailedStatus(next.status);
    return {
      state: next,
      busy: opts.busy,
      error: next.lastError ?? null,
      conflictModalOpen:
        opts.openConflictModal && hasConflicts
          ? true
          : hasConflicts || preserveModals
            ? prev.conflictModalOpen
            : false,
      secretModalOpen:
        opts.openSecretModal && hasSecrets
          ? true
          : hasSecrets || preserveModals
            ? prev.secretModalOpen
            : false,
      ...(cleared ? { closeBlocked: false, closeBlockedReason: null } : {}),
    };
  });
  if (shouldResetHold) {
    resetCloseHoldQuietly();
  }
}

export const useSync = create<SyncStore>((set) => ({
  state: null,
  busy: false,
  conflictModalOpen: false,
  secretModalOpen: false,
  historyPageId: null,
  closeBlocked: false,
  closeBlockedReason: null,
  error: null,

  refresh: async () => {
    const fn = getMizeClient().getSyncState;
    if (!fn) return;
    const gen = syncGen;
    try {
      const next = await fn();
      if (gen !== syncGen) return;
      applyNextSyncState(set, next, {
        busy: next.status === "syncing",
        openConflictModal: false,
        openSecretModal: false,
      });
    } catch (e) {
      if (gen !== syncGen) return;
      set({ error: formatSyncError(e, "Không đọc được trạng thái sync") });
    }
  },

  applyState: (next) =>
    applyNextSyncState(set, next, {
      busy: next.status === "syncing",
      openConflictModal: false,
      openSecretModal: false,
    }),

  syncNow: async (allowSecrets = false) => {
    const fn = getMizeClient().syncNow;
    if (!fn) return;
    const gen = syncGen;
    set({ busy: true, error: null });
    try {
      const next = await fn(allowSecrets);
      if (gen !== syncGen) return;
      applyNextSyncState(set, next, {
        busy: false,
        openConflictModal: true,
        openSecretModal: true,
      });
    } catch (e) {
      if (gen !== syncGen) return;
      set({
        busy: false,
        error: formatSyncError(e, "Đồng bộ thất bại"),
      });
    }
  },

  resolveConflict: async (path, resolution) => {
    const fn = getMizeClient().resolveSyncConflict;
    if (!fn) return;
    const gen = syncGen;
    set({ busy: true, error: null });
    try {
      const next = await fn(path, resolution);
      if (gen !== syncGen) return;
      applyNextSyncState(set, next, {
        busy: false,
        openConflictModal: true,
        openSecretModal: false,
      });
      if (resolution !== "overwrite") {
        await usePages.getState().refresh();
      }
    } catch (e) {
      if (gen !== syncGen) return;
      set({
        busy: false,
        error: formatSyncError(e, "Không xử lý được xung đột"),
      });
    }
  },

  reset: () => {
    syncGen += 1;
    set({
      state: null,
      busy: false,
      conflictModalOpen: false,
      secretModalOpen: false,
      historyPageId: null,
      closeBlocked: false,
      closeBlockedReason: null,
      error: null,
    });
  },

  setCloseBlocked: (blocked, reason = null) =>
    set({
      closeBlocked: blocked,
      closeBlockedReason: blocked ? (reason ?? null) : null,
    }),

  forceClose: async () => {
    const fn = getMizeClient().forceCloseApp;
    if (!fn) return;
    try {
      await fn();
    } catch (e) {
      set({
        error: formatSyncError(e, "Không thể thoát ứng dụng"),
      });
    }
  },

  openConflicts: () => set({ conflictModalOpen: true }),
  closeConflicts: () => set({ conflictModalOpen: false }),
  openSecretWarnings: () => set({ secretModalOpen: true }),
  closeSecretWarnings: () => set({ secretModalOpen: false }),
  openPageHistory: (pageId: string) => set({ historyPageId: pageId }),
  closePageHistory: () => set({ historyPageId: null }),
}));
