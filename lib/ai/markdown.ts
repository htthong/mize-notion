export type MarkdownInlineNode =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "strong"; children: MarkdownInlineNode[] }
  | { type: "em"; children: MarkdownInlineNode[] }
  | { type: "del"; children: MarkdownInlineNode[] }
  | { type: "link"; label: MarkdownInlineNode[]; href: string }
  | { type: "pageRef"; pageId: string; title: string };

export interface MarkdownListItem {
  text: string;
  checked?: boolean;
  children: MarkdownListBlock[];
}

export interface MarkdownListBlock {
  type: "list";
  ordered: boolean;
  start?: number;
  items: MarkdownListItem[];
}

export type MarkdownTableAlignment = "left" | "center" | "right" | null;

export type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4; text: string }
  | { type: "paragraph"; lines: string[] }
  | { type: "code"; lang?: string; code: string }
  | { type: "blockquote"; lines: string[] }
  | { type: "hr" }
  | MarkdownListBlock
  | {
      type: "table";
      headers: string[];
      alignments: MarkdownTableAlignment[];
      rows: string[][];
    };

const MAX_INLINE_DEPTH = 4;
const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const ESCAPABLE_CHARS = new Set([
  "\\",
  "*",
  "_",
  "`",
  "[",
  "]",
  "(",
  ")",
  "{",
  "}",
  "#",
  "+",
  "-",
  ".",
  "!",
  "~",
  "|",
  ">",
]);

/** Validates external link protocols strictly (`http:`, `https:`, `mailto:`). */
export function isSafeMarkdownHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("//")) return null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  const schemeMatch = trimmed.match(/^([a-z][a-z0-9+.-]*):/i);
  if (!schemeMatch) return null;
  try {
    const parsed = new URL(trimmed);
    return ALLOWED_PROTOCOLS.has(parsed.protocol.toLowerCase()) ? trimmed : null;
  } catch {
    return null;
  }
}

function leadingIndentWidth(line: string): number {
  let w = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === " ") w += 1;
    else if (ch === "\t") w += 2;
    else break;
  }
  return w;
}

function matchFenceStart(line: string): { ch: "`" | "~"; len: number; lang?: string } | null {
  const m = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  if (!m) return null;
  const fence = m[1];
  const ch = fence[0] as "`" | "~";
  const rest = m[2].trim();
  if (ch === "`" && rest.includes("`")) return null;
  const lang = rest.split(/\s+/)[0] || undefined;
  return { ch, len: fence.length, lang };
}

function isFenceClose(line: string, ch: "`" | "~", minLen: number): boolean {
  const trimmed = line.replace(/^ {0,3}/, "");
  let count = 0;
  while (count < trimmed.length && trimmed[count] === ch) count += 1;
  if (count < minLen) return false;
  return trimmed.slice(count).trim().length === 0;
}

function isHorizontalRule(line: string): boolean {
  return /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line);
}

function matchHeading(line: string): { level: 1 | 2 | 3 | 4; text: string } | null {
  const m = line.match(/^ {0,3}(#{1,4})[ \t]+(.+?)[ \t]*$/);
  if (!m) return null;
  const text = m[2].replace(/[ \t]+#+[ \t]*$/, "").trim();
  return { level: m[1].length as 1 | 2 | 3 | 4, text };
}

function matchBlockquote(line: string): string | null {
  const m = line.match(/^ {0,3}> ?(.*)$/);
  return m ? m[1] : null;
}

interface ParsedListMarker {
  indent: number;
  ordered: boolean;
  start?: number;
  text: string;
  checked?: boolean;
}

function matchListMarker(line: string): ParsedListMarker | null {
  const indent = leadingIndentWidth(line);
  const rest = line.trimStart();
  let ordered = false;
  let start: number | undefined;
  let rawBody = "";

  const ulMatch = rest.match(/^([-*+])[ \t]+(.*)$/);
  if (ulMatch) {
    rawBody = ulMatch[2];
  } else {
    const olMatch = rest.match(/^(\d{1,9})[.)][ \t]+(.*)$/);
    if (!olMatch) return null;
    ordered = true;
    start = Number.parseInt(olMatch[1], 10);
    rawBody = olMatch[2];
  }

  let text = rawBody;
  let checked: boolean | undefined;
  if (!ordered) {
    const cbMatch = rawBody.match(/^\[( |x|X)\][ \t]+(.*)$/);
    if (cbMatch) {
      checked = cbMatch[1].toLowerCase() === "x";
      text = cbMatch[2];
    }
  }
  return { indent, ordered, start, text, checked };
}

function splitTableCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i += 1;
      continue;
    }
    if (trimmed[i] === "|") {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += trimmed[i];
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableAlignments(line: string, expectedCols: number): MarkdownTableAlignment[] | null {
  if (!line.includes("|") || !line.includes("-")) return null;
  const cells = splitTableCells(line);
  if (cells.length === 0 || cells.length !== expectedCols) return null;
  const alignments: MarkdownTableAlignment[] = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) alignments.push("center");
    else if (right) alignments.push("right");
    else if (left) alignments.push("left");
    else alignments.push(null);
  }
  return alignments;
}

