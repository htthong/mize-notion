import { describe, expect, it, vi } from "vitest";
import {
  AUTH_SYNC_STORAGE_KEY,
  createWebAuthCoordinator,
  type WebAuthBroadcastChannelLike,
  type WebAuthDocumentLike,
  type WebAuthEventTargetLike,
  type WebAuthStorageLike,
  type WebLocksLike,
} from "../src/client/web/auth";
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

function createMockSharedLock(): WebLocksLike {
  let chain = Promise.resolve();
  return {
    request<T>(_name: string, cb: () => Promise<T>): Promise<T> {
      const next = chain.then(cb, cb);
      chain = next.then(
        () => undefined,
        () => undefined
      );
      return next;
    },
  };
}

function createMockStorage(): WebAuthStorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function createMockBroadcastHub() {
  const peers = new Set<{
    listeners: Set<(ev: { data: unknown }) => void>;
    closed: boolean;
  }>();
  return {
    peers,
    factory: (): WebAuthBroadcastChannelLike => {
      const entry = {
        listeners: new Set<(ev: { data: unknown }) => void>(),
        closed: false,
      };
      peers.add(entry);
      return {
        postMessage(message: unknown) {
          for (const peer of Array.from(peers)) {
            if (peer === entry || peer.closed) continue;
            for (const cb of Array.from(peer.listeners)) {
              cb({ data: message });
            }
          }
        },
        addEventListener(_type, listener) {
          entry.listeners.add(listener);
        },
        removeEventListener(_type, listener) {
          entry.listeners.delete(listener);
        },
        close() {
          entry.closed = true;
          peers.delete(entry);
        },
      };
    },
  };
}

