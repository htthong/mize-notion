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

export function regularTreeChildren(idx: IndexShape, parentId: string): PageMeta[] {
  return Object.values(idx.pages)
    .filter((p) => !p.isTemplate && p.parentId === parentId)
    .sort((a, b) => a.title.localeCompare(b.title, "vi"));
}

export function templatePages(pages: Record<string, PageMeta>): PageMeta[] {
  return Object.values(pages)
    .filter((p) => Boolean(p.isTemplate))
    .sort((a, b) => a.title.localeCompare(b.title, "vi"));
}

export function orphanRegularPages(pages: Record<string, PageMeta>): PageMeta[] {
  return Object.values(pages)
    .filter((p) => {
      if (p.isTemplate || p.parentId === "root") return false;
      const parent = pages[p.parentId];
      return !parent || Boolean(parent.isTemplate);
    })
    .sort((a, b) => a.title.localeCompare(b.title, "vi"));
}

export function canReparent(pages: Record<string, PageMeta>, id: string, targetParentId: string): boolean {
  if (!pages[id] || pages[id].isTemplate) return false;
  if (targetParentId === id) return false;
  if (targetParentId === "root") return true;
  if (!pages[targetParentId] || pages[targetParentId].isTemplate) return false;
  let cur: string | undefined = targetParentId;
  const seen = new Set<string>();
  while (cur && cur !== "root" && !seen.has(cur)) {
    if (cur === id) return false;
    seen.add(cur);
    cur = pages[cur]?.parentId;
  }
  return true;
}

export function validParentCandidates(pages: Record<string, PageMeta>, id: string): PageMeta[] {
  return Object.values(pages)
    .filter((p) => !p.isTemplate && canReparent(pages, id, p.id))
    .sort((a, b) => a.title.localeCompare(b.title, "vi"));
}

export function backlinksOf(idx: IndexShape, pageId: string): PageMeta[] {
  return Object.values(idx.pages)
    .filter((p) => p.id !== pageId && p.linksOut.includes(pageId))
    .sort((a, b) => a.title.localeCompare(b.title, "vi"));
}
