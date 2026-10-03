import { createFsIndexStore } from "./fs-index";
import { createIndexTrashStore } from "./fs-index";
import { createFsPages } from "./fs-pages";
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
