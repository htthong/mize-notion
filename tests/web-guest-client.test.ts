import { afterEach, describe, expect, it, vi } from "vitest";
import { AUTH_SYNC_STORAGE_KEY } from "../src/client/web/auth";
import { createMemoryKVStore } from "../src/client/web/storage/idb";
import type { StorageLike } from "../src/client/web/storage/settingsStore";
import { createWebClientBundle } from "../src/client/web/webClient";
import { executeWebTool } from "../src/client/web/ai/tools";
import { createWorkspaceStore } from "../src/client/web/storage/workspaceStore";
import { createWebMediaManager } from "../src/client/web/media";
import { resetMizeClient, setMizeClient, type MizeClient } from "../src/client";
import type { AiStreamEvent, SyncState } from "../src/client/MizeClient";
import { resetWorkspaceStores } from "../store/resetWorkspaceStores";
import { getRuntimeGeneration } from "../store/chatRuntime/persistence";
import { runSessionStream } from "../store/chatRuntime/streamRunner";
import { useChatRuntime } from "../store/useChatRuntime";
import { usePages } from "../store/usePages";
import { useTasks } from "../store/useTasks";
import { useSync } from "../store/useSync";
import { useAiCapture } from "../store/useAiCapture";
import { useWorkspaceView } from "../store/useWorkspaceView";

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & {
  dump: () => Record<string, string>;
} {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
    dump: () => Object.fromEntries(map.entries()),
  };
}

