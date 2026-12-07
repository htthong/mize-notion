import { describe, expect, it } from "vitest";
import { stringifyMain } from "../src/client/web/domain/frontmatter";
import { gitBlobSha1 } from "../src/client/web/domain/gitSha";
import { createWebMediaManager } from "../src/client/web/media";
import { createMemoryKVStore } from "../src/client/web/storage/idb";
import { createWebSettingsStore } from "../src/client/web/storage/settingsStore";
import { createWorkspaceStore } from "../src/client/web/storage/workspaceStore";
import { createGithubProxyApi } from "../src/client/web/sync/githubProxyApi";
import { createWebSyncEngine } from "../src/client/web/sync/syncEngine";

function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 1) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Stateful in-memory GitHub Git Data API mock that maintains actual remote blobs & tree state
 * across multiple syncNow() cycles so delete/restore/rename sync bugs cannot hide.
 */
function createStatefulGithubMock(initialFiles: Record<string, Uint8Array>) {
  const blobs = new Map<string, Uint8Array>();
  const tree = new Map<string, string>(); // relPath -> sha
  const commits = new Map<string, { treeSha: string; message: string }>();
  const trees = new Map<string, Map<string, string>>();
  let headSha = "commit_0";
  let seq = 1;

  const initPromise = (async () => {
    for (const [path, bytes] of Object.entries(initialFiles)) {
      const sha = await gitBlobSha1(path, bytes);
      blobs.set(sha, bytes);
      tree.set(path, sha);
    }
    trees.set("tree_0", new Map(tree));
    commits.set(headSha, { treeSha: "tree_0", message: "init" });
  })();

  let pendingTree: Map<string, string> | null = null;
  let pendingTreeSha = "";
  let pendingCommitSha = "";
  let pendingCommitMsg = "";

  const api = createGithubProxyApi(async (url, init) => {
    await initPromise;

    if (url.includes("/git/ref/heads/main")) {
      return new Response(JSON.stringify({ object: { sha: headSha } }), { status: 200 });
    }
    if (url.includes("/git/commits/") && (!init?.method || init.method === "GET")) {
      const sha = url.split("/git/commits/")[1].split("?")[0];
      const c = commits.get(sha);
      if (!c) return new Response("missing commit", { status: 404 });
      return new Response(JSON.stringify({ sha, tree: { sha: c.treeSha } }), { status: 200 });
    }
    if (url.includes("/git/trees/") && (!init?.method || init.method === "GET")) {
      const sha = url.split("/git/trees/")[1].split("?")[0];
      const t = trees.get(sha);
      if (!t) return new Response("missing tree", { status: 404 });
      const entries = Array.from(t.entries()).map(([path, blobSha]) => ({
        path,
        type: "blob",
        sha: blobSha,
        mode: "100644",
      }));
      return new Response(JSON.stringify({ sha, truncated: false, tree: entries }), { status: 200 });
    }
    if (url.includes("/git/blobs/") && (!init?.method || init.method === "GET")) {
      const sha = url.split("/git/blobs/")[1].split("?")[0];
      const data = blobs.get(sha);
      if (!data) return new Response("missing blob", { status: 404 });
      return new Response(
        JSON.stringify({ sha, encoding: "base64", content: bytesToBase64(data) }),
        { status: 200 }
      );
    }
    if (url.endsWith("/git/blobs") && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { content: string; encoding?: string };
      const bytes =
        body.encoding === "base64" ? base64ToBytes(body.content) : new TextEncoder().encode(body.content);
      const sha = await gitBlobSha1("file.bin", bytes);
      blobs.set(sha, bytes);
      return new Response(JSON.stringify({ sha }), { status: 201 });
    }
    if (url.endsWith("/git/trees") && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as {
        base_tree: string;
        tree: Array<{ path: string; sha: string | null }>;
      };
      const base = trees.get(body.base_tree) ?? new Map<string, string>();
      const next = new Map(base);
      for (const item of body.tree) {
        if (item.sha === null) next.delete(item.path);
        else next.set(item.path, item.sha);
      }
      pendingTree = next;
      pendingTreeSha = `tree_${seq++}`;
      trees.set(pendingTreeSha, next);
      return new Response(JSON.stringify({ sha: pendingTreeSha }), { status: 201 });
    }
    if (url.endsWith("/git/commits") && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { message: string; tree: string };
      pendingCommitSha = `commit_${seq++}`;
      pendingCommitMsg = body.message;
      commits.set(pendingCommitSha, { treeSha: body.tree, message: pendingCommitMsg });
      return new Response(JSON.stringify({ sha: pendingCommitSha }), { status: 201 });
    }
    if (url.includes("/git/refs/heads/main") && init?.method === "PATCH") {
      const body = JSON.parse(String(init.body)) as { sha: string };
      headSha = body.sha;
      if (pendingTree) {
        tree.clear();
        pendingTree.forEach((v, k) => tree.set(k, v));
      }
      return new Response(JSON.stringify({ object: { sha: headSha } }), { status: 200 });
    }
    return new Response(`unexpected ${init?.method ?? "GET"} ${url}`, { status: 404 });
  });

  return {
    api,
    remotePaths: () => Array.from(tree.keys()).sort(),
    hasRemotePath: (p: string) => tree.has(p),
  };
}

