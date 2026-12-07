import { describe, expect, it } from "vitest";
import { stringifyMain } from "../src/client/web/domain/frontmatter";
import { gitBlobSha1 } from "../src/client/web/domain/gitSha";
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
});
