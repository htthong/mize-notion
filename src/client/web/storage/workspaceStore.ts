import type { PageMeta, TrashEntry } from "@/lib/pages/types";
import {
  formatYmd,
  nextRepeatDueDateYmd,
  resolveEffectiveTaskReminderIso,
  shiftReminderForNextOccurrence,
  shiftReminderOnReschedule,
} from "@/lib/tasks/selectors";
import type {
  ApplyTemplateInput,
  BuiltinTemplate,
  CreateFromTemplateInput,
  CreateTaskInput,
  FullTextHit,
  IndexView,
  MizeEventHandlers,
  PageDetail,
  PagePatch,
  RebuildResult,
  SyncConflict,
  TaskFilter,
  TaskItem,
  UpdateTaskInput,
} from "@/src/client/MizeClient";
import {
  parseMain,
  parseTask,
  stringifyMain,
  stringifyTask,
  type MainFrontmatter,
  type TaskFrontmatter,
} from "../domain/frontmatter";
import { gitBlobSha1, isMediaAssetRelPath, isSyncedRelPath } from "../domain/gitSha";
import { searchWorkspaceContent, type SearchablePageDoc } from "../domain/search";
import {
  BUILTIN_TEMPLATES,
  expandTemplateText,
  findBuiltinTemplate,
} from "../domain/templates";
import {
  extractLinks,
  foldVi,
  newShortId,
  pageFolder,
  taskFileName,
  trashNameFor,
} from "../domain/text";
import { createWebChatStore, type CachedDocRecord, type WebChatStore } from "./chatStore";
import type { WebKVStore } from "./idb";

export type { CachedDocRecord };
export { resolveEffectiveTaskReminderIso };

export interface StoredFileRecord {
  relPath: string;
  bytes: Uint8Array;
  sha1: string;
  updatedAt: number;
}

export interface SyncBaselineRecord {
  relPath: string;
  baseSha: string;
  remoteSha: string;
}

export interface PendingMediaMove {
  fromRelPath: string;
  toRelPath: string;
  remoteSha: string;
}

