const SHORT_ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
const PAGE_LINK_RE = /\[\[page:([A-Za-z0-9]+)\|([^\]]+)\]\]/g;
const ASSET_MD_RE = /!\[([^\]]*)\]\(\.?\/?assets\/([^)\s]+)(?:\s+"[^"]*")?\)/g;
const ASSET_HREF_RE = /(?:src|href)=["']\.?\/?assets\/([^"'\s?#]+)["']/gi;

export interface ExtractedPageLink {
  id: string;
  title: string;
}

export interface ExtractedAssetRef {
  fileName: string;
  alt?: string;
}

export function foldVi(input: string): string {
  return input
    .replace(/[đĐ]/g, "d")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

export function slugify(input: string): string {
  const folded = foldVi(input);
  let slug = "";
  let prevDash = true;
  for (const ch of folded) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) {
      slug += ch;
      prevDash = false;
    } else if (!prevDash) {
      slug += "-";
      prevDash = true;
    }
  }
  slug = slug.replace(/-+$/g, "");
  if (slug.length > 60) {
    slug = slug.slice(0, 60).replace(/-+$/g, "");
  }
  return slug || "untitled";
}

export function pageFolder(title: string, id: string): string {
  return `${slugify(title)}_${id}`;
}

export function taskFileName(title: string, id: string): string {
  return `${slugify(title)}_${id}.md`;
}

export function trashNameFor(id: string, deletedAt: string): string {
  const ts = deletedAt.replace(/[^A-Za-z0-9]/g, "");
  return `${id}_${ts}`;
}

export function newShortId(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < 4; i += 1) {
    out += SHORT_ID_ALPHABET[bytes[i] % SHORT_ID_ALPHABET.length];
  }
  return out;
}

export function extractLinks(body: string): ExtractedPageLink[] {
  const out: ExtractedPageLink[] = [];
  const re = new RegExp(PAGE_LINK_RE.source, "g");
  let match: RegExpExecArray | null;
  while ((match = re.exec(body)) !== null) {
    const id = match[1];
    const title = match[2];
    if (id && title !== undefined) {
      out.push({ id, title });
    }
  }
  return out;
}

function safeDecodeAsset(raw: string): string {
  const clean = raw.split(/[?#]/, 1)[0];
  try {
    return decodeURIComponent(clean);
  } catch {
    return clean;
  }
}

export function extractAssetRefs(body: string): ExtractedAssetRef[] {
  const seen = new Map<string, ExtractedAssetRef>();
  const mdRe = new RegExp(ASSET_MD_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = mdRe.exec(body)) !== null) {
    const alt = m[1]?.trim() || undefined;
    const fileName = safeDecodeAsset(m[2] ?? "");
    if (!fileName || fileName.includes("/") || fileName.includes("..")) continue;
    if (!seen.has(fileName)) {
      seen.set(fileName, { fileName, ...(alt ? { alt } : {}) });
    }
  }
  const hrefRe = new RegExp(ASSET_HREF_RE.source, "gi");
  while ((m = hrefRe.exec(body)) !== null) {
    const fileName = safeDecodeAsset(m[1] ?? "");
    if (!fileName || fileName.includes("/") || fileName.includes("..")) continue;
    if (!seen.has(fileName)) {
      seen.set(fileName, { fileName });
    }
  }
  return Array.from(seen.values());
}

export function extractAssetNames(body: string): string[] {
  return extractAssetRefs(body).map((r) => r.fileName);
}
