import { promises as fs } from "fs";
import path from "path";
import { parseMain, extractLinks } from "./frontmatter";
import { slugify } from "./types";
import type { IndexShape, PageMeta, TrashEntry } from "./types";
import type { IndexStore, TrashStore } from "./ports";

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
  try {
    return filterTrash((JSON.parse(text) as { trash?: unknown }).trash);
  } catch {
    // Whole file corrupt — salvage just the trash array.
  }
  const frag = extractTrashArrayText(text);
  if (!frag) return [];
  try {
    return filterTrash(JSON.parse(frag));
  } catch {
    return [];
  }
}

export async function rebuildIndex(root: string): Promise<IndexShape> {
  const pagesDir = path.join(root, "pages");
  const entries = await fs.readdir(pagesDir, { withFileTypes: true }).catch(() => []);
  const pages: IndexShape["pages"] = {};
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const raw = await fs.readFile(path.join(pagesDir, e.name, "main.md"), "utf8").catch(() => null);
    if (!raw) continue;
    const { meta, body } = parseMain(raw);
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
