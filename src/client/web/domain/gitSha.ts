export const DEFAULT_GITIGNORE = new TextEncoder().encode(
  ".mize/\nsettings.json\n*.tmp-*\n.DS_Store\nThumbs.db\n"
);

export function isTextRelPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return (
    lower === ".gitignore" ||
    lower.endsWith(".md") ||
    lower.endsWith(".json") ||
    lower.endsWith(".txt") ||
    lower.endsWith(".yml") ||
    lower.endsWith(".yaml")
  );
}

export function normalizeForHash(relPath: string, raw: Uint8Array): Uint8Array<ArrayBuffer> {
  if (!isTextRelPath(relPath)) {
    const copy = new Uint8Array(new ArrayBuffer(raw.byteLength));
    copy.set(raw);
    return copy;
  }
  let hasCrLf = false;
  for (let i = 0; i + 1 < raw.length; i += 1) {
    if (raw[i] === 0x0d && raw[i + 1] === 0x0a) {
      hasCrLf = true;
      break;
    }
  }
  if (!hasCrLf) {
    const copy = new Uint8Array(new ArrayBuffer(raw.byteLength));
    copy.set(raw);
    return copy;
  }
  const tmp: number[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === 0x0d && i + 1 < raw.length && raw[i + 1] === 0x0a) {
      tmp.push(0x0a);
      i += 1;
    } else {
      tmp.push(raw[i]);
    }
  }
  const out = new Uint8Array(new ArrayBuffer(tmp.length));
  out.set(tmp);
  return out;
}

export async function gitBlobSha1(relPath: string, raw: Uint8Array): Promise<string> {
  const data = normalizeForHash(relPath, raw);
  const header = new TextEncoder().encode(`blob ${data.byteLength}\0`);
  const payload = new Uint8Array(new ArrayBuffer(header.byteLength + data.byteLength));
  payload.set(header, 0);
  payload.set(data, header.byteLength);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", payload));
  let hex = "";
  for (let i = 0; i < digest.length; i += 1) {
    hex += digest[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export function isSyncedRelPath(relPath: string): boolean {
  const p = relPath.trim();
  if (
    p !== relPath ||
    !p ||
    p.startsWith("/") ||
    p.startsWith("\\") ||
    p.includes("\\") ||
    p.includes("\0")
  ) {
    return false;
  }
  const segs = p.split("/");
  if (segs.some((s) => !s || s === "." || s === "..")) return false;
  if (segs.some((s) => s.includes(".tmp-"))) return false;
  const last = segs[segs.length - 1]?.toLowerCase() ?? "";
  if (
    last === ".ds_store" ||
    last === "thumbs.db" ||
    last === "desktop.ini" ||
    last === "settings.json"
  ) {
    return false;
  }
  if (p === ".gitignore") return true;
  if (segs[0] === "tasks") {
    return (
      segs.length === 2 &&
      !segs[1].startsWith(".") &&
      segs[1].endsWith(".md") &&
      !segs[1].includes("..") &&
      !segs[1].includes(":")
    );
  }
  return (segs[0] === "pages" || segs[0] === ".trash") && segs.length >= 2;
}

export function isMediaAssetRelPath(relPath: string): boolean {
  const segs = relPath.replace(/\\/g, "/").split("/");
  return (
    segs.length === 4 &&
    (segs[0] === "pages" || segs[0] === ".trash") &&
    Boolean(segs[1]) &&
    segs[2] === "assets" &&
    Boolean(segs[3])
  );
}
