import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("zustand", async () => {
  const actual = await vi.importActual<typeof import("zustand")>("zustand");
  const attach = <T,>(store: {
    getState: () => T;
    setState: unknown;
    subscribe: unknown;
    getInitialState: () => T;
  }) => {
    const hook = (selector?: (s: T) => unknown) =>
      selector ? selector(store.getState()) : store.getState();
    return Object.assign(hook, store);
  };
  const wrappedCreate = ((createState?: unknown) => {
    const createImpl = actual.create as unknown as (fn: unknown) => {
      getState: () => unknown;
      setState: unknown;
      subscribe: unknown;
      getInitialState: () => unknown;
    };
    if (!createState) return (fn: unknown) => attach(createImpl(fn));
    return attach(createImpl(createState));
  }) as unknown as typeof actual.create;
  return { ...actual, create: wrappedCreate };
});

import type { MizePagesEnv } from "../functions/api/_lib/cfTypes";
import { encryptSessionPayload } from "../functions/api/_lib/crypto";
import { validateAiProxyTargetUrl } from "../functions/api/_lib/ssrf";
import { onRequestPost as aiProxy } from "../functions/api/ai/proxy";
import { parseContentDiffProposal } from "../components/ContentDiffProposalCard";
import { undoTaskToolResultDetailed } from "../components/tasks/ChatTaskCard";
import { Chat } from "../components/Chat";
import { Shell } from "../components/Shell";
import { GithubSettingsTab } from "../components/settings/GithubSettingsTab";
import {
  resolveMediaAuthRecoveryAction,
  shouldRetryMediaImage,
} from "../components/shell/WebAppHost";
import { analyzeAssistantMessage, formatConfirmCard } from "../lib/ai/chat-activity";
import { computeRevertPlan } from "../lib/ai/chatRevert/planner";
import {
  resetMizeClient,
  resetPlatformInfoOverride,
  setPlatformInfoOverride,
  setWebRuntimeBridge,
} from "../src/client";
import { executeWebTool } from "../src/client/web/ai/tools";
import { parseMain, stringifyMain } from "../src/client/web/domain/frontmatter";
import { createWebMediaManager } from "../src/client/web/media";
import { createMemoryKVStore } from "../src/client/web/storage/idb";
import { createWebSettingsStore } from "../src/client/web/storage/settingsStore";
import { createWorkspaceStore } from "../src/client/web/storage/workspaceStore";
import { createGithubProxyApi } from "../src/client/web/sync/githubProxyApi";
import { createWebSyncEngine } from "../src/client/web/sync/syncEngine";
import { createWebClientBundle } from "../src/client/web/webClient";

const ENV: MizePagesEnv = {
  GITHUB_APP_CLIENT_ID: "Iv1.test",
  GITHUB_APP_CLIENT_SECRET: "secret",
  ALLOWED_GITHUB_USER: "htthong",
  SESSION_SECRET: "0123456789abcdef0123456789abcdef0123456789abcdef",
};

const origFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = origFetch;
  resetMizeClient();
  resetPlatformInfoOverride();
  setWebRuntimeBridge(null);
  vi.restoreAllMocks();
});

