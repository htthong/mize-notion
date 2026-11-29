import { create } from "zustand";
import { getMizeClient } from "@/src/client";
import type { SyncConflictResolution, SyncState } from "@/src/client/MizeClient";
import { usePages } from "./usePages";

interface SyncStore {
  state: SyncState | null;
  busy: boolean;
  conflictModalOpen: boolean;
  secretModalOpen: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  applyState: (next: SyncState) => void;
  syncNow: (allowSecrets?: boolean) => Promise<void>;
  resolveConflict: (path: string, resolution: SyncConflictResolution) => Promise<void>;
  openConflicts: () => void;
  closeConflicts: () => void;
  openSecretWarnings: () => void;
  closeSecretWarnings: () => void;
}

export const useSync = create<SyncStore>((set) => ({
  state: null,
  busy: false,
  conflictModalOpen: false,
  secretModalOpen: false,
  error: null,

  refresh: async () => {
    const fn = getMizeClient().getSyncState;
    if (!fn) return;
    try {
      const next = await fn();
      set({ state: next, error: next.lastError ?? null });
    } catch (e) {
      set({ error: e instanceof Error ? e.message : "Không đọc được trạng thái sync" });
    }
  },

  applyState: (next) =>
    set((prev) => ({
      state: next,
      busy: next.status === "syncing",
      error: next.lastError ?? null,
      conflictModalOpen:
        next.conflicts.length === 0 ? false : prev.conflictModalOpen,
      secretModalOpen:
        (next.secretWarnings?.length ?? 0) === 0 ? false : prev.secretModalOpen,
    })),

  syncNow: async (allowSecrets = false) => {
    const fn = getMizeClient().syncNow;
    if (!fn) return;
    set({ busy: true, error: null });
    try {
      const next = await fn(allowSecrets);
      set({
        state: next,
        busy: false,
        error: next.lastError ?? null,
        conflictModalOpen: next.conflicts.length > 0,
        secretModalOpen: (next.secretWarnings?.length ?? 0) > 0,
      });
    } catch (e) {
      set({
        busy: false,
        error: e instanceof Error ? e.message : "Đồng bộ thất bại",
      });
    }
  },

  resolveConflict: async (path, resolution) => {
    const fn = getMizeClient().resolveSyncConflict;
    if (!fn) return;
    set({ busy: true, error: null });
    try {
      const next = await fn(path, resolution);
      set({
        state: next,
        busy: false,
        error: next.lastError ?? null,
        conflictModalOpen: next.conflicts.length > 0,
      });
      if (resolution !== "overwrite") {
        await usePages.getState().refresh();
      }
    } catch (e) {
      set({
        busy: false,
        error: e instanceof Error ? e.message : "Không xử lý được xung đột",
      });
    }
  },

  openConflicts: () => set({ conflictModalOpen: true }),
  closeConflicts: () => set({ conflictModalOpen: false }),
  openSecretWarnings: () => set({ secretModalOpen: true }),
  closeSecretWarnings: () => set({ secretModalOpen: false }),
}));
