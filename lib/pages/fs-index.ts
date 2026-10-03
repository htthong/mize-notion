import { promises as fs } from "fs";
import path from "path";
import { parseMain, extractLinks } from "./frontmatter";
import { slugify } from "./types";
import type { IndexShape, PageMeta } from "./types";
import type { IndexStore } from "./ports";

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
    if (!meta.id || !meta.title || !meta.created || !meta.updated) continue;
    if (meta.id === "undefined") continue;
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
  const idx: IndexShape = { version: 1, updatedAt: new Date().toISOString(), pages, trash: [] };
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
