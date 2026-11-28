// Page-card link codec (R-T6-codec). Pure, client-safe: no fs imports.
//
// A pageCard block serializes to exactly ONE line:
//   [[page:<id>|<title>]
// On load, only a FULL-LINE match becomes a card; every other line goes
// through BlockNote's default markdown parse/export ("md" sections).
//
// LIMIT (by format design, no escaping scheme): the FIRST `]` terminates
// the title, so a title containing `]` no longer matches the full-line
// pattern and falls back to a plain markdown text line (no crash, no data
// loss — it just renders as text, not a card). `|` inside a title is fine
// and roundtrips.

export const PAGE_LINK_LINE_RE = /^\[\[page:([A-Za-z0-9]+)\|([^\]]+)\]\]$/;

export interface PageCardData {
  id: string;
  title: string;
}

export type BodySection = { kind: "card"; id: string; title: string } | { kind: "md"; markdown: string };

export function parsePageLinkLine(line: string): PageCardData | null {
  const m = PAGE_LINK_LINE_RE.exec(line);
  if (!m) return null;
  return { id: m[1], title: m[2] };
}

export function formatPageLinkLine(id: string, title: string): string {
  return `[[page:${id}|${sanitizeCardTitle(title)}]]`;
}

// One-line invariant guard: a `\n` inside a title would split the link line
// and corrupt the card<->line mapping. Collapse CR/LF runs to one space and
// trim. (`]` fallback stays as documented above.)
export function sanitizeCardTitle(title: string): string {
  return title.replace(/[\r\n]+/g, " ").trim();
}

function needleFor(childId: string): string {
  return `[[page:${childId}|`;
}

// Split a main.md body into card/md sections. Consecutive non-card lines
// (including blanks) are grouped into one md chunk so that
// joinBody(splitBody(body)) === body (after CRLF normalization).
export function splitBody(body: string): BodySection[] {
  const norm = body.replace(/\r\n/g, "\n");
  const sections: BodySection[] = [];
  let md: string[] = [];
  const flush = () => {
    if (md.length > 0) {
      sections.push({ kind: "md", markdown: md.join("\n") });
      md = [];
    }
  };
  for (const line of norm.split("\n")) {
    const card = parsePageLinkLine(line);
    if (card) {
      flush();
      sections.push({ kind: "card", id: card.id, title: card.title });
    } else {
      md.push(line);
    }
  }
  flush();
  // Empty body ("".split -> [""]) must still yield one (empty) md section
  // so the editor has something to parse; joinBody maps it back to "".
  if (sections.length === 0) sections.push({ kind: "md", markdown: "" });
  return sections;
}

export function joinBody(sections: BodySection[]): string {
  return sections.map((s) => (s.kind === "card" ? formatPageLinkLine(s.id, s.title) : s.markdown)).join("\n");
}

// R-T6-delete-card: client strips EXACTLY ONE line (the first line linking
// the child), and only after DELETE /api/pages/[child] returns 200.
// Match priority: a FULL-LINE card first (an inline mention such as
// `x [[page:X|T]] y` must keep its surrounding text); fall back to the first
// line merely containing the needle only when no full-line card exists.
export function stripFirstLinkLine(body: string, childId: string): string {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  let i = lines.findIndex((l) => parsePageLinkLine(l)?.id === childId);
  if (i < 0) {
    const needle = needleFor(childId);
    i = lines.findIndex((l) => l.includes(needle));
  }
  if (i < 0) return body;
  lines.splice(i, 1);
  return lines.join("\n");
}

// Baseline-vs-document diff for Backspace-unlink detection (R-T6-unlink-api).
// Deduped: two cards pointing at the same child removed together must yield
// ONE unlink id, never ["X","X"] (which would fire a duplicate PATCH).
export function diffRemovedCards(prevCardIds: string[], currentCardIds: string[]): string[] {
  const gone = new Set<string>();
  for (const id of prevCardIds) {
    if (!currentCardIds.includes(id)) gone.add(id);
  }
  return Array.from(gone);
}

// All linked ids in order of appearance (inline occurrences included).
export function cardIdsInBody(body: string): string[] {
  const out: string[] = [];
  const re = /\[\[page:([A-Za-z0-9]+)\|([^\]]+)\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) out.push(m[1]);
  return out;
}

export type CardStatus = "live" | "trashed" | "missing";

export interface CardDisplay {
  title: string;
  icon?: string;
  status: CardStatus;
}

// Resolve live title/icon/status for a pageCard from index/store state.
export function resolveCardDisplay(
  pageId: string,
  fallbackTitle: string,
  pages: Record<string, { title: string; icon?: string }>,
  trash: ReadonlyArray<{ id: string; title?: string }>
): CardDisplay {
  const live = pages[pageId];
  if (live) {
    return {
      title: live.title,
      ...(live.icon ? { icon: live.icon } : {}),
      status: "live",
    };
  }
  const trashed = trash.find((t) => t.id === pageId);
  if (trashed) {
    return {
      title: trashed.title || fallbackTitle || pageId,
      status: "trashed",
    };
  }
  return {
    title: fallbackTitle || pageId,
    status: "missing",
  };
}
