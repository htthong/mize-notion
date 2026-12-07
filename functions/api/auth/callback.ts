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
  listMissingAuthEnvKeys,
  readOAuthStateCookie,
  readTrimmedAuthEnv,
  sanitizeAuthLogCode,
} from "../_lib/session";

const GITHUB_UA = "Mize-Notion-Web/1.0";

type CallbackErrorCode =
  | "oauth_denied"
  | "redirect_uri_mismatch"
  | "missing_state_cookie"
  | "state_mismatch"
  | "server_misconfigured"
  | "token_exchange_failed"
  | "github_user_failed"
  | "forbidden";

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

function redirectAuthError(
  origin: string,
  errorCode: CallbackErrorCode,
  cookies: string[],
  detail?: string
): Response {
  console.warn(
    detail
      ? `[auth/callback] error=${errorCode} ${detail}`
      : `[auth/callback] error=${errorCode}`
  );
  return redirectWithCookies(`${origin}/?auth_error=${errorCode}`, cookies);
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

  // 1. GitHub authorize callback errors (?error=access_denied, ?error=redirect_uri_mismatch, etc.)
  // Do not clear an existing session cookie before verifying signed state to prevent Logout-CSRF.
  const ghAuthorizeError = sanitizeAuthLogCode(url.searchParams.get("error"));
  if (ghAuthorizeError) {
    if (ghAuthorizeError === "redirect_uri_mismatch") {
      return redirectAuthError(
        url.origin,
        "redirect_uri_mismatch",
        [clearState],
        `github_error=${ghAuthorizeError}`
      );
    }
    return redirectAuthError(
      url.origin,
      "oauth_denied",
      [clearState],
      `github_error=${ghAuthorizeError}`
    );
  }

  // 2. Server environment configuration check (trimmed)
  const authEnv = readTrimmedAuthEnv(env);
  const missingEnv = listMissingAuthEnvKeys(authEnv, [
    "clientId",
    "clientSecret",
    "allowedUser",
    "sessionSecret",
  ]);
  if (missingEnv.length > 0) {
    return redirectAuthError(
      url.origin,
      "server_misconfigured",
      [clearState],
      `missing=${missingEnv.join(",")}`
    );
  }

  // 3. OAuth state cookie presence & verification
  const code = url.searchParams.get("code")?.trim() ?? "";
  const state = url.searchParams.get("state")?.trim() ?? "";
  const cookieState = readOAuthStateCookie(request) ?? "";

  if (!cookieState) {
    return redirectAuthError(url.origin, "missing_state_cookie", [clearState]);
  }

  if (!code || !state) {
    return redirectAuthError(
      url.origin,
      "state_mismatch",
      [clearState],
      "reason=missing_code_or_state"
    );
  }

  const enc = new TextEncoder();
  const stateMatches = timingSafeEqualBytes(enc.encode(state), enc.encode(cookieState));
  if (!stateMatches) {
    return redirectAuthError(
      url.origin,
      "state_mismatch",
      [clearState],
      "reason=cookie_mismatch"
    );
  }

  const stateValid = await verifyOAuthState(state, authEnv.sessionSecret);
  if (!stateValid) {
    return redirectAuthError(
      url.origin,
      "state_mismatch",
      [clearState],
      "reason=expired_or_invalid_sig"
    );
  }

  // State verified: subsequent errors belong to an intentional login flow, so clear any stale session.
  let tokenData: GithubTokenResponse | null = null;
  let tokenStatus = 0;
  try {
    const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": GITHUB_UA,
      },
      body: JSON.stringify({
        client_id: authEnv.clientId,
        client_secret: authEnv.clientSecret,
        code,
        redirect_uri: `${url.origin}/api/auth/callback`,
      }),
    });
    tokenStatus = tokenRes.status;
    try {
      const parsed = (await tokenRes.json()) as unknown;
      if (parsed && typeof parsed === "object") {
        tokenData = parsed as GithubTokenResponse;
      }
    } catch {
      // Non-JSON response from GitHub token endpoint.
      tokenData = null;
    }

    const tokenErrCode = sanitizeAuthLogCode(tokenData?.error);
    if (!tokenRes.ok) {
      if (tokenErrCode === "redirect_uri_mismatch") {
        return redirectAuthError(
          url.origin,
          "redirect_uri_mismatch",
          [clearState, clearSession],
          `status=${tokenStatus} github_error=${tokenErrCode}`
        );
      }
      return redirectAuthError(
        url.origin,
        "token_exchange_failed",
        [clearState, clearSession],
        `status=${tokenStatus} github_error=${tokenErrCode || "http_error"}`
      );
    }
  } catch {
    return redirectAuthError(
      url.origin,
      "token_exchange_failed",
      [clearState, clearSession],
      "reason=network_error"
    );
  }

  const tokenErrCode = sanitizeAuthLogCode(tokenData?.error);
  if (tokenErrCode) {
    if (tokenErrCode === "redirect_uri_mismatch") {
      return redirectAuthError(
        url.origin,
        "redirect_uri_mismatch",
        [clearState, clearSession],
        `status=${tokenStatus} github_error=${tokenErrCode}`
      );
    }
    return redirectAuthError(
      url.origin,
      "token_exchange_failed",
      [clearState, clearSession],
      `status=${tokenStatus} github_error=${tokenErrCode}`
    );
  }

  if (!tokenData?.access_token) {
    return redirectAuthError(
      url.origin,
      "token_exchange_failed",
      [clearState, clearSession],
      `status=${tokenStatus} reason=missing_access_token`
    );
  }

  let user: GithubUserResponse | null = null;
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
      return redirectAuthError(
        url.origin,
        "github_user_failed",
        [clearState, clearSession],
        `status=${userRes.status}`
      );
    }
    const parsed = (await userRes.json()) as unknown;
    if (parsed && typeof parsed === "object") {
      user = parsed as GithubUserResponse;
    }
  } catch {
    return redirectAuthError(
      url.origin,
      "github_user_failed",
      [clearState, clearSession],
      "reason=network_error"
    );
  }

  const login = user?.login?.trim() ?? "";
  if (!login) {
    return redirectAuthError(
      url.origin,
      "github_user_failed",
      [clearState, clearSession],
      "reason=missing_login"
    );
  }

  const allowed = authEnv.allowedUser.toLowerCase();
  if (login.toLowerCase() !== allowed) {
    return redirectAuthError(url.origin, "forbidden", [clearState, clearSession]);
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
      ...(user?.name ? { name: user.name } : {}),
      ...(user?.avatar_url ? { avatarUrl: user.avatar_url } : {}),
      accessToken: tokenData.access_token,
      ...(tokenData.refresh_token ? { refreshToken: tokenData.refresh_token } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      issuedAt: now,
    },
    authEnv.sessionSecret
  );

  return redirectWithCookies(`${url.origin}/`, [
    clearState,
    buildSessionSetCookie(encoded, isHttps),
  ]);
};
