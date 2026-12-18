import { mediaContentType } from "@/lib/media/shared";
import type { PageAssetInfo, UnusedAssetItem } from "@/src/client/MizeClient";
import { extractAssetRefs, newShortId, slugify } from "./domain/text";
import type { WorkspaceStore } from "./storage/workspaceStore";

export interface RepoRef {
  owner: string;
  repo: string;
  branch: string;
}

export interface WebMediaManager {
  saveMedia(input: {
    pageId: string;
    filename: string;
    mime: string;
    base64: string;
  }): Promise<{ path: string }>;
  scanUnusedMedia(): Promise<{ items: UnusedAssetItem[]; totalBytes: number }>;
  deleteUnusedMedia(
    items: { pageId: string; fileName: string }[]
  ): Promise<{ deletedCount: number; freedBytes: number }>;
  listPageAssets(pageId: string): Promise<PageAssetInfo[]>;
  mediaUrl(pageId: string, assetName: string): string;
  toDisplayBody(body: string, pageId: string): string;
  toStoredBody(body: string, pageId: string): string;
  readAssetBytes(pageId: string, assetName: string): Promise<{ bytes: Uint8Array; mime: string } | null>;
  hydrateLocalObjectUrls(): Promise<void>;
  revokeAllObjectUrls(): void;
  bumpMediaAuthRevision(): number;
}

