import type { PagesHandler } from "../_lib/cfTypes";
import {
  encryptSessionPayload,
  timingSafeEqualBytes,
  verifyOAuthState,
} from "../_lib/crypto";
import {
  buildClearOAuthStateCookie,
  buildClearSessionCookie,
  buildSessionSetCookie,
  isHttpsRequest,
  readOAuthStateCookie,
} from "../_lib/session";

const GITHUB_UA = "Mize-Notion-Web/1.0";

function redirectWithCookies(location: string, cookies: string[]): Response {
  const headers = new Headers({
    Location: location,
    "Cache-Control": "no-store",
  });
  for (const cookie of cookies) {
    headers.append("Set-Cookie", cookie);
  }
  return new Response(null, { status: 302, headers });
}

interface GithubTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
}

interface GithubUserResponse {
  login?: string;
  name?: string | null;
  avatar_url?: string | null;
}

export const onRequestGet: PagesHandler = async ({ request, env }) => {
  const url = new URL(request.url);
  const isHttps = isHttpsRequest(request);
  const clearState = buildClearOAuthStateCookie(isHttps);
  const clearSession = buildClearSessionCookie(isHttps);

  const code = url.searchParams.get("code")?.trim() ?? "";
  const state = url.searchParams.get("state")?.trim() ?? "";
  const cookieState = readOAuthStateCookie(request) ?? "";

  if (!code || !state || !cookieState || !env.SESSION_SECRET || !env.ALLOWED_GITHUB_USER) {
    return redirectWithCookies(`${url.origin}/?auth_error=oauth_failed`, [clearState, clearSession]);
  }

  const enc = new TextEncoder();
  const stateMatches = timingSafeEqualBytes(enc.encode(state), enc.encode(cookieState));
  const stateValid = stateMatches && (await verifyOAuthState(state, env.SESSION_SECRET));
  if (!stateValid) {
    return redirectWithCookies(`${url.origin}/?auth_error=oauth_failed`, [clearState, clearSession]);
  }

  let tokenData: GithubTokenResponse;
  try {
    const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": GITHUB_UA,
      },
      body: JSON.stringify({
        client_id: env.GITHUB_APP_CLIENT_ID,
        client_secret: env.GITHUB_APP_CLIENT_SECRET,
        code,
        redirect_uri: `${url.origin}/api/auth/callback`,
      }),
    });
    if (!tokenRes.ok) {
      return redirectWithCookies(`${url.origin}/?auth_error=oauth_failed`, [clearState, clearSession]);
    }
    tokenData = (await tokenRes.json()) as GithubTokenResponse;
  } catch {
    return redirectWithCookies(`${url.origin}/?auth_error=oauth_failed`, [clearState, clearSession]);
  }

  if (!tokenData.access_token || tokenData.error) {
    return redirectWithCookies(`${url.origin}/?auth_error=oauth_failed`, [clearState, clearSession]);
  }

  let user: GithubUserResponse;
  try {
    const userRes = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": GITHUB_UA,
      },
    });
    if (!userRes.ok) {
      return redirectWithCookies(`${url.origin}/?auth_error=oauth_failed`, [clearState, clearSession]);
    }
    user = (await userRes.json()) as GithubUserResponse;
  } catch {
    return redirectWithCookies(`${url.origin}/?auth_error=oauth_failed`, [clearState, clearSession]);
  }

  const login = user.login?.trim() ?? "";
  const allowed = env.ALLOWED_GITHUB_USER.trim().toLowerCase();
  if (!login || login.toLowerCase() !== allowed) {
    return redirectWithCookies(`${url.origin}/?auth_error=forbidden`, [clearState, clearSession]);
  }

  const now = Date.now();
  const expiresAt =
    typeof tokenData.expires_in === "number" && tokenData.expires_in > 0
      ? now + tokenData.expires_in * 1000
      : undefined;

  const encoded = await encryptSessionPayload(
    {
      v: 1,
      login,
      ...(user.name ? { name: user.name } : {}),
      ...(user.avatar_url ? { avatarUrl: user.avatar_url } : {}),
      accessToken: tokenData.access_token,
      ...(tokenData.refresh_token ? { refreshToken: tokenData.refresh_token } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      issuedAt: now,
    },
    env.SESSION_SECRET
  );

  return redirectWithCookies(`${url.origin}/`, [
    clearState,
    buildSessionSetCookie(encoded, isHttps),
  ]);
};