function makeSseTextResponse(text: string): Response {
  const body = `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("WebClient Guest runtime, isolation, AI, and media hydration", () => {
  it("captures guestEnabled on unauthenticated bootstrap and opens empty guest@local workspace via loginAsGuest", async () => {
    const calledUrls: string[] = [];
    const fetchImpl: typeof fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calledUrls.push(url);
      if (url === "/api/auth/me") {
        return new Response(JSON.stringify({ authenticated: false, guestEnabled: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/auth/guest") {
        const headers = new Headers(init?.headers);
        expect(headers.get("X-Mize-Web")).toBe("1");
        const body = JSON.parse(String(init?.body ?? "{}")) as { code?: string };
        if (body.code !== "MIZE-DEMO") {
          return new Response(
            JSON.stringify({ code: "INVALID_GUEST_CODE", error: "Mã xác nhận không đúng." }),
            { status: 401, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            authenticated: true,
            authMode: "guest",
            guestEnabled: true,
            user: { login: "guest", name: "Guest" },
            expiresAt: Date.now() + 7 * 24 * 3600 * 1000,
            issuedAt: Date.now(),
            canRefresh: false,
            guestAi: {
              configured: true,
              defaultBaseUrl: "https://opencode.ai/zen/go/v1",
              defaultModel: "deepseek-v4.1-flash",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;

    const bundle = createWebClientBundle({
      kv: createMemoryKVStore(),
      storage: createMemoryStorage(),
      fetchImpl,
    });

    const unauthSnap = await bundle.bootstrap();
    expect(unauthSnap.status).toBe("unauthenticated");
    expect(unauthSnap.guestEnabled).toBe(true);

    const badLogin = await bundle.bridge.loginAsGuest("WRONG");
    expect(badLogin.ok).toBe(false);
    expect(badLogin.error).toContain("không đúng");

    const okLogin = await bundle.bridge.loginAsGuest("MIZE-DEMO");
    expect(okLogin.ok).toBe(true);

    const snap = bundle.bridge.getSnapshot();
    expect(snap.status).toBe("ready");
    expect(snap.authMode).toBe("guest");
    expect(snap.guestEnabled).toBe(true);
    expect(snap.guestAi).toEqual({
      configured: true,
      defaultBaseUrl: "https://opencode.ai/zen/go/v1",
      defaultModel: "deepseek-v4.1-flash",
    });

    // Empty workspace & zero GitHub calls
    expect((await bundle.client.listPages()).pages).toEqual([]);
    expect(await bundle.client.listTasks()).toEqual([]);
    expect(calledUrls.some((u) => u.startsWith("/api/github/"))).toBe(false);

    // Sync & GitHub helpers are safe disabled no-ops
    const syncState = await bundle.client.getSyncState!();
    expect(syncState.status).toBe("unconfigured");
    expect(syncState.dirtyCount).toBe(0);
    expect(await bundle.bridge.hasUnsyncedChanges()).toBe(false);
    expect(await bundle.client.getGithubUser!()).toBeNull();
    expect(await bundle.client.listGithubRepos!()).toEqual([]);

    // Default AI settings come from server guestAi with empty local key
    const pubSettings = await bundle.client.getSettings();
    expect(pubSettings.ai.baseUrl).toBe("https://opencode.ai/zen/go/v1");
    expect(pubSettings.ai.model).toBe("deepseek-v4.1-flash");
    expect(pubSettings.aiKeyConfigured).toBe(false);
    expect(pubSettings.githubTokenConfigured).toBe(false);
    expect(await bundle.client.hasAiKey()).toBe(true);

    bundle.dispose();
  });

  it("isolates Guest storage & logout from Owner cached GitHub repo and BYOK AI key on the same browser", async () => {
    const kv = createMemoryKVStore();
    await kv.put("files", "owner/notes@main::pages/secret_abc/main.md", {
      relPath: "pages/secret_abc/main.md",
      bytes: new TextEncoder().encode("---\nid: abc\ntitle: Owner Secret\nparentId: root\ncreated: 2026-12-01T00:00:00Z\nupdated: 2026-12-01T00:00:00Z\n---\nPrivate owner note"),
      sha1: "deadbeef",
      updatedAt: 1,
    });
    const storage = createMemoryStorage({
      "mize:web:ai-settings": JSON.stringify({
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4o",
        apiKey: "sk-owner-private-key",
      }),
      "mize:web:sync-settings": JSON.stringify({
        enabled: true,
        repo: "owner/notes",
        branch: "main",
        autoSyncSec: 15,
      }),
    });

    const fetchImpl: typeof fetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/auth/me") {
        return new Response(
          JSON.stringify({
            authenticated: true,
            authMode: "guest",
            guestEnabled: true,
            user: { login: "guest", name: "Guest" },
            expiresAt: Date.now() + 3_600_000,
            issuedAt: Date.now(),
            canRefresh: false,
            guestAi: {
              configured: true,
              defaultBaseUrl: "https://opencode.ai/zen/go/v1",
              defaultModel: "deepseek-v4.1-flash",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url === "/api/auth/logout") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;

    const bundle = createWebClientBundle({ kv, storage, fetchImpl });
    await bundle.bootstrap();

    // Guest cannot see owner's pages or owner's BYOK key
    expect((await bundle.client.listPages()).pages).toEqual([]);
    const guestSettings = await bundle.client.getSettings();
    expect(guestSettings.ai.baseUrl).toBe("https://opencode.ai/zen/go/v1");
    expect(guestSettings.aiKeyConfigured).toBe(false);

    // Guest creates a page and saves custom Guest AI model
    await bundle.client.createPage("Guest Sandbox Note", "root");
    await bundle.client.saveSettings({
      ai: { baseUrl: "https://opencode.ai/zen/v1", model: "big-pickle" },
    });
    expect((await bundle.client.listPages()).pages).toHaveLength(1);
    expect(storage.getItem("mize:web:guest:ai-settings")).toContain("big-pickle");

    // Guest logs out with default wipe -> wipes ONLY guest@local and guest AI settings
    const out = await bundle.bridge.logoutWithOptions({ keepLocalCache: false });
    expect(out.ok).toBe(true);
    expect(bundle.bridge.getSnapshot().status).toBe("unauthenticated");
    expect(bundle.bridge.getSnapshot().guestEnabled).toBe(true);
    expect(storage.getItem("mize:web:guest:ai-settings")).toBeNull();
    expect(await kv.listByPrefix("files", "guest@local::")).toEqual([]);

    // Owner's cached GitHub data & personal BYOK settings remain completely untouched
    expect(await kv.get("files", "owner/notes@main::pages/secret_abc/main.md")).toBeDefined();
    expect(storage.getItem("mize:web:ai-settings")).toContain("sk-owner-private-key");
    expect(storage.getItem("mize:web:sync-settings")).toContain("owner/notes");

    bundle.dispose();
  });

  it("hydrates local IndexedDB media blob URLs across page reloads in Guest mode", async () => {
    const kv = createMemoryKVStore();
    const storage = createMemoryStorage();
    let blobSeq = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:guest-media-${++blobSeq}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const guestMeFetch: typeof fetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/auth/me") {
        return new Response(
          JSON.stringify({
            authenticated: true,
            authMode: "guest",
            guestEnabled: true,
            user: { login: "guest", name: "Guest" },
            expiresAt: Date.now() + 3_600_000,
            issuedAt: Date.now(),
            canRefresh: false,
            guestAi: {
              configured: true,
              defaultBaseUrl: "https://opencode.ai/zen/go/v1",
              defaultModel: "deepseek-v4.1-flash",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;

    const first = createWebClientBundle({ kv, storage, fetchImpl: guestMeFetch });
    await first.bootstrap();
    const page = await first.client.createPage("With Image", "root");
    const saved = await first.client.saveMedia({
      pageId: page.id,
      filename: "diagram.png",
      mime: "image/png",
      base64: "iVBORw0KGgo=",
    });
    const assetName = saved.path.replace("./assets/", "");
    expect(first.client.mediaUrl(page.id, assetName)).toMatch(/^blob:guest-media-/);
    first.dispose();

    // Simulate full browser reload with a brand-new WebClientBundle over the same IndexedDB
    const reloaded = createWebClientBundle({ kv, storage, fetchImpl: guestMeFetch });
    await reloaded.bootstrap();
    const hydratedUrl = reloaded.client.mediaUrl(page.id, assetName);
    expect(hydratedUrl).toMatch(/^blob:guest-media-/);
    reloaded.dispose();
  });

  it("allows Guest AI chat on OpenCode with empty local key and gates non-OpenCode providers until BYOK key is set", async () => {
    const kv = createMemoryKVStore();
    const storage = createMemoryStorage();
    const proxyPayloads: Array<{ targetUrl?: string; apiKey?: string }> = [];

    const fetchImpl: typeof fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/auth/me") {
        return new Response(
          JSON.stringify({
            authenticated: true,
            authMode: "guest",
            guestEnabled: true,
            user: { login: "guest", name: "Guest" },
            expiresAt: Date.now() + 3_600_000,
            issuedAt: Date.now(),
            canRefresh: false,
            guestAi: {
              configured: true,
              defaultBaseUrl: "https://opencode.ai/zen/go/v1",
              defaultModel: "deepseek-v4.1-flash",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url === "/api/ai/proxy") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { targetUrl?: string; apiKey?: string };
        proxyPayloads.push(body);
        if (body.targetUrl?.includes("models.dev")) {
          return new Response(JSON.stringify({ "opencode-go": {} }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return makeSseTextResponse("Xin chào Guest!");
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;

    const bundle = createWebClientBundle({ kv, storage, fetchImpl });
    await bundle.bootstrap();

    // 1. OpenCode Go works with empty browser apiKey
    expect(await bundle.client.hasAiKey()).toBe(true);
    const openCodeEvents: AiStreamEvent[] = [];
    const run1 = await bundle.client.startAiChat!(
      { pageId: null, includeTree: false, messages: [{ role: "user", content: "Chào bạn" }] },
      (ev) => openCodeEvents.push(ev)
    );
    await run1.done;
    expect(openCodeEvents.some((e) => e.type === "text-delta" && e.delta.includes("Xin chào Guest!"))).toBe(true);
    const chatCall = proxyPayloads.find((p) => p.targetUrl?.endsWith("/chat/completions"));
    expect(chatCall?.targetUrl).toBe("https://opencode.ai/zen/go/v1/chat/completions");
    expect(chatCall?.apiKey).toBe("");

    // 2. Switching to OpenAI without BYOK key disables hasAiKey and blocks chat before hitting proxy
    await bundle.client.saveSettings({
      ai: { baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
    });
    expect(await bundle.client.hasAiKey()).toBe(false);
    const proxyCountBefore = proxyPayloads.length;
    const openaiEvents: AiStreamEvent[] = [];
    const run2 = await bundle.client.startAiChat!(
      { pageId: null, includeTree: false, messages: [{ role: "user", content: "Test" }] },
      (ev) => openaiEvents.push(ev)
    );
    await run2.done;
    expect(openaiEvents.some((e) => e.type === "error" && e.message.includes("API key"))).toBe(true);
    expect(proxyPayloads.length).toBe(proxyCountBefore);

    // 3. Switching back to OpenCode Zen restores server-key availability
    await bundle.client.saveSettings({
      ai: { baseUrl: "https://opencode.ai/zen/v1", model: "big-pickle" },
    });
    expect(await bundle.client.hasAiKey()).toBe(true);

    // 4. clearGuestData wipes guest@local files
    await bundle.client.createPage("Temp Guest", "root");
    expect((await bundle.client.listPages()).pages).toHaveLength(1);
    await bundle.bridge.clearGuestData();
    expect((await bundle.client.listPages()).pages).toHaveLength(0);

    bundle.dispose();
  });

  it("Review Critical #1: loginAsGuest clears stale expiredAt from prior logout so first Guest AI call does not expire immediately", async () => {
    const kv = createMemoryKVStore();
    const storage = createMemoryStorage({
      [AUTH_SYNC_STORAGE_KEY]: JSON.stringify({
        refreshedAt: 0,
        expiredAt: Date.now() - 1_000,
        senderId: "previous-owner-tab",
      }),
    });

    const fetchImpl: typeof fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/auth/me") {
        return new Response(JSON.stringify({ authenticated: false, guestEnabled: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/auth/guest") {
        return new Response(
          JSON.stringify({
            authenticated: true,
            authMode: "guest",
            guestEnabled: true,
            user: { login: "guest", name: "Guest" },
            expiresAt: Date.now() + 7 * 24 * 3600 * 1000,
            issuedAt: Date.now(),
            canRefresh: false,
            guestAi: {
              configured: true,
              defaultBaseUrl: "https://opencode.ai/zen/go/v1",
              defaultModel: "deepseek-v4.1-flash",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url === "/api/ai/proxy") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { targetUrl?: string };
        if (body.targetUrl?.includes("models.dev")) {
          return new Response(JSON.stringify({ "opencode-go": {} }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return makeSseTextResponse("Guest AI alive!");
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;

    const bundle = createWebClientBundle({ kv, storage, fetchImpl });
    await bundle.bootstrap();
    const login = await bundle.bridge.loginAsGuest("MIZE-DEMO");
    expect(login.ok).toBe(true);

    // First authenticated AI call MUST NOT trigger false session_expired from stale expiredAt
    const events: AiStreamEvent[] = [];
    const run = await bundle.client.startAiChat!(
      { pageId: null, includeTree: false, messages: [{ role: "user", content: "Ping" }] },
      (ev) => events.push(ev)
    );
    await run.done;
    expect(bundle.bridge.getSnapshot().status).toBe("ready");
    expect(events.some((e) => e.type === "text-delta" && e.delta.includes("Guest AI alive!"))).toBe(true);

    // Shared auth sync key must not contain stale expiredAt or GitHub refresh issuedAt
    const shared = JSON.parse(storage.getItem(AUTH_SYNC_STORAGE_KEY) || "{}") as Record<string, unknown>;
    expect(shared.expiredAt).toBeNull();
    expect(shared.issuedAt).toBeUndefined();

    bundle.dispose();
  });

  it("Review Critical #2: resetWorkspaceStores clears all in-memory Owner Zustand state before entering Guest mode or wiping Guest data", () => {
    useChatRuntime.setState({
      activeSession: { sessionId: "owner-sess-1", contextKey: "page-secret" },
      sessions: {
        "owner-sess-1": {
          sessionId: "owner-sess-1",
          contextKey: "page-secret",
          messages: [{ id: "m1", role: "user", content: "Owner secret chat", parts: [] }],
          input: "",
          status: "ready",
          hydrated: true,
          persistedRef: null,
          lastTouchedAt: Date.now(),
        },
      },
      lastRuntimeError: { id: 1, message: "old error" },
    });
    usePages.setState({
      pages: {
        p1: {
          id: "p1",
          title: "Owner Secret Page",
          parentId: "root",
          folder: "owner_p1",
          updated: "2026-12-01T00:00:00Z",
          linksOut: [],
        },
      },
      currentId: "p1",
      history: ["p0"],
    });
    useTasks.setState({
      tasks: [
        {
          id: "t1",
          fileName: "t1.md",
          title: "Owner Secret Task",
          status: "todo",
          notes: "",
          created: "2026-12-01T00:00:00Z",
          updated: "2026-12-01T00:00:00Z",
        },
      ],
    });
    useSync.setState({
      state: { status: "conflict", repo: "owner/notes", branch: "main", dirtyCount: 2, conflicts: [] },
      conflictModalOpen: true,
    });
    useAiCapture.getState().enqueueSelection({ text: "Owner secret selection" });
    useWorkspaceView.getState().openToday("t1");

    resetWorkspaceStores();

    expect(useChatRuntime.getState().activeSession).toBeNull();
    expect(useChatRuntime.getState().sessions).toEqual({});
    expect(useChatRuntime.getState().lastRuntimeError).toBeNull();
    expect(usePages.getState().pages).toEqual({});
    expect(usePages.getState().currentId).toBeNull();
    expect(usePages.getState().history).toEqual([]);
    expect(useTasks.getState().tasks).toEqual([]);
    expect(useSync.getState().state).toBeNull();
    expect(useSync.getState().conflictModalOpen).toBe(false);
    expect(useAiCapture.getState().pendingSelection).toBeNull();
    expect(useWorkspaceView.getState().view).toBe("page");
  });

  it("Review Important #3: 401 SESSION_MISSING broadcasts expiry to peer tabs and 403 GUEST_DISABLED flips guestEnabled to false", async () => {
    const kv = createMemoryKVStore();
    const storage = createMemoryStorage();
    const channels: Array<{ listeners: Set<(ev: { data: unknown }) => void> }> = [];
    const origBC = globalThis.BroadcastChannel;
    class MockBroadcastChannel {
      listeners = new Set<(ev: { data: unknown }) => void>();
      constructor() {
        channels.push(this);
      }
      postMessage(data: unknown) {
        for (const ch of channels) {
          if (ch === this) continue;
          ch.listeners.forEach((fn) => fn({ data }));
        }
      }
      addEventListener(_type: string, fn: (ev: { data: unknown }) => void) {
        this.listeners.add(fn);
      }
      removeEventListener(_type: string, fn: (ev: { data: unknown }) => void) {
        this.listeners.delete(fn);
      }
      close() {
        this.listeners.clear();
      }
    }
    globalThis.BroadcastChannel = MockBroadcastChannel as unknown as typeof BroadcastChannel;

    try {
      let revoked = false;
      const fetchImpl: typeof fetch = vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "/api/auth/me") {
          return new Response(
            JSON.stringify({
              authenticated: !revoked,
              authMode: "guest",
              guestEnabled: !revoked,
              user: revoked ? undefined : { login: "guest", name: "Guest" },
              expiresAt: Date.now() + 3_600_000,
              issuedAt: Date.now(),
              canRefresh: false,
              guestAi: {
                configured: true,
                defaultBaseUrl: "https://opencode.ai/zen/go/v1",
                defaultModel: "deepseek-v4.1-flash",
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url === "/api/ai/proxy") {
          return new Response(
            JSON.stringify({ code: "SESSION_MISSING", error: "Not authenticated" }),
            { status: 401, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url === "/api/auth/guest") {
          return new Response(
            JSON.stringify({ code: "GUEST_DISABLED", error: "Chế độ Guest hiện chưa được bật." }),
            { status: 403, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response("unexpected", { status: 500 });
      }) as unknown as typeof fetch;

      const tabA = createWebClientBundle({ kv, storage, fetchImpl });
      const tabB = createWebClientBundle({ kv, storage, fetchImpl });
      await tabA.bootstrap();
      await tabB.bootstrap();
      expect(tabA.bridge.getSnapshot().status).toBe("ready");
      expect(tabB.bridge.getSnapshot().status).toBe("ready");

      revoked = true;
      await expect(tabA.client.listModels()).rejects.toThrow();

      // Both Tab A and peer Tab B must transition to session_expired immediately
      expect(tabA.bridge.getSnapshot().status).toBe("session_expired");
      expect(tabB.bridge.getSnapshot().status).toBe("session_expired");

      // Submitting code when server returns 403 GUEST_DISABLED flips guestEnabled -> false
      const disabledAttempt = await tabA.bridge.loginAsGuest("OLD-CODE");
      expect(disabledAttempt.ok).toBe(false);
      expect(tabA.bridge.getSnapshot().guestEnabled).toBe(false);

      tabA.dispose();
      tabB.dispose();
    } finally {
      globalThis.BroadcastChannel = origBC;
    }
  });

  it("Review Important #4: Guest local images remain valid blob URLs after renameFolder and trash -> reload -> restore", async () => {
    const kv = createMemoryKVStore();
    const storage = createMemoryStorage();
    let blobSeq = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:guest-img-${++blobSeq}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const guestMeFetch: typeof fetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/auth/me") {
        return new Response(
          JSON.stringify({
            authenticated: true,
            authMode: "guest",
            guestEnabled: true,
            user: { login: "guest", name: "Guest" },
            expiresAt: Date.now() + 3_600_000,
            issuedAt: Date.now(),
            canRefresh: false,
            guestAi: {
              configured: true,
              defaultBaseUrl: "https://opencode.ai/zen/go/v1",
              defaultModel: "deepseek-v4.1-flash",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;

    const first = createWebClientBundle({ kv, storage, fetchImpl: guestMeFetch });
    await first.bootstrap();
    const page = await first.client.createPage("Initial Note", "root");
    const saved = await first.client.saveMedia({
      pageId: page.id,
      filename: "shot.png",
      mime: "image/png",
      base64: "iVBORw0KGgo=",
    });
    const assetName = saved.path.replace("./assets/", "");

    // 1. Rename with renameFolder: true -> mediaUrl must still return a blob: URL
    await first.client.updatePage(page.id, { title: "Renamed Note", renameFolder: true });
    expect(first.client.mediaUrl(page.id, assetName)).toMatch(/^blob:guest-img-/);

    // 2. Trash -> reload (fresh bundle) -> restore -> mediaUrl must return a blob: URL
    await first.client.deletePage(page.id, false);
    first.dispose();

    const reloaded = createWebClientBundle({ kv, storage, fetchImpl: guestMeFetch });
    await reloaded.bootstrap();
    await reloaded.client.restorePage(page.id);
    expect(reloaded.client.mediaUrl(page.id, assetName)).toMatch(/^blob:guest-img-/);
    reloaded.dispose();
  });

  it("Round 2 Important #2: resetWorkspaceStores discards in-flight Owner async refreshes/syncs and keeps chatRuntime generation/summaryRevision monotonic", async () => {
    let resolvePages!: (v: { pages: Array<{ id: string; title: string; parentId: string; folder: string; updated: string; linksOut: string[] }>; trash: [] }) => void;
    let resolveTasks!: (v: Array<{ id: string; fileName: string; title: string; status: "todo"; notes: string; created: string; updated: string }>) => void;
    let resolveSync!: (v: SyncState) => void;

    const fakeOwnerClient = {
      listPages: () => new Promise((r) => { resolvePages = r; }),
      listTasks: () => new Promise((r) => { resolveTasks = r; }),
      syncNow: () => new Promise((r) => { resolveSync = r; }),
    } as unknown as MizeClient;

    setMizeClient(fakeOwnerClient);
    try {
      useChatRuntime.setState({ summaryRevision: 5 });
      const genBefore = getRuntimeGeneration();
      const epochBefore = useChatRuntime.getState().resetEpoch;

      const pagesP = usePages.getState().refresh();
      const tasksP = useTasks.getState().refresh();
      const syncP = useSync.getState().syncNow();

      // Session boundary reset fires while all 3 Owner requests are still in-flight
      resetWorkspaceStores();

      expect(getRuntimeGeneration()).toBeGreaterThan(genBefore);
      expect(useChatRuntime.getState().resetEpoch).toBeGreaterThan(epochBefore);
      expect(useChatRuntime.getState().summaryRevision).toBeGreaterThanOrEqual(5);

      resolvePages({
        pages: [{ id: "p-secret", title: "Owner Secret", parentId: "root", folder: "owner_p-secret", updated: "2026-12-01T00:00:00Z", linksOut: [] }],
        trash: [],
      });
      resolveTasks([
        { id: "t-secret", fileName: "t.md", title: "Owner Task", status: "todo", notes: "", created: "2026-12-01T00:00:00Z", updated: "2026-12-01T00:00:00Z" },
      ]);
      resolveSync({
        status: "conflict",
        repo: "owner/notes",
        branch: "main",
        dirtyCount: 1,
        conflicts: [
          {
            path: "pages/a/main.md",
            pageId: "p-secret",
            title: "Owner Secret",
            localSha: "aaa",
            remoteSha: "bbb",
          },
        ],
      });

      await Promise.all([pagesP, tasksP, syncP]);

      expect(usePages.getState().pages).toEqual({});
      expect(useTasks.getState().tasks).toEqual([]);
      expect(useSync.getState().state).toBeNull();
      expect(useSync.getState().conflictModalOpen).toBe(false);
    } finally {
      resetMizeClient();
    }
  });

  it("Round 2 Minor #1: AI renamePage (renameFolder) and restorePage re-hydrate Guest local media blob URLs", async () => {
    let seq = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:ai-tool-${++seq}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "guest@local");
    const media = createWebMediaManager({ store, getRepoRef: () => null });
    const page = await store.createPage("AI Image Page", "root");
    const saved = await media.saveMedia({
      pageId: page.id,
      filename: "pic.png",
      mime: "image/png",
      base64: "iVBORw0KGgo=",
    });
    const assetName = saved.path.replace("./assets/", "");

    await executeWebTool(
      "renamePage",
      { id: page.id, title: "AI Renamed Folder", renameFolder: true, confirm: true },
      { store, media, reviewEditsBeforeApply: false }
    );
    expect(media.mediaUrl(page.id, assetName)).toMatch(/^blob:ai-tool-/);
  });

  it("Final sign-off Important #1: finishWork skips applyAssistantToolEffects when resetWorkspaceStores fires mid-persist", async () => {
    let releasePersist!: () => void;
    const persistStarted = new Promise<void>((r) => {
      // resolved when persistSession begins
      void r;
    });
    let markPersistStarted!: () => void;
    const waitPersistStarted = new Promise<void>((r) => {
      markPersistStarted = r;
    });
    void persistStarted;

    const getPageSpy = vi.fn(async () => {
      throw new Error("should not touch new workspace");
    });
    const reportErrorSpy = vi.fn();

    setMizeClient({
      startAiChat: async (_req: unknown, onEvent: (ev: AiStreamEvent) => void) => {
        onEvent({
          type: "tool-call",
          toolCallId: "tc1",
          toolName: "createSubPage",
          args: { parentId: "owner-parent", title: "Child" },
        });
        onEvent({
          type: "tool-result",
          toolCallId: "tc1",
          toolName: "createSubPage",
          result: { id: "child-1", title: "Child", parentId: "owner-parent" },
        });
        onEvent({ type: "done", messageId: "m-done" });
        return { abort: () => {}, done: Promise.resolve() };
      },
      getPage: getPageSpy,
      listPages: async () => ({ pages: [], trash: [] }),
    } as unknown as MizeClient);

    try {
      const dummySession = {
        sessionId: "sess-finish-race",
        contextKey: "owner-parent",
        messages: [{ id: "u1", role: "user" as const, content: "Create subpage", parts: [] }],
        input: "",
        status: "streaming" as const,
        hydrated: true,
        persistedRef: null,
        lastTouchedAt: Date.now(),
      };
      const runPromise = runSessionStream(
        {
          updateSession: (_id, updater) => {
            updater(dummySession);
          },
          persistSession: async () => {
            markPersistStarted();
            await new Promise<void>((r) => {
              releasePersist = r;
            });
            return null;
          },
          reportError: reportErrorSpy,
        },
        "sess-finish-race",
        "owner-parent",
        [{ id: "u1", role: "user", content: "Create subpage", parts: [] }],
        { pageId: "owner-parent", includeTree: false }
      );

      await waitPersistStarted;
      // Reset workspace while finishWork is suspended at await deps.persistSession(...)
      resetWorkspaceStores();
      releasePersist();
      await runPromise;

      expect(getPageSpy).not.toHaveBeenCalled();
      expect(reportErrorSpy).not.toHaveBeenCalled();
    } finally {
      resetMizeClient();
    }
  });
});
