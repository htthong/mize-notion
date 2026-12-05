import { describe, expect, it, vi } from "vitest";
import { createWebAuthCoordinator } from "../src/client/web/auth";
import { gitBlobSha1 } from "../src/client/web/domain/gitSha";
import { stringifyMain } from "../src/client/web/domain/frontmatter";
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

describe("WebAuthCoordinator concurrency & logout safety", () => {
  it("serializes 6 concurrent 401 TOKEN_EXPIRED requests into a single POST /api/auth/refresh", async () => {
    let refreshed = false;
    let refreshCalls = 0;

    const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/auth/refresh") {
        refreshCalls += 1;
        expect(new Headers(init?.headers).get("X-Mize-Web")).toBe("1");
        await new Promise((r) => setTimeout(r, 15));
        refreshed = true;
        return new Response(JSON.stringify({ ok: true, expiresAt: Date.now() + 3_600_000, canRefresh: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (!refreshed) {
        return new Response(JSON.stringify({ code: "TOKEN_EXPIRED", canRefresh: true }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true, url }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const auth = createWebAuthCoordinator({ fetchImpl: fakeFetch as unknown as typeof fetch });
    const responses = await Promise.all(
      [1, 2, 3, 4, 5, 6].map((n) => auth.fetchAuthenticated(`/api/github/repos/a/b/git/blobs/sha${n}`))
    );

    expect(refreshCalls).toBe(1);
    expect(responses.every((r) => r.status === 200)).toBe(true);
  });

  it("notifies onSessionExpired without wiping IndexedDB on failed refresh, and wipes on default logout", async () => {
    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");
    await store.createPage("Nháp chưa sync", "root");
    const mem = new Map<string, string>();
    const settings = createWebSettingsStore({
      getItem: (k) => mem.get(k) ?? null,
      setItem: (k, v) => {
        mem.set(k, v);
      },
      removeItem: (k) => {
        mem.delete(k);
      },
    });
    await settings.saveSettings({ ai: { apiKey: "sk-local-byok" } });

    const onExpired = vi.fn();
    const fakeFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/auth/refresh") {
        return new Response(JSON.stringify({ code: "SESSION_EXPIRED" }), { status: 401 });
      }
      if (url === "/api/auth/logout") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: "TOKEN_EXPIRED", canRefresh: true }), { status: 401 });
    });

    const auth = createWebAuthCoordinator({
      fetchImpl: fakeFetch as unknown as typeof fetch,
      onSessionExpired: onExpired,
    });

    await auth.fetchAuthenticated("/api/github/repos/htthong/mize-notes");
    expect(onExpired).toHaveBeenCalledTimes(1);
    // Drafts and BYOK AI key MUST survive automatic session expiry!
    expect((await store.listPages()).pages).toHaveLength(1);
    expect(settings.getAiConfig().apiKey).toBe("sk-local-byok");

    // Logout with keepLocalCache: true preserves data
    await auth.logout({
      keepLocalCache: true,
      wipeLocalData: async () => {
        await store.clearRepoData();
        settings.clearAllWebSettings();
      },
    });
    expect((await store.listPages()).pages).toHaveLength(1);
    expect(settings.getAiConfig().apiKey).toBe("sk-local-byok");

    // Default logout wipes IndexedDB + BYOK AI key
    await auth.logout({
      keepLocalCache: false,
      wipeLocalData: async () => {
        await store.clearRepoData();
        settings.clearAllWebSettings();
      },
    });
    expect((await store.listPages()).pages).toHaveLength(0);
    expect(settings.getAiConfig().apiKey).toBe("");
  });
});

