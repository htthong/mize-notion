import type { FullTextHit } from "@/src/client/MizeClient";
import { foldVi } from "./text";

export interface SearchablePageDoc {
  id: string;
  title: string;
  icon?: string;
  parentId: string;
  updated: string;
  body: string;
}

function buildSnippet(body: string, foldedNeedle: string): string {
  const compact = body.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  const foldedBody = foldVi(compact);
  const idx = foldedBody.indexOf(foldedNeedle);
  if (idx < 0) return compact.slice(0, 140);
  const start = Math.max(0, idx - 45);
  const end = Math.min(compact.length, idx + foldedNeedle.length + 75);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < compact.length ? "…" : "";
  return `${prefix}${compact.slice(start, end)}${suffix}`;
}

export function searchWorkspaceContent(
  docs: SearchablePageDoc[],
  rawQuery: string,
  limit = 40
): FullTextHit[] {
  const foldedQuery = foldVi(rawQuery.trim());
  if (!foldedQuery) return [];
  const tokens = foldedQuery.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];

  const scored: Array<{ score: number; hit: FullTextHit }> = [];
  for (const doc of docs) {
    const foldedTitle = foldVi(doc.title);
    const foldedBody = foldVi(doc.body);
    const titleMatches = tokens.every((t) => foldedTitle.includes(t));
    const bodyMatches = tokens.every((t) => foldedBody.includes(t));
    const combinedMatches =
      titleMatches || bodyMatches || tokens.every((t) => foldedTitle.includes(t) || foldedBody.includes(t));
    if (!combinedMatches) continue;

    const matchIn: FullTextHit["matchIn"] =
      titleMatches && bodyMatches ? "both" : titleMatches ? "title" : "body";
    const score =
      (foldedTitle === foldedQuery ? 100 : 0) +
      (foldedTitle.includes(foldedQuery) ? 50 : 0) +
      (titleMatches ? 30 : 0) +
      (foldedBody.includes(foldedQuery) ? 20 : 0) +
      (bodyMatches ? 10 : 0);

    scored.push({
      score,
      hit: {
        id: doc.id,
        title: doc.title,
        ...(doc.icon ? { icon: doc.icon } : {}),
        parentId: doc.parentId,
        updated: doc.updated,
        matchIn,
        snippet: buildSnippet(doc.body, tokens[0]),
      },
    });
  }

  scored.sort((a, b) => b.score - a.score || b.hit.updated.localeCompare(a.hit.updated));
  return scored.slice(0, limit).map((s) => s.hit);
}
