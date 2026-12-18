import type { PagesHandler } from "../_lib/cfTypes";
import { encryptSessionPayload } from "../_lib/crypto";
import {
  assertMutationCsrf,
  buildClearSessionCookie,
  buildSessionSetCookie,
  isHttpsRequest,
  jsonResponse,
  listMissingAuthEnvKeys,
  readSessionCookie,
  readTrimmedAuthEnv,
  sanitizeAuthLogCode,
} from "../_lib/session";

const GITHUB_UA = "Mize-Notion-Web/1.0";

const PERMANENT_REFRESH_ERRORS = new Set([
  "bad_refresh_token",
  "invalid_grant",
  "incorrect_client_credentials",
  "invalid_client",
  "access_denied",
  "unauthorized_client",
]);

const TRANSIENT_REFRESH_ERRORS = new Set([
  "temporarily_unavailable",
  "slow_down",
  "server_error",
]);

const RATE_LIMIT_MESSAGE_RE = /rate\s*limit|abuse|temporar|try again/i;

interface GithubRefreshResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
  message?: string;
}

export const onRequestPost: PagesHandler = async ({ request, env }) => {
  const csrfErr = assertMutationCsrf(request);
  if (csrfErr) return csrfErr;

  const authEnv = readTrimmedAuthEnv(env);
  const existingSession = await readSessionCookie(request, env);
  if (existingSession?.role === "guest") {
    return jsonResponse(
      { code: "GUEST_FORBIDDEN", error: "Guest sessions cannot refresh GitHub tokens" },
      403
    );
  }

  const missingEnv = listMissingAuthEnvKeys(authEnv, [
    "clientId",
    "clientSecret",
    "sessionSecret",
  ]);
  if (missingEnv.length > 0) {
    console.warn(`[auth/refresh] server_misconfigured missing=${missingEnv.join(",")}`);
    // Do not clear the user's session cookie on a misconfigured deployment.
    return jsonResponse(
      { code: "SERVER_MISCONFIGURED", error: "Server OAuth configuration is incomplete" },
      500
    );
  }

  const isHttps = isHttpsRequest(request);
  const session = existingSession;
  if (!session) {
    console.warn("[auth/refresh] session_expired reason=session_missing");
    return jsonResponse(
      { code: "SESSION_EXPIRED", error: "Session missing" },
      401,
      { "Set-Cookie": buildClearSessionCookie(isHttps) }
    );
  }

  if (!session.refreshToken) {
    console.warn("[auth/refresh] session_expired reason=no_refresh_token");
    return jsonResponse(
      { code: "SESSION_EXPIRED", error: "No refresh token available" },
      401,
      { "Set-Cookie": buildClearSessionCookie(isHttps) }
    );
  }

  let res: Response;
  try {
    res = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": GITHUB_UA,
      },
      body: JSON.stringify({
        client_id: authEnv.clientId,
        client_secret: authEnv.clientSecret,
        grant_type: "refresh_token",
        refresh_token: session.refreshToken,
      }),
    });
  } catch {
    // Transient network error: never clear session cookie so client can retry.
    console.warn("[auth/refresh] transient reason=network_error");
    return jsonResponse({ code: "REFRESH_NETWORK_ERROR", error: "GitHub unreachable" }, 502);
  }

  if (res.status === 408 || res.status === 429 || res.status >= 500) {
    console.warn(`[auth/refresh] transient status=${res.status}`);
    return jsonResponse(
      { code: "REFRESH_NETWORK_ERROR", error: "GitHub temporarily unavailable" },
      502
    );
  }

  let refreshed: GithubRefreshResponse | null = null;
  try {
    const parsed = (await res.json()) as unknown;
    if (parsed && typeof parsed === "object") {
      refreshed = parsed as GithubRefreshResponse;
    }
  } catch {
    // Non-JSON upstream body (e.g. HTML WAF or maintenance page): treat as null for classification.
    refreshed = null;
  }

  const errCode = sanitizeAuthLogCode(refreshed?.error);

  if (errCode && TRANSIENT_REFRESH_ERRORS.has(errCode)) {
    console.warn(`[auth/refresh] transient status=${res.status} error=${errCode}`);
    return jsonResponse({ code: "REFRESH_NETWORK_ERROR", error: errCode }, 502);
  }

  if (errCode && PERMANENT_REFRESH_ERRORS.has(errCode)) {
    console.warn(`[auth/refresh] permanent status=${res.status} error=${errCode}`);
    return jsonResponse(
      { code: "SESSION_EXPIRED", error: errCode },
      401,
      { "Set-Cookie": buildClearSessionCookie(isHttps) }
    );
  }

  if (res.status === 403) {
    const hasRateLimitHeader =
      Boolean(res.headers.get("Retry-After")) ||
      res.headers.get("X-RateLimit-Remaining") === "0";
    const hasRateLimitMessage =
      typeof refreshed?.message === "string" && RATE_LIMIT_MESSAGE_RE.test(refreshed.message);
    if (hasRateLimitHeader || refreshed === null || hasRateLimitMessage) {
      console.warn("[auth/refresh] transient status=403 reason=rate_limit_or_non_json");
      return jsonResponse(
        { code: "REFRESH_NETWORK_ERROR", error: "GitHub temporarily unavailable" },
        502
      );
    }
    console.warn(`[auth/refresh] permanent status=403 error=${errCode || "http_rejected"}`);
    return jsonResponse(
      { code: "SESSION_EXPIRED", error: errCode || "Token refresh failed" },
      401,
      { "Set-Cookie": buildClearSessionCookie(isHttps) }
    );
  }

  if (!res.ok && (res.status === 400 || res.status === 401)) {
    console.warn(`[auth/refresh] permanent status=${res.status} error=${errCode || "http_rejected"}`);
    return jsonResponse(
      { code: "SESSION_EXPIRED", error: errCode || "Token refresh failed" },
      401,
      { "Set-Cookie": buildClearSessionCookie(isHttps) }
    );
  }

  if (!res.ok || !refreshed || errCode || !refreshed.access_token) {
    console.warn(
      `[auth/refresh] transient status=${res.status} error=${errCode || "malformed_response"}`
    );
    return jsonResponse(
      { code: "REFRESH_NETWORK_ERROR", error: errCode || "Malformed token response" },
      502
    );
  }

  const now = Date.now();
  const expiresAt =
    typeof refreshed.expires_in === "number" && refreshed.expires_in > 0
      ? now + refreshed.expires_in * 1000
      : undefined;
  const nextRefreshToken = refreshed.refresh_token ?? session.refreshToken;
  const { expiresAt: _prevExpiresAt, ...baseSession } = session;

  const encoded = await encryptSessionPayload(
    {
      ...baseSession,
      accessToken: refreshed.access_token,
      refreshToken: nextRefreshToken,
      ...(expiresAt ? { expiresAt } : {}),
      issuedAt: now,
    },
    authEnv.sessionSecret
  );

  return jsonResponse(
    {
      ok: true,
      expiresAt: expiresAt ?? null,
      issuedAt: now,
      canRefresh: Boolean(nextRefreshToken),
    },
    200,
    { "Set-Cookie": buildSessionSetCookie(encoded, isHttps) }
  );
};
