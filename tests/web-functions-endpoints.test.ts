import { afterEach, describe, expect, it, vi } from "vitest";
import type { MizePagesEnv } from "../functions/api/_lib/cfTypes";
import { encryptSessionPayload, signOAuthState } from "../functions/api/_lib/crypto";
import { onRequestGet as authLogin } from "../functions/api/auth/login";
import { onRequestGet as authCallback } from "../functions/api/auth/callback";
import { onRequestGet as authMe } from "../functions/api/auth/me";
import { onRequestPost as authRefresh } from "../functions/api/auth/refresh";
import { onRequestPost as authLogout } from "../functions/api/auth/logout";
import { onRequest as githubProxy } from "../functions/api/github/[[path]]";
import { onRequestGet as mediaProxy } from "../functions/api/media/[[path]]";
import { onRequestPost as aiProxy } from "../functions/api/ai/proxy";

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

async function makeSessionCookie(overrides: Partial<Parameters<typeof encryptSessionPayload>[0]> = {}) {
  const encoded = await encryptSessionPayload(
    {
      v: 1,
      login: "htthong",
      name: "Thanh Thong",
      accessToken: "ghu_valid_tok",
      refreshToken: "ghr_valid_ref",
      expiresAt: Date.now() + 3_600_000,
      issuedAt: Date.now(),
      ...overrides,
    },
    ENV.SESSION_SECRET
  );
  return `__Host-mize_session=${encoded}`;
}