export interface SyncMetaRecord {
  lastCommitSha?: string;
  lastSyncAt?: string;
  conflicts: SyncConflict[];
  pendingMediaMoves?: PendingMediaMove[];
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export interface WorkspaceStoreOptions {
  now?: () => Date;
}

export interface WorkspaceStore extends WebChatStore {
  getRepoKey(): string;
  setRepoKey(nextRepoKey: string): void;
  getPageFolderSync(pageId: string): string | undefined;
  listSyncedFiles(): Promise<StoredFileRecord[]>;
  getFile(relPath: string): Promise<StoredFileRecord | undefined>;
  putFile(relPath: string, bytes: Uint8Array, sha1Override?: string): Promise<StoredFileRecord>;
  deleteFile(relPath: string): Promise<void>;
  getBaselines(): Promise<Map<string, SyncBaselineRecord>>;
  putBaseline(record: SyncBaselineRecord): Promise<void>;
  deleteBaseline(relPath: string): Promise<void>;
  getSyncMeta(): Promise<SyncMetaRecord>;
  putSyncMeta(meta: SyncMetaRecord): Promise<void>;
  getPendingMediaMoves(): Promise<PendingMediaMove[]>;
  getPendingMediaMoveOriginSync(targetRelPath: string): string | undefined;
  listPendingMediaMoveOriginPrefixesSync(targetFolder: string): string[];
  countNoSyncPages(): Promise<number>;
  getCacheStats(): Promise<{ fileCount: number; totalBytes: number }>;
  clearRepoData(): Promise<void>;
  listPages(q?: string): Promise<IndexView>;
  createPage(title: string, parentId: string): Promise<PageMeta>;
  getPage(id: string): Promise<PageDetail>;
  updatePage(id: string, patch: PagePatch): Promise<PageMeta>;
  deletePage(id: string, permanent?: boolean): Promise<TrashEntry | { deleted: string }>;
  restorePage(id: string): Promise<PageMeta>;
  rebuildIndex(): Promise<RebuildResult>;
  searchContent(q: string): Promise<{ hits: FullTextHit[] }>;
  listTemplates(): Promise<BuiltinTemplate[]>;
  createPageFromTemplate(input: CreateFromTemplateInput): Promise<PageMeta>;
  applyTemplateToPage(input: ApplyTemplateInput): Promise<PageDetail>;
  cloneBuiltinTemplate(templateId: string): Promise<PageMeta>;
  savePageAsTemplate(pageId: string): Promise<PageMeta>;
  listTasks(filter?: TaskFilter): Promise<TaskItem[]>;
  getTask(id: string): Promise<TaskItem | null>;
  createTask(input: CreateTaskInput): Promise<TaskItem>;
  updateTask(id: string, patch: UpdateTaskInput): Promise<TaskItem>;
  toggleTask(id: string, done: boolean): Promise<TaskItem>;
  rescheduleOverdueTasks(todayYmd: string): Promise<TaskItem[]>;
  deleteTask(id: string): Promise<boolean>;
  subscribeEvents(handlers: MizeEventHandlers): () => void;
  emitEvent<K extends keyof MizeEventHandlers>(
    key: K,
    payload: Parameters<NonNullable<MizeEventHandlers[K]>>[0]
  ): void;
  setMutationListener(cb: (() => void) | null): void;
}

export function createWorkspaceStore(
  kv: WebKVStore,
  initialRepoKey: string,
  opts?: WorkspaceStoreOptions
): WorkspaceStore {
  const getNow = () => opts?.now?.() ?? new Date();
  let repoKey = initialRepoKey;
  const folderByPageId = new Map<string, string>();
  const pendingMoveOriginByTarget = new Map<string, string>();
  const listeners = new Set<MizeEventHandlers>();
  let onLocalMutation: (() => void) | null = null;

  const prefix = () => `${repoKey}::`;
  const fileKey = (relPath: string) => `${prefix()}${relPath}`;
  const notifyMutation = () => onLocalMutation?.();

  function syncPendingMoveCache(moves?: PendingMediaMove[]) {
    pendingMoveOriginByTarget.clear();
    if (!moves) return;
    for (const m of moves) {
      pendingMoveOriginByTarget.set(m.toRelPath, m.fromRelPath);
    }
  }

  async function readSyncMeta(): Promise<SyncMetaRecord> {
    const meta = (await kv.get<SyncMetaRecord>("sync_meta", repoKey)) ?? { conflicts: [] };
    syncPendingMoveCache(meta.pendingMediaMoves);
    return meta;
  }

  async function writeSyncMeta(meta: SyncMetaRecord): Promise<void> {
    const normalized: SyncMetaRecord = {
      ...meta,
      ...(meta.pendingMediaMoves && meta.pendingMediaMoves.length > 0
        ? { pendingMediaMoves: meta.pendingMediaMoves }
        : { pendingMediaMoves: undefined }),
    };
    if (!normalized.pendingMediaMoves) {
      delete normalized.pendingMediaMoves;
    }
    syncPendingMoveCache(normalized.pendingMediaMoves);
    await kv.put("sync_meta", repoKey, normalized);
  }

  function emitEvent<K extends keyof MizeEventHandlers>(
    key: K,
    payload: Parameters<NonNullable<MizeEventHandlers[K]>>[0]
  ) {
    listeners.forEach((h) => {
      const fn = h[key] as ((arg: unknown) => void) | undefined;
      if (fn) fn(payload);
    });
  }

  async function listSyncedFiles(): Promise<StoredFileRecord[]> {
    const entries = await kv.listByPrefix<StoredFileRecord>("files", prefix());
    return entries.map((e) => e.value).filter((f) => isSyncedRelPath(f.relPath));
  }

  async function getFile(relPath: string): Promise<StoredFileRecord | undefined> {
    return kv.get<StoredFileRecord>("files", fileKey(relPath));
  }

  async function putFile(
    relPath: string,
    bytes: Uint8Array,
    sha1Override?: string
  ): Promise<StoredFileRecord> {
    const sha1 = sha1Override ?? (await gitBlobSha1(relPath, bytes));
    const rec: StoredFileRecord = { relPath, bytes, sha1, updatedAt: Date.now() };
    await kv.put("files", fileKey(relPath), rec);
    return rec;
  }

  async function deleteFile(relPath: string): Promise<void> {
    await kv.delete("files", fileKey(relPath));
  }

  async function scanPagesAndTrash() {
    const files = await listSyncedFiles();
    const pages = new Map<
      string,
      { meta: PageMeta; fm: MainFrontmatter; body: string; relPath: string }
    >();
    const trash: Array<{
      entry: TrashEntry;
      folder: string;
      relPath: string;
      fm: MainFrontmatter;
      body: string;
    }> = [];

    folderByPageId.clear();

    for (const f of files) {
      const segs = f.relPath.split("/");
      if (segs.length === 3 && segs[0] === "pages" && segs[2] === "main.md") {
        try {
          const { meta: fm, body } = parseMain(dec.decode(f.bytes));
          const folder = segs[1];
          const meta: PageMeta = {
            id: fm.id,
            title: fm.title,
            folder,
            parentId: fm.parentId,
            updated: fm.updated,
            linksOut: extractLinks(body).map((l) => l.id),
            ...(fm.icon ? { icon: fm.icon } : {}),
            ...(fm.noSync ? { noSync: true } : {}),
            ...(fm.isTemplate ? { isTemplate: true } : {}),
          };
          pages.set(fm.id, { meta, fm, body, relPath: f.relPath });
          folderByPageId.set(fm.id, folder);
        } catch {
          // Skip malformed page file so workspace remains readable.
        }
      } else if (segs.length === 3 && segs[0] === ".trash" && segs[2] === "main.md") {
        try {
          const { meta: fm, body } = parseMain(dec.decode(f.bytes));
          const folder = segs[1];
          const metaFile = await getFile(`.trash/${folder}/trash.json`);
          let deletedFrom = fm.parentId || "root";
          let deletedAt = fm.updated;
          if (metaFile) {
            try {
              const info = JSON.parse(dec.decode(metaFile.bytes)) as Partial<TrashEntry>;
              if (info.deletedFrom) deletedFrom = info.deletedFrom;
              if (info.deletedAt) deletedAt = info.deletedAt;
            } catch {
              // Fallback to frontmatter metadata.
            }
          }
          trash.push({
            entry: { id: fm.id, title: fm.title, deletedFrom, deletedAt },
            folder,
            relPath: f.relPath,
            fm,
            body,
          });
        } catch {
          // Skip malformed trash entry.
        }
      }
    }
    return { pages, trash };
  }

  async function writePageFile(
    folder: string,
    fm: MainFrontmatter,
    body: string
  ): Promise<PageMeta> {
    await putFile(`pages/${folder}/main.md`, enc.encode(stringifyMain(fm, body)));
    folderByPageId.set(fm.id, folder);
    return {
      id: fm.id,
      title: fm.title,
      folder,
      parentId: fm.parentId,
      updated: fm.updated,
      linksOut: extractLinks(body).map((l) => l.id),
      ...(fm.icon ? { icon: fm.icon } : {}),
      ...(fm.noSync ? { noSync: true } : {}),
      ...(fm.isTemplate ? { isTemplate: true } : {}),
    };
  }

  async function moveFolderFiles(oldPrefix: string, newPrefix: string): Promise<void> {
    const files = await listSyncedFiles();
    const movedLocalPaths = new Set<string>();
    for (const f of files) {
      if (f.relPath.startsWith(oldPrefix)) {
        movedLocalPaths.add(f.relPath);
        const suffix = f.relPath.slice(oldPrefix.length);
        await putFile(`${newPrefix}${suffix}`, f.bytes, f.sha1);
        await deleteFile(f.relPath);
      }
    }
    // Never mutate baselines on local folder moves (soft-delete, restore, renameFolder):
    // baselines represent the last-synced GitHub state. For un-downloaded lazy remote media,
    // record/chain pendingMediaMoves in sync_meta so syncEngine commits an atomic tree move
    // (sha copy + old-path delete) without data loss or re-uploading blobs.
    const meta = await readSyncMeta();
    const existingMoves = meta.pendingMediaMoves ?? [];
    const nextMoves: PendingMediaMove[] = [];
    const coveredOrigins = new Set<string>();

    for (const m of existingMoves) {
      if (m.toRelPath.startsWith(oldPrefix)) {
        const suffix = m.toRelPath.slice(oldPrefix.length);
        const chainedTarget = `${newPrefix}${suffix}`;
        coveredOrigins.add(m.fromRelPath);
        if (chainedTarget !== m.fromRelPath) {
          nextMoves.push({
            fromRelPath: m.fromRelPath,
            toRelPath: chainedTarget,
            remoteSha: m.remoteSha,
          });
        }
      } else {
        coveredOrigins.add(m.fromRelPath);
        nextMoves.push(m);
      }
    }

    const baselines = await kv.listByPrefix<SyncBaselineRecord>("baselines", prefix());
    for (const row of baselines) {
      const b = row.value;
      if (
        b.relPath.startsWith(oldPrefix) &&
        isMediaAssetRelPath(b.relPath) &&
        !movedLocalPaths.has(b.relPath) &&
        !coveredOrigins.has(b.relPath)
      ) {
        const sha = b.remoteSha || b.baseSha;
        if (!sha) continue;
        const suffix = b.relPath.slice(oldPrefix.length);
        const target = `${newPrefix}${suffix}`;
        if (target !== b.relPath) {
          nextMoves.push({ fromRelPath: b.relPath, toRelPath: target, remoteSha: sha });
          coveredOrigins.add(b.relPath);
        }
      }
    }

    if (existingMoves.length > 0 || nextMoves.length > 0) {
      await writeSyncMeta({ ...meta, pendingMediaMoves: nextMoves });
    }
  }

  async function scanTasks(): Promise<Array<{ item: TaskItem; relPath: string }>> {
    const files = await listSyncedFiles();
    const out: Array<{ item: TaskItem; relPath: string }> = [];
    for (const f of files) {
      const segs = f.relPath.split("/");
      if (segs.length !== 2 || segs[0] !== "tasks" || !segs[1].endsWith(".md")) continue;
      try {
        const { meta, notes } = parseTask(dec.decode(f.bytes));
        out.push({
          relPath: f.relPath,
          item: {
            id: meta.id,
            fileName: segs[1],
            title: meta.title,
            status: meta.status,
            ...(meta.dueDate ? { dueDate: meta.dueDate } : {}),
            ...(meta.dueTime ? { dueTime: meta.dueTime } : {}),
            ...(meta.reminderAt ? { reminderAt: meta.reminderAt } : {}),
            ...(meta.repeat ? { repeat: meta.repeat } : {}),
            ...(meta.pageId ? { pageId: meta.pageId } : {}),
            ...(meta.completedAt ? { completedAt: meta.completedAt } : {}),
            notes,
            created: meta.created,
            updated: meta.updated,
          },
        });
      } catch {
        // Skip invalid task markdown.
      }
    }
    return out;
  }

  async function writeTaskRecord(
    fileName: string,
    fm: TaskFrontmatter,
    notes: string
  ): Promise<TaskItem> {
    await putFile(`tasks/${fileName}`, enc.encode(stringifyTask(fm, notes)));
    return {
      id: fm.id,
      fileName,
      title: fm.title,
      status: fm.status,
      ...(fm.dueDate ? { dueDate: fm.dueDate } : {}),
      ...(fm.dueTime ? { dueTime: fm.dueTime } : {}),
      ...(fm.reminderAt ? { reminderAt: fm.reminderAt } : {}),
      ...(fm.repeat ? { repeat: fm.repeat } : {}),
      ...(fm.pageId ? { pageId: fm.pageId } : {}),
      ...(fm.completedAt ? { completedAt: fm.completedAt } : {}),
      notes,
      created: fm.created,
      updated: fm.updated,
    };
  }

  async function listPages(q = ""): Promise<IndexView> {
    const { pages, trash } = await scanPagesAndTrash();
    await readSyncMeta();
    const folded = foldVi(q.trim());
    const allPages = Array.from(pages.values()).map((p) => p.meta);
    const filtered = folded ? allPages.filter((p) => foldVi(p.title).includes(folded)) : allPages;
    filtered.sort((a, b) => b.updated.localeCompare(a.updated));
    const trashEntries = trash
      .map((t) => t.entry)
      .sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
    return { pages: filtered, trash: trashEntries };
  }

  async function createPage(title: string, parentId: string): Promise<PageMeta> {
    const { pages } = await scanPagesAndTrash();
    let id = newShortId();
    while (pages.has(id)) id = newShortId();
    const cleanTitle = title.trim() || "Trang mới";
    const now = new Date().toISOString();
    const meta = await writePageFile(
      pageFolder(cleanTitle, id),
      {
        id,
        title: cleanTitle,
        parentId: parentId || "root",
        created: now,
        updated: now,
        noSync: false,
        isTemplate: false,
      },
      ""
    );
    notifyMutation();
    emitEvent("onPagesChanged", { reason: "create", touchedIds: [id] });
    return meta;
  }

  async function getPage(id: string): Promise<PageDetail> {
    const { pages } = await scanPagesAndTrash();
    const found = pages.get(id);
    if (!found) throw new Error(`Không tìm thấy trang: ${id}`);
    return {
      meta: {
        id: found.fm.id,
        title: found.fm.title,
        parentId: found.fm.parentId,
        created: found.fm.created,
        updated: found.fm.updated,
        ...(found.fm.icon ? { icon: found.fm.icon } : {}),
        ...(found.fm.noSync ? { noSync: true } : {}),
        ...(found.fm.isTemplate ? { isTemplate: true } : {}),
      },
      body: found.body,
    };
  }

  async function updatePage(id: string, patch: PagePatch): Promise<PageMeta> {
    const { pages } = await scanPagesAndTrash();
    const found = pages.get(id);
    if (!found) throw new Error(`Không tìm thấy trang: ${id}`);

    const now = new Date().toISOString();
    let nextBody = patch.body !== undefined ? patch.body : found.body;
    const touchedIds = [id];

    if (patch.unlinkChildId) {
      const child = pages.get(patch.unlinkChildId);
      if (child && child.fm.parentId === id) {
        await writePageFile(
          child.meta.folder,
          { ...child.fm, parentId: "root", updated: now },
          child.body
        );
        touchedIds.push(child.fm.id);
      }
      const linkLineRe = new RegExp(
        `^\\s*\\[\\[page:${patch.unlinkChildId}\\|[^\\]]+\\]\\]\\s*$`,
        "gm"
      );
      nextBody = nextBody.replace(linkLineRe, "").replace(/\n{3,}/g, "\n\n");
    }

    const nextTitle =
      patch.title !== undefined ? patch.title.trim() || found.fm.title : found.fm.title;
    const nextFm: MainFrontmatter = {
      ...found.fm,
      title: nextTitle,
      parentId: patch.parentId !== undefined ? patch.parentId || "root" : found.fm.parentId,
      updated: now,
      icon: patch.icon === null ? undefined : patch.icon !== undefined ? patch.icon : found.fm.icon,
      noSync: patch.noSync !== undefined ? Boolean(patch.noSync) : found.fm.noSync,
      isTemplate: patch.isTemplate !== undefined ? Boolean(patch.isTemplate) : found.fm.isTemplate,
    };

    let targetFolder = found.meta.folder;
    if (patch.renameFolder) {
      const candidate = pageFolder(nextTitle, id);
      if (candidate !== targetFolder) {
        await moveFolderFiles(`pages/${targetFolder}/`, `pages/${candidate}/`);
        targetFolder = candidate;
      }
    }

    const meta = await writePageFile(targetFolder, nextFm, nextBody);
    notifyMutation();
    emitEvent("onPagesChanged", { reason: "update", touchedIds });
    return meta;
  }

  async function deletePage(
    id: string,
    permanent = false
  ): Promise<TrashEntry | { deleted: string }> {
    const { pages, trash } = await scanPagesAndTrash();
    const existing = pages.get(id);

    if (permanent) {
      const files = await listSyncedFiles();
      const deletedPrefixes: string[] = [];
      if (existing) {
        const pref = `pages/${existing.meta.folder}/`;
        deletedPrefixes.push(pref);
        for (const f of files) {
          if (f.relPath.startsWith(pref)) await deleteFile(f.relPath);
        }
      }
      for (const t of trash) {
        if (t.entry.id === id) {
          const pref = `.trash/${t.folder}/`;
          deletedPrefixes.push(pref);
          for (const f of files) {
            if (f.relPath.startsWith(pref)) await deleteFile(f.relPath);
          }
        }
      }
      if (deletedPrefixes.length > 0) {
        const meta = await readSyncMeta();
        if (meta.pendingMediaMoves && meta.pendingMediaMoves.length > 0) {
          const remaining = meta.pendingMediaMoves.filter(
            (m) => !deletedPrefixes.some((p) => m.toRelPath.startsWith(p))
          );
          if (remaining.length !== meta.pendingMediaMoves.length) {
            await writeSyncMeta({ ...meta, pendingMediaMoves: remaining });
          }
        }
      }
      folderByPageId.delete(id);
      notifyMutation();
      emitEvent("onPagesChanged", { reason: "delete", touchedIds: [id] });
      return { deleted: id };
    }

    if (!existing) throw new Error(`Không tìm thấy trang để xóa: ${id}`);
    const deletedAt = new Date().toISOString();
    const trashFolder = trashNameFor(id, deletedAt);

    const touchedIds = [id];
    const allPages = Array.from(pages.values());
    for (const p of allPages) {
      if (p.fm.parentId === id) {
        await writePageFile(
          p.meta.folder,
          { ...p.fm, parentId: "root", updated: deletedAt },
          p.body
        );
        touchedIds.push(p.fm.id);
      }
    }

    await moveFolderFiles(`pages/${existing.meta.folder}/`, `.trash/${trashFolder}/`);
    const entry: TrashEntry = {
      id,
      title: existing.fm.title,
      deletedFrom: existing.fm.parentId,
      deletedAt,
    };
    await putFile(`.trash/${trashFolder}/trash.json`, enc.encode(JSON.stringify(entry, null, 2)));
    folderByPageId.delete(id);
    notifyMutation();
    emitEvent("onPagesChanged", { reason: "trash", touchedIds });
    return entry;
  }

  async function restorePage(id: string): Promise<PageMeta> {
    const { pages, trash } = await scanPagesAndTrash();
    const found = trash.find((t) => t.entry.id === id);
    if (!found) throw new Error(`Không tìm thấy trang trong thùng rác: ${id}`);
    const now = new Date().toISOString();
    const targetParent =
      found.entry.deletedFrom !== "root" && pages.has(found.entry.deletedFrom)
        ? found.entry.deletedFrom
        : "root";
    const folder = pageFolder(found.fm.title, id);
    await deleteFile(`.trash/${found.folder}/trash.json`);
    await moveFolderFiles(`.trash/${found.folder}/`, `pages/${folder}/`);
    const meta = await writePageFile(
      folder,
      { ...found.fm, parentId: targetParent, updated: now },
      found.body
    );
    notifyMutation();
    emitEvent("onPagesChanged", { reason: "restore", touchedIds: [id] });
    return meta;
  }

  async function rebuildIndex(): Promise<RebuildResult> {
    const { pages, trash } = await scanPagesAndTrash();
    return { count: pages.size, trashCount: trash.length, rebuiltAt: new Date().toISOString() };
  }

  async function searchContent(q: string): Promise<{ hits: FullTextHit[] }> {
    const { pages } = await scanPagesAndTrash();
    const docs: SearchablePageDoc[] = Array.from(pages.values()).map((p) => ({
      id: p.fm.id,
      title: p.fm.title,
      icon: p.fm.icon,
      parentId: p.fm.parentId,
      updated: p.fm.updated,
      body: p.body,
    }));
    return { hits: searchWorkspaceContent(docs, q) };
  }

  async function createPageFromTemplate(input: CreateFromTemplateInput): Promise<PageMeta> {
    let rawTitle = input.title?.trim() || "";
    let rawBody = "";
    let icon: string | undefined;
    if (input.kind === "builtin") {
      const tpl = findBuiltinTemplate(input.templateId);
      if (!tpl) throw new Error(`Không tìm thấy mẫu: ${input.templateId}`);
      rawTitle = rawTitle || tpl.defaultTitle;
      rawBody = tpl.body;
      icon = tpl.icon;
    } else {
      const tplPage = await getPage(input.templateId);
      rawTitle = rawTitle || tplPage.meta.title;
      rawBody = tplPage.body;
      icon = tplPage.meta.icon;
    }
    const title = expandTemplateText(rawTitle, {
      localDate: input.localDate,
      weekLabel: input.weekLabel,
    });
    const body = expandTemplateText(rawBody, {
      localDate: input.localDate,
      weekLabel: input.weekLabel,
      title,
    });
    const created = await createPage(title, input.parentId || "root");
    return updatePage(created.id, { body, ...(icon ? { icon } : {}) });
  }

  async function applyTemplateToPage(input: ApplyTemplateInput): Promise<PageDetail> {
    const cur = await getPage(input.pageId);
    let rawBody = "";
    let icon = cur.meta.icon;
    let nextTitle = input.title?.trim() || cur.meta.title;
    if (input.kind === "builtin") {
      const tpl = findBuiltinTemplate(input.templateId);
      if (!tpl) throw new Error(`Không tìm thấy mẫu: ${input.templateId}`);
      rawBody = tpl.body;
      icon = icon || tpl.icon;
      if (!input.title && (cur.meta.title === "Trang mới" || !cur.meta.title.trim())) {
        nextTitle = expandTemplateText(tpl.defaultTitle, {
          localDate: input.localDate,
          weekLabel: input.weekLabel,
        });
      }
    } else {
      const tplPage = await getPage(input.templateId);
      rawBody = tplPage.body;
      icon = icon || tplPage.meta.icon;
    }
    const body = expandTemplateText(rawBody, {
      localDate: input.localDate,
      weekLabel: input.weekLabel,
      title: nextTitle,
    });
    await updatePage(input.pageId, { title: nextTitle, body, ...(icon ? { icon } : {}) });
    return getPage(input.pageId);
  }

  async function cloneBuiltinTemplate(templateId: string): Promise<PageMeta> {
    const tpl = findBuiltinTemplate(templateId);
    if (!tpl) throw new Error(`Không tìm thấy mẫu: ${templateId}`);
    const created = await createPage(tpl.name, "root");
    return updatePage(created.id, { body: tpl.body, icon: tpl.icon, isTemplate: true });
  }

  async function savePageAsTemplate(pageId: string): Promise<PageMeta> {
    const src = await getPage(pageId);
    const created = await createPage(`${src.meta.title} (Mẫu)`, "root");
    return updatePage(created.id, {
      body: src.body,
      ...(src.meta.icon ? { icon: src.meta.icon } : {}),
      isTemplate: true,
    });
  }

  async function listTasks(filter?: TaskFilter): Promise<TaskItem[]> {
    const all = (await scanTasks()).map((r) => r.item);
    return all
      .filter((t) => {
        if (filter?.status && t.status !== filter.status) return false;
        if (filter?.pageId && t.pageId !== filter.pageId) return false;
        if (filter?.fromDate || filter?.toDate) {
          if (!t.dueDate) return Boolean(filter.includeUndated);
          if (filter.fromDate && t.dueDate < filter.fromDate) return false;
          if (filter.toDate && t.dueDate > filter.toDate) return false;
        }
        return true;
      })
      .sort((a, b) => {
        const da = a.dueDate ?? "9999-99-99";
        const db = b.dueDate ?? "9999-99-99";
        return da.localeCompare(db) || b.updated.localeCompare(a.updated);
      });
  }

  async function getTask(id: string): Promise<TaskItem | null> {
    const all = await scanTasks();
    return all.find((r) => r.item.id === id)?.item ?? null;
  }

  async function createTask(input: CreateTaskInput): Promise<TaskItem> {
    const existing = await scanTasks();
    const ids = new Set(existing.map((e) => e.item.id));
    let id = newShortId();
    while (ids.has(id)) id = newShortId();
    const now = new Date().toISOString();
    const title = input.title.trim() || "Việc mới";
    const item = await writeTaskRecord(
      taskFileName(title, id),
      {
        id,
        title,
        status: "todo",
        ...(input.dueDate ? { dueDate: input.dueDate } : {}),
        ...(input.dueTime ? { dueTime: input.dueTime } : {}),
        ...(input.reminderAt ? { reminderAt: input.reminderAt } : {}),
        ...(input.repeat ? { repeat: input.repeat } : {}),
        ...(input.pageId ? { pageId: input.pageId } : {}),
        created: now,
        updated: now,
      },
      input.notes ?? ""
    );
    notifyMutation();
    emitEvent("onTasksChanged", undefined);
    return item;
  }

  async function updateTask(id: string, patch: UpdateTaskInput): Promise<TaskItem> {
    const all = await scanTasks();
    const found = all.find((r) => r.item.id === id);
    if (!found) throw new Error(`Không tìm thấy việc: ${id}`);
    const cur = found.item;
    const now = new Date().toISOString();
    const nextStatus = patch.status ?? cur.status;
    const fm: TaskFrontmatter = {
      id: cur.id,
      title: patch.title !== undefined ? patch.title.trim() || cur.title : cur.title,
      status: nextStatus,
      dueDate: patch.dueDate === null ? undefined : patch.dueDate ?? cur.dueDate,
      dueTime: patch.dueTime === null ? undefined : patch.dueTime ?? cur.dueTime,
      reminderAt: patch.reminderAt === null ? undefined : patch.reminderAt ?? cur.reminderAt,
      repeat: patch.repeat === null ? undefined : patch.repeat ?? cur.repeat,
      pageId: patch.pageId === null ? undefined : patch.pageId ?? cur.pageId,
      completedAt: nextStatus === "done" ? cur.completedAt ?? now : undefined,
      created: cur.created,
      updated: now,
    };
    const item = await writeTaskRecord(cur.fileName, fm, patch.notes ?? cur.notes);
    notifyMutation();
    emitEvent("onTasksChanged", undefined);
    return item;
  }

  async function toggleTask(id: string, done: boolean): Promise<TaskItem> {
    const cur = await getTask(id);
    if (!cur) throw new Error(`Không tìm thấy việc: ${id}`);
    const updated = await updateTask(id, { status: done ? "done" : "todo" });
    if (done && cur.status !== "done" && cur.repeat) {
      const now = getNow();
      const localToday = formatYmd(now);
      const anchor = cur.dueDate && cur.dueDate > localToday ? cur.dueDate : localToday;
      const nextDueDate = nextRepeatDueDateYmd(anchor, cur.repeat);
      if (nextDueDate) {
        const nextReminderAt = shiftReminderForNextOccurrence(
          cur.reminderAt,
          cur.dueDate,
          nextDueDate,
          now
        );
        await createTask({
          title: cur.title,
          dueDate: nextDueDate,
          dueTime: cur.dueTime,
          ...(nextReminderAt ? { reminderAt: nextReminderAt } : {}),
          repeat: cur.repeat,
          pageId: cur.pageId,
          notes: cur.notes,
        });
      }
    }
    return updated;
  }

  async function rescheduleOverdueTasks(todayYmd: string): Promise<TaskItem[]> {
    const todo = await listTasks({ status: "todo" });
    const now = getNow();
    const moved: TaskItem[] = [];
    for (const t of todo) {
      if (t.dueDate && t.dueDate < todayYmd) {
        const nextReminder = t.reminderAt
          ? shiftReminderOnReschedule(t.reminderAt, t.dueDate, todayYmd, now)
          : undefined;
        const patch: UpdateTaskInput = {
          dueDate: todayYmd,
          ...(t.reminderAt !== undefined
            ? { reminderAt: nextReminder ?? null }
            : {}),
        };
        moved.push(await updateTask(t.id, patch));
      }
    }
    return moved;
  }

  async function deleteTask(id: string): Promise<boolean> {
    const all = await scanTasks();
    const found = all.find((r) => r.item.id === id);
    if (!found) return false;
    await deleteFile(found.relPath);
    notifyMutation();
    emitEvent("onTasksChanged", undefined);
    return true;
  }

  const chatStore = createWebChatStore(kv, () => repoKey);

  return {
    getRepoKey: () => repoKey,
    setRepoKey: (next) => {
      repoKey = next;
      folderByPageId.clear();
      pendingMoveOriginByTarget.clear();
    },
    getPageFolderSync: (pageId) => folderByPageId.get(pageId),
    listSyncedFiles,
    getFile,
    putFile,
    deleteFile,
    async getBaselines() {
      const rows = await kv.listByPrefix<SyncBaselineRecord>("baselines", prefix());
      const map = new Map<string, SyncBaselineRecord>();
      for (const r of rows) map.set(r.value.relPath, r.value);
      return map;
    },
    async putBaseline(record) {
      await kv.put("baselines", fileKey(record.relPath), record);
    },
    async deleteBaseline(relPath) {
      await kv.delete("baselines", fileKey(relPath));
    },
    getSyncMeta: readSyncMeta,
    putSyncMeta: writeSyncMeta,
    async getPendingMediaMoves() {
      const meta = await readSyncMeta();
      return meta.pendingMediaMoves ?? [];
    },
    getPendingMediaMoveOriginSync: (targetRelPath) => pendingMoveOriginByTarget.get(targetRelPath),
    listPendingMediaMoveOriginPrefixesSync: (targetFolder) => {
      const targetPrefix = `pages/${targetFolder}/assets/`;
      const origins = new Set<string>();
      pendingMoveOriginByTarget.forEach((fromRelPath, toRelPath) => {
        if (!toRelPath.startsWith(targetPrefix)) return;
        const idx = fromRelPath.lastIndexOf("/assets/");
        if (idx > 0) {
          origins.add(fromRelPath.slice(0, idx + "/assets/".length));
        }
      });
      return Array.from(origins);
    },
    async countNoSyncPages() {
      const { pages } = await scanPagesAndTrash();
      let count = 0;
      pages.forEach((p) => {
        if (p.fm.noSync) count += 1;
      });
      return count;
    },
    async getCacheStats() {
      const files = await listSyncedFiles();
      const media = await kv.listByPrefix<{ bytes: Uint8Array }>("media_blobs", prefix());
      let totalBytes = 0;
      for (const f of files) totalBytes += f.bytes.byteLength;
      for (const m of media) totalBytes += m.value.bytes.byteLength;
      return { fileCount: files.length + media.length, totalBytes };
    },
    async clearRepoData() {
      await kv.deleteByPrefix("files", prefix());
      await kv.deleteByPrefix("baselines", prefix());
      await kv.delete("sync_meta", repoKey);
      await kv.deleteByPrefix("media_blobs", prefix());
      await kv.deleteByPrefix("chat_sessions", prefix());
      await kv.deleteByPrefix("chat_messages", prefix());
      await kv.deleteByPrefix("chat_doc_cache", prefix());
      folderByPageId.clear();
      pendingMoveOriginByTarget.clear();
    },
    listPages,
    createPage,
    getPage,
    updatePage,
    deletePage,
    restorePage,
    rebuildIndex,
    searchContent,
    listTemplates: async () => BUILTIN_TEMPLATES,
    createPageFromTemplate,
    applyTemplateToPage,
    cloneBuiltinTemplate,
    savePageAsTemplate,
    listTasks,
    getTask,
    createTask,
    updateTask,
    toggleTask,
    rescheduleOverdueTasks,
    deleteTask,
    ...chatStore,
    subscribeEvents(handlers) {
      listeners.add(handlers);
      return () => {
        listeners.delete(handlers);
      };
    },
    emitEvent,
    setMutationListener(cb) {
      onLocalMutation = cb;
    },
  };
}
