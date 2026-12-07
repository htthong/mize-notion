import type { PagesHandler } from "../_lib/cfTypes";
import { randomBase64Url, signOAuthState } from "../_lib/crypto";
import {
  buildOAuthStateSetCookie,
  isHttpsRequest,
  listMissingAuthEnvKeys,
  readTrimmedAuthEnv,
} from "../_lib/session";

export const onRequestGet: PagesHandler = async ({ request, env }) => {
  const url = new URL(request.url);
  const authEnv = readTrimmedAuthEnv(env);
  const missingEnv = listMissingAuthEnvKeys(authEnv, [
    "clientId",
    "clientSecret",
    "allowedUser",
    "sessionSecret",
  ]);
  if (missingEnv.length > 0) {
    console.warn(`[auth/login] server_misconfigured missing=${missingEnv.join(",")}`);
    // Redirect to the app auth gate instead of returning raw JSON so PWA standalone users are not trapped.
    return new Response(null, {
      status: 302,
      headers: {
        Location: `${url.origin}/?auth_error=server_misconfigured`,
        "Cache-Control": "no-store",
      },
    });
  }

  const redirectUri = `${url.origin}/api/auth/callback`;
  const state = await signOAuthState(randomBase64Url(16), Date.now(), authEnv.sessionSecret);

  const authUrl = new URL("https://github.com/login/oauth/authorize");
  authUrl.searchParams.set("client_id", authEnv.clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("state", state);

  const headers = new Headers({
    Location: authUrl.toString(),
    "Cache-Control": "no-store",
  });
  headers.append("Set-Cookie", buildOAuthStateSetCookie(state, isHttpsRequest(request)));
  return new Response(null, { status: 302, headers });
};
