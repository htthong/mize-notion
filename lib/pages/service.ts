import { extractLinks, parseMain, stringifyMain } from "./frontmatter";
import { newShortId, pageFolder } from "./types";
import type { PageMeta, TrashEntry } from "./types";
import type { Clock, IdGenerator, IndexShape, IndexStore, PageReader, PageWriter, TrashStore } from "./ports";

export interface PageServiceDeps {
  pages: PageReader & PageWriter;
  index: IndexStore;
  trash: TrashStore;
  clock: Clock;
  ids: IdGenerator;
}

export function systemClock(): Clock {
  return { now: () => new Date().toISOString() };
}

export function randomIds(): IdGenerator {
  return { next: () => newShortId() };
}

// Deterministic trash dir name, recomputable from the TrashEntry alone
// (alphanumeric-only, so Windows-safe).
export function trashNameFor(id: string, deletedAt: string): string {
  return `${id}_${deletedAt.replace(/[^A-Za-z0-9]/g, "")}`;
}

const MAX_ID_ATTEMPTS = 10;

export class PageService {
  constructor(private readonly deps: PageServiceDeps) {}

  private async loadIndex(): Promise<IndexShape> {
    const idx = await this.deps.index.load();
    if (idx) return idx;
    return this.deps.index.rebuild();
  }

  private async resolveTrashName(id: string, deletedAt: string): Promise<string | null> {
    const names = await this.deps.pages.listTrash();
    const exact = trashNameFor(id, deletedAt);
    if (names.includes(exact)) return exact;
    return names.find((n) => n.startsWith(`${id}_`)) ?? null;
  }