describe("Review Critical #1: Web AI tool contracts with UI cards & revert planner", () => {
  it("produces UI-compatible proposals, task cards, confirm cards, and revert plans", async () => {
    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");
    const media = createWebMediaManager({
      store,
      getRepoRef: () => ({ owner: "htthong", repo: "mize-notes", branch: "main" }),
    });

    const page = await store.createPage("Bài viết", "root");
    const detail = await store.getPage(page.id);

    // 1. updateContent proposal with newBody + baseUpdated
    const diffOut = await executeWebTool(
      "updateContent",
      { pageId: page.id, newBody: "# Mới\n", baseUpdated: detail.meta.updated },
      { store, media, reviewEditsBeforeApply: true }
    );
    const parsedProposal = parseContentDiffProposal(diffOut.result);
    expect(parsedProposal).not.toBeNull();
    expect(parsedProposal?.newBody).toBe("# Mới\n");

    // 2. saveDocumentImageToPage review proposal + direct append
    const fakePdfRender = async () => ({
      requestId: "r1",
      ok: true,
      mime: "image/png",
      bytesBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0X8AAAAASUVORK5CYII=",
      width: 640,
      height: 480,
      page: 2,
      totalPages: 5,
    });
    const docProp = await executeWebTool(
      "saveDocumentImageToPage",
      { fileId: "doc1", page: 2, targetPageId: page.id, fileName: "fig2.png", alt: "Hình 2" },
      { store, media, reviewEditsBeforeApply: true, requestPdfRender: fakePdfRender }
    );
    expect(parseContentDiffProposal(docProp.result)).not.toBeNull();
    const docApplied = await executeWebTool(
      "saveDocumentImageToPage",
      { fileId: "doc1", page: 2, targetPageId: page.id, fileName: "fig2b.png", alt: "Hình 2b" },
      { store, media, reviewEditsBeforeApply: false, requestPdfRender: fakePdfRender }
    );
    const docAnalysis = analyzeAssistantMessage(
      {
        id: "m_doc",
        role: "assistant",
        content: "",
        parts: [
          {
            type: "tool-invocation",
            toolInvocation: {
              state: "result",
              toolCallId: "tc_doc",
              toolName: "saveDocumentImageToPage",
              args: {},
              result: docApplied.result,
            },
          },
        ],
      },
      false
    );
    expect(docAnalysis.mutationCards).toHaveLength(1);

    // 3. proposeTaskPlan with summary + items -> recognized by analyzeAssistantMessage
    const planOut = await executeWebTool(
      "proposeTaskPlan",
      { summary: "Kế hoạch 2 việc", items: [{ op: "create", title: "Việc A" }] },
      { store, media, reviewEditsBeforeApply: false }
    );
    const analysis = analyzeAssistantMessage(
      {
        id: "m1",
        role: "assistant",
        content: "",
        parts: [
          {
            type: "tool-invocation",
            toolInvocation: {
              state: "result",
              toolCallId: "tc_plan",
              toolName: "proposeTaskPlan",
              args: {},
              result: planOut.result,
            },
          },
        ],
      },
      false
    );
    expect(analysis.proposalCards).toHaveLength(1);

    // 4. createTask / rescheduleTasks confirm + undo / deleteTask confirm + undo
    const createdTask = await executeWebTool(
      "createTask",
      { title: "Đọc paper", dueDate: "2026-12-06" },
      { store, media, reviewEditsBeforeApply: false }
    );
    const createdRec = createdTask.result as Record<string, unknown>;
    expect(createdRec.action).toBe("create");
    expect((createdRec.task as { title: string }).title).toBe("Đọc paper");

    const taskId = (createdRec.task as { id: string }).id;
    const reschedConfirm = await executeWebTool(
      "rescheduleTasks",
      { taskIds: [taskId], targetDate: "2026-12-10" },
      { store, media, reviewEditsBeforeApply: false }
    );
    const reschedConfirmCard = formatConfirmCard({
      state: "result",
      toolCallId: "tc_resched_c",
      toolName: "rescheduleTasks",
      args: {},
      result: reschedConfirm.result,
    });
    expect(reschedConfirmCard.summary).toContain("2026-12-10");

    const reschedDone = await executeWebTool(
      "rescheduleTasks",
      { taskIds: [taskId], targetDate: "2026-12-10", confirm: true },
      { store, media, reviewEditsBeforeApply: false }
    );
    const undoResched = await undoTaskToolResultDetailed(
      "rescheduleTasks",
      reschedDone.result as Record<string, unknown>,
      {
        createTask: (inp) => store.createTask(inp),
        updateTask: (id, patch) => store.updateTask(id, patch),
        toggleTask: (id, done) => store.toggleTask(id, done),
        deleteTask: (id) => store.deleteTask(id),
      }
    );
    expect(undoResched.ok).toBe(true);
    expect((await store.getTask(taskId))?.dueDate).toBe("2026-12-06");

    const delConfirm = await executeWebTool(
      "deleteTask",
      { id: taskId },
      { store, media, reviewEditsBeforeApply: false }
    );
    const delConfirmCard = formatConfirmCard({
      state: "result",
      toolCallId: "tc_del",
      toolName: "deleteTask",
      args: { id: taskId },
      result: delConfirm.result,
    });
    expect(delConfirmCard.summary).toContain("Đọc paper");

    const delDone = await executeWebTool(
      "deleteTask",
      { id: taskId, confirm: true },
      { store, media, reviewEditsBeforeApply: false }
    );
    expect((delDone.result as { prevTask?: { id: string } }).prevTask?.id).toBe(taskId);

    const undoDelete = await undoTaskToolResultDetailed(
      "deleteTask",
      delDone.result as Record<string, unknown>,
      {
        createTask: (inp) => store.createTask(inp),
        updateTask: (id, patch) => store.updateTask(id, patch),
        toggleTask: (id, done) => store.toggleTask(id, done),
        deleteTask: (id) => store.deleteTask(id),
      }
    );
    expect(undoDelete.ok).toBe(true);

    // 5. renamePage & movePage return prevTitle / prevParentId for computeRevertPlan
    const renamed = await executeWebTool(
      "renamePage",
      { id: page.id, title: "Bài viết mới" },
      { store, media, reviewEditsBeforeApply: false }
    );
    const revertPlan = computeRevertPlan(
      [
        {
          id: "u1",
          role: "user",
          content: "Đổi tên",
        },
        {
          id: "a1",
          role: "assistant",
          content: "Xong",
          parts: [
            {
              type: "tool-invocation",
              toolInvocation: {
                state: "result",
                toolCallId: "tc_ren",
                toolName: "renamePage",
                args: {},
                result: renamed.result,
              },
            },
            {
              type: "tool-invocation",
              toolInvocation: {
                state: "result",
                toolCallId: "tc_doc_rev",
                toolName: "saveDocumentImageToPage",
                args: {},
                result: docApplied.result,
              },
            },
          ],
        },
      ],
      0
    );
    expect(revertPlan?.actions.some((a) => a.kind === "page_renamed")).toBe(true);
    expect(revertPlan?.actions.some((a) => a.kind === "page_asset")).toBe(true);

    // 6. listTemplates includes counts & listPageImages includes count
    const tpls = await executeWebTool("listTemplates", {}, { store, media, reviewEditsBeforeApply: false });
    expect((tpls.result as { total?: number }).total).toBeGreaterThanOrEqual(6);
    const imgs = await executeWebTool("listPageImages", { pageId: page.id }, { store, media, reviewEditsBeforeApply: false });
    expect((imgs.result as { count?: number }).count).toBeGreaterThanOrEqual(1);
  });
});

