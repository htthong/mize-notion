import { computeLineDiff, diffStats } from "@/lib/pages/diff";
import type {
  ConflictDiffView,
  PageDetail,
  PageVersionDiffView,
  PageVersionEntry,
  SecretFinding,
  SyncConflict,
  SyncConflictResolution,
  SyncState,
} from "@/src/client/MizeClient";
import { parseMain, parseTask, stringifyMain, stringifyTask } from "../domain/frontmatter";
import { isMediaAssetRelPath, isSyncedRelPath } from "../domain/gitSha";
import { scanBytesForSecrets } from "../domain/secretScan";
import { newShortId, pageFolder, taskFileName } from "../domain/text";
import type { WebSettingsStore } from "../storage/settingsStore";
import type { PendingMediaMove, StoredFileRecord, WorkspaceStore } from "../storage/workspaceStore";
import type { GithubProxyApi, TreeUpdateSpec } from "./githubProxyApi";

const MAX_BLOB_CONCURRENCY = 6;
const MAX_NON_FF_RETRIES = 2;
const dec = new TextDecoder();
const enc = new TextEncoder();

export interface WebSyncEngine {
  getSyncState(): Promise<SyncState>;
  syncNow(allowSecrets?: boolean, forceMedia?: boolean): Promise<SyncState>;
  resolveSyncConflict(path: string, resolution: SyncConflictResolution): Promise<SyncState>;
  getConflictDiff(path: string): Promise<ConflictDiffView>;
  listPageVersions(pageId: string, limit?: number): Promise<PageVersionEntry[]>;
  getPageVersionDiff(pageId: string, commitSha: string): Promise<PageVersionDiffView>;
  restorePageVersion(pageId: string, commitSha: string): Promise<PageDetail>;
  scheduleDebouncedSync(): void;
  hasUnsyncedChanges(): Promise<boolean>;
  getDirtyCount(): Promise<number>;
  isSyncing(): boolean;
  dispose(): void;
}

async function fetchBlobsBounded(
  api: GithubProxyApi,
  repo: string,
  items: Array<{ path: string; sha: string }>
): Promise<Array<{ path: string; sha: string; bytes: Uint8Array }>> {
  const results: Array<{ path: string; sha: string; bytes: Uint8Array }> = [];
  let cursor = 0;

  async function worker() {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      const item = items[idx];
      const bytes = await api.getBlobBytes(repo, item.sha);
      results.push({ path: item.path, sha: item.sha, bytes });
    }
  }

  const count = Math.min(MAX_BLOB_CONCURRENCY, items.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
  return results;
}

