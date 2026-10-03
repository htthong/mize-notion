import { createFsIndexStore } from "./fs-index";
import { createIndexTrashStore } from "./fs-index";
import { createFsPages } from "./fs-pages";
import { parseMain } from "./frontmatter";
import { PageService, randomIds, systemClock } from "./service";
import type { PageMeta, TrashEntry } from "./types";

// Composition root (R-T5-server-helper): the ONLY place that wires FS
// adapters into PageService. Route handlers call getService()/getIndexView()
// and never touch fs/* directly.
//
// R-T5-root: ROOT = process.env.MIZE_ROOT ?? process.cwd() (seed pages/
// lives at the repo root, not cwd/data).
export function resolveRoot(): string {
  return process.env.MIZE_ROOT ?? process.cwd();
}

export function getService(root: string = resolveRoot()): PageService {
  const index = createFsIndexStore(root);
  return new PageService({
    pages: createFsPages(root),
    index,
    trash: createIndexTrashStore(index),
    clock: systemClock(),
    ids: randomIds(),
  });
}

export interface IndexView {
  pages: PageMeta[];
  trash: TrashEntry[];
}

// Load ?? rebuild, then project to the GET /api/pages response shape.
export async function getIndexView(root: string = resolveRoot()): Promise<IndexView> {
  const index = createFsIndexStore(root);
  const idx = (await index.load()) ?? (await index.rebuild());
  return { pages: Object.values(idx.pages), trash: idx.trash ?? [] };
}

export interface PageDetail {
  meta: { id: string; title: string; parentId: string; created: string; updated: string };
  body: string;
}

// R-T6-getbyid: full page read for the editor. Composition-root helper (uses
// the FS adapters directly, like getService/getIndexView) so the route stays
// DIP-clean and PageService/ports stay untouched.
export async function getPageDetail(id: string, root: string = resolveRoot()): Promise<PageDetail | null> {
  const index = createFsIndexStore(root);
  const idx = (await index.load()) ?? (await index.rebuild());
  const meta = idx.pages[id];
  if (!meta) return null;
  const raw = await createFsPages(root).read(meta.folder);
  if (raw === null) return null;
  const { meta: fm, body } = parseMain(raw);
  return {
    meta: { id: fm.id, title: fm.title, parentId: fm.parentId, created: fm.created, updated: fm.updated },
    body,
  };
}
