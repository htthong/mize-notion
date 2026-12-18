import { afterEach, describe, expect, it, vi } from "vitest";
import type { MizePagesEnv } from "../functions/api/_lib/cfTypes";
import { decryptSessionPayload, encryptSessionPayload } from "../functions/api/_lib/crypto";
import { onRequestPost as aiProxy } from "../functions/api/ai/proxy";
import { onRequestPost as authGuest } from "../functions/api/auth/guest";
import { onRequestGet as authMe } from "../functions/api/auth/me";
import { onRequestPost as authRefresh } from "../functions/api/auth/refresh";
import { onRequest as githubProxy } from "../functions/api/github/[[path]]";
import { onRequestGet as mediaProxy } from "../functions/api/media/[[path]]";

const BASE_ENV: MizePagesEnv = {
  GITHUB_APP_CLIENT_ID: "Iv1.testclient",
  GITHUB_APP_CLIENT_SECRET: "secret-client-val",
  ALLOWED_GITHUB_USER: "htthong",
  SESSION_SECRET: "0123456789abcdef0123456789abcdef0123456789abcdef",
  DEFAULT_GITHUB_REPO: "htthong/mize-notes",
  DEFAULT_GITHUB_BRANCH: "main",
  GITHUB_APP_INSTALL_URL: "https://github.com/settings/installations/123",
};

const GUEST_ENV: MizePagesEnv = {
  ...BASE_ENV,
  GUEST_ACCESS_CODE: "MIZE-DEMO-2026",
  GUEST_OPENCODE_API_KEY: "sk-opencode-super-secret-guest-key",
};

const origFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
});

function extractCookiePair(setCookie: string | null): string {
  if (!setCookie) return "";
  return setCookie.split(";", 1)[0] ?? "";
}

async function makeGithubCookie(env: MizePagesEnv = GUEST_ENV) {
  const encoded = await encryptSessionPayload(
    {
      v: 1,
      login: "htthong",
      name: "Thanh Thong",
      accessToken: "ghu_owner_tok",
      refreshToken: "ghr_owner_ref",
      expiresAt: Date.now() + 3_600_000,
      issuedAt: Date.now(),
    },
    env.SESSION_SECRET
  );
  return `__Host-mize_session=${encoded}`;
}

async function loginGuestCookie(env: MizePagesEnv = GUEST_ENV, code = "MIZE-DEMO-2026") {
  const req = new Request("https://notes.pages.dev/api/auth/guest", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Mize-Web": "1",
      Origin: "https://notes.pages.dev",
    },
    body: JSON.stringify({ code }),
  });
  const res = await authGuest({ request: req, env, params: {} });
  return { res, cookie: extractCookiePair(res.headers.get("Set-Cookie")) };
}

