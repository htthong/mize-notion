"use client";

import { create } from "zustand";
import { getMizeClient } from "@/src/client";
import type { PageMeta, TrashEntry } from "@/lib/pages/types";

interface PagesState {
  pages: Record<string, PageMeta>;
  trash: TrashEntry[];
  currentId: string | null;
  loading: boolean;
  error: string | null;
  refresh: (q?: string) => Promise<void>;
  select: (id: string | null) => void;
}

let refreshSeq = 0;

export const usePages = create<PagesState>()((set) => ({
  pages: {},
  trash: [],
  currentId: null,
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
  select: (id) => set({ currentId: id }),
}));
