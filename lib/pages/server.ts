import { createFsIndexStore } from "./fs-index";
import { createIndexTrashStore } from "./fs-index";
import { createFsPages } from "./fs-pages";
import { parseMain } from "./frontmatter";
import { resolveRoot as resolveSettingsRoot } from "../settings";
import { PageService, randomIds, systemClock } from "./service";
import { searchFullTextWithDeps, type FullTextHit } from "./search";
import type { WriteToolDeps } from "../ai/tools";
import type { PageMeta, TrashEntry } from "./types";

// Composition root (R-T5-server-helper): the ONLY place that wires FS
// adapters into PageService. Route handlers call getService()/getIndexView()
// and never touch fs/* directly.
//
// R-T5-root (+ settings.json): ROOT = settings.dataDir ?? cwd.
// settings.json itself always lives at process.cwd() (repo root), never
// inside dataDir — so the data folder can move without losing config.
export function resolveRoot(): string {
  return resolveSettingsRoot(process.cwd());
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

// R-T8-wiring: dependency bundle for the AI tools (lib/ai/tools.ts).
// Composition-root helper so the chat route stays DIP-clean: it calls
// getToolDeps() and never touches fs/* directly.
export function getToolDeps(root: string = resolveRoot()): WriteToolDeps {
  const index = createFsIndexStore(root);
  return {
    pages: createFsPages(root),
    index,
    service: new PageService({
      pages: createFsPages(root),
      index,
      trash: createIndexTrashStore(index),
      clock: systemClock(),
      ids: randomIds(),
    }),
  };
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
  meta: { id: string; title: string; parentId: string; created: string; updated: string; icon?: string };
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
    meta: {
      id: fm.id,
      title: fm.title,
      parentId: fm.parentId,
      created: fm.created,
      updated: fm.updated,
      ...(fm.icon ? { icon: fm.icon } : {}),
    },
    body,
  };
}

export async function searchFullText(q: string, root: string = resolveRoot()): Promise<FullTextHit[]> {
  return searchFullTextWithDeps(
    { pages: createFsPages(root), index: createFsIndexStore(root) },
    q
  );
}

export async function rebuildIndexView(
  root: string = resolveRoot()
): Promise<IndexView & { rebuiltAt: string }> {
  const idx = await createFsIndexStore(root).rebuild();
  return {
    pages: Object.values(idx.pages),
    trash: idx.trash ?? [],
    rebuiltAt: idx.updatedAt,
  };
}