  async createPage(title: string, parentId: string): Promise<PageMeta> {
    const idx = await this.loadIndex();
    let id = "";
    for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt++) {
      const cand = this.deps.ids.next();
      if (!idx.pages[cand]) {
        id = cand;
        break;
      }
      if (attempt === MAX_ID_ATTEMPTS - 1) throw new Error(`id collision: no unique id after ${MAX_ID_ATTEMPTS} attempts`);
    }
    const folder = pageFolder(title, id);
    const now = this.deps.clock.now();
    await this.deps.pages.write(
      folder,
      stringifyMain({ id, title, parentId, created: now, updated: now }, "")
    );
    const meta: PageMeta = { id, title, folder, parentId, updated: now, linksOut: [] };
    idx.pages[id] = meta;
    await this.deps.index.saveAtomic(idx);
    return meta;
  }

  async updateBody(id: string, body: string): Promise<PageMeta> {
    const idx = await this.loadIndex();
    const meta = idx.pages[id];
    if (!meta) throw new Error(`page not found: ${id}`);
    const raw = await this.deps.pages.read(meta.folder);
    if (raw === null) throw new Error(`page file missing: ${meta.folder}`);
    const { meta: fm } = parseMain(raw);
    const now = this.deps.clock.now();
    await this.deps.pages.write(
      meta.folder,
      stringifyMain(
        {
          id,
          title: fm.title,
          parentId: fm.parentId,
          created: fm.created,
          updated: now,
          ...(fm.icon ? { icon: fm.icon } : {}),
          ...(fm.noSync ? { noSync: true } : {}),
        },
        body
      )
    );
    meta.title = fm.title;
    meta.parentId = fm.parentId;
    meta.updated = now;
    if (fm.icon) meta.icon = fm.icon;
    else delete meta.icon;
    if (fm.noSync) meta.noSync = true;
    else delete meta.noSync;
    meta.linksOut = extractLinks(body).map((l) => l.id);
    await this.deps.index.saveAtomic(idx);
    return meta;
  }

  async renamePage(id: string, newTitle: string, doRenameFolder: boolean): Promise<PageMeta> {
    const idx = await this.loadIndex();
    const meta = idx.pages[id];
    if (!meta) throw new Error(`page not found: ${id}`);
    const raw = await this.deps.pages.read(meta.folder);
    if (raw === null) throw new Error(`page file missing: ${meta.folder}`);
    const { meta: fm, body } = parseMain(raw);
    const now = this.deps.clock.now();
    await this.deps.pages.write(
      meta.folder,
      stringifyMain({ ...fm, id, title: newTitle, updated: now }, body)
    );
    if (doRenameFolder) {
      const folder = pageFolder(newTitle, id);
      if (folder !== meta.folder) {
        await this.deps.pages.renameFolder(meta.folder, folder);
        meta.folder = folder;
      }
    }
    meta.title = newTitle;
    meta.updated = now;
    await this.deps.index.saveAtomic(idx);
    return meta;
  }

  async unlinkChild(parentId: string, childId: string): Promise<void> {
    const idx = await this.loadIndex();
    const parent = idx.pages[parentId];
    if (!parent) throw new Error(`page not found: ${parentId}`);
    const child = idx.pages[childId];
    if (!child) throw new Error(`page not found: ${childId}`);
    const raw = await this.deps.pages.read(parent.folder);
    if (raw === null) throw new Error(`page file missing: ${parent.folder}`);
    const { body } = parseMain(raw);
    const needle = `[[page:${childId}|`;
    const kept = body
      .split("\n")
      .filter((line) => !line.includes(needle))
      .join("\n");
    await this.updateBody(parentId, kept);
    const fresh = await this.loadIndex();
    const now = this.deps.clock.now();
    const childRaw = await this.deps.pages.read(child.folder);
    if (childRaw === null) throw new Error(`page file missing: ${child.folder}`);
    const parsed = parseMain(childRaw);
    await this.deps.pages.write(
      child.folder,
      stringifyMain({ ...parsed.meta, id: child.id, parentId: "root", updated: now }, parsed.body)
    );
    const cm = fresh.pages[childId];
    if (cm) {
      cm.parentId = "root";
      cm.updated = now;
    }
    await this.deps.index.saveAtomic(fresh);
  }

  // R-T9-orphan-ui (pre-approved deviation from the plan text): re-attach a
  // page under a new parent without touching its body or linksOut. Used by
  // the Editor orphan banner ("Về root" / "Gán vào…") and PATCH {parentId}.
  // newParentId must be "root" or a live page; self-parent and descendant
  // cycles are rejected (they would infinitely recurse the Tree render).
  async reparent(id: string, newParentId: string): Promise<PageMeta> {
    const idx = await this.loadIndex();
    const meta = idx.pages[id];
    if (!meta) throw new Error(`page not found: ${id}`);
    if (newParentId !== "root" && !idx.pages[newParentId]) {
      throw new Error(`parent not found: ${newParentId}`);
    }
    if (newParentId === id) throw new Error(`invalid parent: cannot parent to itself: ${id}`);
    let ancestorId = newParentId;
    const seen = new Set<string>();
    while (ancestorId !== "root" && !seen.has(ancestorId)) {
      if (ancestorId === id) throw new Error(`invalid parent: would create a cycle: ${newParentId}`);
      seen.add(ancestorId);
      const ancestor = idx.pages[ancestorId];
      if (!ancestor) break;
      ancestorId = ancestor.parentId;
    }
    const raw = await this.deps.pages.read(meta.folder);
    if (raw === null) throw new Error(`page file missing: ${meta.folder}`);
    const parsed = parseMain(raw);
    const now = this.deps.clock.now();
    await this.deps.pages.write(
      meta.folder,
      stringifyMain({ ...parsed.meta, id, parentId: newParentId, updated: now }, parsed.body)
    );
    meta.parentId = newParentId;
    meta.updated = now;
    await this.deps.index.saveAtomic(idx);
    return meta;
  }

  async setIcon(id: string, icon: string | null): Promise<PageMeta> {
    const idx = await this.loadIndex();
    const meta = idx.pages[id];
    if (!meta) throw new Error(`page not found: ${id}`);
    const raw = await this.deps.pages.read(meta.folder);
    if (raw === null) throw new Error(`page file missing: ${meta.folder}`);
    const parsed = parseMain(raw);
    const nextIcon = typeof icon === "string" && icon.trim() ? icon.trim() : undefined;
    const now = this.deps.clock.now();
    await this.deps.pages.write(
      meta.folder,
      stringifyMain(
        {
          id,
          title: parsed.meta.title,
          parentId: parsed.meta.parentId,
          created: parsed.meta.created,
          updated: now,
          ...(nextIcon ? { icon: nextIcon } : {}),
          ...(parsed.meta.noSync ? { noSync: true } : {}),
        },
        parsed.body
      )
    );
    if (nextIcon) meta.icon = nextIcon;
    else delete meta.icon;
    if (parsed.meta.noSync) meta.noSync = true;
    else delete meta.noSync;
    meta.updated = now;
    await this.deps.index.saveAtomic(idx);
    return meta;
  }

  async setNoSync(id: string, noSync: boolean): Promise<PageMeta> {
    const idx = await this.loadIndex();
    const meta = idx.pages[id];
    if (!meta) throw new Error(`page not found: ${id}`);
    const raw = await this.deps.pages.read(meta.folder);
    if (raw === null) throw new Error(`page file missing: ${meta.folder}`);
    const parsed = parseMain(raw);
    const now = this.deps.clock.now();
    await this.deps.pages.write(
      meta.folder,
      stringifyMain(
        {
          id,
          title: parsed.meta.title,
          parentId: parsed.meta.parentId,
          created: parsed.meta.created,
          updated: now,
          ...(parsed.meta.icon ? { icon: parsed.meta.icon } : {}),
          ...(noSync ? { noSync: true } : {}),
        },
        parsed.body
      )
    );
    if (noSync) meta.noSync = true;
    else delete meta.noSync;
    meta.updated = now;
    await this.deps.index.saveAtomic(idx);
    return meta;
  }

  // R-T9-apis: permanent single-entry delete (client calls one DELETE
  // ?permanent=true per trash entry; no empty-trash route). Removes the trash
  // folder from disk + the trash record. Never goes through moveToTrash.
  async deletePermanently(id: string): Promise<string> {
    const entries = await this.deps.trash.list();
    const entry = entries.find((e) => e.id === id);
    if (!entry) throw new Error(`trash entry not found: ${id}`);
    const trashName = await this.resolveTrashName(id, entry.deletedAt);
    if (!trashName) throw new Error(`trash data missing: ${id}`);
    await this.deps.pages.removeTrash(trashName);
    await this.deps.trash.remove(id);
    return id;
  }

  async moveToTrash(id: string): Promise<TrashEntry> {
    const idx = await this.loadIndex();
    const meta = idx.pages[id];
    if (!meta) throw new Error(`page not found: ${id}`);
    const now = this.deps.clock.now();
    await this.deps.pages.moveToTrash(meta.folder, trashNameFor(id, now));
    delete idx.pages[id];
    await this.deps.index.saveAtomic(idx);
    const entry: TrashEntry = { id, title: meta.title, deletedFrom: meta.parentId, deletedAt: now };
    await this.deps.trash.add(entry);
    return entry;
  }

  async restorePage(id: string): Promise<PageMeta> {
    const entries = await this.deps.trash.list();
    const entry = entries.find((e) => e.id === id);
    if (!entry) throw new Error(`trash entry not found: ${id}`);
    const trashName = await this.resolveTrashName(id, entry.deletedAt);
    if (!trashName) throw new Error(`trash data missing: ${id}`);
    const raw = await this.deps.pages.readTrash(trashName);
    if (raw === null) throw new Error(`trash data missing: ${id}`);
    const { meta: fm, body } = parseMain(raw);
    const idx = await this.loadIndex();
    const parentId = entry.deletedFrom !== "root" && !idx.pages[entry.deletedFrom] ? "root" : entry.deletedFrom;
    const folder = pageFolder(fm.title, id);
    const now = this.deps.clock.now();
    await this.deps.pages.restoreFromTrash(trashName, folder);
    await this.deps.pages.write(
      folder,
      stringifyMain(
        {
          id,
          title: fm.title,
          parentId,
          created: fm.created,
          updated: now,
          ...(fm.icon ? { icon: fm.icon } : {}),
          ...(fm.noSync ? { noSync: true } : {}),
        },
        body
      )
    );
    const meta: PageMeta = {
      id,
      title: fm.title,
      folder,
      parentId,
      updated: now,
      linksOut: extractLinks(body).map((l) => l.id),
      ...(fm.icon ? { icon: fm.icon } : {}),
      ...(fm.noSync ? { noSync: true } : {}),
    };
    idx.pages[id] = meta;
    await this.deps.index.saveAtomic(idx);
    await this.deps.trash.remove(id);
    return meta;
  }

  async emptyTrash(): Promise<void> {
    const entries = await this.deps.trash.list();
    const names = await this.deps.pages.listTrash();
    for (const n of names) await this.deps.pages.removeTrash(n);
    for (const e of entries) await this.deps.trash.remove(e.id);
  }
}
