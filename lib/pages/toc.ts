export interface TocItem {
  id: string;
  text: string;
  level: 1 | 2 | 3;
}

interface BlockLike {
  id?: string;
  type: string;
  props?: Record<string, unknown>;
  content?: unknown;
}

function readInlineText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object") {
        const p = part as { text?: unknown; content?: unknown };
        if (typeof p.text === "string") return p.text;
        if (Array.isArray(p.content)) return readInlineText(p.content);
      }
      return "";
    })
    .join("");
}

export function extractToc(blocks: ReadonlyArray<BlockLike>): TocItem[] {
  const out: TocItem[] = [];
  for (const b of blocks) {
    if (b.type !== "heading" || !b.id) continue;
    const lvl = Number(b.props?.level);
    if (lvl !== 1 && lvl !== 2 && lvl !== 3) continue;
    const text = readInlineText(b.content).trim();
    if (!text) continue;
    out.push({ id: b.id, text, level: lvl });
  }
  return out;
}
