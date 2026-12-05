import { describe, expect, it } from "vitest";
import {
  decryptSessionPayload,
  encryptSessionPayload,
  signOAuthState,
  verifyOAuthState,
  type EncryptedSessionPayload,
} from "../functions/api/_lib/crypto";
import {
  assertMutationCsrf,
  buildClearSessionCookie,
  buildSessionSetCookie,
  readSessionCookie,
} from "../functions/api/_lib/session";
import { filterAiForwardHeaders, validateAiProxyTargetUrl } from "../functions/api/_lib/ssrf";

const TEST_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";

describe("functions crypto helpers", () => {
  it("encrypts and decrypts session payloads with AES-256-GCM and rejects tampering or wrong secrets", async () => {
    const payload: EncryptedSessionPayload = {
      v: 1,
      login: "htthong",
      name: "Thanh Thong",
      accessToken: "ghu_secret_access_123",
      refreshToken: "ghr_secret_refresh_456",
      expiresAt: 1_900_000_000_000,
      issuedAt: 1_800_000_000_000,
    };
    const encoded = await encryptSessionPayload(payload, TEST_SECRET);
    expect(encoded).not.toContain("ghu_secret_access_123");
    expect(encoded).not.toContain("htthong");

    const decoded = await decryptSessionPayload(encoded, TEST_SECRET);
    expect(decoded).toEqual(payload);

    const wrongKey = await decryptSessionPayload(encoded, "different-secret-000000000000000000000000");
    expect(wrongKey).toBeNull();

    const tampered = encoded.slice(0, -4) + (encoded.endsWith("AAAA") ? "BBBB" : "AAAA");
    expect(await decryptSessionPayload(tampered, TEST_SECRET)).toBeNull();
  });

  it("signs and verifies OAuth state with TTL expiration and tamper resistance", async () => {
    const now = 1_750_000_000_000;
    const state = await signOAuthState("nonce-xyz-123", now, TEST_SECRET);
    expect(await verifyOAuthState(state, TEST_SECRET, now + 60_000)).toBe(true);
    expect(await verifyOAuthState(state, TEST_SECRET, now + 11 * 60_000)).toBe(false);
    expect(await verifyOAuthState(`${state}x`, TEST_SECRET, now + 1_000)).toBe(false);
  });
});

describe("functions session & CSRF helpers", () => {
  it("uses __Host- cookie prefix with Secure on HTTPS and plain cookie on HTTP localhost", async () => {
    const httpsCookie = buildSessionSetCookie("tok", true);
    expect(httpsCookie).toContain("__Host-mize_session=tok");
    expect(httpsCookie).toContain("HttpOnly");
    expect(httpsCookie).toContain("Secure");
    expect(httpsCookie).toContain("SameSite=Lax");
    expect(httpsCookie).toContain("Path=/");

    const httpCookie = buildSessionSetCookie("tok", false);
    expect(httpCookie).toContain("mize_session=tok");
    expect(httpCookie).not.toContain("__Host-");
    expect(httpCookie).not.toContain("Secure");

    expect(buildClearSessionCookie(true)).toContain("__Host-mize_session=;");
    expect(buildClearSessionCookie(true)).toContain("Max-Age=0");

    const encoded = await encryptSessionPayload(
      { v: 1, login: "htthong", accessToken: "ghu_1", issuedAt: Date.now() },
      TEST_SECRET
    );
    const req = new Request("https://notes.pages.dev/api/auth/me", {
      headers: { Cookie: `__Host-mize_session=${encoded}` },
    });
    const session = await readSessionCookie(req, {
      GITHUB_APP_CLIENT_ID: "cid",
      GITHUB_APP_CLIENT_SECRET: "csec",
      ALLOWED_GITHUB_USER: "htthong",
      SESSION_SECRET: TEST_SECRET,
    });
    expect(session?.login).toBe("htthong");
  });

  it("enforces X-Mize-Web: 1 and same-origin checks on state-changing requests", () => {
    const missingHeader = new Request("https://notes.pages.dev/api/auth/logout", {
      method: "POST",
      headers: { Origin: "https://notes.pages.dev" },
    });
    expect(assertMutationCsrf(missingHeader)?.status).toBe(403);

    const crossOrigin = new Request("https://notes.pages.dev/api/auth/logout", {
      method: "POST",
      headers: { Origin: "https://evil.example", "X-Mize-Web": "1" },
    });
    expect(assertMutationCsrf(crossOrigin)?.status).toBe(403);

    const valid = new Request("https://notes.pages.dev/api/auth/logout", {
      method: "POST",
      headers: { Origin: "https://notes.pages.dev", "X-Mize-Web": "1" },
    });
    expect(assertMutationCsrf(valid)).toBeNull();
  });
});

describe("AI proxy SSRF guard", () => {
  it("allows valid HTTPS OpenAI-compatible model and chat endpoints", () => {
    expect(validateAiProxyTargetUrl("https://api.openai.com/v1/chat/completions").ok).toBe(true);
    expect(validateAiProxyTargetUrl("https://openrouter.ai/api/v1/models").ok).toBe(true);
    expect(
      validateAiProxyTargetUrl(
        "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
      ).ok
    ).toBe(true);
    expect(validateAiProxyTargetUrl("https://opencode.ai/zen/v1/chat/completions").ok).toBe(true);
  });

  it("rejects non-HTTPS, IP literals, localhost, internal hosts, userinfo, non-443 ports, and non-AI paths", () => {
    const blocked = [
      "http://api.openai.com/v1/chat/completions",
      "https://localhost/v1/chat/completions",
      "https://sub.localhost/v1/models",
      "https://metadata.internal/v1/models",
      "https://127.0.0.1/v1/models",
      "https://169.254.169.254/v1/models",
      "https://[::1]/v1/models",
      "https://2130706433/v1/models",
      "https://0x7f000001/v1/models",
      "https://user:pass@api.openai.com/v1/models",
      "https://api.openai.com:8443/v1/models",
      "https://api.openai.com/v1/files",
      "https://api.openai.com/v1/chat/completions/../../secret",
    ];
    for (const url of blocked) {
      expect(validateAiProxyTargetUrl(url).ok, `expected blocked: ${url}`).toBe(false);
    }
  });

  it("filters AI forwarded headers to safe allowlist only", () => {
    const headers = filterAiForwardHeaders({
      "HTTP-Referer": "https://notes.pages.dev",
      "X-Title": "Mize-Notion",
      "x-opencode-session": "ses_1",
      Cookie: "stolen=1",
      Host: "evil.com",
      "X-Forwarded-For": "127.0.0.1",
    });
    expect(headers).toEqual({
      "HTTP-Referer": "https://notes.pages.dev",
      "X-Title": "Mize-Notion",
      "x-opencode-session": "ses_1",
    });
  });
});
