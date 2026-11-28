import { extractLinks, parseMain } from "../../lib/pages/frontmatter";
import { createIndexTrashStore } from "../../lib/pages/fs-index";
import type { PageServiceDeps } from "../../lib/pages/service";
import type { IndexShape } from "../../lib/pages/types";

export interface MemoryAdaptersOptions {
  now?: string | (() => string);
  ids?: string[];
}

// In-memory fake of the Task 4 ports: file maps + index object.
// Trash entries reuse the production createIndexTrashStore wrapper
// over the memory index (per R-T4-trashstore).
export function memoryAdapters(opts: MemoryAdaptersOptions = {}): PageServiceDeps {
  const files = new Map<string, string>();
  const trashFiles = new Map<string, string>();
  let stored: IndexShape | null = null;
  const clone = (idx: IndexShape): IndexShape => JSON.parse(JSON.stringify(idx)) as IndexShape;

  const index = {
    load: async () => (stored ? clone(stored) : null),
    saveAtomic: async (idx: IndexShape) => {
      stored = clone(idx);
    },
    rebuild: async () => {
      const pages: IndexShape["pages"] = {};
      for (const [folder, raw] of Array.from(files.entries())) {
        // R-T9-fixwave: mirror of the fs rebuild guard — the fake shares
        // the parse path (parseMain throws on bad YAML), so skip per-file.
        let meta: { id: string; title: string; parentId: string; created: string; updated: string; icon?: string };
        let body: string;
        try {
          ({ meta, body } = parseMain(raw));
        } catch {
          continue;
        }
        if ([meta.id, meta.title, meta.created, meta.updated].some((v) => !v || v === "undefined")) continue;
        if (!folder.endsWith(`_${meta.id}`)) continue;
        pages[meta.id] = {
          id: meta.id,
          title: meta.title,
          folder,
          parentId: meta.parentId,
          updated: meta.updated,
          linksOut: extractLinks(body).map((l) => l.id),
          ...(meta.icon ? { icon: meta.icon } : {}),
        };
      }
      const next: IndexShape = { version: 1, updatedAt: new Date().toISOString(), pages, trash: stored?.trash ?? [] };
      stored = clone(next);
      return clone(next);
    },
  };

  let seq = 0;
  const queue = opts.ids ? [...opts.ids] : [];
  const fixedNow = typeof opts.now === "string" ? opts.now : null;
  const nowFn = typeof opts.now === "function" ? opts.now : () => fixedNow ?? new Date().toISOString();

  return {
    pages: {
      read: async (folder: string) => files.get(folder) ?? null,
      listFolders: async () => Array.from(files.keys()).sort(),
      write: async (folder: string, raw: string) => {
        files.set(folder, raw);
      },
      renameFolder: async (fromFolder: string, toFolder: string) => {
        if (fromFolder === toFolder) return;
        const raw = files.get(fromFolder);
        if (raw === undefined) throw new Error(`folder not found: ${fromFolder}`);
        if (files.has(toFolder)) throw new Error(`folder exists: ${toFolder}`);
        files.delete(fromFolder);
        files.set(toFolder, raw);
      },
      moveToTrash: async (folder: string, trashName: string) => {
        const raw = files.get(folder);
        if (raw === undefined) throw new Error(`folder not found: ${folder}`);
        files.delete(folder);
        trashFiles.set(trashName, raw);
      },
      restoreFromTrash: async (trashName: string, folder: string) => {
        const raw = trashFiles.get(trashName);
        if (raw === undefined) throw new Error(`trash not found: ${trashName}`);
        trashFiles.delete(trashName);
        files.set(folder, raw);
      },
      removeTrash: async (trashName: string) => {
        trashFiles.delete(trashName);
      },
      readTrash: async (trashName: string) => trashFiles.get(trashName) ?? null,
      listTrash: async () => Array.from(trashFiles.keys()).sort(),
    },
    index,
    trash: createIndexTrashStore(index),
    clock: { now: nowFn },
    ids: { next: () => (queue.length > 0 ? queue.shift()! : `m${++seq}`) },
  };
}
