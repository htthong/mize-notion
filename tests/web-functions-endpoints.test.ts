import { afterEach, describe, expect, it, vi } from "vitest";
import type { MizePagesEnv } from "../functions/api/_lib/cfTypes";
import {
  decryptSessionPayload,
  encryptSessionPayload,
  signOAuthState,
  type GithubSessionPayload,
} from "../functions/api/_lib/crypto";
import { SESSION_MAX_AGE_SEC } from "../functions/api/_lib/session";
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

async function makeSessionCookie(overrides: Partial<GithubSessionPayload> = {}) {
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

  it("BL-39: uses 180-day session cookie TTL, exposes issuedAt in /me & /refresh, and trims env vars", async () => {
    expect(SESSION_MAX_AGE_SEC).toBe(180 * 24 * 60 * 60);
    const paddedEnv: MizePagesEnv = {
      GITHUB_APP_CLIENT_ID: `  ${ENV.GITHUB_APP_CLIENT_ID}\n`,
      GITHUB_APP_CLIENT_SECRET: ` ${ENV.GITHUB_APP_CLIENT_SECRET}\r\n`,
      ALLOWED_GITHUB_USER: "  HTThong  ",
      SESSION_SECRET: `\n${ENV.SESSION_SECRET}  `,
      DEFAULT_GITHUB_REPO: ENV.DEFAULT_GITHUB_REPO,
      DEFAULT_GITHUB_BRANCH: ENV.DEFAULT_GITHUB_BRANCH,
    };

    const loginRes = await authLogin({
      request: new Request("https://notes.pages.dev/api/auth/login"),
      env: paddedEnv,
      params: {},
    });
    expect(loginRes.status).toBe(302);
    expect(loginRes.headers.get("Location")).toContain(`client_id=${ENV.GITHUB_APP_CLIENT_ID}`);
    expect(loginRes.headers.get("Location")).not.toContain("%0A");

    const state = await signOAuthState("nonce-trim", Date.now(), ENV.SESSION_SECRET);
    let capturedTokenBody = "";
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
      if (u.includes("login/oauth/access_token")) {
        capturedTokenBody = String(init?.body ?? "");
        return new Response(
          JSON.stringify({
            access_token: "ghu_trimmed",
            refresh_token: "ghr_trimmed",
            expires_in: 28800,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ login: "htthong", name: "Thong" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const cbRes = await authCallback({
      request: new Request(
        `https://notes.pages.dev/api/auth/callback?code=c1&state=${encodeURIComponent(state)}`,
        { headers: { Cookie: `__Host-mize_oauth_state=${state}` } }
      ),
      env: paddedEnv,
      params: {},
    });
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get("Location")).toBe("https://notes.pages.dev/");
    expect(cbRes.headers.get("Set-Cookie")).toContain(`Max-Age=${SESSION_MAX_AGE_SEC}`);
    expect(JSON.parse(capturedTokenBody)).toMatchObject({
      client_id: ENV.GITHUB_APP_CLIENT_ID,
      client_secret: ENV.GITHUB_APP_CLIENT_SECRET,
    });

    const issuedAt = Date.now() - 60_000;
    const cookie = await makeSessionCookie({ issuedAt, expiresAt: Date.now() - 5_000 });
    const meRes = await authMe({
      request: new Request("https://notes.pages.dev/api/auth/me", { headers: { Cookie: cookie } }),
      env: paddedEnv,
      params: {},
    });
    const meJson = (await meRes.json()) as { authenticated: boolean; issuedAt: number };
    expect(meJson.authenticated).toBe(true);
    expect(meJson.issuedAt).toBe(issuedAt);

    // Refresh omitting expires_in must clear stale expired expiresAt and return new issuedAt
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ access_token: "ghu_no_exp", refresh_token: "ghr_no_exp" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    ) as unknown as typeof fetch;
    const refRes = await authRefresh({
      request: new Request("https://notes.pages.dev/api/auth/refresh", {
        method: "POST",
        headers: { Cookie: cookie, Origin: "https://notes.pages.dev", "X-Mize-Web": "1" },
      }),
      env: paddedEnv,
      params: {},
    });
    expect(refRes.status).toBe(200);
    const refCookie = refRes.headers.get("Set-Cookie") ?? "";
    expect(refCookie).toContain(`Max-Age=${SESSION_MAX_AGE_SEC}`);
    const refBody = (await refRes.json()) as {
      ok: boolean;
      expiresAt: number | null;
      issuedAt: number;
    };
    expect(refBody.ok).toBe(true);
    expect(refBody.expiresAt).toBeNull();
    expect(refBody.issuedAt).toBeGreaterThan(issuedAt);

    const tokenVal = refCookie.match(/__Host-mize_session=([^;]+)/)?.[1] ?? "";
    const decrypted = await decryptSessionPayload(tokenVal, ENV.SESSION_SECRET);
    expect(decrypted?.expiresAt).toBeUndefined();
    expect(decrypted?.issuedAt).toBe(refBody.issuedAt);
  });

  it("BL-39: /api/auth/refresh preserves cookie on transient/WAF/rate-limit/misconfigured errors and clears only on permanent rejection", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cookie = await makeSessionCookie({
      accessToken: "ghu_super_secret_access",
      refreshToken: "ghr_super_secret_refresh",
      expiresAt: Date.now() - 1_000,
    });
    const makeRefreshReq = () =>
      new Request("https://notes.pages.dev/api/auth/refresh", {
        method: "POST",
        headers: { Cookie: cookie, Origin: "https://notes.pages.dev", "X-Mize-Web": "1" },
      });

    // Missing server env -> 500 SERVER_MISCONFIGURED without clearing cookie
    const misconfRes = await authRefresh({
      request: makeRefreshReq(),
      env: { ...ENV, GITHUB_APP_CLIENT_SECRET: "   " },
      params: {},
    });
    expect(misconfRes.status).toBe(500);
    expect(misconfRes.headers.get("Set-Cookie")).toBeNull();
    expect(((await misconfRes.json()) as { code: string }).code).toBe("SERVER_MISCONFIGURED");

    // Transient upstream responses MUST return 502 REFRESH_NETWORK_ERROR and NEVER clear cookie
    const transientCases: Array<{ label: string; handler: () => Promise<Response> }> = [
      { label: "429", handler: async () => new Response("rate limited", { status: 429 }) },
      { label: "408", handler: async () => new Response("timeout", { status: 408 }) },
      { label: "500", handler: async () => new Response("err", { status: 500 }) },
      { label: "502", handler: async () => new Response("bad gw", { status: 502 }) },
      { label: "503", handler: async () => new Response("unavail", { status: 503 }) },
      { label: "504", handler: async () => new Response("gw timeout", { status: 504 }) },
      {
        label: "403 Retry-After",
        handler: async () =>
          new Response(JSON.stringify({ message: "Forbidden" }), {
            status: 403,
            headers: { "Retry-After": "60", "Content-Type": "application/json" },
          }),
      },
      {
        label: "403 X-RateLimit-Remaining: 0",
        handler: async () =>
          new Response(JSON.stringify({ message: "Forbidden" }), {
            status: 403,
            headers: { "X-RateLimit-Remaining": "0", "Content-Type": "application/json" },
          }),
      },
      {
        label: "403 HTML WAF",
        handler: async () =>
          new Response("<html><body>Access Denied</body></html>", {
            status: 403,
            headers: { "Content-Type": "text/html" },
          }),
      },
      {
        label: "403 secondary rate limit JSON",
        handler: async () =>
          new Response(
            JSON.stringify({ message: "You have exceeded a secondary rate limit. Please wait." }),
            { status: 403, headers: { "Content-Type": "application/json" } }
          ),
      },
      {
        label: "200 temporarily_unavailable",
        handler: async () =>
          new Response(JSON.stringify({ error: "temporarily_unavailable" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
      },
      {
        label: "200 slow_down",
        handler: async () =>
          new Response(JSON.stringify({ error: "slow_down" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
      },
      {
        label: "200 malformed HTML",
        handler: async () => new Response("<html>maintenance</html>", { status: 200 }),
      },
      {
        label: "200 missing access_token",
        handler: async () =>
          new Response(JSON.stringify({ token_type: "bearer" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
      },
      {
        label: "network throw",
        handler: async () => {
          throw new Error("ECONNRESET");
        },
      },
    ];

    for (const tc of transientCases) {
      globalThis.fetch = vi.fn(tc.handler) as unknown as typeof fetch;
      const res = await authRefresh({ request: makeRefreshReq(), env: ENV, params: {} });
      expect(res.status, tc.label).toBe(502);
      expect(res.headers.get("Set-Cookie"), `${tc.label} must not clear cookie`).toBeNull();
      expect(((await res.json()) as { code: string }).code, tc.label).toBe("REFRESH_NETWORK_ERROR");
    }

    // Permanent rejection cases MUST return 401 SESSION_EXPIRED + Max-Age=0
    const permanentCases: Array<{ label: string; response: () => Response }> = [
      {
        label: "200 bad_refresh_token",
        response: () => new Response(JSON.stringify({ error: "bad_refresh_token" }), { status: 200 }),
      },
      {
        label: "200 invalid_grant",
        response: () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 200 }),
      },
      {
        label: "200 incorrect_client_credentials",
        response: () =>
          new Response(JSON.stringify({ error: "incorrect_client_credentials" }), { status: 200 }),
      },
      {
        label: "200 invalid_client",
        response: () => new Response(JSON.stringify({ error: "invalid_client" }), { status: 200 }),
      },
      {
        label: "200 access_denied",
        response: () => new Response(JSON.stringify({ error: "access_denied" }), { status: 200 }),
      },
      {
        label: "400 rejected",
        response: () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
      },
      {
        label: "401 rejected",
        response: () => new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 }),
      },
      {
        label: "403 JSON rejected",
        response: () => new Response(JSON.stringify({ message: "Forbidden" }), { status: 403 }),
      },
    ];

    for (const pc of permanentCases) {
      globalThis.fetch = vi.fn(async () => pc.response()) as unknown as typeof fetch;
      const res = await authRefresh({ request: makeRefreshReq(), env: ENV, params: {} });
      expect(res.status, pc.label).toBe(401);
      expect(res.headers.get("Set-Cookie"), pc.label).toContain("Max-Age=0");
      expect(((await res.json()) as { code: string }).code, pc.label).toBe("SESSION_EXPIRED");
    }

    // Security hygiene: logs must never contain tokens or secrets
    const allLogs = warnSpy.mock.calls.flat().join(" ");
    expect(allLogs).not.toContain("ghu_super_secret_access");
    expect(allLogs).not.toContain("ghr_super_secret_refresh");
    expect(allLogs).not.toContain(ENV.GITHUB_APP_CLIENT_SECRET);
    expect(allLogs).not.toContain(ENV.SESSION_SECRET);
  });

  it("BL-39: /api/auth/login validates all 4 env vars and /api/auth/callback splits all 8 diagnostic error codes safely", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    // 1. login.ts checks all 4 env vars & SESSION_SECRET >= 16 chars, redirecting cleanly instead of 500 JSON
    for (const badEnv of [
      { ...ENV, GITHUB_APP_CLIENT_ID: "  " },
      { ...ENV, GITHUB_APP_CLIENT_SECRET: "" },
      { ...ENV, ALLOWED_GITHUB_USER: "   " },
      { ...ENV, SESSION_SECRET: "too-short-15chr" },
    ]) {
      const res = await authLogin({
        request: new Request("https://notes.pages.dev/api/auth/login"),
        env: badEnv,
        params: {},
      });
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe("https://notes.pages.dev/?auth_error=server_misconfigured");
    }

    // 2. callback.ts: ?error=access_denied -> oauth_denied (no session clear before state verification)
    const deniedRes = await authCallback({
      request: new Request("https://notes.pages.dev/api/auth/callback?error=access_denied"),
      env: ENV,
      params: {},
    });
    expect(deniedRes.headers.get("Location")).toBe("https://notes.pages.dev/?auth_error=oauth_denied");
    expect(deniedRes.headers.get("Set-Cookie") ?? "").not.toContain("__Host-mize_session=");

    // 3. callback.ts: ?error=redirect_uri_mismatch -> redirect_uri_mismatch
    const redirMismatchRes = await authCallback({
      request: new Request("https://notes.pages.dev/api/auth/callback?error=redirect_uri_mismatch"),
      env: ENV,
      params: {},
    });
    expect(redirMismatchRes.headers.get("Location")).toBe(
      "https://notes.pages.dev/?auth_error=redirect_uri_mismatch"
    );

    // 4. callback.ts: missing env -> server_misconfigured
    const cbMisconf = await authCallback({
      request: new Request("https://notes.pages.dev/api/auth/callback?code=c&state=s"),
      env: { ...ENV, GITHUB_APP_CLIENT_SECRET: " " },
      params: {},
    });
    expect(cbMisconf.headers.get("Location")).toBe(
      "https://notes.pages.dev/?auth_error=server_misconfigured"
    );

    // 5. callback.ts: missing state cookie -> missing_state_cookie (Logout-CSRF safe: no clearSession)
    const state = await signOAuthState("nonce-cb", Date.now(), ENV.SESSION_SECRET);
    const noCookieRes = await authCallback({
      request: new Request(
        `https://notes.pages.dev/api/auth/callback?code=c1&state=${encodeURIComponent(state)}`
      ),
      env: ENV,
      params: {},
    });
    expect(noCookieRes.headers.get("Location")).toBe(
      "https://notes.pages.dev/?auth_error=missing_state_cookie"
    );
    expect(noCookieRes.headers.get("Set-Cookie") ?? "").not.toContain("__Host-mize_session=");

    // 6. callback.ts: mismatched state / expired state / missing code -> state_mismatch
    const otherState = await signOAuthState("nonce-other", Date.now(), ENV.SESSION_SECRET);
    const mismatchRes = await authCallback({
      request: new Request(
        `https://notes.pages.dev/api/auth/callback?code=c1&state=${encodeURIComponent(state)}`,
        { headers: { Cookie: `__Host-mize_oauth_state=${otherState}` } }
      ),
      env: ENV,
      params: {},
    });
    expect(mismatchRes.headers.get("Location")).toBe(
      "https://notes.pages.dev/?auth_error=state_mismatch"
    );

    const expiredState = await signOAuthState("nonce-old", Date.now() - 15 * 60_000, ENV.SESSION_SECRET);
    const expiredRes = await authCallback({
      request: new Request(
        `https://notes.pages.dev/api/auth/callback?code=c1&state=${encodeURIComponent(expiredState)}`,
        { headers: { Cookie: `__Host-mize_oauth_state=${expiredState}` } }
      ),
      env: ENV,
      params: {},
    });
    expect(expiredRes.headers.get("Location")).toBe(
      "https://notes.pages.dev/?auth_error=state_mismatch"
    );

    const missingCodeRes = await authCallback({
      request: new Request(
        `https://notes.pages.dev/api/auth/callback?state=${encodeURIComponent(state)}`,
        { headers: { Cookie: `__Host-mize_oauth_state=${state}` } }
      ),
      env: ENV,
      params: {},
    });
    expect(missingCodeRes.headers.get("Location")).toBe(
      "https://notes.pages.dev/?auth_error=state_mismatch"
    );

    // 7. callback.ts: token exchange errors -> token_exchange_failed / redirect_uri_mismatch
    const validCbReq = () =>
      new Request(
        `https://notes.pages.dev/api/auth/callback?code=secret_oauth_code&state=${encodeURIComponent(state)}`,
        { headers: { Cookie: `__Host-mize_oauth_state=${state}` } }
      );

    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: "incorrect_client_credentials" }), { status: 200 })
    ) as unknown as typeof fetch;
    const tokErrRes = await authCallback({ request: validCbReq(), env: ENV, params: {} });
    expect(tokErrRes.headers.get("Location")).toBe(
      "https://notes.pages.dev/?auth_error=token_exchange_failed"
    );
    expect(tokErrRes.headers.get("Set-Cookie") ?? "").toContain("__Host-mize_session=;");

    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: "redirect_uri_mismatch" }), { status: 200 })
    ) as unknown as typeof fetch;
    const tokRedirRes = await authCallback({ request: validCbReq(), env: ENV, params: {} });
    expect(tokRedirRes.headers.get("Location")).toBe(
      "https://notes.pages.dev/?auth_error=redirect_uri_mismatch"
    );

    // 8. callback.ts: /user fetch failure -> github_user_failed
    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      const u = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
      if (u.includes("login/oauth/access_token")) {
        return new Response(JSON.stringify({ access_token: "ghu_tok_for_user_fail" }), { status: 200 });
      }
      return new Response("upstream error", { status: 503 });
    }) as unknown as typeof fetch;
    const userErrRes = await authCallback({ request: validCbReq(), env: ENV, params: {} });
    expect(userErrRes.headers.get("Location")).toBe(
      "https://notes.pages.dev/?auth_error=github_user_failed"
    );

    // Security hygiene: callback logs never expose code, state, tokens, or secrets
    const cbLogs = warnSpy.mock.calls.flat().join(" ");
    expect(cbLogs).not.toContain("secret_oauth_code");
    expect(cbLogs).not.toContain("ghu_tok_for_user_fail");
    expect(cbLogs).not.toContain(ENV.GITHUB_APP_CLIENT_SECRET);
    expect(cbLogs).not.toContain(ENV.SESSION_SECRET);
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