export function createWebSyncEngine(deps: {
  store: WorkspaceStore;
  settings: WebSettingsStore;
  api: GithubProxyApi;
}): WebSyncEngine {
  let syncing = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let lastError: string | undefined;
  let lastSecretWarnings: SecretFinding[] = [];

  function getRepoAndBranch(): { repo: string; branch: string; enabled: boolean } {
    const cfg = deps.settings.getSyncConfig();
    return { repo: cfg.repo.trim(), branch: cfg.branch.trim() || "main", enabled: cfg.enabled };
  }

  function owningMainRelPath(relPath: string): string | null {
    const segs = relPath.replace(/\\/g, "/").split("/");
    if (segs.length >= 3 && (segs[0] === "pages" || segs[0] === ".trash") && segs[1]) {
      return `${segs[0]}/${segs[1]}/main.md`;
    }
    return null;
  }

  async function collectNoSyncPrefixes(localFiles?: StoredFileRecord[]): Promise<string[]> {
    const files = localFiles ?? (await deps.store.listSyncedFiles());
    const prefixes: string[] = [];
    for (const f of files) {
      const segs = f.relPath.split("/");
      if (
        segs.length === 3 &&
        (segs[0] === "pages" || segs[0] === ".trash") &&
        segs[2] === "main.md"
      ) {
        try {
          const parsed = parseMain(dec.decode(f.bytes));
          if (parsed.meta.noSync) {
            prefixes.push(`${segs[0]}/${segs[1]}/`);
          }
        } catch {
          // Skip malformed markdown while collecting noSync folder prefixes.
        }
      }
    }
    return prefixes;
  }

  function isExcludedByNoSync(relPath: string, prefixes: string[]): boolean {
    return prefixes.some((p) => relPath.startsWith(p));
  }

  function filterActivePendingMoves(
    rawMoves: PendingMediaMove[] | undefined,
    localMap: Map<string, StoredFileRecord>,
    noSyncPrefixes: string[]
  ): PendingMediaMove[] {
    if (!rawMoves || rawMoves.length === 0) return [];
    const active: PendingMediaMove[] = [];
    for (const m of rawMoves) {
      if (m.fromRelPath === m.toRelPath) continue;
      if (isExcludedByNoSync(m.toRelPath, noSyncPrefixes)) continue;
      if (localMap.has(m.toRelPath)) continue;
      const targetOwner = owningMainRelPath(m.toRelPath);
      if (!targetOwner || !localMap.has(targetOwner)) continue;
      active.push(m);
    }
    return active;
  }

  async function computeDirtyPaths(): Promise<string[]> {
    const localFiles = await deps.store.listSyncedFiles();
    const noSyncPrefixes = await collectNoSyncPrefixes(localFiles);
    const baselines = await deps.store.getBaselines();
    const meta = await deps.store.getSyncMeta();
    const localMap = new Map(localFiles.map((f) => [f.relPath, f]));
    const activeMoves = filterActivePendingMoves(meta.pendingMediaMoves, localMap, noSyncPrefixes);
    const pendingMoveOrigins = new Set(activeMoves.map((m) => m.fromRelPath));
    const dirty: string[] = [];

    localMap.forEach((file, relPath) => {
      if (isExcludedByNoSync(relPath, noSyncPrefixes)) return;
      const base = baselines.get(relPath);
      if (!base || base.baseSha !== file.sha1) dirty.push(relPath);
    });
    baselines.forEach((base, relPath) => {
      if (isExcludedByNoSync(relPath, noSyncPrefixes)) return;
      if (pendingMoveOrigins.has(relPath)) return;
      if (isMediaAssetRelPath(relPath) && !localMap.has(relPath)) {
        const ownerMain = owningMainRelPath(relPath);
        if (ownerMain && localMap.has(ownerMain)) {
          // Lazy un-downloaded remote media of an existing local folder is not a local deletion.
          return;
        }
      }
      if (!localMap.has(relPath) && base.baseSha) {
        dirty.push(relPath);
      }
    });
    for (const move of activeMoves) {
      dirty.push(move.toRelPath);
    }
    return dirty;
  }

  async function buildState(statusOverride?: SyncState["status"]): Promise<SyncState> {
    const { repo, branch, enabled } = getRepoAndBranch();
    if (!repo || !enabled) {
      return { status: "unconfigured", branch, dirtyCount: 0, conflicts: [] };
    }
    const meta = await deps.store.getSyncMeta();
    const dirty = await computeDirtyPaths();
    let status: SyncState["status"] = statusOverride ?? "idle";
    if (!statusOverride) {
      if (syncing) status = "syncing";
      else if (meta.conflicts.length > 0) status = "conflict";
      else if (lastSecretWarnings.length > 0) status = "blockedSecrets";
      else if (lastError) status = "error";
      else if (dirty.length > 0) status = "dirty";
    }
    return {
      status,
      repo,
      branch,
      dirtyCount: dirty.length,
      ...(meta.lastSyncAt ? { lastSyncAt: meta.lastSyncAt } : {}),
      conflicts: meta.conflicts,
      ...(lastSecretWarnings.length > 0 ? { secretWarnings: lastSecretWarnings } : {}),
      ...(lastError ? { lastError } : {}),
    };
  }

  function emitState(state: SyncState) {
    deps.store.emitEvent("onSyncStatus", state);
  }

  async function syncNow(allowSecrets = false): Promise<SyncState> {
    const { repo, branch, enabled } = getRepoAndBranch();
    if (!repo || !enabled) {
      const s = await buildState("unconfigured");
      emitState(s);
      return s;
    }
    if (syncing) return buildState("syncing");

    syncing = true;
    lastError = undefined;
    emitState(await buildState("syncing"));

    try {
      for (let attempt = 0; attempt <= MAX_NON_FF_RETRIES; attempt += 1) {
        let headSha = await deps.api.getRefSha(repo, branch);
        if (!headSha) {
          headSha = await deps.api.bootstrapEmptyRepo(repo, branch);
        }
        const baseTreeSha = await deps.api.getCommitTreeSha(repo, headSha);
        const remoteTree = await deps.api.getTreeRecursive(repo, baseTreeSha);

        const remoteBlobs = new Map<string, string>();
        for (const item of remoteTree.items) {
          if (item.type === "blob" && isSyncedRelPath(item.path)) {
            remoteBlobs.set(item.path, item.sha);
          }
        }

        const localFiles = await deps.store.listSyncedFiles();
        const noSyncPrefixes = await collectNoSyncPrefixes(localFiles);
        const localMap = new Map(localFiles.map((f) => [f.relPath, f]));
        const baselines = await deps.store.getBaselines();
        const prevSyncMeta = await deps.store.getSyncMeta();
        const activeMoves = filterActivePendingMoves(
          prevSyncMeta.pendingMediaMoves,
          localMap,
          noSyncPrefixes
        );
        const moveByFrom = new Map(activeMoves.map((m) => [m.fromRelPath, m]));
        const moveByTo = new Map(activeMoves.map((m) => [m.toRelPath, m]));

        const allPaths = new Set<string>([
          ...Array.from(remoteBlobs.keys()),
          ...Array.from(localMap.keys()),
          ...Array.from(baselines.keys()),
          ...activeMoves.map((m) => m.fromRelPath),
          ...activeMoves.map((m) => m.toRelPath),
        ]);

        const toPull: Array<{ path: string; sha: string }> = [];
        const toDeleteLocal: string[] = [];
        const toPushUpsert: Array<{ path: string; bytes: Uint8Array; sha1: string }> = [];
        const toPushDelete: string[] = [];
        const toPushMove: Array<{ fromRelPath: string; toRelPath: string; sha: string }> = [];
        const droppedMissingMoveOrigins = new Set<string>();
        const conflicts: SyncConflict[] = [];

        const pathList = Array.from(allPaths);
        for (const relPath of pathList) {
          if (!isSyncedRelPath(relPath) || isExcludedByNoSync(relPath, noSyncPrefixes)) continue;

          const local = localMap.get(relPath);
          const base = baselines.get(relPath);
          const remoteSha = remoteBlobs.get(relPath);
          const isMedia = isMediaAssetRelPath(relPath);

          // Pending lazy-media folder move (soft-delete, restore, or renameFolder):
          // commit as atomic tree copy (reusing remote blob SHA) + old-path delete.
          const pendingMove = moveByFrom.get(relPath);
          if (pendingMove) {
            if (remoteSha) {
              toPushMove.push({
                fromRelPath: relPath,
                toRelPath: pendingMove.toRelPath,
                sha: remoteSha,
              });
            } else {
              droppedMissingMoveOrigins.add(relPath);
              await deps.store.deleteBaseline(relPath);
            }
            continue;
          }
          if (moveByTo.has(relPath) && !local) {
            continue;
          }

          // Lazy media: remote asset exists but was never downloaded locally.
          // Preserve baseline while the owning folder's main.md still exists locally (or on first discovery);
          // if the owning folder was deleted/moved locally, fall through so 3-way reconciliation pushes deletion.
          if (isMedia && !local && remoteSha) {
            const ownerMain = owningMainRelPath(relPath);
            if (!base || (ownerMain && localMap.has(ownerMain))) {
              await deps.store.putBaseline({ relPath, baseSha: remoteSha, remoteSha });
              continue;
            }
          }

          const localSha = local?.sha1;
          const baseSha = base?.baseSha;

          if (localSha === remoteSha) {
            if (localSha) {
              await deps.store.putBaseline({ relPath, baseSha: localSha, remoteSha: localSha });
            } else {
              await deps.store.deleteBaseline(relPath);
            }
            continue;
          }

          const localChanged = localSha !== baseSha;
          const remoteChanged = remoteSha !== baseSha;

          if (!localChanged && remoteChanged) {
            if (remoteSha) {
              if (!isMedia) toPull.push({ path: relPath, sha: remoteSha });
              else await deps.store.putBaseline({ relPath, baseSha: remoteSha, remoteSha });
            } else {
              toDeleteLocal.push(relPath);
            }
          } else if (localChanged && !remoteChanged) {
            if (local) toPushUpsert.push({ path: relPath, bytes: local.bytes, sha1: local.sha1 });
            else if (remoteSha) toPushDelete.push(relPath);
          } else {
            // Both changed differently -> conflict
            let pageId: string | undefined;
            let title = relPath;
            if (local && relPath.endsWith("/main.md")) {
              try {
                const parsed = parseMain(dec.decode(local.bytes));
                pageId = parsed.meta.id;
                title = parsed.meta.title;
              } catch {
                // Keep relPath fallback title.
              }
            }
            conflicts.push({
              ...(pageId ? { pageId } : {}),
              path: relPath,
              title,
              localSha: localSha ?? "",
              remoteSha: remoteSha ?? "",
              ...(baseSha ? { baseSha } : {}),
            });
          }
        }

        // Apply remote pulls first
        if (toPull.length > 0) {
          const pulled = await fetchBlobsBounded(deps.api, repo, toPull);
          for (const p of pulled) {
            await deps.store.putFile(p.path, p.bytes, p.sha);
            await deps.store.putBaseline({ relPath: p.path, baseSha: p.sha, remoteSha: p.sha });
          }
        }
        for (const delPath of toDeleteLocal) {
          await deps.store.deleteFile(delPath);
          await deps.store.deleteBaseline(delPath);
        }

        if (toPull.length > 0 || toDeleteLocal.length > 0) {
          await deps.store.listPages();
          deps.store.emitEvent("onPagesChanged", { reason: "sync", touchedIds: [] });
          deps.store.emitEvent("onTasksChanged", undefined);
        }

        // Stop if conflicts exist
        if (conflicts.length > 0) {
          const prevMeta = await deps.store.getSyncMeta();
          await deps.store.putSyncMeta({ ...prevMeta, conflicts });
          deps.store.emitEvent("onSyncConflict", conflicts);
          syncing = false;
          const s = await buildState("conflict");
          emitState(s);
          return s;
        }

        // Run secret scanner before pushing
        if (!allowSecrets && toPushUpsert.length > 0) {
          const warnings: SecretFinding[] = [];
          for (const item of toPushUpsert) {
            let pageId: string | undefined;
            let title = item.path;
            if (item.path.endsWith("/main.md")) {
              try {
                const parsed = parseMain(dec.decode(item.bytes));
                pageId = parsed.meta.id;
                title = parsed.meta.title;
              } catch {
                // Ignore parse error; still scan raw text.
              }
            }
            warnings.push(...scanBytesForSecrets(item.path, item.bytes, pageId, title));
          }
          if (warnings.length > 0) {
            lastSecretWarnings = warnings;
            deps.store.emitEvent("onSyncSecretWarning", warnings);
            syncing = false;
            const s = await buildState("blockedSecrets");
            emitState(s);
            return s;
          }
        }
        lastSecretWarnings = [];

        // Push atomic commit if local changes exist
        let finalCommitSha = headSha;
        if (toPushUpsert.length > 0 || toPushDelete.length > 0 || toPushMove.length > 0) {
          const updates: TreeUpdateSpec[] = [];
          for (const item of toPushUpsert) {
            const blobSha = await deps.api.createBlob(repo, item.bytes);
            updates.push({ path: item.path, mode: "100644", type: "blob", sha: blobSha });
          }
          for (const move of toPushMove) {
            updates.push({ path: move.toRelPath, mode: "100644", type: "blob", sha: move.sha });
            updates.push({ path: move.fromRelPath, mode: "100644", type: "blob", sha: null });
          }
          for (const delPath of toPushDelete) {
            updates.push({ path: delPath, mode: "100644", type: "blob", sha: null });
          }
          const nextTreeSha = await deps.api.createTree(repo, baseTreeSha, updates);
          const count = toPushUpsert.length + toPushDelete.length + toPushMove.length;
          const message = `sync(web): update ${count} file${count === 1 ? "" : "s"}`;
          const nextCommitSha = await deps.api.createCommit(repo, message, nextTreeSha, headSha);
          const refRes = await deps.api.updateRef(repo, branch, nextCommitSha);
          if (!refRes.ok && (refRes.status === 422 || refRes.status === 409) && attempt < MAX_NON_FF_RETRIES) {
            continue;
          }
          if (!refRes.ok) {
            throw new Error(`Không cập nhật được nhánh ${branch} (HTTP ${refRes.status})`);
          }
          finalCommitSha = nextCommitSha;
          for (const item of toPushUpsert) {
            await deps.store.putBaseline({
              relPath: item.path,
              baseSha: item.sha1,
              remoteSha: item.sha1,
            });
          }
          for (const move of toPushMove) {
            await deps.store.deleteBaseline(move.fromRelPath);
            await deps.store.putBaseline({
              relPath: move.toRelPath,
              baseSha: move.sha,
              remoteSha: move.sha,
            });
          }
          for (const delPath of toPushDelete) {
            await deps.store.deleteBaseline(delPath);
          }
        }

        const pushedByFrom = new Map(toPushMove.map((m) => [m.fromRelPath, m]));
        const seenPushedOrigins = new Set<string>();
        const latestMeta = await deps.store.getSyncMeta();
        const remainingPendingMoves: PendingMediaMove[] = [];
        for (const m of latestMeta.pendingMediaMoves ?? []) {
          const pushed = pushedByFrom.get(m.fromRelPath);
          if (pushed) {
            seenPushedOrigins.add(m.fromRelPath);
            if (pushed.toRelPath !== m.toRelPath) {
              // Move was concurrently chained while syncNow was in flight: rebase origin onto the pushed path.
              remainingPendingMoves.push({
                fromRelPath: pushed.toRelPath,
                toRelPath: m.toRelPath,
                remoteSha: pushed.sha,
              });
            }
            continue;
          }
          if (droppedMissingMoveOrigins.has(m.fromRelPath)) continue;
          if (localMap.has(m.toRelPath)) continue;
          if (!remoteBlobs.has(m.fromRelPath) && !baselines.has(m.fromRelPath)) continue;
          remainingPendingMoves.push(m);
        }
        // Detect concurrent round-trip return (e.g., soft-delete -> in-flight sync -> restore, or rename A->B->A)
        // where workspaceStore collapsed the chained move out of sync_meta before updateRef finished.
        for (const pushed of toPushMove) {
          if (seenPushedOrigins.has(pushed.fromRelPath)) continue;
          const originOwner = owningMainRelPath(pushed.fromRelPath);
          const targetOwner = owningMainRelPath(pushed.toRelPath);
          const hasOriginOwner = originOwner ? Boolean(await deps.store.getFile(originOwner)) : false;
          const hasTargetOwner = targetOwner ? Boolean(await deps.store.getFile(targetOwner)) : false;
          const hasLocalOriginAsset = Boolean(await deps.store.getFile(pushed.fromRelPath));
          if (hasOriginOwner && !hasTargetOwner && !hasLocalOriginAsset) {
            remainingPendingMoves.push({
              fromRelPath: pushed.toRelPath,
              toRelPath: pushed.fromRelPath,
              remoteSha: pushed.sha,
            });
          }
        }
        await deps.store.putSyncMeta({
          lastCommitSha: finalCommitSha,
          lastSyncAt: new Date().toISOString(),
          conflicts: [],
          ...(remainingPendingMoves.length > 0 ? { pendingMediaMoves: remainingPendingMoves } : {}),
        });
        syncing = false;
        const doneState = await buildState("idle");
        emitState(doneState);
        return doneState;
      }

      throw new Error("Xung đột đồng bộ liên tiếp, vui lòng thử lại.");
    } catch (err) {
      syncing = false;
      const msg = err instanceof Error ? err.message : "Đồng bộ GitHub thất bại";
      lastError = msg;
      const isOffline =
        typeof navigator !== "undefined" && navigator.onLine === false;
      const errState = await buildState(isOffline ? "offline" : "error");
      emitState(errState);
      return errState;
    }
  }

  async function getConflictDiff(path: string): Promise<ConflictDiffView> {
    const { repo } = getRepoAndBranch();
    const meta = await deps.store.getSyncMeta();
    const conflict = meta.conflicts.find((c) => c.path === path);
    if (!conflict) throw new Error(`Không tìm thấy xung đột: ${path}`);
    const localFile = await deps.store.getFile(path);
    const localText = localFile ? dec.decode(localFile.bytes) : "";
    const remoteBytes = conflict.remoteSha
      ? await deps.api.getBlobBytes(repo, conflict.remoteSha)
      : new Uint8Array();
    const remoteText = dec.decode(remoteBytes);
    const diff = computeLineDiff(remoteText, localText);
    return {
      path,
      title: conflict.title,
      localText,
      remoteText,
      diff,
      stats: diffStats(diff),
    };
  }

  async function resolveSyncConflict(
    path: string,
    resolution: SyncConflictResolution
  ): Promise<SyncState> {
    const { repo } = getRepoAndBranch();
    const meta = await deps.store.getSyncMeta();
    const conflict = meta.conflicts.find((c) => c.path === path);
    if (!conflict) return buildState();

    if (resolution === "reload") {
      if (conflict.remoteSha) {
        const bytes = await deps.api.getBlobBytes(repo, conflict.remoteSha);
        await deps.store.putFile(path, bytes, conflict.remoteSha);
        await deps.store.putBaseline({
          relPath: path,
          baseSha: conflict.remoteSha,
          remoteSha: conflict.remoteSha,
        });
      } else {
        await deps.store.deleteFile(path);
        await deps.store.deleteBaseline(path);
      }
    } else if (resolution === "overwrite") {
      if (conflict.remoteSha) {
        await deps.store.putBaseline({
          relPath: path,
          baseSha: conflict.remoteSha,
          remoteSha: conflict.remoteSha,
        });
      } else {
        // Remote deleted the file; remove baseline so local version cleanly pushes as upsert.
        await deps.store.deleteBaseline(path);
      }
    } else if (resolution === "duplicate") {
      const localFile = await deps.store.getFile(path);
      if (localFile && path.endsWith("/main.md")) {
        try {
          const parsed = parseMain(dec.decode(localFile.bytes));
          const dupId = newShortId();
          const dupTitle = `${parsed.meta.title} (Bản sao xung đột)`;
          const dupFolder = pageFolder(dupTitle, dupId);
          const dupMd = stringifyMain(
            { ...parsed.meta, id: dupId, title: dupTitle, updated: new Date().toISOString() },
            parsed.body
          );
          await deps.store.putFile(`pages/${dupFolder}/main.md`, enc.encode(dupMd));
        } catch {
          // If unparseable, preserve remote below anyway.
        }
      } else if (localFile && path.startsWith("tasks/") && path.endsWith(".md")) {
        try {
          const parsed = parseTask(dec.decode(localFile.bytes));
          const dupId = newShortId();
          const dupTitle = `${parsed.meta.title} (Bản sao xung đột)`;
          const dupFile = taskFileName(dupTitle, dupId);
          const dupMd = stringifyTask(
            { ...parsed.meta, id: dupId, title: dupTitle, updated: new Date().toISOString() },
            parsed.notes
          );
          await deps.store.putFile(`tasks/${dupFile}`, enc.encode(dupMd));
        } catch {
          // If unparseable, preserve remote below anyway.
        }
      }
      if (conflict.remoteSha) {
        const bytes = await deps.api.getBlobBytes(repo, conflict.remoteSha);
        await deps.store.putFile(path, bytes, conflict.remoteSha);
        await deps.store.putBaseline({
          relPath: path,
          baseSha: conflict.remoteSha,
          remoteSha: conflict.remoteSha,
        });
      } else {
        await deps.store.deleteFile(path);
        await deps.store.deleteBaseline(path);
      }
    }

    const remaining = meta.conflicts.filter((c) => c.path !== path);
    await deps.store.putSyncMeta({ ...meta, conflicts: remaining });
    deps.store.emitEvent("onPagesChanged", { reason: "sync", touchedIds: [] });
    deps.store.emitEvent("onTasksChanged", undefined);
    if (remaining.length === 0) {
      return syncNow();
    }
    const s = await buildState("conflict");
    emitState(s);
    return s;
  }

  async function listPageVersions(pageId: string, limit = 25): Promise<PageVersionEntry[]> {
    const { repo, branch } = getRepoAndBranch();
    if (!repo) return [];
    await deps.store.listPages();
    const folder = deps.store.getPageFolderSync(pageId);
    if (!folder) return [];
    return deps.api.listPathCommits(repo, branch, `pages/${folder}/main.md`, limit);
  }

  async function getPageVersionDiff(pageId: string, commitSha: string): Promise<PageVersionDiffView> {
    const { repo } = getRepoAndBranch();
    const current = await deps.store.getPage(pageId);
    const folder = deps.store.getPageFolderSync(pageId);
    if (!folder) throw new Error("Không tìm thấy thư mục trang");
    const relPath = `pages/${folder}/main.md`;
    const oldRaw = await deps.api.getFileAtCommit(repo, relPath, commitSha);
    const parsedOld = parseMain(oldRaw);
    const diff = computeLineDiff(parsedOld.body, current.body);
    return {
      commitSha,
      path: relPath,
      versionTitle: parsedOld.meta.title,
      versionBody: parsedOld.body,
      currentTitle: current.meta.title,
      currentBody: current.body,
      diff,
      stats: diffStats(diff),
    };
  }

  async function restorePageVersion(pageId: string, commitSha: string): Promise<PageDetail> {
    const view = await getPageVersionDiff(pageId, commitSha);
    await deps.store.updatePage(pageId, {
      title: view.versionTitle,
      body: view.versionBody,
    });
    return deps.store.getPage(pageId);
  }

  function scheduleDebouncedSync() {
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    const cfg = deps.settings.getSyncConfig();
    if (!cfg.enabled || !cfg.repo) return;
    const ms = Math.max(10, cfg.autoSyncSec) * 1000;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void syncNow();
    }, ms);
  }

  deps.store.setMutationListener(() => {
    void buildState().then(emitState);
    scheduleDebouncedSync();
  });

  return {
    getSyncState: () => buildState(),
    syncNow,
    resolveSyncConflict,
    getConflictDiff,
    listPageVersions,
    getPageVersionDiff,
    restorePageVersion,
    scheduleDebouncedSync,
    async hasUnsyncedChanges() {
      return syncing || (await computeDirtyPaths()).length > 0;
    },
    async getDirtyCount() {
      return (await computeDirtyPaths()).length;
    },
    isSyncing: () => syncing,
    dispose() {
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      deps.store.setMutationListener(null);
    },
  };
}