describe("auth endpoints", () => {
  it("redirects /api/auth/login to GitHub authorize with signed state cookie", async () => {
    const req = new Request("https://notes.pages.dev/api/auth/login");
    const res = await authLogin({ request: req, env: ENV, params: {} });
    expect(res.status).toBe(302);
    const location = res.headers.get("Location") ?? "";
    expect(location).toContain("https://github.com/login/oauth/authorize");
    expect(location).toContain("client_id=Iv1.testclient");
    const setCookie = res.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toContain("__Host-mize_oauth_state=");
    expect(setCookie).toContain("HttpOnly");
  });

  it("sets encrypted session cookie on callback for ALLOWED_GITHUB_USER and rejects other users", async () => {
    const state = await signOAuthState("nonce1", Date.now(), ENV.SESSION_SECRET);
    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      const u = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
      if (u.includes("login/oauth/access_token")) {
        return new Response(
          JSON.stringify({
            access_token: "ghu_new",
            refresh_token: "ghr_new",
            expires_in: 28800,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (u.includes("api.github.com/user")) {
        return new Response(JSON.stringify({ login: "htthong", name: "Thong" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    const okReq = new Request(`https://notes.pages.dev/api/auth/callback?code=abc&state=${encodeURIComponent(state)}`, {
      headers: { Cookie: `__Host-mize_oauth_state=${state}` },
    });
    const okRes = await authCallback({ request: okReq, env: ENV, params: {} });
    expect(okRes.status).toBe(302);
    expect(okRes.headers.get("Location")).toBe("https://notes.pages.dev/");
    expect(okRes.headers.get("Set-Cookie")).toContain("__Host-mize_session=");

    // Wrong GitHub account must be rejected and redirect to forbidden error
    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      const u = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
      if (u.includes("login/oauth/access_token")) {
        return new Response(JSON.stringify({ access_token: "ghu_intruder" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ login: "someone-else" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const badRes = await authCallback({ request: okReq, env: ENV, params: {} });
    expect(badRes.status).toBe(302);
    expect(badRes.headers.get("Location")).toBe("https://notes.pages.dev/?auth_error=forbidden");
  });

  it("/api/auth/me returns user metadata without clearing or refreshing expired cookies", async () => {
    const cookie = await makeSessionCookie({ expiresAt: Date.now() - 10_000 });
    const req = new Request("https://notes.pages.dev/api/auth/me", {
      headers: { Cookie: cookie },
    });
    const res = await authMe({ request: req, env: ENV, params: {} });
    expect(res.status).toBe(200);
    expect(res.headers.get("Set-Cookie")).toBeNull();
    const data = (await res.json()) as { authenticated: boolean; canRefresh: boolean; defaultRepo: string };
    expect(data.authenticated).toBe(true);
    expect(data.canRefresh).toBe(true);
    expect(data.defaultRepo).toBe("htthong/mize-notes");
  });

  it("/api/auth/refresh rotates GitHub App refresh token and clears cookie only on unrecoverable failure", async () => {
    const cookie = await makeSessionCookie({ expiresAt: Date.now() - 1_000 });
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          access_token: "ghu_rotated",
          refresh_token: "ghr_rotated",
          expires_in: 28800,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    ) as unknown as typeof fetch;

    const okReq = new Request("https://notes.pages.dev/api/auth/refresh", {
      method: "POST",
      headers: { Cookie: cookie, Origin: "https://notes.pages.dev", "X-Mize-Web": "1" },
    });
    const okRes = await authRefresh({ request: okReq, env: ENV, params: {} });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("Set-Cookie")).toContain("__Host-mize_session=");

    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: "bad_refresh_token" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    ) as unknown as typeof fetch;

    const failRes = await authRefresh({ request: okReq, env: ENV, params: {} });
    expect(failRes.status).toBe(401);
    expect(failRes.headers.get("Set-Cookie")).toContain("Max-Age=0");
    const failBody = (await failRes.json()) as { code: string };
    expect(failBody.code).toBe("SESSION_EXPIRED");
  });

  it("/api/auth/logout clears session cookie and enforces CSRF header", async () => {
    const req = new Request("https://notes.pages.dev/api/auth/logout", {
      method: "POST",
      headers: { Origin: "https://notes.pages.dev", "X-Mize-Web": "1" },
    });
    const res = await authLogout({ request: req, env: ENV, params: {} });
    expect(res.status).toBe(200);
    expect(res.headers.get("Set-Cookie")).toContain("Max-Age=0");
  });
});

describe("github, media, and ai proxies", () => {
  it("/api/github/* blocks disallowed paths/traversal and returns non-destructive 401 TOKEN_EXPIRED", async () => {
    const cookie = await makeSessionCookie();

    const blockedReq = new Request("https://notes.pages.dev/api/github/user/emails", {
      headers: { Cookie: cookie },
    });
    const blockedRes = await githubProxy({
      request: blockedReq,
      env: ENV,
      params: { path: ["user", "emails"] },
    });
    expect(blockedRes.status).toBe(403);

    const traversalRes = await githubProxy({
      request: new Request("https://notes.pages.dev/api/github/repos/htthong/mize-notes/../../user/emails", {
        headers: { Cookie: cookie },
      }),
      env: ENV,
      params: { path: ["repos", "htthong", "mize-notes", "..", "..", "user", "emails"] },
    });
    expect(traversalRes.status).toBe(403);

    // Expired upstream 401 must NOT clear cookie!
    globalThis.fetch = vi.fn(async () => new Response("Unauthorized", { status: 401 })) as unknown as typeof fetch;
    const expRes = await githubProxy({
      request: new Request("https://notes.pages.dev/api/github/repos/htthong/mize-notes", {
        headers: { Cookie: cookie },
      }),
      env: ENV,
      params: { path: ["repos", "htthong", "mize-notes"] },
    });
    expect(expRes.status).toBe(401);
    expect(expRes.headers.get("Set-Cookie")).toBeNull();
    expect(((await expRes.json()) as { code: string }).code).toBe("TOKEN_EXPIRED");
  });

  it("/api/media/* validates asset path and proxies binary bytes with safe headers", async () => {
    const cookie = await makeSessionCookie();
    const badRes = await mediaProxy({
      request: new Request("https://notes.pages.dev/api/media/htthong/mize-notes/main/pages/p1/assets/evil.html", {
        headers: { Cookie: cookie },
      }),
      env: ENV,
      params: { path: ["htthong", "mize-notes", "main", "pages", "p1", "assets", "evil.html"] },
    });
    expect(badRes.status).toBe(403);

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    globalThis.fetch = vi.fn(async () => new Response(pngBytes, { status: 200 })) as unknown as typeof fetch;
    const okRes = await mediaProxy({
      request: new Request("https://notes.pages.dev/api/media/htthong/mize-notes/main/pages/p1/assets/chart.png", {
        headers: { Cookie: cookie },
      }),
      env: ENV,
      params: { path: ["htthong", "mize-notes", "main", "pages", "p1", "assets", "chart.png"] },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("Content-Type")).toBe("image/png");
    expect(okRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(new Uint8Array(await okRes.arrayBuffer())).toEqual(pngBytes);
  });

  it("/api/ai/proxy enforces session + SSRF guard and streams SSE responses", async () => {
    const unauth = await aiProxy({
      request: new Request("https://notes.pages.dev/api/ai/proxy", {
        method: "POST",
        headers: { Origin: "https://notes.pages.dev", "X-Mize-Web": "1" },
        body: JSON.stringify({ targetUrl: "https://api.openai.com/v1/models", method: "GET" }),
      }),
      env: ENV,
      params: {},
    });
    expect(unauth.status).toBe(401);

    const cookie = await makeSessionCookie();
    const ssrf = await aiProxy({
      request: new Request("https://notes.pages.dev/api/ai/proxy", {
        method: "POST",
        headers: { Cookie: cookie, Origin: "https://notes.pages.dev", "X-Mize-Web": "1" },
        body: JSON.stringify({ targetUrl: "https://169.254.169.254/v1/models", method: "GET" }),
      }),
      env: ENV,
      params: {},
    });
    expect(ssrf.status).toBe(400);

    globalThis.fetch = vi.fn(async (_url, init) => {
      const h = new Headers(init?.headers);
      expect(h.get("Authorization")).toBe("Bearer sk-user-byok");
      return new Response("data: {\"choices\":[{\"delta\":{\"content\":\"Hi\"}}]}\n\n", {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;

    const ok = await aiProxy({
      request: new Request("https://notes.pages.dev/api/ai/proxy", {
        method: "POST",
        headers: { Cookie: cookie, Origin: "https://notes.pages.dev", "X-Mize-Web": "1" },
        body: JSON.stringify({
          targetUrl: "https://api.openai.com/v1/chat/completions",
          method: "POST",
          apiKey: "sk-user-byok",
          body: { model: "gpt-4o-mini", stream: true, messages: [] },
        }),
      }),
      env: ENV,
      params: {},
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Content-Type")).toContain("text/event-stream");
    expect(await ok.text()).toContain("Hi");
  });
});