describe("WebSyncEngine page deletion, restore, rename, lazy media, and noSync trash", () => {
  it("propagates soft-delete, restore, and permanent delete to GitHub without resurrecting deleted pages", async () => {
    const noteMd = stringifyMain(
      {
        id: "p1a2",
        title: "Ghi chú cần xóa",
        parentId: "root",
        created: "2026-12-01T00:00:00.000Z",
        updated: "2026-12-01T00:00:00.000Z",
        noSync: false,
        isTemplate: false,
      },
      "Nội dung thử nghiệm\n"
    );
    const mock = createStatefulGithubMock({
      "pages/ghi-chu-can-xoa_p1a2/main.md": new TextEncoder().encode(noteMd),
    });

    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");
    const settings = createWebSettingsStore(undefined, { repo: "htthong/mize-notes", branch: "main" });
    const engine = createWebSyncEngine({ store, settings, api: mock.api });

    // Initial pull brings remote page into local IndexedDB
    const s1 = await engine.syncNow();
    expect(s1.status).toBe("idle");
    expect((await store.listPages()).pages.map((p) => p.id)).toEqual(["p1a2"]);

    // Soft-delete moves page into .trash/ locally and deletes pages/<folder>/main.md on GitHub
    await store.deletePage("p1a2", false);
    const s2 = await engine.syncNow();
    expect(s2.status).toBe("idle");
    expect((await store.listPages()).pages).toHaveLength(0);
    expect((await store.listPages()).trash.map((t) => t.id)).toEqual(["p1a2"]);
    expect(mock.hasRemotePath("pages/ghi-chu-can-xoa_p1a2/main.md")).toBe(false);
    expect(mock.remotePaths().some((p) => p.startsWith(".trash/p1a2_") && p.endsWith("/main.md"))).toBe(true);
    expect(mock.remotePaths().some((p) => p.startsWith(".trash/p1a2_") && p.endsWith("/trash.json"))).toBe(true);

    // Restore moves page back out of .trash/ and deletes .trash/ copies on GitHub
    await store.restorePage("p1a2");
    const s3 = await engine.syncNow();
    expect(s3.status).toBe("idle");
    expect((await store.listPages()).pages.map((p) => p.id)).toEqual(["p1a2"]);
    expect((await store.listPages()).trash).toHaveLength(0);
    expect(mock.hasRemotePath("pages/ghi-chu-can-xoa_p1a2/main.md")).toBe(true);
    expect(mock.remotePaths().some((p) => p.startsWith(".trash/"))).toBe(false);

    // Soft-delete + permanent delete removes everything from both local and remote
    await store.deletePage("p1a2", false);
    await engine.syncNow();
    await store.deletePage("p1a2", true);
    const s4 = await engine.syncNow();
    expect(s4.status).toBe("idle");
    expect((await store.listPages()).pages).toHaveLength(0);
    expect((await store.listPages()).trash).toHaveLength(0);
    expect(mock.remotePaths()).toEqual([]);
  });

  it("propagates renameFolder without resurrecting the old folder on GitHub", async () => {
    const noteMd = stringifyMain(
      {
        id: "r9k2",
        title: "Tên cũ",
        parentId: "root",
        created: "2026-12-01T00:00:00.000Z",
        updated: "2026-12-01T00:00:00.000Z",
        noSync: false,
        isTemplate: false,
      },
      "Body\n"
    );
    const mock = createStatefulGithubMock({
      "pages/ten-cu_r9k2/main.md": new TextEncoder().encode(noteMd),
    });

    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");
    const settings = createWebSettingsStore(undefined, { repo: "htthong/mize-notes", branch: "main" });
    const engine = createWebSyncEngine({ store, settings, api: mock.api });

    await engine.syncNow();
    await store.updatePage("r9k2", { title: "Tên mới", renameFolder: true });
    const s2 = await engine.syncNow();
    expect(s2.status).toBe("idle");
    expect(mock.hasRemotePath("pages/ten-cu_r9k2/main.md")).toBe(false);
    expect(mock.hasRemotePath("pages/ten-moi_r9k2/main.md")).toBe(true);
    expect((await store.listPages()).pages.map((p) => p.folder)).toEqual(["ten-moi_r9k2"]);
  });

  it("deletes un-downloaded lazy remote media when its owning page is deleted, while keeping live pages' lazy media", async () => {
    const p1Md = stringifyMain(
      {
        id: "m1a1",
        title: "Trang có ảnh",
        parentId: "root",
        created: "2026-12-01T00:00:00.000Z",
        updated: "2026-12-01T00:00:00.000Z",
        noSync: false,
        isTemplate: false,
      },
      "![pic](./assets/photo.png)\n"
    );
    const p2Md = stringifyMain(
      {
        id: "m2b2",
        title: "Trang giữ lại",
        parentId: "root",
        created: "2026-12-01T00:00:00.000Z",
        updated: "2026-12-01T00:00:00.000Z",
        noSync: false,
        isTemplate: false,
      },
      "![keep](./assets/keep.png)\n"
    );
    const mock = createStatefulGithubMock({
      "pages/trang-co-anh_m1a1/main.md": new TextEncoder().encode(p1Md),
      "pages/trang-co-anh_m1a1/assets/photo.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      "pages/trang-giu-lai_m2b2/main.md": new TextEncoder().encode(p2Md),
      "pages/trang-giu-lai_m2b2/assets/keep.png": new Uint8Array([0x89, 0x50, 0x4e, 0x48]),
    });

    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");
    const settings = createWebSettingsStore(undefined, { repo: "htthong/mize-notes", branch: "main" });
    const engine = createWebSyncEngine({ store, settings, api: mock.api });

    await engine.syncNow();
    expect(await engine.getDirtyCount()).toBe(0);

    // Delete p1 permanently (its lazy photo.png was never downloaded to IndexedDB)
    await store.deletePage("m1a1", true);
    expect(await engine.getDirtyCount()).toBe(2);

    const s2 = await engine.syncNow();
    expect(s2.status).toBe("idle");
    expect(mock.hasRemotePath("pages/trang-co-anh_m1a1/main.md")).toBe(false);
    expect(mock.hasRemotePath("pages/trang-co-anh_m1a1/assets/photo.png")).toBe(false);
    // Live page's lazy media MUST remain intact on GitHub
    expect(mock.hasRemotePath("pages/trang-giu-lai_m2b2/main.md")).toBe(true);
    expect(mock.hasRemotePath("pages/trang-giu-lai_m2b2/assets/keep.png")).toBe(true);
  });

  it("excludes noSync pages even after soft-deleting them into .trash/", async () => {
    const mock = createStatefulGithubMock({});
    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");
    const settings = createWebSettingsStore(undefined, { repo: "htthong/mize-notes", branch: "main" });
    const engine = createWebSyncEngine({ store, settings, api: mock.api });

    const priv = await store.createPage("Bí mật riêng", "root");
    await store.updatePage(priv.id, { noSync: true, body: "Không được sync\n" });
    await store.deletePage(priv.id, false);

    expect(await engine.getDirtyCount()).toBe(0);
    const s = await engine.syncNow();
    expect(s.status).toBe("idle");
    expect(mock.remotePaths()).toEqual([]);
  });

  it("preserves un-downloaded lazy remote media on GitHub across soft-delete -> sync -> restore -> sync", async () => {
    const md = stringifyMain(
      {
        id: "l1a1",
        title: "Trang có ảnh lazy",
        parentId: "root",
        created: "2026-12-01T00:00:00.000Z",
        updated: "2026-12-01T00:00:00.000Z",
        noSync: false,
        isTemplate: false,
      },
      "![pic](./assets/photo.png)\n"
    );
    const mock = createStatefulGithubMock({
      "pages/trang-co-anh-lazy_l1a1/main.md": new TextEncoder().encode(md),
      "pages/trang-co-anh-lazy_l1a1/assets/photo.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01]),
    });

    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");
    const settings = createWebSettingsStore(undefined, { repo: "htthong/mize-notes", branch: "main" });
    const engine = createWebSyncEngine({ store, settings, api: mock.api });

    await engine.syncNow();
    expect(await engine.getDirtyCount()).toBe(0);

    // Soft-delete -> sync moves lazy photo.png into .trash/<folder>/assets/photo.png on GitHub
    await store.deletePage("l1a1", false);
    const s1 = await engine.syncNow();
    expect(s1.status).toBe("idle");
    expect(await engine.getDirtyCount()).toBe(0);
    expect(mock.hasRemotePath("pages/trang-co-anh-lazy_l1a1/assets/photo.png")).toBe(false);
    expect(
      mock.remotePaths().some((p) => p.startsWith(".trash/l1a1_") && p.endsWith("/assets/photo.png"))
    ).toBe(true);

    // Restore -> sync moves lazy photo.png back into pages/.../assets/photo.png on GitHub
    await store.restorePage("l1a1");
    const s2 = await engine.syncNow();
    expect(s2.status).toBe("idle");
    expect(await engine.getDirtyCount()).toBe(0);
    expect(mock.hasRemotePath("pages/trang-co-anh-lazy_l1a1/assets/photo.png")).toBe(true);
    expect(mock.remotePaths().some((p) => p.startsWith(".trash/"))).toBe(false);
  });

  it("moves un-downloaded lazy remote media cleanly on renameFolder across repeated sync cycles without 404 or data loss", async () => {
    const md = stringifyMain(
      {
        id: "l2b2",
        title: "Tên cũ",
        parentId: "root",
        created: "2026-12-01T00:00:00.000Z",
        updated: "2026-12-01T00:00:00.000Z",
        noSync: false,
        isTemplate: false,
      },
      "![chart](./assets/chart.png)\n"
    );
    const mock = createStatefulGithubMock({
      "pages/ten-cu_l2b2/main.md": new TextEncoder().encode(md),
      "pages/ten-cu_l2b2/assets/chart.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x02]),
    });

    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");
    const settings = createWebSettingsStore(undefined, { repo: "htthong/mize-notes", branch: "main" });
    const media = createWebMediaManager({
      store,
      getRepoRef: () => ({ owner: "htthong", repo: "mize-notes", branch: "main" }),
    });
    const engine = createWebSyncEngine({ store, settings, api: mock.api });

    await engine.syncNow();
    await store.updatePage("l2b2", { title: "Tên mới", renameFolder: true });

    // Before sync: listPageAssets still exposes chart.png and mediaUrl resolves from old synced remote path (no 404)
    const assetsBeforeSync = await media.listPageAssets("l2b2");
    expect(assetsBeforeSync.some((a) => a.fileName === "chart.png")).toBe(true);
    expect(media.mediaUrl("l2b2", "chart.png")).toContain("pages/ten-cu_l2b2/assets/chart.png");

    // Sync #1 moves chart.png on GitHub atomically and clears dirty count
    const s1 = await engine.syncNow();
    expect(s1.status).toBe("idle");
    expect(await engine.getDirtyCount()).toBe(0);
    expect(mock.hasRemotePath("pages/ten-cu_l2b2/assets/chart.png")).toBe(false);
    expect(mock.hasRemotePath("pages/ten-moi_l2b2/assets/chart.png")).toBe(true);
    expect(media.mediaUrl("l2b2", "chart.png")).toContain("pages/ten-moi_l2b2/assets/chart.png");

    // Sync #2 stays completely clean and MUST NOT delete the moved asset
    const s2 = await engine.syncNow();
    expect(s2.status).toBe("idle");
    expect(await engine.getDirtyCount()).toBe(0);
    expect(mock.hasRemotePath("pages/ten-moi_l2b2/assets/chart.png")).toBe(true);
  });

  it("drops pending lazy media move when soft-deleted page is permanently deleted before sync", async () => {
    const md = stringifyMain(
      {
        id: "l3c3",
        title: "Xóa luôn trước sync",
        parentId: "root",
        created: "2026-12-01T00:00:00.000Z",
        updated: "2026-12-01T00:00:00.000Z",
        noSync: false,
        isTemplate: false,
      },
      "![pic](./assets/gone.png)\n"
    );
    const mock = createStatefulGithubMock({
      "pages/xoa-luon-truoc-sync_l3c3/main.md": new TextEncoder().encode(md),
      "pages/xoa-luon-truoc-sync_l3c3/assets/gone.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x03]),
    });

    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");
    const settings = createWebSettingsStore(undefined, { repo: "htthong/mize-notes", branch: "main" });
    const engine = createWebSyncEngine({ store, settings, api: mock.api });

    await engine.syncNow();
    await store.deletePage("l3c3", false);
    await store.deletePage("l3c3", true);

    const s = await engine.syncNow();
    expect(s.status).toBe("idle");
    expect(await engine.getDirtyCount()).toBe(0);
    expect(mock.remotePaths()).toEqual([]);
  });

  it("rewrites emitted /api/media/.trash/... URLs back to ./assets/... in toStoredBody even after background sync clears pendingMediaMoves", async () => {
    const md = stringifyMain(
      {
        id: "r4d4",
        title: "Ảnh khôi phục",
        parentId: "root",
        created: "2026-12-01T00:00:00.000Z",
        updated: "2026-12-01T00:00:00.000Z",
        noSync: false,
        isTemplate: false,
      },
      "![pic](./assets/photo.png)\n"
    );
    const mock = createStatefulGithubMock({
      "pages/anh-khoi-phuc_r4d4/main.md": new TextEncoder().encode(md),
      "pages/anh-khoi-phuc_r4d4/assets/photo.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x04]),
    });

    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");
    const settings = createWebSettingsStore(undefined, { repo: "htthong/mize-notes", branch: "main" });
    const media = createWebMediaManager({
      store,
      getRepoRef: () => ({ owner: "htthong", repo: "mize-notes", branch: "main" }),
    });
    const engine = createWebSyncEngine({ store, settings, api: mock.api });

    // Initial sync -> soft-delete -> sync moves photo into .trash/
    await engine.syncNow();
    await store.deletePage("r4d4", false);
    await engine.syncNow();

    // Restore opens page in Editor immediately BEFORE background sync finishes
    await store.restorePage("r4d4");
    const restoredDetail = await store.getPage("r4d4");
    const editorDisplayBody = media.toDisplayBody(restoredDetail.body, "r4d4");
    expect(editorDisplayBody).toContain("/api/media/htthong/mize-notes/main/.trash/");

    // Background sync runs and clears pendingMediaMoves
    const s = await engine.syncNow();
    expect(s.status).toBe("idle");
    expect(await store.getPendingMediaMoves()).toEqual([]);

    // User edits the still-open page -> toStoredBody MUST still rewrite old .trash proxy URL back to ./assets/photo.png!
    const storedAfterEdit = media.toStoredBody(`${editorDisplayBody}\nDòng mới`, "r4d4");
    expect(storedAfterEdit).toBe("![pic](./assets/photo.png)\n\nDòng mới");
    expect(storedAfterEdit).not.toContain("/api/media/");
  });

  it("rebases concurrently chained pendingMediaMoves when a folder moves while syncNow is in flight", async () => {
    const md = stringifyMain(
      {
        id: "c5e5",
        title: "Gốc",
        parentId: "root",
        created: "2026-12-01T00:00:00.000Z",
        updated: "2026-12-01T00:00:00.000Z",
        noSync: false,
        isTemplate: false,
      },
      "![pic](./assets/img.png)\n"
    );
    const mock = createStatefulGithubMock({
      "pages/goc_c5e5/main.md": new TextEncoder().encode(md),
      "pages/goc_c5e5/assets/img.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x05]),
    });

    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");
    const settings = createWebSettingsStore(undefined, { repo: "htthong/mize-notes", branch: "main" });

    let triggerMidSyncMove: (() => Promise<void>) | null = null;
    const wrappedApi = {
      ...mock.api,
      async updateRef(repo: string, branch: string, sha: string) {
        if (triggerMidSyncMove) {
          const fn = triggerMidSyncMove;
          triggerMidSyncMove = null;
          await fn();
        }
        return mock.api.updateRef(repo, branch, sha);
      },
    };
    const engine = createWebSyncEngine({ store, settings, api: wrappedApi });

    // Initial sync pulls page + lazy baseline at pages/goc_c5e5/assets/img.png
    await engine.syncNow();

    // Local rename #1: goc -> giua
    await store.updatePage("c5e5", { title: "Giữa", renameFolder: true });

    // While sync #1 is in-flight (before updateRef returns), user soft-deletes page c5e5
    triggerMidSyncMove = async () => {
      await store.deletePage("c5e5", false);
    };

    const s1 = await engine.syncNow();
    expect(s1.status).toBe("idle");
    expect(mock.hasRemotePath("pages/giua_c5e5/assets/img.png")).toBe(true);

    // Next sync MUST move pages/giua_c5e5/assets/img.png into .trash/c5e5_*/assets/img.png instead of deleting it!
    const s2 = await engine.syncNow();
    expect(s2.status).toBe("idle");
    expect(mock.hasRemotePath("pages/giua_c5e5/assets/img.png")).toBe(false);
    expect(
      mock.remotePaths().some((p) => p.startsWith(".trash/c5e5_") && p.endsWith("/assets/img.png"))
    ).toBe(true);
  });

  it("preserves lazy remote media on concurrent round-trip restore during in-flight soft-delete sync", async () => {
    const md = stringifyMain(
      {
        id: "r6f6",
        title: "Khôi phục ngay",
        parentId: "root",
        created: "2026-12-01T00:00:00.000Z",
        updated: "2026-12-01T00:00:00.000Z",
        noSync: false,
        isTemplate: false,
      },
      "![pic](./assets/keep.png)\n"
    );
    const mock = createStatefulGithubMock({
      "pages/khoi-phuc-ngay_r6f6/main.md": new TextEncoder().encode(md),
      "pages/khoi-phuc-ngay_r6f6/assets/keep.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x06]),
    });

    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");
    const settings = createWebSettingsStore(undefined, { repo: "htthong/mize-notes", branch: "main" });

    let triggerMidSyncRestore: (() => Promise<void>) | null = null;
    const wrappedApi = {
      ...mock.api,
      async updateRef(repo: string, branch: string, sha: string) {
        if (triggerMidSyncRestore) {
          const fn = triggerMidSyncRestore;
          triggerMidSyncRestore = null;
          await fn();
        }
        return mock.api.updateRef(repo, branch, sha);
      },
    };
    const engine = createWebSyncEngine({ store, settings, api: wrappedApi });

    // Initial sync
    await engine.syncNow();

    // Soft-delete page -> queues pages/khoi-phuc-ngay_r6f6/assets/keep.png -> .trash/r6f6_*/assets/keep.png
    await store.deletePage("r6f6", false);

    // While soft-delete sync is in flight, user restores the page back to pages/khoi-phuc-ngay_r6f6/
    triggerMidSyncRestore = async () => {
      await store.restorePage("r6f6");
    };

    const s1 = await engine.syncNow();
    expect(s1.status).toBe("idle");
    expect(
      mock.remotePaths().some((p) => p.startsWith(".trash/r6f6_") && p.endsWith("/assets/keep.png"))
    ).toBe(true);

    // Sync #2 MUST reverse-move keep.png from .trash back to pages/khoi-phuc-ngay_r6f6/assets/keep.png!
    const s2 = await engine.syncNow();
    expect(s2.status).toBe("idle");
    expect(mock.hasRemotePath("pages/khoi-phuc-ngay_r6f6/assets/keep.png")).toBe(true);
    expect(mock.remotePaths().some((p) => p.startsWith(".trash/"))).toBe(false);
  });
});
