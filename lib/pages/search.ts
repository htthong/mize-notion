import { parseMain } from "./frontmatter";
import type { IndexStore, PageReader } from "./ports";

export interface FullTextHit {
  id: string;
  title: string;
  icon?: string;
  parentId: string;
  updated: string;
  matchIn: "title" | "body" | "both";
  snippet: string;
}

export function foldText(s: string): string {
  return s
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

export function stripMarkdownForSearch(body: string): string {
  return body
    .replace(/\[\[page:[A-Za-z0-9]+\|([^\]]+)\]\]/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[`*_~>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function findFoldedIndex(plain: string, foldedQuery: string): number {
  let folded = "";
  const origIdx: number[] = [];
  for (let i = 0; i < plain.length; i++) {
    const f = foldText(plain[i]);
    for (let j = 0; j < f.length; j++) {
      folded += f[j];
      origIdx.push(i);
    }
  }
  const hit = folded.indexOf(foldedQuery);
  if (hit < 0) return -1;
  return origIdx[hit] ?? 0;
}

export function makeSnippet(body: string, q: string, maxLen = 140): { snippet: string; matched: boolean } {
  const plain = stripMarkdownForSearch(body);
  const fq = foldText(q).trim().replace(/\s+/g, " ");
  if (!plain || !fq) {
    return { snippet: plain.slice(0, maxLen) + (plain.length > maxLen ? "…" : ""), matched: false };
  }
  const idx = findFoldedIndex(plain, fq);
  if (idx < 0) {
    return { snippet: plain.slice(0, maxLen) + (plain.length > maxLen ? "…" : ""), matched: false };
  }
  const half = Math.floor(maxLen / 2);
  let start = Math.max(0, idx - Math.floor(half * 0.6));
  let end = Math.min(plain.length, start + maxLen);
  if (end - start < maxLen && start > 0) {
    start = Math.max(0, end - maxLen);
  }
  if (start > 0) {
    const space = plain.indexOf(" ", start);
    if (space > start && space - start < 16) start = space + 1;
  }
  if (end < plain.length) {
    const space = plain.lastIndexOf(" ", end);
    if (space > idx + fq.length && end - space < 16) end = space;
  }
  const slice = plain.slice(start, end).trim();
  const prefix = start > 0 ? "…" : "";
  const suffix = end < plain.length ? "…" : "";
  return { snippet: `${prefix}${slice}${suffix}`, matched: true };
}

export async function searchFullTextWithDeps(
  deps: { pages: PageReader; index: IndexStore },
  q: string,
  limit = 30
): Promise<FullTextHit[]> {
  const fq = foldText(q).trim().replace(/\s+/g, " ");
  if (!fq) return [];
  const idx = (await deps.index.load()) ?? (await deps.index.rebuild());
  const entries = Object.values(idx.pages);
  const hits: FullTextHit[] = [];

  for (const meta of entries) {
    const titleMatched = foldText(meta.title).includes(fq);
    const raw = await deps.pages.read(meta.folder);
    const body = raw ? parseMain(raw).body : "";
    const { snippet, matched: bodyMatched } = makeSnippet(body, q);
    if (!titleMatched && !bodyMatched) continue;
    const matchIn: FullTextHit["matchIn"] =
      titleMatched && bodyMatched ? "both" : titleMatched ? "title" : "body";
    hits.push({
      id: meta.id,
      title: meta.title,
      ...(meta.icon ? { icon: meta.icon } : {}),
      parentId: meta.parentId,
      updated: meta.updated,
      matchIn,
      snippet,
    });
  }

  const rank = { both: 0, title: 1, body: 2 } as const;
  hits.sort((a, b) => {
    const r = rank[a.matchIn] - rank[b.matchIn];
    if (r !== 0) return r;
    return b.updated.localeCompare(a.updated);
  });

  return hits.slice(0, limit);
}
