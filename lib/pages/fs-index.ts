import { promises as fs } from "fs";
import path from "path";
import { parseMain, extractLinks } from "./frontmatter";
import type { IndexShape, TrashEntry } from "./types";
import type { IndexStore, TrashStore } from "./ports";

// R-T5-selectors: searchPages/treeChildren moved verbatim to selectors.ts
// (pure, client-safe). Re-exported here so existing call sites keep working.
export { backlinksOf, canReparent, searchPages, treeChildren, validParentCandidates } from "./selectors";

export async function saveIndexAtomic(root: string, idx: IndexShape) {
  const dir = path.join(root, ".mize");
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `index.json.tmp-${Date.now()}`);
  await fs.writeFile(tmp, JSON.stringify({ ...idx, updatedAt: new Date().toISOString() }, null, 2), "utf8");
  await fs.rename(tmp, path.join(dir, "index.json"));
}

function isTrashEntry(e: unknown): e is TrashEntry {
  if (typeof e !== "object" || e === null) return false;
  const o = e as Record<string, unknown>;
  // title optional here: legacy entries predate it; backfillTrashTitles fills it in.
  return typeof o.id === "string" && !!o.id && typeof o.deletedFrom === "string" && typeof o.deletedAt === "string";
}

function filterTrash(v: unknown): TrashEntry[] {
  return Array.isArray(v) ? v.filter(isTrashEntry) : [];
}

// Lenient trash salvage for rebuild(): the index file may be corrupt as a
// whole (load() === null) while its "trash" array is still intact. Try a full
// parse first, then fall back to extracting just the trash array substring.
function extractTrashArrayText(text: string): string | null {
  const key = text.match(/"trash"\s*:/);
  if (!key || key.index === undefined) return null;
  const start = text.indexOf("[", key.index + key[0].length);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
    } else if (c === "[") {
      depth++;
    } else if (c === "]") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

async function readCarriedTrash(root: string): Promise<TrashEntry[]> {
  let text: string;
  try {
    text = await fs.readFile(path.join(root, ".mize/index.json"), "utf8");
  } catch {
    return [];
  }
  let carried: TrashEntry[];
  try {
    carried = filterTrash((JSON.parse(text) as { trash?: unknown }).trash);
  } catch {
    // Whole file corrupt — salvage just the trash array.
    carried = [];
  }
  if (!carried.length) {
    const frag = extractTrashArrayText(text);
    if (!frag) return [];
    try {
      carried = filterTrash(JSON.parse(frag));
    } catch {
      return [];
    }
  }
  return backfillTrashTitles(root, carried);
}

// Legacy trash entries predate the title snapshot: read it back from the
// trash folder's own main.md. Entries whose folder is gone keep title "" and
// the UI falls back to showing the id.
async function backfillTrashTitles(root: string, entries: TrashEntry[]): Promise<TrashEntry[]> {
  const out: TrashEntry[] = [];
  for (const e of entries) {
    if (e.title) {
      out.push(e);
      continue;
    }
    let title = "";
    try {
      const dirs = await fs.readdir(path.join(root, ".trash"));
      const hit = dirs.find((d) => d.startsWith(`${e.id}_`));
      if (hit) {
        const raw = await fs.readFile(path.join(root, ".trash", hit, "main.md"), "utf8");
        const { meta } = parseMain(raw.replace(/\r\n/g, "\n"));
        if (meta.title && meta.title !== "undefined") title = meta.title;
      }
    } catch {
      // keep ""
    }
    out.push({ ...e, title });
  }
  return out;
}

export async function rebuildIndex(root: string): Promise<IndexShape> {
  const pagesDir = path.join(root, "pages");
  const entries = await fs.readdir(pagesDir, { withFileTypes: true }).catch(() => []);
  const pages: IndexShape["pages"] = {};
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const raw = await fs.readFile(path.join(pagesDir, e.name, "main.md"), "utf8").catch(() => null);
    if (!raw) continue;
    // R-T9-fixwave: one hand-edited file with unparseable YAML must not
    // abort the whole rebuild (gray-matter throws). Skip it like any
    // other invalid-frontmatter file.
    let meta: { id: string; title: string; parentId: string; created: string; updated: string; icon?: string; noSync?: boolean };
    let body: string;
    try {
      ({ meta, body } = parseMain(raw));
    } catch {
      continue;
    }
    // R-T3-validate: skip hand-edited files with missing/invalid required fields.
    if ([meta.id, meta.title, meta.created, meta.updated].some((v) => !v || v === "undefined")) continue;
    if (!e.name.endsWith(`_${meta.id}`)) continue;
    pages[meta.id] = {
      id: meta.id,
      title: meta.title,
      folder: e.name,
      parentId: meta.parentId,
      updated: meta.updated,
      linksOut: extractLinks(body).map((l) => l.id),
      ...(meta.icon ? { icon: meta.icon } : {}),
      ...(meta.noSync ? { noSync: true } : {}),
    };
  }
  const idx: IndexShape = { version: 1, updatedAt: new Date().toISOString(), pages, trash: await readCarriedTrash(root) };
  await saveIndexAtomic(root, idx);
  return idx;
}

export async function loadIndex(root: string): Promise<IndexShape | null> {
  try {
    return JSON.parse(await fs.readFile(path.join(root, ".mize/index.json"), "utf8")) as IndexShape;
  } catch {
    return null;
  }
}

export function createFsIndexStore(root: string): IndexStore {
  return {
    load: () => loadIndex(root),
    saveAtomic: (idx: IndexShape) => saveIndexAtomic(root, idx),
    rebuild: () => rebuildIndex(root),
  };
}

// R-T4-trashstore: TrashStore backed by the index.json "trash" field,
// matching the seed layout (trash lives in .mize/index.json, not .trash/).
export function createIndexTrashStore(index: IndexStore): TrashStore {
  async function readIdx(): Promise<IndexShape> {
    const idx = await index.load();
    if (idx) return idx;
    return index.rebuild();
  }
  return {
    list: async () => (await readIdx()).trash ?? [],
    add: async (e: TrashEntry) => {
      const idx = await readIdx();
      idx.trash = [...(idx.trash ?? []).filter((t) => t.id !== e.id), e];
      await index.saveAtomic(idx);
    },
    remove: async (id: string) => {
      const idx = await readIdx();
      idx.trash = (idx.trash ?? []).filter((t) => t.id !== id);
      await index.saveAtomic(idx);
    },
  };
}
