import type { PagesHandler } from "../_lib/cfTypes";
import { randomBase64Url, signOAuthState } from "../_lib/crypto";
import {
  buildOAuthStateSetCookie,
  isHttpsRequest,
  jsonResponse,
} from "../_lib/session";

export const onRequestGet: PagesHandler = async ({ request, env }) => {
  if (!env.GITHUB_APP_CLIENT_ID || !env.SESSION_SECRET) {
    return jsonResponse({ error: "Server OAuth configuration is incomplete" }, 500);
  }
  const url = new URL(request.url);
  const redirectUri = `${url.origin}/api/auth/callback`;
  const state = await signOAuthState(randomBase64Url(16), Date.now(), env.SESSION_SECRET);

  const authUrl = new URL("https://github.com/login/oauth/authorize");
  authUrl.searchParams.set("client_id", env.GITHUB_APP_CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("state", state);

  const headers = new Headers({
    Location: authUrl.toString(),
    "Cache-Control": "no-store",
  });
  headers.append("Set-Cookie", buildOAuthStateSetCookie(state, isHttpsRequest(request)));
  return new Response(null, { status: 302, headers });
};