function base64ToUint8Array(b64: string): Uint8Array {
  const clean = b64.includes(",") ? b64.split(",").pop() ?? "" : b64;
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function sanitizeAssetFilename(rawName: string, mime: string): string {
  const clean = rawName.split(/[\\/]/).pop() ?? "image";
  const dot = clean.lastIndexOf(".");
  const stem = slugify(dot > 0 ? clean.slice(0, dot) : clean).slice(0, 40);
  const rawExt = dot > 0 ? clean.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, "") : "";
  const mimeExt = mime.split("/")[1]?.split(";")[0]?.toLowerCase().replace("jpeg", "jpg") ?? "png";
  const ext = rawExt || mimeExt || "png";
  return `${stem}-${newShortId()}.${ext}`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function createWebMediaManager(deps: {
  store: WorkspaceStore;
  getRepoRef: () => RepoRef | null;
  fetchRemoteMedia?: (url: string) => Promise<Response>;
}): WebMediaManager {
  const objectUrlByRelPath = new Map<string, string>();
  const assetNameByObjectUrl = new Map<string, string>();
  const emittedProxyPrefixesByPageId = new Map<string, Set<string>>();
  let authRevision = 0;

  function recordEmittedProxyPrefix(pageId: string, resolvedRelPath: string): void {
    const idx = resolvedRelPath.lastIndexOf("/assets/");
    if (idx <= 0) return;
    const relPrefix = resolvedRelPath.slice(0, idx + "/assets/".length);
    let set = emittedProxyPrefixesByPageId.get(pageId);
    if (!set) {
      set = new Set<string>();
      emittedProxyPrefixesByPageId.set(pageId, set);
    }
    set.add(relPrefix);
  }

  function cacheObjectUrl(relPath: string, assetName: string, bytes: Uint8Array, mime: string): string | null {
    if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
      return null;
    }
    const existing = objectUrlByRelPath.get(relPath);
    if (existing) return existing;
    const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
    copy.set(bytes);
    const url = URL.createObjectURL(new Blob([copy], { type: mime }));
    objectUrlByRelPath.set(relPath, url);
    assetNameByObjectUrl.set(url, assetName);
    return url;
  }

  function proxyUrlFor(folder: string, assetName: string, pageId?: string): string {
    const ref = deps.getRepoRef();
    if (!ref) return `./assets/${encodeURIComponent(assetName)}`;
    const targetRelPath = `pages/${folder}/assets/${assetName}`;
    const resolvedRelPath = deps.store.getPendingMediaMoveOriginSync(targetRelPath) ?? targetRelPath;
    if (pageId) {
      recordEmittedProxyPrefix(pageId, resolvedRelPath);
    }
    const encodedPath = resolvedRelPath
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    const base = `/api/media/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}/${encodeURIComponent(ref.branch)}/${encodedPath}`;
    return authRevision > 0 ? `${base}?rev=${authRevision}` : base;
  }

  function mediaUrl(pageId: string, assetName: string): string {
    const folder = deps.store.getPageFolderSync(pageId);
    if (folder) {
      const relPath = `pages/${folder}/assets/${assetName}`;
      const localUrl = objectUrlByRelPath.get(relPath);
      if (localUrl) return localUrl;
      return proxyUrlFor(folder, assetName, pageId);
    }
    return `./assets/${encodeURIComponent(assetName)}`;
  }

  return {
    async saveMedia({ pageId, filename, mime, base64 }) {
      const page = await deps.store.getPage(pageId);
      const folder = deps.store.getPageFolderSync(page.meta.id);
      if (!folder) throw new Error(`Không tìm thấy thư mục trang: ${pageId}`);
      const bytes = base64ToUint8Array(base64);
      const safeName = sanitizeAssetFilename(filename, mime);
      const relPath = `pages/${folder}/assets/${safeName}`;
      await deps.store.putFile(relPath, bytes);
      cacheObjectUrl(relPath, safeName, bytes, mime || mediaContentType(safeName));
      return { path: `./assets/${safeName}` };
    },

    async listPageAssets(pageId) {
      const detail = await deps.store.getPage(pageId);
      const folder = deps.store.getPageFolderSync(pageId);
      if (!folder) return [];
      const refs = extractAssetRefs(detail.body);
      const refMap = new Map(refs.map((r) => [r.fileName, r]));
      const files = await deps.store.listSyncedFiles();
      const baselines = await deps.store.getBaselines();
      const pendingMoves = await deps.store.getPendingMediaMoves();
      const prefix = `pages/${folder}/assets/`;
      const byName = new Map<string, PageAssetInfo>();
      for (const f of files) {
        if (!f.relPath.startsWith(prefix)) continue;
        const fileName = f.relPath.slice(prefix.length);
        if (!fileName || fileName.includes("/")) continue;
        const ref = refMap.get(fileName);
        byName.set(fileName, {
          fileName,
          relPath: `./assets/${fileName}`,
          mime: mediaContentType(fileName),
          sizeBytes: f.bytes.byteLength,
          referenced: Boolean(ref),
          ...(ref?.alt ? { alt: ref.alt } : {}),
        });
      }
      const addLazyRemoteAsset = (relPath: string) => {
        if (!relPath.startsWith(prefix)) return;
        const fileName = relPath.slice(prefix.length);
        if (!fileName || fileName.includes("/") || byName.has(fileName)) return;
        const ref = refMap.get(fileName);
        byName.set(fileName, {
          fileName,
          relPath: `./assets/${fileName}`,
          mime: mediaContentType(fileName),
          sizeBytes: 0,
          referenced: Boolean(ref),
          ...(ref?.alt ? { alt: ref.alt } : {}),
        });
      };
      baselines.forEach((_b, relPath) => addLazyRemoteAsset(relPath));
      for (const move of pendingMoves) {
        addLazyRemoteAsset(move.toRelPath);
      }
      return Array.from(byName.values());
    },

    async scanUnusedMedia() {
      const index = await deps.store.listPages();
      const files = await deps.store.listSyncedFiles();
      const pageByFolder = new Map(index.pages.map((p) => [p.folder, p]));
      const refsByFolder = new Map<string, Set<string>>();

      for (const p of index.pages) {
        try {
          const detail = await deps.store.getPage(p.id);
          refsByFolder.set(p.folder, new Set(extractAssetRefs(detail.body).map((r) => r.fileName)));
        } catch {
          refsByFolder.set(p.folder, new Set());
        }
      }

      const items: UnusedAssetItem[] = [];
      let totalBytes = 0;
      for (const f of files) {
        const segs = f.relPath.split("/");
        if (segs.length !== 4 || segs[0] !== "pages" || segs[2] !== "assets") continue;
        const folder = segs[1];
        const fileName = segs[3];
        const page = pageByFolder.get(folder);
        if (!page) continue;
        const used = refsByFolder.get(folder);
        if (used && used.has(fileName)) continue;
        items.push({
          pageId: page.id,
          pageTitle: page.title,
          folder,
          fileName,
          sizeBytes: f.bytes.byteLength,
        });
        totalBytes += f.bytes.byteLength;
      }
      return { items, totalBytes };
    },

    async deleteUnusedMedia(items) {
      let deletedCount = 0;
      let freedBytes = 0;
      for (const item of items) {
        const folder = deps.store.getPageFolderSync(item.pageId);
        if (!folder) continue;
        const relPath = `pages/${folder}/assets/${item.fileName}`;
        const existing = await deps.store.getFile(relPath);
        if (!existing) continue;
        freedBytes += existing.bytes.byteLength;
        deletedCount += 1;
        await deps.store.deleteFile(relPath);
        const objUrl = objectUrlByRelPath.get(relPath);
        if (objUrl) {
          objectUrlByRelPath.delete(relPath);
          assetNameByObjectUrl.delete(objUrl);
          if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
            URL.revokeObjectURL(objUrl);
          }
        }
      }
      return { deletedCount, freedBytes };
    },

    mediaUrl,

    toDisplayBody(body, pageId) {
      return body.replace(
        /(\]\(|\b(?:src|href)=["'])\.?\/?assets\/([^)"'\s?#]+)(["')]?)/gi,
        (_m, prefix: string, rawName: string, suffix: string) => {
          let name = rawName;
          try {
            name = decodeURIComponent(rawName);
          } catch {
            // Keep raw name on malformed URI encoding.
          }
          return `${prefix}${mediaUrl(pageId, name)}${suffix}`;
        }
      );
    },

    toStoredBody(body, pageId) {
      let out = body;
      assetNameByObjectUrl.forEach((assetName, objUrl) => {
        if (out.includes(objUrl)) {
          out = out.split(objUrl).join(`./assets/${assetName}`);
        }
      });
      const folder = deps.store.getPageFolderSync(pageId);
      const ref = deps.getRepoRef();
      if (ref) {
        const repoBase = `/api/media/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}/${encodeURIComponent(ref.branch)}/`;
        const prefixSet = new Set<string>();
        if (folder) {
          prefixSet.add(`pages/${folder}/assets/`);
          for (const p of deps.store.listPendingMediaMoveOriginPrefixesSync(folder)) {
            prefixSet.add(p);
          }
        }
        const emitted = emittedProxyPrefixesByPageId.get(pageId);
        if (emitted) {
          emitted.forEach((p) => prefixSet.add(p));
        }
        for (const relPrefix of Array.from(prefixSet)) {
          const encodedPrefix = `${repoBase}${relPrefix
            .split("/")
            .map((seg) => encodeURIComponent(seg))
            .join("/")}`;
          const re = new RegExp(
            `${escapeRegExp(encodedPrefix)}([^)"'\\s?#]+)(?:\\?[^)"'\\s#]*)?`,
            "g"
          );
          out = out.replace(re, (_m, encodedName: string) => {
            let decoded = encodedName;
            try {
              decoded = decodeURIComponent(encodedName);
            } catch {
              // Keep raw name on malformed URI encoding.
            }
            return `./assets/${decoded}`;
          });
        }
      }
      return out;
    },

    async readAssetBytes(pageId, assetName) {
      await deps.store.listPages();
      const folder = deps.store.getPageFolderSync(pageId);
      if (!folder) return null;
      const relPath = `pages/${folder}/assets/${assetName}`;
      const local = await deps.store.getFile(relPath);
      if (local && local.bytes.byteLength > 0) {
        const mime = mediaContentType(assetName);
        cacheObjectUrl(relPath, assetName, local.bytes, mime);
        return { bytes: local.bytes, mime };
      }
      if (!deps.fetchRemoteMedia) return null;
      const url = proxyUrlFor(folder, assetName);
      if (!url.startsWith("/api/media/")) return null;
      const res = await deps.fetchRemoteMedia(url);
      if (!res.ok) return null;
      const bytes = new Uint8Array(await res.arrayBuffer());
      const mime = res.headers.get("Content-Type") || mediaContentType(assetName);
      cacheObjectUrl(relPath, assetName, bytes, mime);
      return { bytes, mime };
    },

    async hydrateLocalObjectUrls() {
      const files = await deps.store.listSyncedFiles();
      for (const f of files) {
        if (!f.bytes || f.bytes.byteLength === 0) continue;
        const segs = f.relPath.split("/");
        if (segs.length !== 4 || segs[0] !== "pages" || segs[2] !== "assets") continue;
        const assetName = segs[3];
        if (!assetName) continue;
        cacheObjectUrl(f.relPath, assetName, f.bytes, mediaContentType(assetName));
      }
    },

    revokeAllObjectUrls() {
      if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        objectUrlByRelPath.forEach((url) => URL.revokeObjectURL(url));
      }
      objectUrlByRelPath.clear();
      assetNameByObjectUrl.clear();
      emittedProxyPrefixesByPageId.clear();
    },

    bumpMediaAuthRevision() {
      authRevision += 1;
      return authRevision;
    },
  };
}
