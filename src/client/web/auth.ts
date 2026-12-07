import type { GithubUserProfile } from "@/src/client/MizeClient";

export interface WebAuthMeResponse {
  authenticated: boolean;
  expired?: boolean;
  networkError?: boolean;
  user?: GithubUserProfile;
  expiresAt?: number | null;
  issuedAt?: number | null;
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

export interface WebAuthStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface WebAuthBroadcastChannelLike {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (ev: { data: unknown }) => void): void;
  removeEventListener(type: "message", listener: (ev: { data: unknown }) => void): void;
  close(): void;
}

export interface WebAuthEventTargetLike {
  addEventListener(type: string, listener: (ev: unknown) => void): void;
  removeEventListener(type: string, listener: (ev: unknown) => void): void;
}

export interface WebAuthDocumentLike extends WebAuthEventTargetLike {
  visibilityState: string;
}

export type WebLocksLike = {
  request<T>(name: string, cb: () => Promise<T>): Promise<T>;
};

export interface WebAuthCoordinatorDeps {
  fetchImpl?: typeof fetch;
  onSessionExpired?: () => void;
  onTokenRefreshed?: () => void;
  storage?: WebAuthStorageLike | null;
  broadcastChannelFactory?: (name: string) => WebAuthBroadcastChannelLike | null;
  locks?: WebLocksLike | null;
  now?: () => number;
  isOnline?: () => boolean;
  eventTarget?: WebAuthEventTargetLike | null;
  documentTarget?: WebAuthDocumentLike | null;
}

export const PREEMPTIVE_MARGIN_MS = 5 * 60 * 1000;
export const RETRY_BACKOFF_MS = [30_000, 60_000, 120_000] as const;
export const AUTH_SYNC_STORAGE_KEY = "mize.web.auth.sync.v1";
export const AUTH_SYNC_CHANNEL_NAME = "mize-github-auth-sync";

const REFRESH_LOCK_NAME = "mize-github-refresh";
const RECENT_REFRESH_DEDUPE_MS = 10_000;
const SAME_TAB_DEDUPE_MS = 2_000;
const MAX_PREEMPTIVE_DELAY_MS = 24 * 60 * 60 * 1000;

type RefreshReason =
  | "preemptive"
  | "visibility"
  | "online"
  | "retry"
  | "bootstrap"
  | "unauthorized"
  | "manual";

interface AuthRefreshSyncState {
  refreshedAt: number;
  issuedAt?: number | null;
  expiresAt?: number | null;
  canRefresh?: boolean;
  expiredAt?: number | null;
  senderId?: string;
}

type AuthSyncBroadcastMessage =
  | {
      type: "refreshed";
      senderId: string;
      refreshedAt: number;
      issuedAt?: number | null;
      expiresAt?: number | null;
      canRefresh?: boolean;
    }
  | {
      type: "expired";
      senderId: string;
      expiredAt: number;
    };

function getDefaultWebLocks(): WebLocksLike | null {
  if (typeof navigator !== "undefined" && "locks" in navigator) {
    const locks = (navigator as Navigator & { locks?: WebLocksLike }).locks;
    if (locks && typeof locks.request === "function") return locks;
  }
  return null;
}

function getDefaultStorage(): WebAuthStorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    // Storage access can throw SecurityError in restricted/private browser contexts.
    return null;
  }
}

function createDefaultBroadcastChannel(name: string): WebAuthBroadcastChannelLike | null {
  if (typeof BroadcastChannel === "undefined") return null;
  try {
    return new BroadcastChannel(name) as unknown as WebAuthBroadcastChannelLike;
  } catch {
    // BroadcastChannel can be unavailable or restricted in some WebView/private contexts.
    return null;
  }
}