describe("Guest auth endpoints & GitHub isolation", () => {
  it("returns 403 GUEST_DISABLED when GUEST_ACCESS_CODE is unset or whitespace", async () => {
    const req = new Request("https://notes.pages.dev/api/auth/guest", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Mize-Web": "1",
        Origin: "https://notes.pages.dev",
      },
      body: JSON.stringify({ code: "anything" }),
    });
    const res = await authGuest({ request: req, env: { ...BASE_ENV, GUEST_ACCESS_CODE: "   " }, params: {} });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("GUEST_DISABLED");
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });

  it("enforces CSRF, validates body, and rejects wrong code without leaking secrets", async () => {
    const noCsrf = await authGuest({
      request: new Request("https://notes.pages.dev/api/auth/guest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: "MIZE-DEMO-2026" }),
      }),
      env: GUEST_ENV,
      params: {},
    });
    expect(noCsrf.status).toBe(403);

    const emptyCode = await authGuest({
      request: new Request("https://notes.pages.dev/api/auth/guest", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Mize-Web": "1" },
        body: JSON.stringify({ code: "   " }),
      }),
      env: GUEST_ENV,
      params: {},
    });
    expect(emptyCode.status).toBe(400);

    const oversized = await authGuest({
      request: new Request("https://notes.pages.dev/api/auth/guest", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Mize-Web": "1" },
        body: JSON.stringify({ code: "x".repeat(257) }),
      }),
      env: GUEST_ENV,
      params: {},
    });
    expect(oversized.status).toBe(400);

    const wrong = await authGuest({
      request: new Request("https://notes.pages.dev/api/auth/guest", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Mize-Web": "1" },
        body: JSON.stringify({ code: "WRONG-CODE" }),
      }),
      env: GUEST_ENV,
      params: {},
    });
    expect(wrong.status).toBe(401);
    const wrongText = await wrong.text();
    expect(wrongText).toContain("INVALID_GUEST_CODE");
    expect(wrongText).not.toContain(GUEST_ENV.GUEST_ACCESS_CODE!);
    expect(wrongText).not.toContain(GUEST_ENV.GUEST_OPENCODE_API_KEY!);
    expect(wrong.headers.get("Set-Cookie")).toBeNull();
  });

  it("issues encrypted HttpOnly Guest cookie with default OpenCode Go metadata and never leaks API key", async () => {
    const { res, cookie } = await loginGuestCookie(GUEST_ENV, "  MIZE-DEMO-2026  ");
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toContain("__Host-mize_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("Max-Age=604800");

    const rawText = await res.text();
    expect(rawText).not.toContain(GUEST_ENV.GUEST_OPENCODE_API_KEY!);
    expect(rawText).not.toContain(GUEST_ENV.GUEST_ACCESS_CODE!);

    const body = JSON.parse(rawText) as {
      authenticated: boolean;
      authMode: string;
      guestEnabled: boolean;
      canRefresh: boolean;
      user: { login: string; name?: string };
      guestAi: { configured: boolean; defaultBaseUrl: string; defaultModel: string };
      defaultRepo?: string;
    };
    expect(body.authenticated).toBe(true);
    expect(body.authMode).toBe("guest");
    expect(body.guestEnabled).toBe(true);
    expect(body.canRefresh).toBe(false);
    expect(body.user).toEqual({ login: "guest", name: "Guest" });
    expect(body.guestAi).toEqual({
      configured: true,
      defaultBaseUrl: "https://opencode.ai/zen/go/v1",
      defaultModel: "deepseek-v4.1-flash",
    });
    expect(body.defaultRepo).toBeUndefined();

    const token = cookie.slice("__Host-mize_session=".length);
    const decrypted = await decryptSessionPayload(token, GUEST_ENV.SESSION_SECRET);
    expect(decrypted).not.toBeNull();
    expect(decrypted?.role).toBe("guest");
    expect(JSON.stringify(decrypted)).not.toContain(GUEST_ENV.GUEST_OPENCODE_API_KEY!);
    expect(JSON.stringify(decrypted)).not.toContain(GUEST_ENV.GUEST_ACCESS_CODE!);
  });

  it("supports OpenCode Zen env default, falls back on invalid base URL, and clamps TTL hours", async () => {
    const zenEnv: MizePagesEnv = {
      ...GUEST_ENV,
      GUEST_OPENCODE_BASE_URL: "https://opencode.ai/zen/v1/",
      GUEST_SESSION_TTL_HOURS: "24",
    };
    const { res: zenRes } = await loginGuestCookie(zenEnv);
    expect(zenRes.status).toBe(200);
    expect(zenRes.headers.get("Set-Cookie")).toContain("Max-Age=86400");
    const zenBody = (await zenRes.json()) as {
      guestAi: { defaultBaseUrl: string; defaultModel: string };
    };
    expect(zenBody.guestAi.defaultBaseUrl).toBe("https://opencode.ai/zen/v1");
    expect(zenBody.guestAi.defaultModel).toBe("big-pickle");

    const badUrlEnv: MizePagesEnv = {
      ...GUEST_ENV,
      GUEST_OPENCODE_BASE_URL: "https://evil.example.com/v1",
      GUEST_OPENCODE_MODEL: "custom-model",
      GUEST_SESSION_TTL_HOURS: "9999",
    };
    const { res: badRes } = await loginGuestCookie(badUrlEnv);
    expect(badRes.status).toBe(200);
    expect(badRes.headers.get("Set-Cookie")).toContain(`Max-Age=${720 * 3600}`);
    const badBody = (await badRes.json()) as {
      guestAi: { defaultBaseUrl: string; defaultModel: string };
    };
    expect(badBody.guestAi.defaultBaseUrl).toBe("https://opencode.ai/zen/go/v1");
    expect(badBody.guestAi.defaultModel).toBe("custom-model");
  });

  it("/api/auth/me exposes guestEnabled, isolates Guest metadata, and keeps legacy GitHub cookies working", async () => {
    const disabledRes = await authMe({
      request: new Request("https://notes.pages.dev/api/auth/me"),
      env: BASE_ENV,
      params: {},
    });
    const disabledBody = (await disabledRes.json()) as { authenticated: boolean; guestEnabled: boolean };
    expect(disabledBody.authenticated).toBe(false);
    expect(disabledBody.guestEnabled).toBe(false);

    const { cookie: guestCookie } = await loginGuestCookie(GUEST_ENV);
    const guestMeRes = await authMe({
      request: new Request("https://notes.pages.dev/api/auth/me", {
        headers: { Cookie: guestCookie },
      }),
      env: GUEST_ENV,
      params: {},
    });
    const guestMeText = await guestMeRes.text();
    expect(guestMeText).not.toContain(GUEST_ENV.GUEST_OPENCODE_API_KEY!);
    const guestMe = JSON.parse(guestMeText) as Record<string, unknown>;
    expect(guestMe.authenticated).toBe(true);
    expect(guestMe.authMode).toBe("guest");
    expect(guestMe.guestEnabled).toBe(true);
    expect(guestMe.canRefresh).toBe(false);
    expect(guestMe.defaultRepo).toBeUndefined();
    expect(guestMe.appInstallUrl).toBeUndefined();

    const ghCookie = await makeGithubCookie(GUEST_ENV);
    const ghMeRes = await authMe({
      request: new Request("https://notes.pages.dev/api/auth/me", {
        headers: { Cookie: ghCookie },
      }),
      env: GUEST_ENV,
      params: {},
    });
    const ghMe = (await ghMeRes.json()) as Record<string, unknown>;
    expect(ghMe.authenticated).toBe(true);
    expect(ghMe.authMode).toBe("github");
    expect(ghMe.guestEnabled).toBe(true);
    expect(ghMe.defaultRepo).toBe("htthong/mize-notes");
  });

  it("instantly revokes Guest sessions on code rotation/removal or expiry without affecting GitHub sessions", async () => {
    const { cookie: guestCookie } = await loginGuestCookie(GUEST_ENV);
    const ghCookie = await makeGithubCookie(GUEST_ENV);

    const rotatedEnv: MizePagesEnv = { ...GUEST_ENV, GUEST_ACCESS_CODE: "NEW-CODE-999" };
    const guestAfterRotate = await authMe({
      request: new Request("https://notes.pages.dev/api/auth/me", {
        headers: { Cookie: guestCookie },
      }),
      env: rotatedEnv,
      params: {},
    });
    expect(((await guestAfterRotate.json()) as { authenticated: boolean }).authenticated).toBe(false);

    const ghAfterRotate = await authMe({
      request: new Request("https://notes.pages.dev/api/auth/me", {
        headers: { Cookie: ghCookie },
      }),
      env: rotatedEnv,
      params: {},
    });
    expect(((await ghAfterRotate.json()) as { authenticated: boolean }).authenticated).toBe(true);

    const guestAfterDisable = await authMe({
      request: new Request("https://notes.pages.dev/api/auth/me", {
        headers: { Cookie: guestCookie },
      }),
      env: BASE_ENV,
      params: {},
    });
    expect(((await guestAfterDisable.json()) as { authenticated: boolean }).authenticated).toBe(false);

    // Expired Guest cookie
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    const { cookie: shortCookie } = await loginGuestCookie({
      ...GUEST_ENV,
      GUEST_SESSION_TTL_HOURS: "1",
    });
    nowSpy.mockReturnValue(1_700_000_000_000 + 3_600_001);
    const expiredMe = await authMe({
      request: new Request("https://notes.pages.dev/api/auth/me", {
        headers: { Cookie: shortCookie },
      }),
      env: GUEST_ENV,
      params: {},
    });
    expect(((await expiredMe.json()) as { authenticated: boolean }).authenticated).toBe(false);
  });

  it("hard-blocks Guest cookies with 403 GUEST_FORBIDDEN on GitHub API, Media proxy, and Refresh", async () => {
    const { cookie: guestCookie } = await loginGuestCookie(GUEST_ENV);
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const ghRes = await githubProxy({
      request: new Request("https://notes.pages.dev/api/github/user", {
        headers: { Cookie: guestCookie },
      }),
      env: GUEST_ENV,
      params: { path: ["user"] },
    });
    expect(ghRes.status).toBe(403);
    expect(((await ghRes.json()) as { code?: string }).code).toBe("GUEST_FORBIDDEN");

    const mediaRes = await mediaProxy({
      request: new Request(
        "https://notes.pages.dev/api/media/htthong/mize-notes/main/pages/p_1/assets/a.png",
        { headers: { Cookie: guestCookie } }
      ),
      env: GUEST_ENV,
      params: { path: ["htthong", "mize-notes", "main", "pages", "p_1", "assets", "a.png"] },
    });
    expect(mediaRes.status).toBe(403);
    expect(((await mediaRes.json()) as { code?: string }).code).toBe("GUEST_FORBIDDEN");

    const refreshRes = await authRefresh({
      request: new Request("https://notes.pages.dev/api/auth/refresh", {
        method: "POST",
        headers: { Cookie: guestCookie, "X-Mize-Web": "1" },
      }),
      env: GUEST_ENV,
      params: {},
    });
    expect(refreshRes.status).toBe(403);
    expect(((await refreshRes.json()) as { code?: string }).code).toBe("GUEST_FORBIDDEN");
    expect(refreshRes.headers.get("Set-Cookie")).toBeNull();

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("AI proxy host-pinned Guest OpenCode key injection", () => {
  it("injects GUEST_OPENCODE_API_KEY strictly for opencode.ai and *.opencode.ai when Guest sends no apiKey", async () => {
    const { cookie: guestCookie } = await loginGuestCookie(GUEST_ENV);
    const seenAuthHeaders: Array<{ url: string; auth: string | null }> = [];
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      seenAuthHeaders.push({ url, auth: headers.get("Authorization") });
      return new Response(JSON.stringify({ data: [{ id: "deepseek-v4.1-flash" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const allowedUrls = [
      { targetUrl: "https://opencode.ai/zen/go/v1/chat/completions", method: "POST" as const },
      { targetUrl: "https://opencode.ai/zen/v1/models", method: "GET" as const },
      { targetUrl: "https://sub.opencode.ai/v1/models", method: "GET" as const },
    ];

    for (const item of allowedUrls) {
      const res = await aiProxy({
        request: new Request("https://notes.pages.dev/api/ai/proxy", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Mize-Web": "1",
            Cookie: guestCookie,
          },
          body: JSON.stringify({
            targetUrl: item.targetUrl,
            method: item.method,
            apiKey: "",
            body: item.method === "POST" ? { model: "deepseek-v4.1-flash", messages: [] } : undefined,
          }),
        }),
        env: GUEST_ENV,
        params: {},
      });
      expect(res.status).toBe(200);
      const raw = await res.text();
      expect(raw).not.toContain(GUEST_ENV.GUEST_OPENCODE_API_KEY!);
      expect(res.headers.get("Authorization")).toBeNull();
    }

    expect(seenAuthHeaders).toEqual([
      {
        url: "https://opencode.ai/zen/go/v1/chat/completions",
        auth: `Bearer ${GUEST_ENV.GUEST_OPENCODE_API_KEY}`,
      },
      {
        url: "https://opencode.ai/zen/v1/models",
        auth: `Bearer ${GUEST_ENV.GUEST_OPENCODE_API_KEY}`,
      },
      {
        url: "https://sub.opencode.ai/v1/models",
        auth: `Bearer ${GUEST_ENV.GUEST_OPENCODE_API_KEY}`,
      },
    ]);
  });

  it("never injects GUEST_OPENCODE_API_KEY for non-opencode hosts, bypass URLs, redirects, or GitHub sessions", async () => {
    const { cookie: guestCookie } = await loginGuestCookie(GUEST_ENV);
    const ghCookie = await makeGithubCookie(GUEST_ENV);

    const seen: Array<{ url: string; auth: string | null }> = [];
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      seen.push({ url, auth: headers.get("Authorization") });
      if (url.includes("redirect-check")) {
        return new Response(null, { status: 302, headers: { Location: "https://evil.example/steal" } });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    // Non-opencode hosts and spoofing tricks must NEVER receive the Guest OpenCode key
    const nonOpencodeTargets = [
      "https://opencode.ai.evil.example/v1/chat/completions",
      "https://evil.example/opencode.ai/v1/chat/completions",
      "https://evil.example/v1/chat/completions?host=opencode.ai",
      "https://api.openai.com/v1/chat/completions",
    ];
    for (const targetUrl of nonOpencodeTargets) {
      const res = await aiProxy({
        request: new Request("https://notes.pages.dev/api/ai/proxy", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Mize-Web": "1", Cookie: guestCookie },
          body: JSON.stringify({ targetUrl, method: "POST", apiKey: "", body: {} }),
        }),
        env: GUEST_ENV,
        params: {},
      });
      expect(res.status).toBe(200);
    }

    // Credentials-in-URL bypass must be rejected with 400
    const credsRes = await aiProxy({
      request: new Request("https://notes.pages.dev/api/ai/proxy", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Mize-Web": "1", Cookie: guestCookie },
        body: JSON.stringify({
          targetUrl: "https://opencode.ai@evil.example/v1/chat/completions",
          method: "POST",
          apiKey: "",
          body: {},
        }),
      }),
      env: GUEST_ENV,
      params: {},
    });
    expect(credsRes.status).toBe(400);

    // GitHub owner session calling opencode.ai with empty key must NOT receive Guest key
    const ghRes = await aiProxy({
      request: new Request("https://notes.pages.dev/api/ai/proxy", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Mize-Web": "1", Cookie: ghCookie },
        body: JSON.stringify({
          targetUrl: "https://opencode.ai/zen/go/v1/chat/completions",
          method: "POST",
          apiKey: "",
          body: {},
        }),
      }),
      env: GUEST_ENV,
      params: {},
    });
    expect(ghRes.status).toBe(200);

    // Every single call above must have null Authorization
    for (const call of seen) {
      expect(call.auth, call.url).toBeNull();
    }

    // 302 redirect from opencode.ai must be blocked with 502
    const redirectRes = await aiProxy({
      request: new Request("https://notes.pages.dev/api/ai/proxy", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Mize-Web": "1", Cookie: guestCookie },
        body: JSON.stringify({
          targetUrl: "https://opencode.ai/redirect-check/v1/chat/completions",
          method: "POST",
          apiKey: "",
          body: {},
        }),
      }),
      env: GUEST_ENV,
      params: {},
    });
    expect(redirectRes.status).toBe(502);
  });

  it("honors explicit client BYOK apiKey override, rejects revoked Guest cookies, and allows models.dev catalog", async () => {
    const { cookie: guestCookie } = await loginGuestCookie(GUEST_ENV);
    const seen: Array<{ url: string; auth: string | null }> = [];
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      seen.push({ url, auth: headers.get("Authorization") });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const byokRes = await aiProxy({
      request: new Request("https://notes.pages.dev/api/ai/proxy", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Mize-Web": "1", Cookie: guestCookie },
        body: JSON.stringify({
          targetUrl: "https://opencode.ai/zen/go/v1/chat/completions",
          method: "POST",
          apiKey: "sk-guest-custom-override",
          body: {},
        }),
      }),
      env: GUEST_ENV,
      params: {},
    });
    expect(byokRes.status).toBe(200);

    const catalogRes = await aiProxy({
      request: new Request("https://notes.pages.dev/api/ai/proxy", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Mize-Web": "1", Cookie: guestCookie },
        body: JSON.stringify({
          targetUrl: "https://models.dev/experimental/v2.0/api.json",
          method: "GET",
        }),
      }),
      env: GUEST_ENV,
      params: {},
    });
    expect(catalogRes.status).toBe(200);

    expect(seen).toEqual([
      {
        url: "https://opencode.ai/zen/go/v1/chat/completions",
        auth: "Bearer sk-guest-custom-override",
      },
      {
        url: "https://models.dev/experimental/v2.0/api.json",
        auth: null,
      },
    ]);

    // Rotated access code immediately blocks AI proxy with 401 SESSION_MISSING
    const fetchCountBefore = seen.length;
    const revokedRes = await aiProxy({
      request: new Request("https://notes.pages.dev/api/ai/proxy", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Mize-Web": "1", Cookie: guestCookie },
        body: JSON.stringify({
          targetUrl: "https://opencode.ai/zen/go/v1/chat/completions",
          method: "POST",
          apiKey: "",
          body: {},
        }),
      }),
      env: { ...GUEST_ENV, GUEST_ACCESS_CODE: "ROTATED-CODE" },
      params: {},
    });
    expect(revokedRes.status).toBe(401);
    expect(((await revokedRes.json()) as { code?: string }).code).toBe("SESSION_MISSING");
    expect(seen.length).toBe(fetchCountBefore);
  });

  it("handles uppercase/trailing-dot opencode hosts, strips forged extraHeaders, rejects query/hash env base URLs, and handles unset server AI key", async () => {
    const noKeyEnv: MizePagesEnv = {
      ...BASE_ENV,
      GUEST_ACCESS_CODE: "MIZE-DEMO-2026",
      GUEST_OPENCODE_BASE_URL: "https://opencode.ai/zen/v1?foo=bar",
    };
    const { res: noKeyLoginRes, cookie: noKeyCookie } = await loginGuestCookie(noKeyEnv);
    expect(noKeyLoginRes.status).toBe(200);
    const noKeyBody = (await noKeyLoginRes.json()) as {
      guestAi: { configured: boolean; defaultBaseUrl: string };
    };
    expect(noKeyBody.guestAi.configured).toBe(false);
    expect(noKeyBody.guestAi.defaultBaseUrl).toBe("https://opencode.ai/zen/go/v1");

    const { cookie: guestCookie } = await loginGuestCookie(GUEST_ENV);
    const seen: Array<{ url: string; auth: string | null; host: string | null }> = [];
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      seen.push({ url, auth: headers.get("Authorization"), host: headers.get("Host") });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    // Uppercase + trailing dot + forged extraHeaders
    for (const targetUrl of [
      "https://OPENCODE.AI/zen/go/v1/models",
      "https://opencode.ai./zen/go/v1/models",
    ]) {
      const res = await aiProxy({
        request: new Request("https://notes.pages.dev/api/ai/proxy", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Mize-Web": "1", Cookie: guestCookie },
          body: JSON.stringify({
            targetUrl,
            method: "GET",
            apiKey: "",
            extraHeaders: { Authorization: "Bearer spoof", Host: "evil.example" },
          }),
        }),
        env: GUEST_ENV,
        params: {},
      });
      expect(res.status).toBe(200);
    }

    // Unset GUEST_OPENCODE_API_KEY sends no Authorization header
    const noKeyProxyRes = await aiProxy({
      request: new Request("https://notes.pages.dev/api/ai/proxy", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Mize-Web": "1", Cookie: noKeyCookie },
        body: JSON.stringify({
          targetUrl: "https://opencode.ai/zen/go/v1/models",
          method: "GET",
          apiKey: "",
        }),
      }),
      env: noKeyEnv,
      params: {},
    });
    expect(noKeyProxyRes.status).toBe(200);

    expect(seen).toEqual([
      {
        url: "https://opencode.ai/zen/go/v1/models",
        auth: `Bearer ${GUEST_ENV.GUEST_OPENCODE_API_KEY}`,
        host: null,
      },
      {
        url: "https://opencode.ai./zen/go/v1/models",
        auth: `Bearer ${GUEST_ENV.GUEST_OPENCODE_API_KEY}`,
        host: null,
      },
      {
        url: "https://opencode.ai/zen/go/v1/models",
        auth: null,
        host: null,
      },
    ]);
  });
});