describe("Review Critical #2: WebSyncEngine conflict resolution, pull reason, and folder asset moves", () => {
  it("resolves remote-deleted overwrite without infinite conflict loop and emits reason 'sync'", async () => {
    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");
    const settings = createWebSettingsStore(undefined, { repo: "htthong/mize-notes", branch: "main" });

    const page = await store.createPage("Bài bị xóa remote", "root");
    const relPath = `pages/${page.folder}/main.md`;
    await store.putBaseline({ relPath, baseSha: "oldbase111", remoteSha: "oldbase111" });
    await store.updatePage(page.id, { body: "Bản sửa mới trên web\n" });

    let remoteDeleted = true;
    const reasons: string[] = [];
    store.subscribeEvents({
      onPagesChanged: (ev) => reasons.push(ev.reason),
    });

    const api = createGithubProxyApi(async (url, init) => {
      if (url.includes("/git/ref/heads/main")) {
        return new Response(JSON.stringify({ object: { sha: remoteDeleted ? "c1" : "c2" } }), { status: 200 });
      }
      if (url.includes("/git/commits/")) {
        return new Response(JSON.stringify({ sha: "c1", tree: { sha: "t1" } }), { status: 200 });
      }
      if (url.includes("/git/trees/t1")) {
        return new Response(JSON.stringify({ sha: "t1", truncated: false, tree: [] }), { status: 200 });
      }
      if (url.endsWith("/git/blobs") && init?.method === "POST") {
        return new Response(JSON.stringify({ sha: "blob_new" }), { status: 201 });
      }
      if (url.endsWith("/git/trees") && init?.method === "POST") {
        return new Response(JSON.stringify({ sha: "t2" }), { status: 201 });
      }
      if (url.endsWith("/git/commits") && init?.method === "POST") {
        return new Response(JSON.stringify({ sha: "c2" }), { status: 201 });
      }
      if (url.includes("/git/refs/heads/main") && init?.method === "PATCH") {
        remoteDeleted = false;
        return new Response(JSON.stringify({ object: { sha: "c2" } }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    const engine = createWebSyncEngine({ store, settings, api });
    const first = await engine.syncNow();
    expect(first.status).toBe("conflict");
    expect(first.conflicts[0].path).toBe(relPath);

    const resolved = await engine.resolveSyncConflict(relPath, "overwrite");
    expect(resolved.status).toBe("idle");
    expect(resolved.conflicts).toHaveLength(0);
    expect(reasons).toContain("sync");
  });

  it("duplicates task conflicts safely and removes orphaned remote-deleted path", async () => {
    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");
    const settings = createWebSettingsStore(undefined, { repo: "htthong/mize-notes", branch: "main" });

    const task = await store.createTask({ title: "Việc bị xóa trên remote", dueDate: "2026-12-08" });
    const relPath = `tasks/${task.fileName}`;
    await store.putBaseline({ relPath, baseSha: "oldtaskbase", remoteSha: "oldtaskbase" });
    await store.updateTask(task.id, { notes: "Ghi chú thêm trên web" });

    let pushed = false;
    const api = createGithubProxyApi(async (url, init) => {
      if (url.includes("/git/ref/heads/main")) {
        return new Response(JSON.stringify({ object: { sha: pushed ? "c2" : "c1" } }), { status: 200 });
      }
      if (url.includes("/git/commits/")) {
        return new Response(JSON.stringify({ sha: "c1", tree: { sha: "t1" } }), { status: 200 });
      }
      if (url.includes("/git/trees/t1")) {
        return new Response(JSON.stringify({ sha: "t1", truncated: false, tree: [] }), { status: 200 });
      }
      if (url.endsWith("/git/blobs") && init?.method === "POST") {
        return new Response(JSON.stringify({ sha: "blob_dup" }), { status: 201 });
      }
      if (url.endsWith("/git/trees") && init?.method === "POST") {
        return new Response(JSON.stringify({ sha: "t2" }), { status: 201 });
      }
      if (url.endsWith("/git/commits") && init?.method === "POST") {
        return new Response(JSON.stringify({ sha: "c2" }), { status: 201 });
      }
      if (url.includes("/git/refs/heads/main") && init?.method === "PATCH") {
        pushed = true;
        return new Response(JSON.stringify({ object: { sha: "c2" } }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    const engine = createWebSyncEngine({ store, settings, api });
    const first = await engine.syncNow();
    expect(first.status).toBe("conflict");

    const resolved = await engine.resolveSyncConflict(relPath, "duplicate");
    expect(resolved.status).toBe("idle");
    const tasks = await store.listTasks();
    expect(tasks.some((t) => t.title.includes("(Bản sao xung đột)"))).toBe(true);
    expect(tasks.some((t) => t.id === task.id)).toBe(false);
  });

  it("migrates lazy remote media baselines on folder rename and exposes them in listPageAssets", async () => {
    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");
    const media = createWebMediaManager({
      store,
      getRepoRef: () => ({ owner: "htthong", repo: "mize-notes", branch: "main" }),
    });

    const page = await store.createPage("Tên cũ", "root");
    const oldAssetPath = `pages/${page.folder}/assets/chart.png`;
    await store.putBaseline({ relPath: oldAssetPath, baseSha: "imgsha1", remoteSha: "imgsha1" });
    await store.updatePage(page.id, { body: "![chart](./assets/chart.png)\n" });

    const assetsBefore = await media.listPageAssets(page.id);
    expect(assetsBefore.some((a) => a.fileName === "chart.png")).toBe(true);

    const renamed = await store.updatePage(page.id, { title: "Tên mới", renameFolder: true });
    const baselines = await store.getBaselines();
    expect(baselines.has(oldAssetPath)).toBe(true);
    const pendingMoves = await store.getPendingMediaMoves();
    expect(pendingMoves).toContainEqual({
      fromRelPath: oldAssetPath,
      toRelPath: `pages/${renamed.folder}/assets/chart.png`,
      remoteSha: "imgsha1",
    });
    const assetsAfter = await media.listPageAssets(page.id);
    expect(assetsAfter.some((a) => a.fileName === "chart.png")).toBe(true);
    expect(media.toStoredBody(`![chart](${media.mediaUrl(page.id, "chart.png")})`, page.id)).toBe(
      "![chart](./assets/chart.png)"
    );
  });
});

describe("Review Critical #3: SSRF mixed dot encodings, .localdomain, and redirect blocking", () => {
  it("blocks mixed percent-encoded dot segments and .localdomain/.arpa hosts", () => {
    expect(validateAiProxyTargetUrl("https://api.openai.com/v1/chat/completions/%2e./secret/models").ok).toBe(false);
    expect(validateAiProxyTargetUrl("https://api.openai.com/v1/.%2e/models").ok).toBe(false);
    expect(validateAiProxyTargetUrl("https://api.openai.com/v1/..%2fmodels").ok).toBe(false);
    expect(validateAiProxyTargetUrl("https://api.openai.com/v1/%252e%252e/models").ok).toBe(false);
    expect(validateAiProxyTargetUrl("https://host.localdomain/v1/models").ok).toBe(false);
    expect(validateAiProxyTargetUrl("https://1.0.0.127.in-addr.arpa/v1/models").ok).toBe(false);
  });

  it("does not follow HTTP 3xx redirects in /api/ai/proxy", async () => {
    const cookie = `__Host-mize_session=${await encryptSessionPayload(
      { v: 1, login: "htthong", accessToken: "ghu_1", issuedAt: Date.now() },
      ENV.SESSION_SECRET
    )}`;
    let capturedRedirect: RequestRedirect | undefined;
    globalThis.fetch = vi.fn(async (_u, init) => {
      capturedRedirect = init?.redirect;
      return new Response(null, { status: 302, headers: { Location: "http://169.254.169.254/latest" } });
    }) as unknown as typeof fetch;

    const res = await aiProxy({
      request: new Request("https://notes.pages.dev/api/ai/proxy", {
        method: "POST",
        headers: { Cookie: cookie, Origin: "https://notes.pages.dev", "X-Mize-Web": "1" },
        body: JSON.stringify({ targetUrl: "https://api.openai.com/v1/models", method: "GET" }),
      }),
      env: ENV,
      params: {},
    });
    expect(capturedRedirect).toBe("manual");
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error?: string };
    expect(body.error?.toLowerCase()).toContain("redirect");
  });
});

describe("Review Critical #4 & Important #5/#6/#7/#8: auth, media retries, YAML, Web UI & touch targets", () => {
  it("preserves status 'session_expired' during bootstrap when refresh returns 401 and warns on offline logout", async () => {
    const kv = createMemoryKVStore();
    const bundle = createWebClientBundle({
      kv,
      fetchImpl: vi.fn(async (input: string | URL | Request) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (u === "/api/auth/me") {
          return new Response(
            JSON.stringify({
              authenticated: true,
              user: { login: "htthong" },
              expiresAt: Date.now() - 10_000,
              canRefresh: true,
              defaultRepo: "htthong/mize-notes",
            }),
            { status: 200 }
          );
        }
        if (u === "/api/auth/logout") {
          throw new Error("offline");
        }
        return new Response(JSON.stringify({ code: "SESSION_EXPIRED" }), { status: 401 });
      }) as unknown as typeof fetch,
    });
    const snap = await bundle.bootstrap();
    expect(snap.status).toBe("session_expired");

    const logoutRes = await bundle.bridge.logoutWithOptions({ syncFirst: false, keepLocalCache: true });
    expect(logoutRes.ok).toBe(false);
    expect(logoutRes.error).toContain("cookie");
    bundle.dispose();
  });

  it("allows media <img> recovery across multiple expiry epochs without infinite loops", () => {
    const map = new WeakMap<object, number>();
    const fakeImg = { id: "img1" };
    // Epoch 0: retry once, block duplicate within same epoch
    expect(shouldRetryMediaImage(map, fakeImg, 0)).toBe(true);
    expect(shouldRetryMediaImage(map, fakeImg, 0)).toBe(false);
    // Epoch 1 (after tab resume/online recovery): allowed to retry again
    expect(shouldRetryMediaImage(map, fakeImg, 1)).toBe(true);
    expect(shouldRetryMediaImage(map, fakeImg, 1)).toBe(false);
  });

  it("BL-39: gates media <img> auth recovery on expiry or confirmed 401 TOKEN_EXPIRED and reloads without refresh on 200 OK", async () => {
    const now = 1_700_000_000_000;
    const mediaSrc = "/api/media/htthong/mize-notes/main/pages/p1/assets/pic.png";

    // 1. Offline -> ignore immediately (0 fetch calls)
    const offlineFetch = vi.fn();
    expect(
      await resolveMediaAuthRecoveryAction(mediaSrc, {
        fetchImpl: offlineFetch as unknown as typeof fetch,
        isOnline: () => false,
        now: () => now,
      })
    ).toBe("ignore");
    expect(offlineFetch).not.toHaveBeenCalled();

    // 2. Unauthenticated or canRefresh: false -> ignore
    expect(
      await resolveMediaAuthRecoveryAction(mediaSrc, {
        probeMe: async () => ({ authenticated: false }),
        now: () => now,
      })
    ).toBe("ignore");
    expect(
      await resolveMediaAuthRecoveryAction(mediaSrc, {
        probeMe: async () => ({ authenticated: true, canRefresh: false, expiresAt: now - 10_000 }),
        now: () => now,
      })
    ).toBe("ignore");

    // 3. canRefresh: true & within 5m / past expiresAt -> refresh_and_reload without probing media URL
    const mediaNotCalledFetch = vi.fn();
    expect(
      await resolveMediaAuthRecoveryAction(mediaSrc, {
        fetchImpl: mediaNotCalledFetch as unknown as typeof fetch,
        probeMe: async () => ({ authenticated: true, canRefresh: true, expiresAt: now + 2 * 60_000 }),
        now: () => now,
      })
    ).toBe("refresh_and_reload");
    expect(mediaNotCalledFetch).not.toHaveBeenCalled();

    // 4. Token still valid + media 404 / 502 / 401 SESSION_MISSING -> ignore (never trigger refresh)
    const validMe = async () => ({
      authenticated: true,
      canRefresh: true,
      expiresAt: now + 3_600_000,
    });
    for (const resp of [
      new Response(JSON.stringify({ error: "Media not found" }), { status: 404 }),
      new Response(JSON.stringify({ error: "Bad gateway" }), { status: 502 }),
      new Response(JSON.stringify({ code: "SESSION_MISSING" }), { status: 401 }),
    ]) {
      expect(
        await resolveMediaAuthRecoveryAction(mediaSrc, {
          probeMe: validMe,
          fetchImpl: (async () => resp) as unknown as typeof fetch,
          now: () => now,
        })
      ).toBe("ignore");
    }

    // 5. Token still looks valid + media probe confirms 401 TOKEN_EXPIRED (early revocation) -> refresh_and_reload
    expect(
      await resolveMediaAuthRecoveryAction(mediaSrc, {
        probeMe: validMe,
        fetchImpl: (async () =>
          new Response(JSON.stringify({ code: "TOKEN_EXPIRED", canRefresh: true }), {
            status: 401,
          })) as unknown as typeof fetch,
        now: () => now,
      })
    ).toBe("refresh_and_reload");

    // 6. Token already refreshed concurrently + media probe returns 200 OK -> reload_only & cancels body stream
    const cancelSpy = vi.fn(async () => undefined);
    const fake200 = {
      ok: true,
      status: 200,
      body: { cancel: cancelSpy },
    } as unknown as Response;
    expect(
      await resolveMediaAuthRecoveryAction(mediaSrc, {
        probeMe: validMe,
        fetchImpl: (async () => fake200) as unknown as typeof fetch,
        now: () => now,
      })
    ).toBe("reload_only");
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it("quotes YAML titles starting with '-' or '---' and parses multi-line scalars", () => {
    const rawDash = stringifyMain(
      {
        id: "a1b2",
        title: "- Việc đầu tiên",
        parentId: "root",
        created: "2026-12-05T10:00:00.000Z",
        updated: "2026-12-05T10:00:00.000Z",
        noSync: false,
        isTemplate: false,
      },
      "Body\n"
    );
    expect(rawDash).toContain('title: "- Việc đầu tiên"');
    expect(parseMain(rawDash).meta.title).toBe("- Việc đầu tiên");

    const multiLine = [
      "---",
      "id: a1b2",
      "title: >-",
      "  Tiêu đề nhiều",
      "  dòng từ Desktop",
      "parentId: root",
      "created: 2026-12-05T10:00:00.000Z",
      "updated: 2026-12-05T10:00:00.000Z",
      "---",
      "Body",
    ].join("\n");
    expect(parseMain(multiLine).meta.title).toBe("Tiêu đề nhiều dòng từ Desktop");
  });

  it("hides wifiOnlyMedia in GithubSettingsTab & reminder bell in Chat on Web, and enforces >=40px tablet touch targets", () => {
    setPlatformInfoOverride({ isMobile: false, os: "windows" });
    setWebRuntimeBridge({
      getSnapshot: () => ({
        status: "ready",
        user: { login: "htthong" },
        repos: [],
        selectedRepo: "htthong/mize-notes",
        selectedBranch: "main",
      }),
      subscribe: () => () => {},
      startLogin: () => {},
      loginAsGuest: async () => ({ ok: true }),
      selectRepo: async () => {},
      getLogoutSummary: async () => ({ dirtyCount: 0, noSyncCount: 0 }),
      logoutWithOptions: async () => ({ ok: true }),
      getCacheStats: async () => ({ fileCount: 0, totalBytes: 0, dirtyCount: 0 }),
      clearCacheAndResync: async () => {},
      clearGuestData: async () => {},
      hasUnsyncedChanges: async () => false,
      isSyncing: () => false,
      recoverImageLoadError: async () => true,
      dispose: () => {},
    });

    const ghHtml = renderToStaticMarkup(
      createElement(GithubSettingsTab, {
        syncEnabled: true,
        setSyncEnabled: () => {},
        syncRepo: "htthong/mize-notes",
        setSyncRepo: () => {},
        syncBranch: "main",
        setSyncBranch: () => {},
        syncAutoSec: "15",
        setSyncAutoSec: () => {},
        oauthClientId: "",
        setOauthClientId: () => {},
        wifiOnlyMedia: false,
        setWifiOnlyMedia: () => {},
        tokenConfigured: true,
        setTokenConfigured: () => {},
        inputCls: "",
      })
    );
    expect(ghHtml).not.toContain("Chỉ đồng bộ ảnh qua Wi-Fi");

    const chatHtml = renderToStaticMarkup(createElement(Chat, {}));
    expect(chatHtml).not.toContain("Thông báo nhắc hẹn");

    const tabletHtml = renderToStaticMarkup(
      createElement(Shell, { initialViewport: "tablet", forceWindowControls: false })
    );
    expect(tabletHtml).toContain("min-h-[40px]");
    expect(tabletHtml).toContain("h-10 w-10");
  });
});
