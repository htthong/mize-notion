import type { GithubUserProfile } from "@/src/client/MizeClient";

export interface WebAuthMeResponse {
  authenticated: boolean;
  expired?: boolean;
  networkError?: boolean;
  user?: GithubUserProfile;
  expiresAt?: number | null;
  canRefresh?: boolean;
  defaultRepo?: string;
  defaultBranch?: string;
  appInstallUrl?: string;
}

export interface WebLogoutOptions {
  keepLocalCache: boolean;
  wipeLocalData?: () => Promise<void>;
}

export interface WebLogoutResult {
  serverCleared: boolean;
}

export interface WebAuthCoordinator {
  checkAuth(): Promise<WebAuthMeResponse>;
  refreshSerialized(): Promise<"ok" | "expired" | "network">;
  fetchAuthenticated(input: string, init?: RequestInit): Promise<Response>;
  startLogin(): void;
  logout(options: WebLogoutOptions): Promise<WebLogoutResult>;
  getLastKnownUser(): GithubUserProfile | null;
  getAuthMeta(): WebAuthMeResponse | null;
  dispose(): void;
}

const PREEMPTIVE_MARGIN_MS = 5 * 60 * 1000;
const REFRESH_LOCK_NAME = "mize-github-refresh";

type WebLocksLike = {
  request<T>(name: string, cb: () => Promise<T>): Promise<T>;
};

function getWebLocks(): WebLocksLike | null {
  if (typeof navigator !== "undefined" && "locks" in navigator) {
    const locks = (navigator as Navigator & { locks?: WebLocksLike }).locks;
    if (locks && typeof locks.request === "function") return locks;
  }
  return null;
}

export function createWebAuthCoordinator(deps: {
  fetchImpl?: typeof fetch;
  onSessionExpired?: () => void;
  onTokenRefreshed?: () => void;
} = {}): WebAuthCoordinator {
  const fetchFn = deps.fetchImpl ?? ((input, init) => fetch(input, init));
  let activeRefresh: Promise<"ok" | "expired" | "network"> | null = null;
  let lastRefreshedAt = 0;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let lastMeta: WebAuthMeResponse | null = null;

  function clearPreemptiveTimer() {
    if (refreshTimer !== null) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
  }

  function schedulePreemptiveRefresh(expiresAt?: number | null, canRefresh?: boolean) {
    clearPreemptiveTimer();
    if (!expiresAt || !canRefresh) return;
    const delayMs = expiresAt - Date.now() - PREEMPTIVE_MARGIN_MS;
    if (delayMs <= 0) return;
    const clamped = Math.min(delayMs, 24 * 60 * 60 * 1000);
    refreshTimer = setTimeout(() => {
      void refreshSerialized();
    }, clamped);
  }

  async function executeSingleRefresh(): Promise<"ok" | "expired" | "network"> {
    if (Date.now() - lastRefreshedAt < 2_000) {
      return "ok";
    }
    try {
      const res = await fetchFn("/api/auth/refresh", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "X-Mize-Web": "1",
          Accept: "application/json",
        },
      });
      if (res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          expiresAt?: number | null;
          canRefresh?: boolean;
        };
        lastRefreshedAt = Date.now();
        if (lastMeta) {
          lastMeta = {
            ...lastMeta,
            expiresAt: body.expiresAt ?? lastMeta.expiresAt,
            canRefresh: body.canRefresh ?? lastMeta.canRefresh,
          };
        }
        schedulePreemptiveRefresh(body.expiresAt ?? null, body.canRefresh ?? true);
        deps.onTokenRefreshed?.();
        return "ok";
      }
      if (res.status === 401) {
        clearPreemptiveTimer();
        deps.onSessionExpired?.();
        return "expired";
      }
      return "network";
    } catch {
      return "network";
    }
  }

  async function refreshSerialized(): Promise<"ok" | "expired" | "network"> {
    if (activeRefresh) return activeRefresh;
    const run = (async () => {
      const locks = getWebLocks();
      if (locks) {
        return locks.request(REFRESH_LOCK_NAME, () => executeSingleRefresh());
      }
      return executeSingleRefresh();
    })();
    activeRefresh = run;
    try {
      return await run;
    } finally {
      if (activeRefresh === run) {
        activeRefresh = null;
      }
    }
  }

  async function checkAuth(): Promise<WebAuthMeResponse> {
    let res: Response;
    try {
      res = await fetchFn("/api/auth/me", {
        method: "GET",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
      });
    } catch {
      return { authenticated: false, networkError: true };
    }
    if (!res.ok) {
      return { authenticated: false, networkError: res.status >= 500 };
    }
    const data = (await res.json()) as WebAuthMeResponse;
    lastMeta = data;
    if (data.authenticated) {
      if (data.expiresAt && data.canRefresh && Date.now() >= data.expiresAt - PREEMPTIVE_MARGIN_MS) {
        const outcome = await refreshSerialized();
        if (outcome === "expired") {
          return { ...data, authenticated: false, expired: true };
        }
        if (outcome === "network") {
          return { ...data, authenticated: true, networkError: true };
        }
      } else if (data.expiresAt && !data.canRefresh && Date.now() >= data.expiresAt) {
        deps.onSessionExpired?.();
        return { ...data, authenticated: false, expired: true };
      } else {
        schedulePreemptiveRefresh(data.expiresAt, data.canRefresh);
      }
    }
    return data;
  }

  async function fetchAuthenticated(input: string, init?: RequestInit): Promise<Response> {
    const buildInit = (): RequestInit => {
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = new Headers(init?.headers);
      if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
        headers.set("X-Mize-Web", "1");
      }
      return {
        ...init,
        credentials: "same-origin",
        headers,
      };
    };

    const res = await fetchFn(input, buildInit());
    if (res.status !== 401) return res;

    let code = "";
    let canRefresh = false;
    try {
      const cloned = res.clone();
      const data = (await cloned.json()) as { code?: string; canRefresh?: boolean };
      code = data.code ?? "";
      canRefresh = Boolean(data.canRefresh);
    } catch {
      // Non-JSON 401 response
    }

    if (code === "SESSION_MISSING") {
      deps.onSessionExpired?.();
      return res;
    }

    if (code === "TOKEN_EXPIRED") {
      if (!canRefresh) {
        deps.onSessionExpired?.();
        return res;
      }
      const refreshed = await refreshSerialized();
      if (refreshed !== "ok") return res;
      return fetchFn(input, buildInit());
    }

    return res;
  }

  function startLogin(): void {
    if (typeof window !== "undefined") {
      window.location.assign("/api/auth/login");
    }
  }

  async function logout(options: WebLogoutOptions): Promise<WebLogoutResult> {
    clearPreemptiveTimer();
    let serverCleared = false;
    try {
      const res = await fetchFn("/api/auth/logout", {
        method: "POST",
        credentials: "same-origin",
        headers: { "X-Mize-Web": "1" },
      });
      serverCleared = res.ok;
    } catch {
      serverCleared = false;
    } finally {
      lastMeta = { authenticated: false };
      if (!options.keepLocalCache && options.wipeLocalData) {
        await options.wipeLocalData();
      }
    }
    return { serverCleared };
  }

  return {
    checkAuth,
    refreshSerialized,
    fetchAuthenticated,
    startLogin,
    logout,
    getLastKnownUser: () => lastMeta?.user ?? null,
    getAuthMeta: () => lastMeta,
    dispose: clearPreemptiveTimer,
  };
}