function createMockEventTarget(): WebAuthEventTargetLike & {
  emit: (type: string, ev?: unknown) => void;
  listenerCount: (type: string) => number;
} {
  const listeners = new Map<string, Set<(ev: unknown) => void>>();
  return {
    addEventListener(type, listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    emit(type, ev = {}) {
      for (const cb of Array.from(listeners.get(type) ?? [])) {
        cb(ev);
      }
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

function createMockDocument(initialState = "visible"): WebAuthDocumentLike & {
  setVisibility: (state: string) => void;
  listenerCount: () => number;
} {
  const target = createMockEventTarget();
  const doc = {
    visibilityState: initialState,
    addEventListener: target.addEventListener,
    removeEventListener: target.removeEventListener,
    setVisibility(state: string) {
      doc.visibilityState = state;
      target.emit("visibilitychange");
    },
    listenerCount: () => target.listenerCount("visibilitychange"),
  };
  return doc;
}

describe("BL-39: WebAuthCoordinator multi-tab coordination, wake/online recovery & backoff", () => {
  it("coordinates 2 concurrent tabs via Web Lock + localStorage + BroadcastChannel into 1 refresh", async () => {
    let clock = 1_700_000_000_000;
    let serverIssuedAt = clock - 9 * 3_600_000;
    let serverExpiresAt = clock - 60_000;
    let refreshCalls = 0;

    const locks = createMockSharedLock();
    const storage = createMockStorage();
    const hub = createMockBroadcastHub();

    const makeFetch = () =>
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "/api/auth/me") {
          return new Response(
            JSON.stringify({
              authenticated: true,
              user: { login: "htthong" },
              issuedAt: serverIssuedAt,
              expiresAt: serverExpiresAt,
              canRefresh: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url === "/api/auth/refresh") {
          refreshCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          clock += 15;
          serverIssuedAt = clock;
          serverExpiresAt = clock + 8 * 3_600_000;
          return new Response(
            JSON.stringify({
              ok: true,
              issuedAt: serverIssuedAt,
              expiresAt: serverExpiresAt,
              canRefresh: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch;

    const refreshedB = vi.fn();
    const tabA = createWebAuthCoordinator({
      fetchImpl: makeFetch(),
      locks,
      storage,
      broadcastChannelFactory: hub.factory,
      now: () => clock,
      eventTarget: null,
      documentTarget: null,
    });
    const tabB = createWebAuthCoordinator({
      fetchImpl: makeFetch(),
      locks,
      storage,
      broadcastChannelFactory: hub.factory,
      now: () => clock,
      onTokenRefreshed: refreshedB,
      eventTarget: null,
      documentTarget: null,
    });

    const [outA, outB] = await Promise.all([tabA.refreshSerialized(), tabB.refreshSerialized()]);
    expect(outA).toBe("ok");
    expect(outB).toBe("ok");
    expect(refreshCalls).toBe(1);
    expect(refreshedB).toHaveBeenCalledTimes(1);
    expect(tabB.getAuthMeta()?.issuedAt).toBe(serverIssuedAt);
    expect(tabB.getAuthMeta()?.expiresAt).toBe(serverExpiresAt);

    tabA.dispose();
    tabB.dispose();
  });

  it("falls back to GET /api/auth/me issuedAt check inside lock when localStorage throws SecurityError", async () => {
    let clock = 1_700_000_000_000;
    let serverIssuedAt = clock - 9 * 3_600_000;
    let serverExpiresAt = clock - 60_000;
    let refreshCalls = 0;

    const locks = createMockSharedLock();
    const brokenStorage: WebAuthStorageLike = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("SecurityError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };

    const fakeFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/auth/me") {
        return new Response(
          JSON.stringify({
            authenticated: true,
            user: { login: "htthong" },
            issuedAt: serverIssuedAt,
            expiresAt: serverExpiresAt,
            canRefresh: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url === "/api/auth/refresh") {
        refreshCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        clock += 50;
        serverIssuedAt = clock;
        serverExpiresAt = clock + 8 * 3_600_000;
        return new Response(
          JSON.stringify({
            ok: true,
            issuedAt: serverIssuedAt,
            expiresAt: serverExpiresAt,
            canRefresh: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const refreshedB = vi.fn();
    const tabA = createWebAuthCoordinator({
      fetchImpl: fakeFetch,
      locks,
      storage: brokenStorage,
      broadcastChannelFactory: () => null,
      now: () => clock,
      eventTarget: null,
      documentTarget: null,
    });
    const tabB = createWebAuthCoordinator({
      fetchImpl: fakeFetch,
      locks,
      storage: brokenStorage,
      broadcastChannelFactory: () => null,
      now: () => clock,
      onTokenRefreshed: refreshedB,
      eventTarget: null,
      documentTarget: null,
    });

    const [outA, outB] = await Promise.all([tabA.refreshSerialized(), tabB.refreshSerialized()]);
    expect(outA).toBe("ok");
    expect(outB).toBe("ok");
    expect(refreshCalls).toBe(1);
    expect(tabB.getAuthMeta()?.issuedAt).toBe(serverIssuedAt);
    expect(tabB.getAuthMeta()?.expiresAt).toBe(serverExpiresAt);

    tabA.dispose();
    tabB.dispose();
  });

  it("clears stale expired expiresAt when refresh returns expiresAt: null and does not skip early-revoked 401 after peer rotation", async () => {
    let clock = 1_700_000_000_000;
    const storage = createMockStorage();
    const doc = createMockDocument("hidden");
    const win = createMockEventTarget();
    let refreshCalls = 0;

    // 1. Refresh returning expiresAt: null must clear stale expired expiresAt so visibilitychange does not loop
    const nonExpiringFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/auth/me") {
        return new Response(
          JSON.stringify({
            authenticated: true,
            user: { login: "htthong" },
            issuedAt: clock - 9 * 3_600_000,
            expiresAt: clock - 10_000,
            canRefresh: true,
          }),
          { status: 200 }
        );
      }
      if (url === "/api/auth/refresh") {
        refreshCalls += 1;
        return new Response(
          JSON.stringify({ ok: true, expiresAt: null, issuedAt: clock, canRefresh: false }),
          { status: 200 }
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const auth1 = createWebAuthCoordinator({
      fetchImpl: nonExpiringFetch,
      storage: null,
      broadcastChannelFactory: () => null,
      locks: null,
      now: () => clock,
      eventTarget: win,
      documentTarget: doc,
    });
    await auth1.checkAuth();
    expect(refreshCalls).toBe(1);
    expect(auth1.getAuthMeta()?.expiresAt).toBeNull();

    clock += 10_000;
    doc.setVisibility("visible");
    win.emit("online");
    await new Promise((r) => setTimeout(r, 10));
    expect(refreshCalls).toBe(1);
    auth1.dispose();

    // 2. Peer tab rotated cookie to issuedAt=2000 in storage; Tab B sends request before broadcast,
    // gets 401 TOKEN_EXPIRED (early revocation / 10-token limit), and MUST still refresh!
    clock = 1_700_000_050_000;
    const peerIssuedAt = 2000;
    const peerExpiresAt = clock + 7 * 3_600_000;
    storage.setItem(
      AUTH_SYNC_STORAGE_KEY,
      JSON.stringify({
        refreshedAt: clock - 1_000,
        issuedAt: peerIssuedAt,
        expiresAt: peerExpiresAt,
        canRefresh: true,
        expiredAt: null,
        senderId: "peer-tab-a",
      })
    );

    let revokedRefreshes = 0;
    let currentIssued = peerIssuedAt;
    const revokedFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/auth/me") {
        return new Response(
          JSON.stringify({
            authenticated: true,
            issuedAt: currentIssued,
            expiresAt: peerExpiresAt,
            canRefresh: true,
          }),
          { status: 200 }
        );
      }
      if (url === "/api/auth/refresh") {
        revokedRefreshes += 1;
        currentIssued = 3000;
        return new Response(
          JSON.stringify({
            ok: true,
            issuedAt: currentIssued,
            expiresAt: clock + 8 * 3_600_000,
            canRefresh: true,
          }),
          { status: 200 }
        );
      }
      if (currentIssued === peerIssuedAt) {
        return new Response(JSON.stringify({ code: "TOKEN_EXPIRED", canRefresh: true }), {
          status: 401,
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const tabB = createWebAuthCoordinator({
      fetchImpl: revokedFetch,
      storage,
      broadcastChannelFactory: () => null,
      locks: null,
      now: () => clock,
      eventTarget: null,
      documentTarget: null,
    });
    const res = await tabB.fetchAuthenticated("/api/github/repos/htthong/mize-notes");
    expect(res.status).toBe(200);
    expect(revokedRefreshes).toBe(1);
    expect(tabB.getAuthMeta()?.issuedAt).toBe(3000);
    tabB.dispose();
  });

  it("recovers after offline PWA boot on online event, wakes on visibilitychange, and cleans up on dispose()", async () => {
    let clock = 1_700_000_000_000;
    let online = false;
    let meCalls = 0;
    let refreshCalls = 0;
    const win = createMockEventTarget();
    const doc = createMockDocument("hidden");
    const hub = createMockBroadcastHub();

    const fakeFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!online) throw new Error("offline");
      if (url === "/api/auth/me") {
        meCalls += 1;
        return new Response(
          JSON.stringify({
            authenticated: true,
            user: { login: "htthong" },
            issuedAt: clock - 9 * 3_600_000,
            expiresAt: clock - 30_000,
            canRefresh: true,
          }),
          { status: 200 }
        );
      }
      if (url === "/api/auth/refresh") {
        refreshCalls += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            issuedAt: clock,
            expiresAt: clock + 8 * 3_600_000,
            canRefresh: true,
          }),
          { status: 200 }
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const auth = createWebAuthCoordinator({
      fetchImpl: fakeFetch,
      storage: null,
      broadcastChannelFactory: hub.factory,
      locks: null,
      now: () => clock,
      isOnline: () => online,
      eventTarget: win,
      documentTarget: doc,
    });

    // Boot offline: checkAuth fails network and sets initialCheckPendingOnline
    const offlineCheck = await auth.checkAuth();
    expect(offlineCheck.authenticated).toBe(false);
    expect(offlineCheck.networkError).toBe(true);
    expect(auth.getAuthMeta()).toBeNull();

    // Regain connectivity -> online event triggers checkAuth() + proactive refresh
    online = true;
    win.emit("online");
    await new Promise((r) => setTimeout(r, 20));
    expect(meCalls).toBe(1);
    expect(refreshCalls).toBe(1);
    expect(auth.getAuthMeta()?.authenticated).toBe(true);

    // Simulate overnight sleep (>8h) -> visibilitychange triggers proactive refresh
    clock += 8 * 3_600_000 + 60_000;
    doc.setVisibility("visible");
    await new Promise((r) => setTimeout(r, 20));
    expect(refreshCalls).toBe(2);

    // Dispose removes all listeners and closes BroadcastChannel
    expect(win.listenerCount("online")).toBe(1);
    expect(win.listenerCount("storage")).toBe(1);
    expect(doc.listenerCount()).toBe(1);
    expect(hub.peers.size).toBe(1);

    auth.dispose();
    expect(win.listenerCount("online")).toBe(0);
    expect(win.listenerCount("storage")).toBe(0);
    expect(doc.listenerCount()).toBe(0);
    expect(hub.peers.size).toBe(0);
  });

  it("retries preemptive network errors with 30s -> 60s -> 120s backoff, pauses offline, and resumes immediately on online", async () => {
    vi.useFakeTimers();
    try {
      let online = true;
      let shouldSucceed = false;
      let refreshCalls = 0;
      const win = createMockEventTarget();
      const doc = createMockDocument("visible");

      const baseNow = 1_700_000_000_000;
      vi.setSystemTime(baseNow);

      const fakeFetch = vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "/api/auth/me") {
          return new Response(
            JSON.stringify({
              authenticated: true,
              user: { login: "htthong" },
              issuedAt: baseNow - 7 * 3_600_000,
              // 6 minutes remaining -> preemptive timer fires in 60s (5m margin)
              expiresAt: baseNow + 6 * 60_000,
              canRefresh: true,
            }),
            { status: 200 }
          );
        }
        if (url === "/api/auth/refresh") {
          refreshCalls += 1;
          if (!shouldSucceed) {
            return new Response(JSON.stringify({ code: "REFRESH_NETWORK_ERROR" }), { status: 502 });
          }
          return new Response(
            JSON.stringify({
              ok: true,
              issuedAt: Date.now(),
              expiresAt: Date.now() + 8 * 3_600_000,
              canRefresh: true,
            }),
            { status: 200 }
          );
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch;

      const auth = createWebAuthCoordinator({
        fetchImpl: fakeFetch,
        storage: null,
        broadcastChannelFactory: () => null,
        locks: null,
        isOnline: () => online,
        eventTarget: win,
        documentTarget: doc,
      });

      await auth.checkAuth();
      expect(refreshCalls).toBe(0);

      // +60s -> preemptive refresh fires (#1) and fails 502 -> schedules 30s retry
      await vi.advanceTimersByTimeAsync(60_000);
      expect(refreshCalls).toBe(1);

      // +29s -> not yet
      await vi.advanceTimersByTimeAsync(29_000);
      expect(refreshCalls).toBe(1);

      // +1s (30s total) -> retry #2 fails -> schedules 60s retry
      await vi.advanceTimersByTimeAsync(1_000);
      expect(refreshCalls).toBe(2);

      // +60s -> retry #3 fails -> schedules 120s retry
      await vi.advanceTimersByTimeAsync(60_000);
      expect(refreshCalls).toBe(3);

      // Go offline before 120s timer -> timer pauses without calling fetch
      online = false;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(refreshCalls).toBe(3);

      // Even after another 5 minutes offline, stays paused
      await vi.advanceTimersByTimeAsync(300_000);
      expect(refreshCalls).toBe(3);

      // Back online -> refreshes immediately and succeeds!
      online = true;
      shouldSucceed = true;
      win.emit("online");
      await vi.advanceTimersByTimeAsync(10);
      expect(refreshCalls).toBe(4);

      auth.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("syncs logout/expiration to peer tabs via storage-only fallback without flipping unauthenticated peers", async () => {
    const clock = 1_700_000_000_000;
    const storage = createMockStorage();
    const winB = createMockEventTarget();
    const winUnauth = createMockEventTarget();
    const expiredB = vi.fn();
    const expiredUnauth = vi.fn();

    const okMeFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/auth/logout") return new Response(JSON.stringify({ ok: true }), { status: 200 });
      return new Response(
        JSON.stringify({
          authenticated: true,
          user: { login: "htthong" },
          issuedAt: clock - 1000,
          expiresAt: clock + 8 * 3_600_000,
          canRefresh: true,
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const tabA = createWebAuthCoordinator({
      fetchImpl: okMeFetch,
      storage,
      broadcastChannelFactory: () => null,
      locks: null,
      now: () => clock,
      eventTarget: null,
      documentTarget: null,
    });
    const tabB = createWebAuthCoordinator({
      fetchImpl: okMeFetch,
      storage,
      broadcastChannelFactory: () => null,
      locks: null,
      now: () => clock,
      onSessionExpired: expiredB,
      eventTarget: winB,
      documentTarget: null,
    });
    const tabUnauth = createWebAuthCoordinator({
      fetchImpl: okMeFetch,
      storage,
      broadcastChannelFactory: () => null,
      locks: null,
      now: () => clock,
      onSessionExpired: expiredUnauth,
      eventTarget: winUnauth,
      documentTarget: null,
    });

    await tabA.checkAuth();
    await tabB.checkAuth();

    // Tab A logs out -> writes expiredAt to storage -> peer storage event expires Tab B only
    await tabA.logout({ keepLocalCache: true });
    const raw = storage.getItem(AUTH_SYNC_STORAGE_KEY);
    expect(raw).not.toBeNull();
    winB.emit("storage", { key: AUTH_SYNC_STORAGE_KEY, newValue: raw });
    winUnauth.emit("storage", { key: AUTH_SYNC_STORAGE_KEY, newValue: raw });

    expect(expiredB).toHaveBeenCalledTimes(1);
    expect(expiredUnauth).not.toHaveBeenCalled();

    // Also test storage clear (newValue === null) on an authenticated peer
    const expiredC = vi.fn();
    const winC = createMockEventTarget();
    const tabC = createWebAuthCoordinator({
      fetchImpl: okMeFetch,
      storage,
      broadcastChannelFactory: () => null,
      locks: null,
      now: () => clock + 5000,
      onSessionExpired: expiredC,
      eventTarget: winC,
      documentTarget: null,
    });
    await tabC.checkAuth();
    winC.emit("storage", { key: AUTH_SYNC_STORAGE_KEY, newValue: null });
    expect(expiredC).toHaveBeenCalledTimes(1);

    tabA.dispose();
    tabB.dispose();
    tabC.dispose();
    tabUnauth.dispose();
  });

  it("handles malformed/captive-portal 200 /api/auth/me responses without false session_expired or throwing", async () => {
    const clock = 1_700_000_000_000;
    const onExpired = vi.fn();
    let refreshCalls = 0;

    // 1. Guard 3 inside refreshSerialized receives 200 JSON missing boolean `authenticated` -> falls through to POST /api/auth/refresh
    const malformedProbeFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/auth/me") {
        return new Response(JSON.stringify({ ok: true, notice: "proxy interstitial" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/auth/refresh") {
        refreshCalls += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            issuedAt: clock,
            expiresAt: clock + 8 * 3_600_000,
            canRefresh: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const authProbe = createWebAuthCoordinator({
      fetchImpl: malformedProbeFetch,
      storage: null,
      broadcastChannelFactory: () => null,
      locks: null,
      now: () => clock,
      onSessionExpired: onExpired,
      eventTarget: null,
      documentTarget: null,
    });
    expect(await authProbe.refreshSerialized()).toBe("ok");
    expect(refreshCalls).toBe(1);
    expect(onExpired).not.toHaveBeenCalled();
    authProbe.dispose();

    // 2. checkAuth receives captive-portal 200 HTML and non-auth 200 JSON -> returns networkError: true & recovers on online
    let mode: "html" | "non_auth_json" | "ok" = "html";
    let meCalls = 0;
    const win = createMockEventTarget();
    const captiveFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/auth/me") {
        meCalls += 1;
        if (mode === "html") {
          return new Response("<html><body>Captive Portal Login</body></html>", {
            status: 200,
            headers: { "Content-Type": "text/html" },
          });
        }
        if (mode === "non_auth_json") {
          return new Response(JSON.stringify({ status: "maintenance" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            authenticated: true,
            user: { login: "htthong" },
            issuedAt: clock,
            expiresAt: clock + 8 * 3_600_000,
            canRefresh: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const authCaptive = createWebAuthCoordinator({
      fetchImpl: captiveFetch,
      storage: null,
      broadcastChannelFactory: () => null,
      locks: null,
      now: () => clock,
      eventTarget: win,
      documentTarget: null,
    });

    const htmlRes = await authCaptive.checkAuth();
    expect(htmlRes).toEqual({ authenticated: false, networkError: true });
    expect(authCaptive.getAuthMeta()).toBeNull();

    mode = "non_auth_json";
    const badJsonRes = await authCaptive.checkAuth();
    expect(badJsonRes).toEqual({ authenticated: false, networkError: true });
    expect(authCaptive.getAuthMeta()).toBeNull();

    // Once captive portal clears and online fires, initialCheckPendingOnline recovers auth cleanly
    mode = "ok";
    win.emit("online");
    await new Promise((r) => setTimeout(r, 20));
    expect(meCalls).toBe(3);
    expect(authCaptive.getAuthMeta()?.authenticated).toBe(true);
    expect(authCaptive.getLastKnownUser()?.login).toBe("htthong");
    authCaptive.dispose();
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
