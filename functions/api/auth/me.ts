import type { PagesHandler } from "../_lib/cfTypes";
import { jsonResponse, readSessionCookie, readTrimmedGuestEnv } from "../_lib/session";

export const onRequestGet: PagesHandler = async ({ request, env }) => {
  const session = await readSessionCookie(request, env);
  const guestEnv = readTrimmedGuestEnv(env);
  const guestEnabled = Boolean(guestEnv.accessCode);
  const defaultRepo = env.DEFAULT_GITHUB_REPO?.trim() || undefined;
  const defaultBranch = env.DEFAULT_GITHUB_BRANCH?.trim() || "main";
  const appInstallUrl = env.GITHUB_APP_INSTALL_URL?.trim() || undefined;

  if (!session) {
    return jsonResponse({
      authenticated: false,
      guestEnabled,
      defaultRepo,
      defaultBranch,
      appInstallUrl,
    });
  }

  if (session.role === "guest") {
    return jsonResponse({
      authenticated: true,
      authMode: "guest",
      guestEnabled,
      user: {
        login: session.login,
        name: session.name,
      },
      expiresAt: session.expiresAt,
      issuedAt: session.issuedAt,
      canRefresh: false,
      guestAi: {
        configured: Boolean(guestEnv.opencodeApiKey),
        defaultBaseUrl: guestEnv.defaultBaseUrl,
        defaultModel: guestEnv.defaultModel,
      },
    });
  }

  return jsonResponse({
    authenticated: true,
    authMode: "github",
    guestEnabled,
    user: {
      login: session.login,
      ...(session.name ? { name: session.name } : {}),
      ...(session.avatarUrl ? { avatarUrl: session.avatarUrl } : {}),
    },
    expiresAt: session.expiresAt ?? null,
    issuedAt: session.issuedAt,
    canRefresh: Boolean(session.refreshToken),
    defaultRepo,
    defaultBranch,
    appInstallUrl,
  });
};
