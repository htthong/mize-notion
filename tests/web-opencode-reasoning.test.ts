import { afterEach, describe, expect, it, vi } from "vitest";
import type { MizePagesEnv } from "../functions/api/_lib/cfTypes";
import { encryptSessionPayload } from "../functions/api/_lib/crypto";
import { onRequestPost as aiProxy } from "../functions/api/ai/proxy";
import type { AiStreamEvent } from "../src/client/MizeClient";
import { listWebAiModels, streamWebChatCompletion } from "../src/client/web/ai/aiProxyClient";
import { startWebAiChat } from "../src/client/web/ai/chatRunner";
import {
  CATALOG_STORAGE_KEY,
  createOpenCodeReasoningRuntime,
  detectOpencodeProviderBucket,
  isOpencodeBaseUrl,
  isReasoningEffort400Error,
  isUnsupportedEffortParameterError,
  MODELS_DEV_V2_CATALOG_URL,
  offlineFallbackCapabilities,
  parseModelsDevV2Catalog,
  resolveMaxReasoningEffort,
  resolveReasoningEffortCandidates,
} from "../src/client/web/ai/opencodeReasoning";
import { createWebMediaManager } from "../src/client/web/media";
import { createMemoryKVStore } from "../src/client/web/storage/idb";
import { createWebSettingsStore, type StorageLike } from "../src/client/web/storage/settingsStore";
import { createWorkspaceStore } from "../src/client/web/storage/workspaceStore";

const ENV: MizePagesEnv = {
  GITHUB_APP_CLIENT_ID: "Iv1.testclient",
  GITHUB_APP_CLIENT_SECRET: "secret-client-val",
  ALLOWED_GITHUB_USER: "htthong",
  SESSION_SECRET: "0123456789abcdef0123456789abcdef0123456789abcdef",
  DEFAULT_GITHUB_REPO: "htthong/mize-notes",
  DEFAULT_GITHUB_BRANCH: "main",
  GITHUB_APP_INSTALL_URL: "https://github.com/settings/installations/123",
};

const origFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
});

function createMemStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => {
      store.set(k, v);
    },
    removeItem: (k) => {
      store.delete(k);
    },
  };
}

async function makeSessionCookie() {
  const encoded = await encryptSessionPayload(
    {
      v: 1,
      login: "htthong",
      name: "Thanh Thong",
      accessToken: "ghu_valid_tok",
      refreshToken: "ghr_valid_ref",
      expiresAt: Date.now() + 3_600_000,
      issuedAt: Date.now(),
    },
    ENV.SESSION_SECRET
  );
  return `__Host-mize_session=${encoded}`;
}

function sampleCatalogJson() {
  return {
    openai: {
      id: "openai",
      models: {
        "gpt-4o-mini": { capabilities: { reasoning: { supported: false } } },
      },
    },
    "opencode-go": {
      id: "opencode-go",
      models: {
        "deepseek-v4.1-flash": {
          id: "deepseek-v4.1-flash",
          capabilities: {
            reasoning: {
              supported: true,
              effort: ["low", "medium", "high", "max"],
              default: "medium",
            },
          },
        },
        "qwen3.8-max": {
          capabilities: {
            reasoning: {
              supported: true,
              effort: ["low", "medium", "xhigh"],
            },
          },
        },
        "shared-model": {
          capabilities: {
            reasoning: {
              supported: true,
              effort: ["low", "max"],
            },
          },
        },
        "fixed-think-replay": {
          capabilities: {
            reasoning: { supported: true, toggle: true },
          },
          compat: { requiresReasoningContentOnAssistantMessages: true },
        },
      },
    },
    opencode: {
      id: "opencode",
      models: {
        hy4: {
          capabilities: {
            reasoning: { supported: true, effort: ["none", "high"] },
          },
        },
        "big-pickle": {
          capabilities: {
            reasoning: { supported: true, toggle: true },
          },
        },
        "shared-model": {
          capabilities: {
            reasoning: { supported: true, effort: ["low", "high"] },
          },
        },
        "non-reasoning": {
          capabilities: {
            reasoning: { supported: false },
          },
        },
      },
    },
  };
}