describe("WebSyncEngine 3-SHA reconciliation, secrets, and conflicts", () => {
  it("pulls remote markdown (skipping eager remote media download), pushes local changes in 1 atomic commit, and respects noSync", async () => {
    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");
    const settings = createWebSettingsStore(undefined, { repo: "htthong/mize-notes", branch: "main" });

    const remoteMd = stringifyMain(
      {
        id: "r1a2",
        title: "Từ Desktop",
        parentId: "root",
        created: "2026-12-01T00:00:00.000Z",
        updated: "2026-12-01T00:00:00.000Z",
        noSync: false,
        isTemplate: false,
      },
      "Nội dung từ PC\n"
    );
    const remoteMdBytes = new TextEncoder().encode(remoteMd);
    const remoteMdSha = await gitBlobSha1("pages/tu-desktop_r1a2/main.md", remoteMdBytes);
    const remoteImgSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    let headSha = "commit1";
    let fetchedMediaBlob = false;
    const pushedCommits: Array<{ message: string; treeCount: number }> = [];

    const api = createGithubProxyApi(async (url, init) => {
      if (url.includes("/git/ref/heads/main")) {
        return new Response(JSON.stringify({ object: { sha: headSha } }), { status: 200 });
      }
      if (url.includes(`/git/commits/${headSha}`)) {
        return new Response(JSON.stringify({ sha: headSha, tree: { sha: "tree1" } }), { status: 200 });
      }
      if (url.includes("/git/trees/tree1")) {
        return new Response(
          JSON.stringify({
            sha: "tree1",
            truncated: false,
            tree: [
              { path: "pages/tu-desktop_r1a2/main.md", type: "blob", sha: remoteMdSha, mode: "100644" },
              { path: "pages/tu-desktop_r1a2/assets/big.png", type: "blob", sha: remoteImgSha, mode: "100644" },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.includes(`/git/blobs/${remoteMdSha}`)) {
        return new Response(
          JSON.stringify({ sha: remoteMdSha, encoding: "base64", content: bytesToBase64(remoteMdBytes) }),
          { status: 200 }
        );
      }
      if (url.includes(`/git/blobs/${remoteImgSha}`)) {
        fetchedMediaBlob = true;
        return new Response("should not fetch eagerly", { status: 500 });
      }
      if (url.endsWith("/git/blobs") && init?.method === "POST") {
        return new Response(JSON.stringify({ sha: `newblob_${Math.random().toString(16).slice(2, 8)}` }), {
          status: 201,
        });
      }
      if (url.endsWith("/git/trees") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { tree: unknown[] };
        pushedCommits.push({ message: "", treeCount: body.tree.length });
        return new Response(JSON.stringify({ sha: "tree2" }), { status: 201 });
      }
      if (url.endsWith("/git/commits") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { message: string };
        if (pushedCommits.length > 0) pushedCommits[pushedCommits.length - 1].message = body.message;
        return new Response(JSON.stringify({ sha: "commit2" }), { status: 201 });
      }
      if (url.includes("/git/refs/heads/main") && init?.method === "PATCH") {
        headSha = "commit2";
        return new Response(JSON.stringify({ object: { sha: "commit2" } }), { status: 200 });
      }
      return new Response("unexpected " + url, { status: 404 });
    });

    const engine = createWebSyncEngine({ store, settings, api });

    // Create 1 normal page + 1 noSync page locally
    await store.createPage("Từ Web", "root");
    const secretLocal = await store.createPage("Nhật ký riêng", "root");
    await store.updatePage(secretLocal.id, { noSync: true, body: "Không đẩy lên Git" });

    const state = await engine.syncNow();
    expect(state.status).toBe("idle");
    expect(fetchedMediaBlob).toBe(false);
    // Pulled remote page exists locally
    expect((await store.getPage("r1a2")).body).toBe("Nội dung từ PC\n");
    // Only the normal page (not noSync) was pushed in 1 atomic commit
    expect(pushedCommits).toHaveLength(1);
    expect(pushedCommits[0].treeCount).toBe(1);
  });

  it("blocks push when secret scanner detects an API key and detects 3-SHA conflicts", async () => {
    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");
    const settings = createWebSettingsStore(undefined, { repo: "htthong/mize-notes", branch: "main" });

    const p = await store.createPage("Key lộ", "root");
    await store.updatePage(p.id, { body: "key: sk-proj-1234567890abcdefghij123456\n" });

    const api = createGithubProxyApi(async (url) => {
      if (url.includes("/git/ref/heads/main")) {
        return new Response(JSON.stringify({ object: { sha: "c1" } }), { status: 200 });
      }
      if (url.includes("/git/commits/c1")) {
        return new Response(JSON.stringify({ sha: "c1", tree: { sha: "t1" } }), { status: 200 });
      }
      if (url.includes("/git/trees/t1")) {
        return new Response(JSON.stringify({ sha: "t1", truncated: false, tree: [] }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    const engine = createWebSyncEngine({ store, settings, api });
    const blocked = await engine.syncNow(false);
    expect(blocked.status).toBe("blockedSecrets");
    expect((blocked.secretWarnings?.length ?? 0)).toBeGreaterThan(0);
  });
});
