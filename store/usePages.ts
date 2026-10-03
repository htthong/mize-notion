"use client";

import { create } from "zustand";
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

export const usePages = create<PagesState>()((set) => ({
  pages: {},
  trash: [],
  currentId: null,
  loading: false,
  error: null,
  refresh: async (q = "") => {
    set({ loading: true, error: null });
    try {
      const res = await fetch(`/api/pages${q.trim() ? `?q=${encodeURIComponent(q)}` : ""}`);
      if (!res.ok) throw new Error(`GET /api/pages failed: ${res.status}`);
      const data = (await res.json()) as { pages: PageMeta[]; trash: TrashEntry[] };
      const pages: Record<string, PageMeta> = {};
      for (const p of data.pages) pages[p.id] = p;
      set({ pages, trash: data.trash, loading: false });
    } catch (e) {
      set({ loading: false, error: (e as Error).message });
    }
  },
  select: (id) => set({ currentId: id }),
}));