describe("Web OpenCode reasoning bucket detection, effort ordering & 400 classifier", () => {
  it("detects opencode-go vs opencode accurately and rejects non-opencode or spoofed URLs", () => {
    expect(isOpencodeBaseUrl("https://opencode.ai/zen/go/v1")).toBe(true);
    expect(detectOpencodeProviderBucket("https://opencode.ai/zen/go/v1")).toBe("opencode-go");
    expect(detectOpencodeProviderBucket("https://opencode.ai/zen/go")).toBe("opencode-go");
    expect(detectOpencodeProviderBucket("https://opencode.ai/inference/go/v1")).toBe("opencode-go");
    expect(detectOpencodeProviderBucket("https://OPENCODE.AI/ZEN/GO/v1?x=1")).toBe("opencode-go");
    expect(detectOpencodeProviderBucket("https://api.opencode.ai/zen/go/v1")).toBe("opencode-go");

    expect(detectOpencodeProviderBucket("https://opencode.ai/zen/v1")).toBe("opencode");
    expect(detectOpencodeProviderBucket("https://opencode.ai/inference/v1")).toBe("opencode");
    expect(detectOpencodeProviderBucket("https://opencode.ai/zen/gossip/v1")).toBe("opencode");
    expect(detectOpencodeProviderBucket("https://opencode.ai/v1")).toBe("opencode");

    expect(detectOpencodeProviderBucket("https://api.openai.com/v1")).toBeNull();
    expect(detectOpencodeProviderBucket("https://openrouter.ai/api/v1")).toBeNull();
    expect(detectOpencodeProviderBucket("https://evil.example/opencode.ai/zen/go/v1")).toBeNull();
    expect(detectOpencodeProviderBucket("https://evil.example/a.opencode.ai/zen/go/v1")).toBeNull();
    expect(detectOpencodeProviderBucket("https://notopencode.ai/zen/v1")).toBeNull();
    expect(detectOpencodeProviderBucket("")).toBeNull();
  });

  it("resolves max reasoning effort per canonical ordering and handles edge cases & bucket isolation", () => {
    expect(
      resolveMaxReasoningEffort({ supported: true, effort: ["low", "high", "max"] })
    ).toBe("max");
    expect(
      resolveReasoningEffortCandidates({ supported: true, effort: ["low", "high", "max"] })
    ).toEqual(["max", "high", "low"]);
    expect(
      resolveMaxReasoningEffort({ supported: true, effort: ["low", "medium", "xhigh"] })
    ).toBe("xhigh");
    expect(resolveMaxReasoningEffort({ supported: true, effort: ["none", "high"] })).toBe("high");
    expect(resolveMaxReasoningEffort({ supported: true, effort: ["minimal"] })).toBe("minimal");
    expect(resolveMaxReasoningEffort({ supported: true, effort: ["none"] })).toBeNull();
    expect(resolveMaxReasoningEffort({ supported: true, effort: [], toggle: true })).toBeNull();
    expect(resolveMaxReasoningEffort({ supported: true, effort: [], hasBudget: true })).toBeNull();
    expect(resolveMaxReasoningEffort({ supported: false, effort: ["max"] })).toBeNull();

    const parsed = parseModelsDevV2Catalog(sampleCatalogJson(), '"v1"', 1000);
    expect(parsed).not.toBeNull();
    expect(resolveMaxReasoningEffort(parsed!["opencode-go"]["shared-model"])).toBe("max");
    expect(resolveMaxReasoningEffort(parsed!.opencode["shared-model"])).toBe("high");
    expect(parsed!.opencode["qwen3.8-max"]).toBeUndefined();

    expect(resolveMaxReasoningEffort(offlineFallbackCapabilities("opencode-go", "deepseek-v4.1-flash")!)).toBe("max");
    expect(resolveMaxReasoningEffort(offlineFallbackCapabilities("opencode", "big-pickle")!)).toBeNull();
    expect(offlineFallbackCapabilities("opencode-go", "brand-new-unknown")).toBeNull();
  });

  it("classifies reasoning_effort 400 errors without misclassifying reasoning_content or non-400 errors", () => {
    expect(
      isReasoningEffort400Error(
        400,
        JSON.stringify({
          error: {
            message: "Invalid value for 'reasoning_effort': 'max'",
            param: "reasoning_effort",
          },
        })
      )
    ).toBe(true);
    expect(
      isUnsupportedEffortParameterError('{"error":{"message":"Unsupported parameter: reasoning_effort"}}')
    ).toBe(true);
    expect(
      isUnsupportedEffortParameterError('{"error":{"message":"Invalid value for reasoning_effort: max"}}')
    ).toBe(false);

    expect(
      isReasoningEffort400Error(
        400,
        JSON.stringify({
          error: { message: "The reasoning_content in the thinking mode must be passed back to the API." },
        })
      )
    ).toBe(false);
    expect(
      isReasoningEffort400Error(400, '{"error":{"message":"maximum context length exceeded"}}')
    ).toBe(false);
    expect(
      isReasoningEffort400Error(500, '{"error":{"message":"Invalid reasoning_effort"}}')
    ).toBe(false);
  });
});