function startsSpecialBlock(lines: string[], idx: number): boolean {
  const line = lines[idx];
  if (matchFenceStart(line)) return true;
  if (isHorizontalRule(line)) return true;
  if (matchHeading(line)) return true;
  if (matchBlockquote(line) !== null) return true;
  if (matchListMarker(line)) return true;
  if (line.includes("|") && idx + 1 < lines.length) {
    const hdr = splitTableCells(line);
    if (hdr.length > 0 && parseTableAlignments(lines[idx + 1], hdr.length)) {
      return true;
    }
  }
  return false;
}

function parseListBlock(
  lines: string[],
  startIdx: number,
  baseIndent: number
): { block: MarkdownListBlock; nextIdx: number } {
  const firstMarker = matchListMarker(lines[startIdx])!;
  const ordered = firstMarker.ordered;
  const start = ordered ? firstMarker.start : undefined;
  const items: MarkdownListItem[] = [];
  let i = startIdx;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j += 1;
      if (j >= lines.length) {
        i = j;
        break;
      }
      const nextMarker = matchListMarker(lines[j]);
      if (nextMarker && nextMarker.indent >= baseIndent && (nextMarker.indent > baseIndent || nextMarker.ordered === ordered)) {
        i = j;
        continue;
      }
      break;
    }

    const marker = matchListMarker(line);
    if (marker) {
      if (marker.indent < baseIndent) break;
      if (marker.indent === baseIndent) {
        if (marker.ordered !== ordered) break;
        items.push({
          text: marker.text,
          ...(marker.checked !== undefined ? { checked: marker.checked } : {}),
          children: [],
        });
        i += 1;
        continue;
      }
      if (items.length === 0) break;
      const nested = parseListBlock(lines, i, marker.indent);
      items[items.length - 1].children.push(nested.block);
      i = nested.nextIdx;
      continue;
    }

    if (items.length > 0 && leadingIndentWidth(line) > baseIndent && !startsSpecialBlock(lines, i)) {
      items[items.length - 1].text = `${items[items.length - 1].text}\n${line.trim()}`;
      i += 1;
      continue;
    }

    break;
  }

  return {
    block: {
      type: "list",
      ordered,
      ...(start !== undefined && start !== 1 ? { start } : {}),
      items,
    },
    nextIdx: i,
  };
}

/** Parses Markdown text into compact block AST nodes suitable for chat rendering. */
export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const fence = matchFenceStart(line);
    if (fence) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !isFenceClose(lines[i], fence.ch, fence.len)) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({
        type: "code",
        ...(fence.lang ? { lang: fence.lang } : {}),
        code: codeLines.join("\n"),
      });
      continue;
    }

    if (isHorizontalRule(line)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    const heading = matchHeading(line);
    if (heading) {
      blocks.push({ type: "heading", level: heading.level, text: heading.text });
      i += 1;
      continue;
    }

    const quoteLine = matchBlockquote(line);
    if (quoteLine !== null) {
      const quoteLines = [quoteLine];
      i += 1;
      while (i < lines.length) {
        const nextQuote = matchBlockquote(lines[i]);
        if (nextQuote === null) break;
        quoteLines.push(nextQuote);
        i += 1;
      }
      blocks.push({ type: "blockquote", lines: quoteLines });
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length) {
      const headers = splitTableCells(line);
      const alignments = headers.length > 0 ? parseTableAlignments(lines[i + 1], headers.length) : null;
      if (alignments) {
        i += 2;
        const rows: string[][] = [];
        while (i < lines.length) {
          const rowLine = lines[i];
          if (!rowLine.trim() || !rowLine.includes("|") || startsSpecialBlock(lines, i)) {
            break;
          }
          const cells = splitTableCells(rowLine);
          while (cells.length < headers.length) cells.push("");
          rows.push(cells.slice(0, headers.length));
          i += 1;
        }
        blocks.push({ type: "table", headers, alignments, rows });
        continue;
      }
    }

    const listMarker = matchListMarker(line);
    if (listMarker) {
      const parsed = parseListBlock(lines, i, listMarker.indent);
      blocks.push(parsed.block);
      i = parsed.nextIdx;
      continue;
    }

    const paraLines = [line];
    i += 1;
    while (i < lines.length && lines[i].trim() && !startsSpecialBlock(lines, i)) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push({ type: "paragraph", lines: paraLines });
  }

  return blocks;
}

