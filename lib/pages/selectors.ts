import { slugify } from "./types";
import type { IndexShape, PageMeta } from "./types";

// Pure, client-safe selectors over an IndexShape (zero fs imports).
// Verbatim move from fs-index.ts per R-T5-selectors; fs-index re-exports
// these so Task 3/4/8 call sites keep working.

const norm = (s: string) => slugify(s).replace(/-/g, " ");

export function searchPages(idx: IndexShape, q: string): PageMeta[] {
  const nq = norm(q);
  if (!nq.trim()) return [];
  return Object.values(idx.pages).filter((p) => norm(p.title).includes(nq)).slice(0, 50);
}

export function treeChildren(idx: IndexShape, parentId: string): PageMeta[] {
  return Object.values(idx.pages)
    .filter((p) => p.parentId === parentId)
    .sort((a, b) => a.title.localeCompare(b.title, "vi"));
}
