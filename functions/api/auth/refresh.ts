import type { PagesHandler } from "../_lib/cfTypes";
import { encryptSessionPayload } from "../_lib/crypto";
import {
  assertMutationCsrf,
  buildClearSessionCookie,
  buildSessionSetCookie,
  isHttpsRequest,
  jsonResponse,
  readSessionCookie,
} from "../_lib/session";

const GITHUB_UA = "Mize-Notion-Web/1.0";

interface GithubRefreshResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
}

export const onRequestPost: PagesHandler = async ({ request, env }) => {
  const csrfErr = assertMutationCsrf(request);
  if (csrfErr) return csrfErr;

  const isHttps = isHttpsRequest(request);
  const session = await readSessionCookie(request, env);
  if (!session) {
    return jsonResponse(
      { code: "SESSION_EXPIRED", error: "Session missing" },
      401,
      { "Set-Cookie": buildClearSessionCookie(isHttps) }
    );
  }

  if (!session.refreshToken) {
    return jsonResponse(
      { code: "SESSION_EXPIRED", error: "No refresh token available" },
      401,
      { "Set-Cookie": buildClearSessionCookie(isHttps) }
    );
  }

  let refreshed: GithubRefreshResponse;
  try {
    const res = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": GITHUB_UA,
      },
      body: JSON.stringify({
        client_id: env.GITHUB_APP_CLIENT_ID,
        client_secret: env.GITHUB_APP_CLIENT_SECRET,
        grant_type: "refresh_token",
        refresh_token: session.refreshToken,
      }),
    });
    if (!res.ok) {
      return jsonResponse(
        { code: "SESSION_EXPIRED", error: "Token refresh failed" },
        401,
        { "Set-Cookie": buildClearSessionCookie(isHttps) }
      );
    }
    refreshed = (await res.json()) as GithubRefreshResponse;
  } catch {
    // Transient network error: do not clear session cookie so client can retry
    return jsonResponse({ code: "REFRESH_NETWORK_ERROR", error: "GitHub unreachable" }, 502);
  }

  if (!refreshed.access_token || refreshed.error) {
    return jsonResponse(
      { code: "SESSION_EXPIRED", error: refreshed.error ?? "Refresh rejected" },
      401,
      { "Set-Cookie": buildClearSessionCookie(isHttps) }
    );
  }

  const now = Date.now();
  const expiresAt =
    typeof refreshed.expires_in === "number" && refreshed.expires_in > 0
      ? now + refreshed.expires_in * 1000
      : undefined;

  const encoded = await encryptSessionPayload(
    {
      ...session,
      accessToken: refreshed.access_token,
      refreshToken: refreshed.refresh_token ?? session.refreshToken,
      ...(expiresAt ? { expiresAt } : {}),
      issuedAt: now,
    },
    env.SESSION_SECRET
  );

  return jsonResponse(
    {
      ok: true,
      expiresAt: expiresAt ?? null,
      canRefresh: Boolean(refreshed.refresh_token ?? session.refreshToken),
    },
    200,
    { "Set-Cookie": buildSessionSetCookie(encoded, isHttps) }
  );
};
