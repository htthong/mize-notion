"use client";

import { create } from "zustand";
import { getMizeClient } from "@/src/client";
import type { PageMeta, TrashEntry } from "@/lib/pages/types";

const MAX_HISTORY_ENTRIES = 50;

interface PagesState {
  pages: Record<string, PageMeta>;
  trash: TrashEntry[];
  currentId: string | null;
  history: string[];
  loading: boolean;
  error: string | null;
  refresh: (q?: string) => Promise<void>;
  select: (id: string | null, opts?: { recordHistory?: boolean }) => void;
  goBack: () => string | null;
  removeFromHistory: (id: string) => void;
  clearHistory: () => void;
  reset: () => void;
}

export function hasValidBackHistory(
  pages: Record<string, PageMeta>,
  currentId: string | null,
  history: readonly string[]
): boolean {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const candidate = history[i];
    if (candidate !== currentId && Boolean(pages[candidate])) {
      return true;
    }
  }
  return false;
}

let refreshSeq = 0;

export const usePages = create<PagesState>()((set, get) => ({
  pages: {},
  trash: [],
  currentId: null,
  history: [],
  loading: false,
  error: null,
  refresh: async (q = "") => {
    const seq = ++refreshSeq;
    set({ loading: true, error: null });
    try {
      const data = await getMizeClient().listPages(q);
      if (seq !== refreshSeq) return;
      const pages: Record<string, PageMeta> = {};
      for (const p of data.pages) pages[p.id] = p;
      set({ pages, trash: data.trash, loading: false });
    } catch (e) {
      if (seq !== refreshSeq) return;
      set({ loading: false, error: (e as Error).message });
    }
  },
  select: (id, opts) =>
    set((state) => {
      if (id === state.currentId) return state;
      const prevId = state.currentId;
      if (opts?.recordHistory === false || prevId === null || id === null) {
        return { currentId: id };
      }
      const nextHistory =
        state.history[state.history.length - 1] === prevId
          ? state.history
          : [...state.history, prevId];
      const trimmed =
        nextHistory.length > MAX_HISTORY_ENTRIES
          ? nextHistory.slice(nextHistory.length - MAX_HISTORY_ENTRIES)
          : nextHistory;
      return { currentId: id, history: trimmed };
    }),
  goBack: () => {
    const state = get();
    const nextHistory = [...state.history];
    while (nextHistory.length > 0) {
      const prevId = nextHistory.pop()!;
      if (prevId !== state.currentId && Boolean(state.pages[prevId])) {
        set({ currentId: prevId, history: nextHistory });
        return prevId;
      }
    }
    if (state.history.length > 0) {
      set({ history: [] });
    }
    return null;
  },
  removeFromHistory: (id) =>
    set((state) => {
      if (!state.history.includes(id)) return state;
      return { history: state.history.filter((entry) => entry !== id) };
    }),
  clearHistory: () =>
    set((state) => (state.history.length === 0 ? state : { history: [] })),
  reset: () => {
    refreshSeq += 1;
    set({
      pages: {},
      trash: [],
      currentId: null,
      history: [],
      loading: false,
      error: null,
    });
  },
}));