describe("Cloudflare /api/ai/proxy pinned models.dev catalog branch", () => {
  it("enforces session auth, strips Authorization, maps upstream 304 to 200 + X-Upstream-Status: 304, and keeps SSRF intact", async () => {
    const unauth = await aiProxy({
      request: new Request("https://notes.pages.dev/api/ai/proxy", {
        method: "POST",
        headers: { Origin: "https://notes.pages.dev", "X-Mize-Web": "1" },
        body: JSON.stringify({ targetUrl: MODELS_DEV_V2_CATALOG_URL, method: "GET" }),
      }),
      env: ENV,
      params: {},
    });
    expect(unauth.status).toBe(401);

    const cookie = await makeSessionCookie();

    // Non-pinned models.dev URL must still be rejected by SSRF validation
    const disallowed = await aiProxy({
      request: new Request("https://notes.pages.dev/api/ai/proxy", {
        method: "POST",
        headers: { Cookie: cookie, Origin: "https://notes.pages.dev", "X-Mize-Web": "1" },
        body: JSON.stringify({ targetUrl: "https://models.dev/other.json", method: "GET" }),
      }),
      env: ENV,
      params: {},
    });
    expect(disallowed.status).toBe(400);

    // 200 OK catalog fetch: strips apiKey/Authorization and forwards ETag + If-None-Match
    globalThis.fetch = vi.fn(async (url, init) => {
      expect(url).toBe(MODELS_DEV_V2_CATALOG_URL);
      const h = new Headers(init?.headers);
      expect(h.get("Authorization")).toBeNull();
      expect(h.get("If-None-Match")).toBe('"etag-v1"');
      return new Response(JSON.stringify(sampleCatalogJson()), {
        status: 200,
        headers: { "Content-Type": "application/json", ETag: '"etag-v2"' },
      });
    }) as unknown as typeof fetch;

    const ok200 = await aiProxy({
      request: new Request("https://notes.pages.dev/api/ai/proxy", {
        method: "POST",
        headers: { Cookie: cookie, Origin: "https://notes.pages.dev", "X-Mize-Web": "1" },
        body: JSON.stringify({
          targetUrl: MODELS_DEV_V2_CATALOG_URL,
          method: "GET",
          apiKey: "sk-must-not-leak",
          ifNoneMatch: '"etag-v1"',
        }),
      }),
      env: ENV,
      params: {},
    });
    expect(ok200.status).toBe(200);
    expect(ok200.headers.get("ETag")).toBe('"etag-v2"');
    expect(await ok200.json()).toHaveProperty("opencode-go");

    // Upstream 304 Not Modified -> RFC 9110-safe 200 OK + X-Upstream-Status: 304 + {"notModified":true}
    globalThis.fetch = vi.fn(async () => {
      return new Response(null, { status: 304, headers: { ETag: '"etag-v2"' } });
    }) as unknown as typeof fetch;

    const ok304 = await aiProxy({
      request: new Request("https://notes.pages.dev/api/ai/proxy", {
        method: "POST",
        headers: { Cookie: cookie, Origin: "https://notes.pages.dev", "X-Mize-Web": "1" },
        body: JSON.stringify({
          targetUrl: MODELS_DEV_V2_CATALOG_URL,
          method: "GET",
          ifNoneMatch: '"etag-v2"',
        }),
      }),
      env: ENV,
      params: {},
    });
    expect(ok304.status).toBe(200);
    expect(ok304.headers.get("X-Upstream-Status")).toBe("304");
    expect(ok304.headers.get("ETag")).toBe('"etag-v2"');
    expect(await ok304.json()).toEqual({ notModified: true });

    // Upstream 302 redirect still blocked with 502
    globalThis.fetch = vi.fn(async () => {
      return new Response(null, {
        status: 302,
        headers: { Location: "https://evil.example/x" },
      });
    }) as unknown as typeof fetch;

    const redir = await aiProxy({
      request: new Request("https://notes.pages.dev/api/ai/proxy", {
        method: "POST",
        headers: { Cookie: cookie, Origin: "https://notes.pages.dev", "X-Mize-Web": "1" },
        body: JSON.stringify({ targetUrl: MODELS_DEV_V2_CATALOG_URL, method: "GET" }),
      }),
      env: ENV,
      params: {},
    });
    expect(redir.status).toBe(502);
  });
});