function isWordBoundaryBefore(text: string, idx: number): boolean {
  if (idx <= 0) return true;
  return /[\s([{"'—–\-:>]/.test(text[idx - 1]);
}

function isWordBoundaryAfter(text: string, afterIdx: number): boolean {
  if (afterIdx >= text.length) return true;
  return /[\s.,;:!?)\]}"'—–\-<]/.test(text[afterIdx]);
}

function findInlineCodeEnd(text: string, contentStart: number, tickLen: number): number {
  let i = contentStart;
  while (i < text.length) {
    if (text[i] === "`") {
      let run = 0;
      while (i + run < text.length && text[i + run] === "`") run += 1;
      if (run === tickLen) return i;
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

function findClosingDelimiter(
  text: string,
  from: number,
  delim: string,
  requireBoundaryAfter: boolean
): number {
  let i = from;
  while (i <= text.length - delim.length) {
    if (text[i] === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (text[i] === "`") {
      let tickLen = 0;
      while (i + tickLen < text.length && text[i + tickLen] === "`") tickLen += 1;
      const closeTick = findInlineCodeEnd(text, i + tickLen, tickLen);
      i = closeTick >= 0 ? closeTick + tickLen : i + tickLen;
      continue;
    }
    if (text.startsWith(delim, i)) {
      const prevChar = i > 0 ? text[i - 1] : " ";
      const afterIdx = i + delim.length;
      if (
        i > from &&
        !/\s/.test(prevChar) &&
        (!requireBoundaryAfter || isWordBoundaryAfter(text, afterIdx))
      ) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function parseLinkAt(
  text: string,
  pos: number
): { rawLabel: string; rawHref: string; nextPos: number } | null {
  let i = pos + 1;
  let bracketDepth = 1;
  while (i < text.length && bracketDepth > 0) {
    if (text[i] === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (text[i] === "[") bracketDepth += 1;
    else if (text[i] === "]") bracketDepth -= 1;
    i += 1;
  }
  if (bracketDepth !== 0 || text[i] !== "(") return null;
  const labelEnd = i - 1;
  const rawLabel = text.slice(pos + 1, labelEnd);

  i += 1; // past "("
  const hrefStart = i;
  let parenDepth = 1;
  while (i < text.length && parenDepth > 0) {
    if (text[i] === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (text[i] === "\n") return null;
    if (text[i] === "(") parenDepth += 1;
    else if (text[i] === ")") parenDepth -= 1;
    i += 1;
  }
  if (parenDepth !== 0) return null;
  const rawHref = text.slice(hrefStart, i - 1);
  return { rawLabel, rawHref, nextPos: i };
}

/** Parses Markdown inline formatting, links, page refs, and code spans safely. */
export function parseMarkdownInline(
  text: string,
  depth = 0,
  inLink = false
): MarkdownInlineNode[] {
  if (!text) return [];
  if (depth >= MAX_INLINE_DEPTH) {
    return [{ type: "text", text }];
  }

  const out: MarkdownInlineNode[] = [];
  let buf = "";

  const flush = () => {
    if (buf) {
      out.push({ type: "text", text: buf });
      buf = "";
    }
  };

  let pos = 0;
  while (pos < text.length) {
    const ch = text[pos];

    if (ch === "\\" && pos + 1 < text.length && ESCAPABLE_CHARS.has(text[pos + 1])) {
      buf += text[pos + 1];
      pos += 2;
      continue;
    }

    if (ch === "`") {
      let tickLen = 0;
      while (pos + tickLen < text.length && text[pos + tickLen] === "`") tickLen += 1;
      const closeIdx = findInlineCodeEnd(text, pos + tickLen, tickLen);
      if (closeIdx >= 0) {
        flush();
        let code = text.slice(pos + tickLen, closeIdx);
        if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim().length > 0) {
          code = code.slice(1, -1);
        }
        out.push({ type: "code", text: code });
        pos = closeIdx + tickLen;
        continue;
      }
      buf += text.slice(pos, pos + tickLen);
      pos += tickLen;
      continue;
    }

    if (ch === "[" && text.startsWith("[[page:", pos)) {
      const m = text.slice(pos).match(/^\[\[page:([^\]|\s]+)\|([^\]]*)\]\]/);
      if (m) {
        flush();
        const pageId = m[1];
        const title = m[2].trim() || pageId;
        out.push({ type: "pageRef", pageId, title });
        pos += m[0].length;
        continue;
      }
    }

    if (!inLink && ch === "[") {
      const parsedLink = parseLinkAt(text, pos);
      if (parsedLink) {
        const safeHref = isSafeMarkdownHref(parsedLink.rawHref);
        if (safeHref) {
          flush();
          out.push({
            type: "link",
            label: parseMarkdownInline(parsedLink.rawLabel, depth + 1, true),
            href: safeHref,
          });
          pos = parsedLink.nextPos;
          continue;
        }
      }
      buf += ch;
      pos += 1;
      continue;
    }

    if (text.startsWith("***", pos) && pos + 3 < text.length && !/\s/.test(text[pos + 3])) {
      const close = findClosingDelimiter(text, pos + 3, "***", false);
      if (close > pos + 3) {
        flush();
        out.push({
          type: "strong",
          children: [
            {
              type: "em",
              children: parseMarkdownInline(text.slice(pos + 3, close), depth + 1, inLink),
            },
          ],
        });
        pos = close + 3;
        continue;
      }
    }

    if (text.startsWith("**", pos) && pos + 2 < text.length && !/\s/.test(text[pos + 2])) {
      const close = findClosingDelimiter(text, pos + 2, "**", false);
      if (close > pos + 2) {
        flush();
        out.push({
          type: "strong",
          children: parseMarkdownInline(text.slice(pos + 2, close), depth + 1, inLink),
        });
        pos = close + 2;
        continue;
      }
    }

    if (
      text.startsWith("__", pos) &&
      pos + 2 < text.length &&
      !/\s/.test(text[pos + 2]) &&
      isWordBoundaryBefore(text, pos)
    ) {
      const close = findClosingDelimiter(text, pos + 2, "__", true);
      if (close > pos + 2) {
        flush();
        out.push({
          type: "strong",
          children: parseMarkdownInline(text.slice(pos + 2, close), depth + 1, inLink),
        });
        pos = close + 2;
        continue;
      }
    }

    if (text.startsWith("~~", pos) && pos + 2 < text.length && !/\s/.test(text[pos + 2])) {
      const close = findClosingDelimiter(text, pos + 2, "~~", false);
      if (close > pos + 2) {
        flush();
        out.push({
          type: "del",
          children: parseMarkdownInline(text.slice(pos + 2, close), depth + 1, inLink),
        });
        pos = close + 2;
        continue;
      }
    }

    if (
      ch === "*" &&
      !text.startsWith("**", pos) &&
      pos + 1 < text.length &&
      !/\s/.test(text[pos + 1])
    ) {
      const close = findClosingDelimiter(text, pos + 1, "*", false);
      if (close > pos + 1) {
        flush();
        out.push({
          type: "em",
          children: parseMarkdownInline(text.slice(pos + 1, close), depth + 1, inLink),
        });
        pos = close + 1;
        continue;
      }
    }

    if (
      ch === "_" &&
      !text.startsWith("__", pos) &&
      pos + 1 < text.length &&
      !/\s/.test(text[pos + 1]) &&
      isWordBoundaryBefore(text, pos)
    ) {
      const close = findClosingDelimiter(text, pos + 1, "_", true);
      if (close > pos + 1) {
        flush();
        out.push({
          type: "em",
          children: parseMarkdownInline(text.slice(pos + 1, close), depth + 1, inLink),
        });
        pos = close + 1;
        continue;
      }
    }

    buf += ch;
    pos += 1;
  }

  flush();
  return out;
}
