import type { MizePagesEnv } from "./cfTypes";
import { decryptSessionPayload, type EncryptedSessionPayload } from "./crypto";

const SESSION_COOKIE_BASE = "mize_session";
const OAUTH_STATE_COOKIE_BASE = "mize_oauth_state";
const SESSION_MAX_AGE_SEC = 30 * 24 * 60 * 60;
const OAUTH_STATE_MAX_AGE_SEC = 10 * 60;

export function isHttpsRequest(request: Request): boolean {
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return true;
  }
}

export function sessionCookieName(isHttps: boolean): string {
  return isHttps ? `__Host-${SESSION_COOKIE_BASE}` : SESSION_COOKIE_BASE;
}

export function oauthStateCookieName(isHttps: boolean): string {
  return isHttps ? `__Host-${OAUTH_STATE_COOKIE_BASE}` : OAUTH_STATE_COOKIE_BASE;
}

export function parseCookieHeader(cookieHeader: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (name) out[name] = val;
  }
  return out;
}

export function buildSessionSetCookie(encoded: string, isHttps: boolean): string {
  const attrs = [
    `${sessionCookieName(isHttps)}=${encoded}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${SESSION_MAX_AGE_SEC}`,
  ];
  if (isHttps) attrs.push("Secure");
  return attrs.join("; ");
}

export function buildClearSessionCookie(isHttps: boolean): string {
  const attrs = [
    `${sessionCookieName(isHttps)}=`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    "Max-Age=0",
  ];
  if (isHttps) attrs.push("Secure");
  return attrs.join("; ");
}

export function buildOAuthStateSetCookie(state: string, isHttps: boolean): string {
  const attrs = [
    `${oauthStateCookieName(isHttps)}=${state}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${OAUTH_STATE_MAX_AGE_SEC}`,
  ];
  if (isHttps) attrs.push("Secure");
  return attrs.join("; ");
}

export function buildClearOAuthStateCookie(isHttps: boolean): string {
  const attrs = [
    `${oauthStateCookieName(isHttps)}=`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    "Max-Age=0",
  ];
  if (isHttps) attrs.push("Secure");
  return attrs.join("; ");
}

export async function readSessionCookie(
  request: Request,
  env: MizePagesEnv
): Promise<EncryptedSessionPayload | null> {
  const isHttps = isHttpsRequest(request);
  const cookies = parseCookieHeader(request.headers.get("Cookie"));
  const raw = cookies[sessionCookieName(isHttps)] ?? cookies[SESSION_COOKIE_BASE];
  if (!raw) return null;
  return decryptSessionPayload(raw, env.SESSION_SECRET);
}

export function readOAuthStateCookie(request: Request): string | null {
  const isHttps = isHttpsRequest(request);
  const cookies = parseCookieHeader(request.headers.get("Cookie"));
  return cookies[oauthStateCookieName(isHttps)] ?? cookies[OAUTH_STATE_COOKIE_BASE] ?? null;
}

export function assertMutationCsrf(request: Request): Response | null {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return null;
  }
  if (request.headers.get("X-Mize-Web") !== "1") {
    return jsonResponse({ error: "Missing X-Mize-Web header" }, 403);
  }
  const origin = request.headers.get("Origin");
  if (origin) {
    try {
      const reqOrigin = new URL(request.url).origin;
      if (origin !== reqOrigin) {
        return jsonResponse({ error: "Cross-origin request rejected" }, 403);
      }
    } catch {
      return jsonResponse({ error: "Invalid request origin" }, 403);
    }
  }
  return null;
}

export function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>
): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  return new Response(JSON.stringify(body), { status, headers });
}