describe("Web OpenCode catalog cache, single-flight abort isolation & /models anti-storm", () => {
  it("caches compact JSON in localStorage, handles X-Upstream-Status: 304, recovers corruption, and clears downgrades on new ETag", async () => {
    const storage = createMemStorage();
    let nowMs = 1_700_000_000_000;
    let mode: "v1" | "304_proxy" | "v2" | "fail" = "v1";
    const catalogCalls: Array<Record<string, unknown>> = [];

    const fetchAuth = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (body.targetUrl === MODELS_DEV_V2_CATALOG_URL) {
        catalogCalls.push(body);
        if (mode === "v1") {
          return new Response(JSON.stringify(sampleCatalogJson()), {
            status: 200,
            headers: { "Content-Type": "application/json", ETag: '"etag-1"' },
          });
        }
        if (mode === "304_proxy") {
          return new Response(JSON.stringify({ notModified: true }), {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "X-Upstream-Status": "304",
              ETag: '"etag-1"',
            },
          });
        }
        if (mode === "v2") {
          const cat = sampleCatalogJson();
          cat["opencode-go"].models["qwen3.8-max"].capabilities.reasoning.effort = ["low", "max"];
          return new Response(JSON.stringify(cat), {
            status: 200,
            headers: { "Content-Type": "application/json", ETag: '"etag-2"' },
          });
        }
        return new Response("upstream down", { status: 502 });
      }
      return new Response("{}", { status: 404 });
    });

    const runtime = createOpenCodeReasoningRuntime({ storage, now: () => nowMs });

    // 1) Initial fetch -> compact persisted cache (no gpt-4o-mini)
    const p1 = await runtime.resolvePlan({
      bucket: "opencode-go",
      baseUrl: "https://opencode.ai/zen/go/v1",
      apiKey: "sk-oc",
      model: "qwen3.8-max",
      fetchAuth,
    });
    expect(p1.candidates[0]).toBe("xhigh");
    expect(catalogCalls).toHaveLength(1);
    const saved = storage.getItem(CATALOG_STORAGE_KEY) ?? "";
    expect(saved).toContain("qwen3.8-max");
    expect(saved).not.toContain("gpt-4o-mini");

    // 2) Within 24h TTL -> zero extra fetches
    nowMs += 3_600_000;
    const p2 = await runtime.resolvePlan({
      bucket: "opencode",
      baseUrl: "https://opencode.ai/zen/v1",
      apiKey: "sk-oc",
      model: "hy4",
      fetchAuth,
    });
    expect(p2.candidates[0]).toBe("high");
    expect(catalogCalls).toHaveLength(1);

    // 3) After 24h TTL -> sends ifNoneMatch, handles X-Upstream-Status: 304
    nowMs += 25 * 3_600_000;
    mode = "304_proxy";
    const p3 = await runtime.resolvePlan({
      bucket: "opencode-go",
      baseUrl: "https://opencode.ai/zen/go/v1",
      apiKey: "sk-oc",
      model: "qwen3.8-max",
      fetchAuth,
    });
    expect(p3.candidates[0]).toBe("xhigh");
    expect(catalogCalls).toHaveLength(2);
    expect(catalogCalls[1].ifNoneMatch).toBe('"etag-1"');

    // 4) Record downgrade, expire TTL -> new ETag v2 updates capability and clears downgrade
    runtime.recordEffortRejection(
      "opencode-go",
      "qwen3.8-max",
      ["xhigh", "low"],
      "xhigh",
      "Invalid value for reasoning_effort"
    );
    expect(runtime.activeEffort("opencode-go", "qwen3.8-max", ["xhigh", "low"])).toBe("low");

    nowMs += 25 * 3_600_000;
    mode = "v2";
    const p4 = await runtime.resolvePlan({
      bucket: "opencode-go",
      baseUrl: "https://opencode.ai/zen/go/v1",
      apiKey: "sk-oc",
      model: "qwen3.8-max",
      fetchAuth,
    });
    expect(p4.candidates[0]).toBe("max");
    expect(runtime.activeEffort("opencode-go", "qwen3.8-max", p4.candidates)).toBe("max");

    // 5) Stale-while-error fallback when catalog returns 502 after TTL
    nowMs += 25 * 3_600_000;
    mode = "fail";
    const p5 = await runtime.resolvePlan({
      bucket: "opencode-go",
      baseUrl: "https://opencode.ai/zen/go/v1",
      apiKey: "sk-oc",
      model: "qwen3.8-max",
      fetchAuth,
    });
    expect(p5.candidates[0]).toBe("max");

    // 6) Corrupted localStorage entry recovers cleanly
    storage.setItem(CATALOG_STORAGE_KEY, "{broken-json");
    mode = "v1";
    const freshRuntime = createOpenCodeReasoningRuntime({ storage, now: () => nowMs });
    const p6 = await freshRuntime.resolvePlan({
      bucket: "opencode",
      baseUrl: "https://opencode.ai/zen/v1",
      apiKey: "sk-oc",
      model: "hy4",
      fetchAuth,
    });
    expect(p6.candidates[0]).toBe("high");
  });

  it("isolates caller abort from shared single-flight catalog fetch without poisoning concurrent callers or cooldown", async () => {
    const storage = createMemStorage();
    let resolveUpstream!: (res: Response) => void;
    let internalSignalAborted = false;
    let fetchCount = 0;

    const fetchAuth = vi.fn((_url: string, init?: RequestInit) => {
      fetchCount += 1;
      init?.signal?.addEventListener("abort", () => {
        internalSignalAborted = true;
      });
      return new Promise<Response>((resolve) => {
        resolveUpstream = resolve;
      });
    });

    const runtime = createOpenCodeReasoningRuntime({ storage });
    const acA = new AbortController();
    const acB = new AbortController();

    const pA = runtime.resolvePlan({
      bucket: "opencode-go",
      baseUrl: "https://opencode.ai/zen/go/v1",
      apiKey: "sk-oc",
      model: "qwen3.8-max",
      fetchAuth,
      signal: acA.signal,
    });
    const pB = runtime.resolvePlan({
      bucket: "opencode-go",
      baseUrl: "https://opencode.ai/zen/go/v1",
      apiKey: "sk-oc",
      model: "qwen3.8-max",
      fetchAuth,
      signal: acB.signal,
    });

    // Abort caller A while shared fetch is still pending
    acA.abort();
    await expect(pA).rejects.toMatchObject({ name: "AbortError" });
    expect(internalSignalAborted).toBe(false);
    expect(fetchCount).toBe(1);

    // Complete upstream fetch -> caller B succeeds cleanly from the same single-flight fetch
    resolveUpstream(
      new Response(JSON.stringify(sampleCatalogJson()), {
        status: 200,
        headers: { "Content-Type": "application/json", ETag: '"etag-sf"' },
      })
    );
    const resB = await pB;
    expect(resB.candidates[0]).toBe("xhigh");
    expect(fetchCount).toBe(1);
  });

  it("caches empty /models capabilities against per-step storms and safely ingests /models in listWebAiModels", async () => {
    const storage = createMemStorage();
    let modelsFetches = 0;

    const fetchAuth = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { targetUrl?: string };
      if (body.targetUrl === MODELS_DEV_V2_CATALOG_URL) {
        return new Response(JSON.stringify(sampleCatalogJson()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (body.targetUrl === "https://opencode.ai/zen/v1/models") {
        modelsFetches += 1;
        return new Response(
          JSON.stringify({ data: [{ id: "mystery-zen", object: "model" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (body.targetUrl === "https://opencode.ai/zen/go/v1/models") {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "fresh-go-model",
                capabilities: { reasoning: { supported: true, effort: ["low", "xhigh"] } },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("{}", { status: 404 });
    });

    const runtime = createOpenCodeReasoningRuntime({ storage });

    // Unknown model on Zen -> /models returns no capabilities -> cached so 5 calls trigger only 1 fetch
    for (let i = 0; i < 5; i += 1) {
      const plan = await runtime.resolvePlan({
        bucket: "opencode",
        baseUrl: "https://opencode.ai/zen/v1",
        apiKey: "sk-oc",
        model: "mystery-zen",
        fetchAuth,
      });
      expect(plan.candidates).toEqual([]);
    }
    expect(modelsFetches).toBe(1);

    // Opportunistic ingestion via listWebAiModels populates /models cache for OpenCode Go
    const listed = await listWebAiModels(fetchAuth, {
      baseUrl: "https://opencode.ai/zen/go/v1",
      apiKey: "sk-oc",
      reasoningRuntime: runtime,
    });
    expect(listed).toEqual(["fresh-go-model"]);
    const ingestedPlan = await runtime.resolvePlan({
      bucket: "opencode-go",
      baseUrl: "https://opencode.ai/zen/go/v1",
      apiKey: "sk-oc",
      model: "fresh-go-model",
      fetchAuth,
    });
    expect(ingestedPlan.candidates[0]).toBe("xhigh");
  });
});

describe("End-to-end Web AI chat: payload injection, 400 downgrade & reasoning_content replay", () => {
  it("injects effort only on OpenCode, downgrades 400 with session cache, and replays reasoning_content across tool rounds", async () => {
    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");
    const media = createWebMediaManager({
      store,
      getRepoRef: () => ({ owner: "htthong", repo: "mize-notes", branch: "main" }),
    });
    const settings = createWebSettingsStore(undefined, { repo: "htthong/mize-notes", branch: "main" });
    await settings.saveSettings({
      ai: {
        baseUrl: "https://opencode.ai/zen/go/v1",
        model: "deepseek-v4.1-flash",
        apiKey: "sk-oc-key",
      },
    });

    const runtime = createOpenCodeReasoningRuntime({ storage: createMemStorage() });
    const sentChatBodies: Array<Record<string, unknown>> = [];
    let chatCall = 0;

    const fetchAuth = vi.fn(async (_url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        targetUrl?: string;
        body?: Record<string, unknown>;
      };
      if (req.targetUrl === MODELS_DEV_V2_CATALOG_URL) {
        return new Response(JSON.stringify(sampleCatalogJson()), {
          status: 200,
          headers: { "Content-Type": "application/json", ETag: '"e1"' },
        });
      }
      if (req.targetUrl === "https://opencode.ai/zen/go/v1/chat/completions") {
        chatCall += 1;
        sentChatBodies.push(req.body ?? {});
        if (chatCall === 1) {
          // Reject "max" with 400 reasoning_effort error
          return new Response(
            JSON.stringify({
              error: {
                message: "Invalid value for 'reasoning_effort': 'max'",
                param: "reasoning_effort",
              },
            }),
            { status: 400, headers: { "Content-Type": "application/json" } }
          );
        }
        if (chatCall === 2) {
          // Downgraded to "high" -> stream reasoning_content-only chunks + duplicate alias + tool call
          const sse = [
            'data: {"choices":[{"delta":{"role":"assistant","content":null,"reasoning_content":"Step A. "}}]}\n\n',
            'data: {"choices":[{"delta":{"reasoning_content":"Step B.","reasoning":"Step B."}}]}\n\n',
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_oc_1","type":"function","function":{"name":"listTasks","arguments":"{}"}}]}}]}\n\n',
            'data: {"choices":[{"finish_reason":"tool_calls","delta":{}}]}\n\n',
            "data: [DONE]\n\n",
          ].join("");
          return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
        }
        // Step 2: should already use cached "high" and include replayed reasoning_content
        const sse = [
          'data: {"choices":[{"delta":{"reasoning_content":"Wrap up"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"Xong rồi."}}]}\n\n',
          'data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\n',
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      return new Response("not found", { status: 404 });
    });

    const events: AiStreamEvent[] = [];
    const handle = await startWebAiChat(
      {
        pageId: null,
        includeTree: false,
        sessionId: "web-sess-1",
        messages: [{ role: "user", content: "Kiểm tra việc hôm nay" }],
      },
      (ev) => events.push(ev),
      { store, media, settings, fetchAuth, reasoningRuntime: runtime }
    );
    await handle.done;

    // Verify no reasoning_content leaked to text-delta
    const visibleText = events
      .filter((e): e is Extract<AiStreamEvent, { type: "text-delta" }> => e.type === "text-delta")
      .map((e) => e.delta)
      .join("");
    expect(visibleText).toBe("Xong rồi.");
    expect(events.some((e) => e.type === "done")).toBe(true);

    // Verify retry & session cache: call 1 = max (400), call 2 = high (200), call 3 = high (200)
    expect(sentChatBodies).toHaveLength(3);
    expect(sentChatBodies[0].reasoning_effort).toBe("max");
    expect(sentChatBodies[1].reasoning_effort).toBe("high");
    expect(sentChatBodies[2].reasoning_effort).toBe("high");

    // Verify reasoning_content replay in Step 2 assistant message
    const step2Msgs = sentChatBodies[2].messages as Array<Record<string, unknown>>;
    const assistantMsg = step2Msgs.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
    expect(assistantMsg?.reasoning_content).toBe("Step A. Step B.");
  });

  it("replays empty reasoning_content after Omit downgrade, skips catalog for non-OpenCode, does not retry unrelated 400, and parses JSON reasoning_content", async () => {
    const runtime = createOpenCodeReasoningRuntime({ storage: createMemStorage() });

    // 1) Non-OpenCode must NOT fetch catalog and must NOT inject reasoning_effort
    let nonOcCatalogHits = 0;
    const nonOcFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        targetUrl?: string;
        body?: Record<string, unknown>;
      };
      if (req.targetUrl === MODELS_DEV_V2_CATALOG_URL) {
        nonOcCatalogHits += 1;
      }
      expect(req.body?.reasoning_effort).toBeUndefined();
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: { content: "Hi", reasoning_content: "Silent thought" },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });
    const nonOcRes = await streamWebChatCompletion({
      fetchAuth: nonOcFetch,
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-openai",
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      reasoningRuntime: runtime,
      onTextDelta: () => {},
    });
    expect(nonOcCatalogHits).toBe(0);
    expect(nonOcRes.text).toBe("Hi");
    expect(nonOcRes.reasoningContent).toBe("Silent thought");

    // 2) Unsupported parameter 400 -> downgrades to omit AND keeps requiresReasoningReplay = true
    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");
    const media = createWebMediaManager({
      store,
      getRepoRef: () => ({ owner: "htthong", repo: "mize-notes", branch: "main" }),
    });
    const settings = createWebSettingsStore(undefined, { repo: "htthong/mize-notes", branch: "main" });
    await settings.saveSettings({
      ai: {
        baseUrl: "https://opencode.ai/zen/go/v1",
        model: "deepseek-v4.1-flash",
        apiKey: "sk-oc-key",
      },
    });
    const omitRuntime = createOpenCodeReasoningRuntime({ storage: createMemStorage() });
    const omitBodies: Array<Record<string, unknown>> = [];
    let omitStep = 0;
    const omitFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        targetUrl?: string;
        body?: Record<string, unknown>;
      };
      if (req.targetUrl === MODELS_DEV_V2_CATALOG_URL) {
        return new Response(JSON.stringify(sampleCatalogJson()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      omitStep += 1;
      omitBodies.push(req.body ?? {});
      if (omitStep === 1) {
        return new Response(
          JSON.stringify({ error: { message: "Unsupported parameter: reasoning_effort" } }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }
      if (omitStep === 2) {
        // Non-streaming JSON tool call with no reasoning_content
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  content: null,
                  tool_calls: [
                    { id: "tc_omit_1", type: "function", function: { name: "listTasks", arguments: "{}" } },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ finish_reason: "stop", message: { content: "Done after omit" } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const omitHandle = await startWebAiChat(
      { pageId: null, includeTree: false, messages: [{ role: "user", content: "go" }] },
      () => {},
      { store, media, settings, fetchAuth: omitFetch, reasoningRuntime: omitRuntime }
    );
    await omitHandle.done;

    expect(omitBodies).toHaveLength(3);
    expect(omitBodies[0].reasoning_effort).toBe("max");
    expect(omitBodies[1].reasoning_effort).toBeUndefined();
    expect(omitBodies[2].reasoning_effort).toBeUndefined();
    const step2Msgs = omitBodies[2].messages as Array<Record<string, unknown>>;
    const asst = step2Msgs.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
    expect(asst?.reasoning_content).toBe("");

    // 3) Unrelated 400 (reasoning_content error) must NOT retry
    let unrelatedAttempts = 0;
    const unrelatedFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as { targetUrl?: string };
      if (req.targetUrl === MODELS_DEV_V2_CATALOG_URL) {
        return new Response(JSON.stringify(sampleCatalogJson()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      unrelatedAttempts += 1;
      return new Response(
        JSON.stringify({
          error: { message: "The reasoning_content in the thinking mode must be passed back to the API." },
        }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    });
    await expect(
      streamWebChatCompletion({
        fetchAuth: unrelatedFetch,
        baseUrl: "https://opencode.ai/zen/go/v1",
        apiKey: "sk-oc",
        model: "qwen3.8-max",
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        reasoningRuntime: createOpenCodeReasoningRuntime({ storage: createMemStorage() }),
        onTextDelta: () => {},
      })
    ).rejects.toThrow(/reasoning_content/);
    expect(unrelatedAttempts).toBe(1);
  });
});