function makeSenderId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function parseOptionalNullableNumber(val: unknown): number | null | undefined {
  if (val === null) return null;
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function parseSharedSyncState(raw: string | null): AuthRefreshSyncState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const obj = parsed as Record<string, unknown>;
    const refreshedAt =
      typeof obj.refreshedAt === "number" && Number.isFinite(obj.refreshedAt)
        ? obj.refreshedAt
        : 0;
    const issuedAt = parseOptionalNullableNumber(obj.issuedAt);
    const expiresAt = parseOptionalNullableNumber(obj.expiresAt);
    const expiredAt = parseOptionalNullableNumber(obj.expiredAt);
    const canRefresh = typeof obj.canRefresh === "boolean" ? obj.canRefresh : undefined;
    const senderId = typeof obj.senderId === "string" ? obj.senderId : undefined;
    return {
      refreshedAt,
      ...(issuedAt !== undefined ? { issuedAt } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(canRefresh !== undefined ? { canRefresh } : {}),
      ...(expiredAt !== undefined ? { expiredAt } : {}),
      ...(senderId !== undefined ? { senderId } : {}),
    };
  } catch {
    // Ignore corrupted storage entries written outside our schema.
    return null;
  }
}

export function createWebAuthCoordinator(deps: WebAuthCoordinatorDeps = {}): WebAuthCoordinator {
  const fetchFn = deps.fetchImpl ?? ((input, init) => fetch(input, init));
  const nowFn = deps.now ?? (() => Date.now());
  const isOnlineFn =
    deps.isOnline ??
    (() => typeof navigator === "undefined" || navigator.onLine !== false);
  const storage = deps.storage !== undefined ? deps.storage : getDefaultStorage();
  const locks = deps.locks !== undefined ? deps.locks : getDefaultWebLocks();
  const eventTarget =
    deps.eventTarget !== undefined
      ? deps.eventTarget
      : typeof window !== "undefined"
        ? (window as unknown as WebAuthEventTargetLike)
        : null;
  const documentTarget =
    deps.documentTarget !== undefined
      ? deps.documentTarget
      : typeof document !== "undefined"
        ? (document as unknown as WebAuthDocumentLike)
        : null;
  const channel =
    deps.broadcastChannelFactory !== undefined
      ? deps.broadcastChannelFactory(AUTH_SYNC_CHANNEL_NAME)
      : createDefaultBroadcastChannel(AUTH_SYNC_CHANNEL_NAME);

  const senderId = makeSenderId();

  let activeRefresh: Promise<"ok" | "expired" | "network"> | null = null;
  let activeInitialRecheck: Promise<void> | null = null;
  let lastRefreshedAt = 0;
  let lastExpiredNotifiedAt = 0;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryAttempt = 0;
  let retryPendingOnOnline = false;
  let initialCheckPendingOnline = false;
  let lastMeta: WebAuthMeResponse | null = null;
  let disposed = false;

  function readSharedSyncState(): AuthRefreshSyncState | null {
    if (!storage) return null;
    try {
      return parseSharedSyncState(storage.getItem(AUTH_SYNC_STORAGE_KEY));
    } catch {
      // Ignore storage read restrictions (e.g. private browsing).
      return null;
    }
  }

  function writeSharedSyncState(state: AuthRefreshSyncState): void {
    if (!storage) return;
    try {
      storage.setItem(AUTH_SYNC_STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Ignore storage quota/SecurityError so auth flow continues with lock + /api/auth/me fallback.
    }
  }

  function broadcastMessage(msg: AuthSyncBroadcastMessage): void {
    if (!channel) return;
    try {
      channel.postMessage(msg);
    } catch {
      // Ignore BroadcastChannel post errors if channel was closed or restricted.
    }
  }

  function clearPreemptiveTimer() {
    if (refreshTimer !== null) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
  }

  function clearRetryTimer() {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function clearAllTimers() {
    clearPreemptiveTimer();
    clearRetryTimer();
  }

  function mergeAuthMeta(patch: {
    authenticated?: boolean;
    expiresAt?: number | null;
    issuedAt?: number | null;
    canRefresh?: boolean;
  }): WebAuthMeResponse {
    const nextExpiresAt =
      patch.expiresAt !== undefined ? patch.expiresAt : (lastMeta?.expiresAt ?? null);
    const nextIssuedAt =
      patch.issuedAt !== undefined ? patch.issuedAt : (lastMeta?.issuedAt ?? null);
    const nextCanRefresh =
      patch.canRefresh !== undefined ? patch.canRefresh : (lastMeta?.canRefresh ?? true);
    const nextAuthenticated =
      patch.authenticated !== undefined
        ? patch.authenticated
        : (lastMeta?.authenticated ?? true);
    lastMeta = {
      ...(lastMeta ?? { authenticated: nextAuthenticated }),
      authenticated: nextAuthenticated,
      expiresAt: nextExpiresAt,
      issuedAt: nextIssuedAt,
      canRefresh: nextCanRefresh,
    };
    return lastMeta;
  }

  function schedulePreemptiveRefresh(expiresAt?: number | null, canRefresh?: boolean) {
    clearPreemptiveTimer();
    if (disposed || !expiresAt || !canRefresh) return;
    const delayMs = expiresAt - nowFn() - PREEMPTIVE_MARGIN_MS;
    if (delayMs <= 0) return;
    const clamped = Math.min(delayMs, MAX_PREEMPTIVE_DELAY_MS);
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void runBackgroundRefresh("preemptive");
    }, clamped);
  }

  function scheduleRetryRefresh() {
    clearRetryTimer();
    if (disposed || !lastMeta?.authenticated || !lastMeta?.canRefresh) return;
    if (!isOnlineFn()) {
      retryPendingOnOnline = true;
      return;
    }
    const idx = Math.min(retryAttempt, RETRY_BACKOFF_MS.length - 1);
    const delayMs = RETRY_BACKOFF_MS[idx];
    retryAttempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void runBackgroundRefresh("retry");
    }, delayMs);
  }

  async function runBackgroundRefresh(
    reason: "preemptive" | "visibility" | "online" | "retry"
  ): Promise<void> {
    if (disposed) return;
    if (!isOnlineFn()) {
      retryPendingOnOnline = true;
      clearRetryTimer();
      return;
    }
    const outcome = await refreshInternal(reason);
    if (disposed) return;
    if (outcome === "ok") {
      retryAttempt = 0;
      retryPendingOnOnline = false;
      clearRetryTimer();
      return;
    }
    if (outcome === "network") {
      scheduleRetryRefresh();
      return;
    }
    retryAttempt = 0;
    retryPendingOnOnline = false;
    clearAllTimers();
  }

  function applySyncedRefresh(
    payload: {
      refreshedAt: number;
      issuedAt?: number | null;
      expiresAt?: number | null;
      canRefresh?: boolean;
      expiredAt?: number | null;
      senderId?: string;
    },
    notifyTokenRefreshed: boolean
  ): boolean {
    if (disposed) return false;
    if (payload.senderId && payload.senderId === senderId) return false;
    if (payload.expiredAt != null) return false;

    const currentIssuedAt = lastMeta?.issuedAt ?? null;
    const hasNewerIssued =
      typeof payload.issuedAt === "number" &&
      (currentIssuedAt === null || payload.issuedAt > currentIssuedAt);
    const hasNewerRefresh = payload.refreshedAt > lastRefreshedAt;
    if (!hasNewerIssued && !hasNewerRefresh) return false;

    if (payload.refreshedAt > lastRefreshedAt) {
      lastRefreshedAt = payload.refreshedAt;
    }
    const updated = mergeAuthMeta({
      authenticated: true,
      ...(payload.expiresAt !== undefined ? { expiresAt: payload.expiresAt } : {}),
      ...(payload.issuedAt !== undefined ? { issuedAt: payload.issuedAt } : {}),
      ...(payload.canRefresh !== undefined ? { canRefresh: payload.canRefresh } : {}),
    });
    retryAttempt = 0;
    retryPendingOnOnline = false;
    clearRetryTimer();
    schedulePreemptiveRefresh(updated.expiresAt, updated.canRefresh);
    if (notifyTokenRefreshed && (currentIssuedAt !== null || payload.refreshedAt > 0)) {
      deps.onTokenRefreshed?.();
    }
    return true;
  }

  function markExpiredLocal(
    expiredAt: number,
    nextMeta?: WebAuthMeResponse,
    notifyPeers = false
  ): void {
    lastExpiredNotifiedAt = expiredAt;
    clearAllTimers();
    retryAttempt = 0;
    retryPendingOnOnline = false;
    initialCheckPendingOnline = false;
    if (nextMeta) {
      lastMeta = nextMeta;
    } else if (lastMeta) {
      lastMeta = { ...lastMeta, authenticated: false };
    } else {
      lastMeta = { authenticated: false };
    }
    if (notifyPeers) {
      writeSharedSyncState({ refreshedAt: 0, expiredAt, senderId });
      broadcastMessage({ type: "expired", senderId, expiredAt });
    }
    deps.onSessionExpired?.();
  }

  function applySyncedExpiration(expiredAt: number, incomingSenderId?: string): void {
    if (disposed) return;
    if (incomingSenderId && incomingSenderId === senderId) return;
    if (expiredAt <= lastRefreshedAt || expiredAt <= lastExpiredNotifiedAt) return;
    if (!lastMeta?.authenticated) {
      lastExpiredNotifiedAt = expiredAt;
      clearAllTimers();
      retryAttempt = 0;
      retryPendingOnOnline = false;
      initialCheckPendingOnline = false;
      return;
    }
    markExpiredLocal(expiredAt);
  }

  function syncFromSharedStorage(notifyTokenRefreshed = true): void {
    const shared = readSharedSyncState();
    if (!shared) return;
    if (shared.senderId && shared.senderId === senderId) return;
    if (typeof shared.expiredAt === "number" && shared.expiredAt > 0) {
      if (lastMeta?.authenticated) {
        applySyncedExpiration(shared.expiredAt, shared.senderId);
      }
      return;
    }
    if (shared.refreshedAt > 0 || typeof shared.issuedAt === "number") {
      applySyncedRefresh(shared, notifyTokenRefreshed);
    }
  }

  function needsProactiveRefresh(): boolean {
    if (disposed || !lastMeta?.authenticated || !lastMeta.canRefresh) return false;
    return (
      typeof lastMeta.expiresAt === "number" &&
      nowFn() >= lastMeta.expiresAt - PREEMPTIVE_MARGIN_MS
    );
  }

  function recoverInitialAuthCheck(): Promise<void> {
    if (activeInitialRecheck) return activeInitialRecheck;
    const run = (async () => {
      if (disposed || !initialCheckPendingOnline || !isOnlineFn()) return;
      await checkAuth();
    })();
    activeInitialRecheck = run;
    void run.finally(() => {
      if (activeInitialRecheck === run) {
        activeInitialRecheck = null;
      }
    });
    return run;
  }

  function isValidAuthMePayload(value: unknown): value is WebAuthMeResponse {
    return (
      Boolean(value) &&
      typeof value === "object" &&
      typeof (value as Partial<WebAuthMeResponse>).authenticated === "boolean"
    );
  }

  async function probeMeQuietly(): Promise<WebAuthMeResponse | null> {
    try {
      const res = await fetchFn("/api/auth/me", {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      if (!res.ok) return null;
      const data = (await res.json()) as unknown;
      return isValidAuthMePayload(data) ? data : null;
    } catch {
      // Probe failure falls through to POST /api/auth/refresh which handles network retries cleanly.
      return null;
    }
  }

  async function executeSingleRefresh(
    reason: RefreshReason,
    attemptStartedAt: number,
    priorIssuedAt: number | null,
    lockRequestedAt: number
  ): Promise<"ok" | "expired" | "network"> {
    if (disposed) return "network";

    const curNow = nowFn();

    // Guard 1: Same-tab in-memory dedupe.
    if (
      lastRefreshedAt > 0 &&
      curNow - lastRefreshedAt < SAME_TAB_DEDUPE_MS &&
      (reason !== "unauthorized" || lastRefreshedAt >= attemptStartedAt)
    ) {
      return "ok";
    }

    // Guard 2: Cross-tab localStorage fast-path inside lock.
    const shared = readSharedSyncState();
    if (
      shared !== null &&
      shared.refreshedAt > 0 &&
      shared.expiredAt == null &&
      curNow - shared.refreshedAt < RECENT_REFRESH_DEDUPE_MS &&
      (shared.expiresAt == null || shared.expiresAt > curNow + PREEMPTIVE_MARGIN_MS) &&
      (reason !== "unauthorized" ||
        shared.refreshedAt >= attemptStartedAt ||
        (typeof shared.issuedAt === "number" &&
          typeof priorIssuedAt === "number" &&
          shared.issuedAt > priorIssuedAt))
    ) {
      applySyncedRefresh(shared, true);
      return "ok";
    }

    // Guard 3: Authoritative server cookie check via GET /api/auth/me inside lock.
    const lockWaitedMs = curNow - lockRequestedAt;
    const shouldProbeMe = reason !== "bootstrap" || lockWaitedMs >= 25;
    if (shouldProbeMe) {
      const me = await probeMeQuietly();
      if (disposed) return "network";
      if (me !== null) {
        if (me.authenticated === false) {
          markExpiredLocal(nowFn(), { ...me, authenticated: false });
          return "expired";
        }
        if (me.authenticated === true) {
          const probeNow = nowFn();
          const issuedAdvanced =
            typeof me.issuedAt === "number" &&
            typeof priorIssuedAt === "number" &&
            me.issuedAt > priorIssuedAt;
          const hasComfortableTtl =
            typeof me.expiresAt === "number" &&
            me.expiresAt > probeNow + PREEMPTIVE_MARGIN_MS;

          if (
            (issuedAdvanced && (me.expiresAt == null || hasComfortableTtl)) ||
            (reason !== "unauthorized" && hasComfortableTtl)
          ) {
            const prevExpiresAt = lastMeta?.expiresAt ?? null;
            const prevIssuedAt = lastMeta?.issuedAt ?? null;
            lastMeta = me;
            retryAttempt = 0;
            retryPendingOnOnline = false;
            clearRetryTimer();
            schedulePreemptiveRefresh(me.expiresAt ?? null, me.canRefresh);

            const expiresAdvanced =
              typeof prevExpiresAt === "number" &&
              typeof me.expiresAt === "number" &&
              me.expiresAt > prevExpiresAt;
            const rotatedByPeer = issuedAdvanced || expiresAdvanced;
            if (rotatedByPeer) {
              lastRefreshedAt = probeNow;
            }
            if (rotatedByPeer || me.expiresAt !== prevExpiresAt || me.issuedAt !== prevIssuedAt) {
              const existingShared = readSharedSyncState();
              writeSharedSyncState({
                refreshedAt: rotatedByPeer ? probeNow : (existingShared?.refreshedAt ?? 0),
                issuedAt: me.issuedAt ?? null,
                expiresAt: me.expiresAt ?? null,
                canRefresh: me.canRefresh,
                expiredAt: null,
                senderId,
              });
            }
            if (rotatedByPeer) {
              deps.onTokenRefreshed?.();
            }
            return "ok";
          }

          if (!me.canRefresh && typeof me.expiresAt === "number" && probeNow >= me.expiresAt) {
            markExpiredLocal(probeNow, { ...me, authenticated: false, expired: true });
            return "expired";
          }
        }
      }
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
      if (disposed) return "network";
      if (res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          expiresAt?: number | null;
          issuedAt?: number | null;
          canRefresh?: boolean;
        };
        const refreshedAt = nowFn();
        lastRefreshedAt = refreshedAt;
        const updated = mergeAuthMeta({
          authenticated: true,
          ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt } : {}),
          ...(body.issuedAt !== undefined ? { issuedAt: body.issuedAt } : {}),
          ...(body.canRefresh !== undefined ? { canRefresh: body.canRefresh } : {}),
        });
        retryAttempt = 0;
        retryPendingOnOnline = false;
        clearRetryTimer();
        writeSharedSyncState({
          refreshedAt,
          issuedAt: updated.issuedAt ?? null,
          expiresAt: updated.expiresAt ?? null,
          canRefresh: updated.canRefresh,
          expiredAt: null,
          senderId,
        });
        broadcastMessage({
          type: "refreshed",
          senderId,
          refreshedAt,
          issuedAt: updated.issuedAt ?? null,
          expiresAt: updated.expiresAt ?? null,
          canRefresh: updated.canRefresh,
        });
        schedulePreemptiveRefresh(updated.expiresAt, updated.canRefresh);
        deps.onTokenRefreshed?.();
        return "ok";
      }
      if (res.status === 401) {
        markExpiredLocal(nowFn(), undefined, true);
        return "expired";
      }
      return "network";
    } catch {
      // Network/transport failure is transient; caller preserves session state and retries.
      return "network";
    }
  }

  async function refreshInternal(
    reason: RefreshReason,
    requestStartedAt?: number,
    requestPriorIssuedAt?: number | null
  ): Promise<"ok" | "expired" | "network"> {
    if (activeRefresh) return activeRefresh;
    const attemptStartedAt = requestStartedAt ?? nowFn();
    const priorIssuedAt =
      requestPriorIssuedAt !== undefined ? requestPriorIssuedAt : (lastMeta?.issuedAt ?? null);
    const lockRequestedAt = nowFn();
    const run = (async () => {
      if (locks) {
        return locks.request(REFRESH_LOCK_NAME, () =>
          executeSingleRefresh(reason, attemptStartedAt, priorIssuedAt, lockRequestedAt)
        );
      }
      return executeSingleRefresh(reason, attemptStartedAt, priorIssuedAt, lockRequestedAt);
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

  async function refreshSerialized(): Promise<"ok" | "expired" | "network"> {
    return refreshInternal("manual");
  }

  async function checkAuth(): Promise<WebAuthMeResponse> {
    let res: Response;
    try {
      res = await fetchFn("/api/auth/me", {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
    } catch {
      initialCheckPendingOnline = true;
      return { authenticated: false, networkError: true };
    }
    if (!res.ok) {
      if (res.status >= 500) {
        initialCheckPendingOnline = true;
      } else {
        initialCheckPendingOnline = false;
      }
      return { authenticated: false, networkError: res.status >= 500 };
    }
    let raw: unknown;
    try {
      raw = await res.json();
    } catch {
      // Captive portal HTML or malformed 200 interstitial: treat as transient network error for offline cache fallback.
      initialCheckPendingOnline = true;
      return { authenticated: false, networkError: true };
    }
    if (!isValidAuthMePayload(raw)) {
      initialCheckPendingOnline = true;
      return { authenticated: false, networkError: true };
    }
    initialCheckPendingOnline = false;
    const data = raw;
    lastMeta = data;
    if (data.authenticated) {
      const curNow = nowFn();
      if (
        data.expiresAt &&
        data.canRefresh &&
        curNow >= data.expiresAt - PREEMPTIVE_MARGIN_MS
      ) {
        const outcome = await refreshInternal("bootstrap");
        if (outcome === "expired") {
          return { ...data, authenticated: false, expired: true };
        }
        if (outcome === "network") {
          scheduleRetryRefresh();
          return { ...data, authenticated: true, networkError: true };
        }
        return lastMeta ?? data;
      } else if (data.expiresAt && !data.canRefresh && curNow >= data.expiresAt) {
        clearAllTimers();
        deps.onSessionExpired?.();
        return { ...data, authenticated: false, expired: true };
      } else {
        const existingShared = readSharedSyncState();
        writeSharedSyncState({
          refreshedAt:
            existingShared && existingShared.expiredAt == null ? existingShared.refreshedAt : 0,
          issuedAt: data.issuedAt ?? null,
          expiresAt: data.expiresAt ?? null,
          canRefresh: data.canRefresh,
          expiredAt: null,
          senderId,
        });
        schedulePreemptiveRefresh(data.expiresAt, data.canRefresh);
      }
    }
    return data;
  }

  async function fetchAuthenticated(input: string, init?: RequestInit): Promise<Response> {
    // Sync shared peer-tab metadata before sending so reqPriorIssuedAt reflects the live cookie jar.
    syncFromSharedStorage(true);
    const reqStartedAt = nowFn();
    const reqPriorIssuedAt = lastMeta?.issuedAt ?? null;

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
      // Non-JSON 401 response; caller receives the original 401 response.
    }

    if (code === "SESSION_MISSING") {
      clearAllTimers();
      deps.onSessionExpired?.();
      return res;
    }

    if (code === "TOKEN_EXPIRED") {
      if (!canRefresh) {
        clearAllTimers();
        deps.onSessionExpired?.();
        return res;
      }
      const refreshed = await refreshInternal("unauthorized", reqStartedAt, reqPriorIssuedAt);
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
    clearAllTimers();
    retryAttempt = 0;
    retryPendingOnOnline = false;
    initialCheckPendingOnline = false;
    lastRefreshedAt = 0;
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
      const expiredAt = nowFn();
      lastExpiredNotifiedAt = expiredAt;
      lastMeta = { authenticated: false };
      writeSharedSyncState({ refreshedAt: 0, expiredAt, senderId });
      broadcastMessage({ type: "expired", senderId, expiredAt });
      if (!options.keepLocalCache && options.wipeLocalData) {
        await options.wipeLocalData();
      }
    }
    return { serverCleared };
  }

  const onChannelMessage = (ev: { data: unknown }) => {
    const msg = ev?.data as Partial<AuthSyncBroadcastMessage> | null;
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;
    if (msg.type === "refreshed" && typeof msg.refreshedAt === "number") {
      applySyncedRefresh(
        {
          refreshedAt: msg.refreshedAt,
          ...(msg.issuedAt !== undefined ? { issuedAt: msg.issuedAt } : {}),
          ...(msg.expiresAt !== undefined ? { expiresAt: msg.expiresAt } : {}),
          ...(msg.canRefresh !== undefined ? { canRefresh: msg.canRefresh } : {}),
          expiredAt: null,
          senderId: typeof msg.senderId === "string" ? msg.senderId : undefined,
        },
        true
      );
      return;
    }
    if (msg.type === "expired" && typeof msg.expiredAt === "number") {
      applySyncedExpiration(
        msg.expiredAt,
        typeof msg.senderId === "string" ? msg.senderId : undefined
      );
    }
  };

  const onStorageEvent = (ev: unknown) => {
    const storageEv = ev as { key?: string | null; newValue?: string | null } | null;
    if (!storageEv) return;
    if (storageEv.key !== AUTH_SYNC_STORAGE_KEY && storageEv.key !== null) return;
    if (storageEv.newValue === null) {
      if (lastMeta?.authenticated) {
        applySyncedExpiration(nowFn(), undefined);
      }
      return;
    }
    const parsed = parseSharedSyncState(storageEv.newValue ?? null);
    if (!parsed) return;
    if (parsed.senderId && parsed.senderId === senderId) return;
    if (typeof parsed.expiredAt === "number" && parsed.expiredAt > 0) {
      applySyncedExpiration(parsed.expiredAt, parsed.senderId);
      return;
    }
    if (parsed.refreshedAt > 0 || typeof parsed.issuedAt === "number") {
      applySyncedRefresh(parsed, true);
    }
  };

  const onVisibilityChange = () => {
    if (disposed || !documentTarget || documentTarget.visibilityState !== "visible") return;
    syncFromSharedStorage(true);
    if (initialCheckPendingOnline && isOnlineFn()) {
      void recoverInitialAuthCheck();
      return;
    }
    if ((needsProactiveRefresh() || retryPendingOnOnline) && isOnlineFn()) {
      void runBackgroundRefresh("visibility");
      return;
    }
    if (
      lastMeta?.authenticated &&
      lastMeta.canRefresh &&
      lastMeta.expiresAt &&
      refreshTimer === null
    ) {
      schedulePreemptiveRefresh(lastMeta.expiresAt, lastMeta.canRefresh);
    }
  };

  const onOnline = () => {
    if (disposed) return;
    syncFromSharedStorage(true);
    if (initialCheckPendingOnline) {
      void recoverInitialAuthCheck();
      return;
    }
    if (retryPendingOnOnline || needsProactiveRefresh()) {
      retryPendingOnOnline = false;
      retryAttempt = 0;
      clearRetryTimer();
      void runBackgroundRefresh("online");
    }
  };

  if (channel) {
    channel.addEventListener("message", onChannelMessage);
  }
  if (eventTarget) {
    eventTarget.addEventListener("storage", onStorageEvent);
    eventTarget.addEventListener("online", onOnline);
  }
  if (documentTarget) {
    documentTarget.addEventListener("visibilitychange", onVisibilityChange);
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    initialCheckPendingOnline = false;
    retryPendingOnOnline = false;
    clearAllTimers();
    if (channel) {
      channel.removeEventListener("message", onChannelMessage);
      try {
        channel.close();
      } catch {
        // Ignore BroadcastChannel close errors during teardown.
      }
    }
    if (eventTarget) {
      eventTarget.removeEventListener("storage", onStorageEvent);
      eventTarget.removeEventListener("online", onOnline);
    }
    if (documentTarget) {
      documentTarget.removeEventListener("visibilitychange", onVisibilityChange);
    }
  }

  return {
    checkAuth,
    refreshSerialized,
    fetchAuthenticated,
    startLogin,
    logout,
    getLastKnownUser: () => lastMeta?.user ?? null,
    getAuthMeta: () => lastMeta,
    dispose,
  };
}
