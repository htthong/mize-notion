import { isOpencodeBaseUrl } from "@/lib/ai/opencode-url";
import type {
  DocumentRenderRequest,
  DocumentRenderResponse,
  GithubRepoSummary,
  MizeClient,
  SettingsPatch,
  SyncState,
} from "@/src/client/MizeClient";
import type { WebAuthSnapshot, WebRuntimeBridge } from "@/src/client";
import { listWebAiModels } from "./ai/aiProxyClient";
import { startWebAiChat } from "./ai/chatRunner";
import { extractWebDocument } from "./ai/docExtract";
import { createWebAuthCoordinator, type WebAuthMeResponse } from "./auth";
import { createWebMediaManager, type RepoRef } from "./media";
import { createIndexedDbKVStore, type WebKVStore } from "./storage/idb";
import { createWebSettingsStore, type StorageLike } from "./storage/settingsStore";
import { createWorkspaceStore } from "./storage/workspaceStore";
import { createGithubProxyApi } from "./sync/githubProxyApi";
import { createWebSyncEngine } from "./sync/syncEngine";

const GUEST_REPO_KEY = "guest@local";
const GUEST_DISABLED_SYNC_STATE: SyncState = {
  status: "unconfigured",
  branch: "",
  dirtyCount: 0,
  conflicts: [],
};

function parseRepoRef(repoFullName: string, branch: string): RepoRef | null {
  const parts = repoFullName.trim().split("/").filter(Boolean);
  if (parts.length !== 2) return null;
  return { owner: parts[0], repo: parts[1], branch: branch.trim() || "main" };
}

function readAuthErrorFromUrl(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const url = new URL(window.location.href);
    const err = url.searchParams.get("auth_error");
    if (err) {
      url.searchParams.delete("auth_error");
      window.history.replaceState({}, "", url.pathname + url.search + url.hash);
    }
    return err;
  } catch {
    return null;
  }
}

export interface WebClientBundle {
  client: MizeClient;
  bridge: WebRuntimeBridge;
  bootstrap: () => Promise<WebAuthSnapshot>;
  dispose: () => void;
}

export function createWebClientBundle(opts: {
  kv?: WebKVStore;
  storage?: StorageLike;
  fetchImpl?: typeof fetch;
} = {}): WebClientBundle {
  const kv = opts.kv ?? createIndexedDbKVStore();
  const settings = createWebSettingsStore(opts.storage);
  const initialSyncCfg = settings.getSyncConfig();
  const initialKey = initialSyncCfg.repo
    ? `${initialSyncCfg.repo}@${initialSyncCfg.branch}`
    : "unassigned@main";
  const store = createWorkspaceStore(kv, initialKey);

  const listeners = new Set<(snap: WebAuthSnapshot) => void>();
  let snapshot: WebAuthSnapshot = {
    status: "loading",
    authMode: null,
    guestEnabled: false,
    guestAi: null,
    user: null,
    repos: [],
    selectedRepo: initialSyncCfg.repo,
    selectedBranch: initialSyncCfg.branch,
    authError: readAuthErrorFromUrl(),
  };

  function isGuestMode(): boolean {
    return snapshot.authMode === "guest";
  }

  function usesGuestServerOpenCodeKey(): boolean {
    return (
      isGuestMode() &&
      Boolean(snapshot.guestAi?.configured) &&
      isOpencodeBaseUrl(settings.getAiConfig().baseUrl)
    );
  }

  function updateSnapshot(patch: Partial<WebAuthSnapshot>) {
    snapshot = { ...snapshot, ...patch };
    listeners.forEach((cb) => cb(snapshot));
  }

  let mediaRef: ReturnType<typeof createWebMediaManager> | null = null;

  const auth = createWebAuthCoordinator({
    fetchImpl: opts.fetchImpl,
    ...(opts.storage !== undefined ? { storage: opts.storage } : {}),
    onSessionExpired: () => {
      updateSnapshot({ status: "session_expired" });
    },
    onTokenRefreshed: () => {
      mediaRef?.bumpMediaAuthRevision();
    },
  });

  const media = createWebMediaManager({
    store,
    getRepoRef: () => {
      const cfg = settings.getSyncConfig();
      return parseRepoRef(cfg.repo, cfg.branch);
    },
    fetchRemoteMedia: (url) => auth.fetchAuthenticated(url),
  });
  mediaRef = media;

  const githubApi = createGithubProxyApi((url, init) => auth.fetchAuthenticated(url, init));
  const syncEngine = createWebSyncEngine({ store, settings, api: githubApi });

  const pendingPdfRenders = new Map<
    string,
    { resolve: (res: DocumentRenderResponse) => void; timer: ReturnType<typeof setTimeout> }
  >();

  function requestPdfRender(req: DocumentRenderRequest): Promise<DocumentRenderResponse> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingPdfRenders.delete(req.requestId);
        resolve({ requestId: req.requestId, ok: false, error: "Hết thời gian render trang PDF." });
      }, 25_000);
      pendingPdfRenders.set(req.requestId, { resolve, timer });
      store.emitEvent("onPdfRenderRequest", req);
    });
  }

  async function activateGuestSession(me: WebAuthMeResponse): Promise<WebAuthSnapshot> {
    media.revokeAllObjectUrls();
    settings.setMode("guest", me.guestAi ?? null);
    store.setRepoKey(GUEST_REPO_KEY);
    await store.listPages();
    await media.hydrateLocalObjectUrls();
    updateSnapshot({
      status: "ready",
      authMode: "guest",
      guestEnabled: me.guestEnabled ?? true,
      guestAi: me.guestAi ?? null,
      user: me.user ?? { login: "guest", name: "Guest" },
      repos: [],
      selectedRepo: "",
      selectedBranch: "",
      appInstallUrl: undefined,
      authError: null,
    });
    return snapshot;
  }

  async function selectRepo(repo: string, branch?: string): Promise<void> {
    const cleanRepo = repo.trim();
    const cleanBranch = branch?.trim() || snapshot.selectedBranch || "main";
    if (!cleanRepo) return;
    media.revokeAllObjectUrls();
    settings.setMode("github");
    settings.setSelectedRepo(cleanRepo, cleanBranch);
    store.setRepoKey(`${cleanRepo}@${cleanBranch}`);
    await store.listPages();
    updateSnapshot({
      authMode: "github",
      guestAi: null,
      selectedRepo: cleanRepo,
      selectedBranch: cleanBranch,
      status: "ready",
    });
    void syncEngine.syncNow();
  }

  async function bootstrap(): Promise<WebAuthSnapshot> {
    updateSnapshot({ status: "loading" });
    try {
      const me = await auth.checkAuth();
      const guestEnabled = Boolean(me.guestEnabled);
      if (me.expired) {
        updateSnapshot({
          status: "session_expired",
          authMode: me.authMode ?? snapshot.authMode ?? null,
          guestEnabled,
          guestAi: me.authMode === "guest" ? (me.guestAi ?? null) : null,
          user: me.user ?? snapshot.user,
          appInstallUrl: me.appInstallUrl,
        });
        return snapshot;
      }
      if (!me.authenticated || !me.user) {
        // Offline / 5xx with existing local cached repo -> allow offline access to cached notes
        settings.setMode("github");
        const cachedCfg = settings.getSyncConfig();
        if (me.networkError && cachedCfg.repo) {
          const cachedIndex = await store.listPages();
          if (cachedIndex.pages.length > 0 || cachedIndex.trash.length > 0) {
            updateSnapshot({
              authMode: "github",
              guestEnabled,
              guestAi: null,
              selectedRepo: cachedCfg.repo,
              selectedBranch: cachedCfg.branch,
              status: "ready",
            });
            return snapshot;
          }
        }
        updateSnapshot({
          status: "unauthenticated",
          authMode: null,
          guestEnabled,
          guestAi: null,
          user: null,
          appInstallUrl: me.appInstallUrl,
        });
        return snapshot;
      }

      if (me.authMode === "guest") {
        return activateGuestSession(me);
      }

      settings.setMode("github");
      const defaultBranch = me.defaultBranch || "main";
      let repos: GithubRepoSummary[] = [];
      try {
        repos = await githubApi.listAccessibleRepos(me.defaultRepo);
      } catch {
        repos = [];
      }

      const stored = settings.getSyncConfig();
      const preferredRepo = stored.repo || me.defaultRepo || "";
      const matched =
        preferredRepo && (repos.length === 0 || repos.some((r) => r.fullName === preferredRepo))
          ? preferredRepo
          : repos.length === 1
            ? repos[0].fullName
            : "";

      const resolvedBranch =
        stored.branch ||
        repos.find((r) => r.fullName === matched)?.defaultBranch ||
        defaultBranch;

      updateSnapshot({
        authMode: "github",
        guestEnabled,
        guestAi: null,
        user: me.user,
        repos,
        appInstallUrl: me.appInstallUrl,
        authError: null,
        selectedRepo: matched || repos[0]?.fullName || "",
        selectedBranch: resolvedBranch,
      });

      if (matched) {
        await selectRepo(matched, resolvedBranch);
      } else {
        updateSnapshot({ status: "select_repo" });
      }
      return snapshot;
    } catch {
      updateSnapshot({ status: "unauthenticated", authMode: null, guestAi: null, user: null });
      return snapshot;
    }
  }

  let lastFocusSyncAt = 0;

  const client: MizeClient = {
    // Pages
    listPages: (q) => store.listPages(q),
    createPage: (title, parentId) => store.createPage(title, parentId),
    getPage: (id) => store.getPage(id),
    updatePage: async (id, patch) => {
      const meta = await store.updatePage(id, patch);
      if (patch.renameFolder && isGuestMode()) {
        await media.hydrateLocalObjectUrls();
      }
      return meta;
    },
    deletePage: (id, permanent) => store.deletePage(id, permanent),
    restorePage: async (id) => {
      const meta = await store.restorePage(id);
      if (isGuestMode()) {
        await media.hydrateLocalObjectUrls();
      }
      return meta;
    },
    rebuildIndex: () => store.rebuildIndex(),
    searchContent: (q) => store.searchContent(q),
    listTemplates: () => store.listTemplates(),
    createPageFromTemplate: (input) => store.createPageFromTemplate(input),
    applyTemplateToPage: (input) => store.applyTemplateToPage(input),
    cloneBuiltinTemplate: (templateId) => store.cloneBuiltinTemplate(templateId),
    savePageAsTemplate: (pageId) => store.savePageAsTemplate(pageId),

    // Media
    saveMedia: (input) => media.saveMedia(input),
    scanUnusedMedia: () => media.scanUnusedMedia(),
    deleteUnusedMedia: (items) => media.deleteUnusedMedia(items),
    listPageAssets: (pageId) => media.listPageAssets(pageId),
    mediaUrl: (pageId, assetName) => media.mediaUrl(pageId, assetName),
    toDisplayBody: (body, pageId) => media.toDisplayBody(body, pageId),
    toStoredBody: (body, pageId) => media.toStoredBody(body, pageId),

    // Settings
    getSettings: () => settings.getSettings(),
    saveSettings: async (patch: SettingsPatch) => {
      const prev = settings.getSyncConfig();
      const updated = await settings.saveSettings(patch);
      if (!isGuestMode()) {
        const next = settings.getSyncConfig();
        if (next.repo && (next.repo !== prev.repo || next.branch !== prev.branch)) {
          await selectRepo(next.repo, next.branch);
        }
      }
      return updated;
    },
    browseDir: async () => ({ path: "", parent: null, entries: [], drives: [] }),
    makeDir: async () => {
      throw new Error("Không hỗ trợ tạo thư mục ổ đĩa trên bản Web.");
    },
    openExternalUrl: async (url: string) => {
      if (typeof window !== "undefined") {
        window.open(url, "_blank", "noopener,noreferrer");
      }
    },

    // AI (BYOK + server-managed OpenCode in Guest mode)
    hasAiKey: async () => Boolean(settings.getAiConfig().apiKey.trim()) || usesGuestServerOpenCodeKey(),
    listModels: (input) => {
      const cur = settings.getAiConfig();
      return listWebAiModels((u, i) => auth.fetchAuthenticated(u, i), {
        baseUrl: input?.baseUrl ?? cur.baseUrl,
        apiKey: input?.apiKey ?? cur.apiKey,
      });
    },
    extractDocument: (file) => extractWebDocument(file),
    startAiChat: (req, onEvent) =>
      startWebAiChat(req, onEvent, {
        store,
        media,
        settings,
        fetchAuth: (u, i) => auth.fetchAuthenticated(u, i),
        allowEmptyApiKey: () => usesGuestServerOpenCodeKey(),
        requestPdfRender,
      }),
    loadChatHistory: (pageId) => store.loadChatHistory(pageId),
    saveChatHistory: (pageId, messages) => store.saveChatHistory(pageId, messages),
    listChatSessions: (contextKey) => store.listChatSessions(contextKey),
    loadChatSession: (sessionId) => store.loadChatSession(sessionId),
    saveChatSession: (sessionId, contextKey, title, messages) =>
      store.saveChatSession(sessionId, contextKey, title, messages),
    deleteChatSession: (sessionId) => store.deleteChatSession(sessionId),
    cacheChatDocument: (input) => store.cacheChatDocument(input),
    readCachedChatFileBytes: (fileId) => store.readCachedChatFileBytes(fileId),
    getChatCacheStats: () => store.getChatCacheStats(),
    clearChatCache: () => store.clearChatCache(),
    respondPdfRender: async (res: DocumentRenderResponse) => {
      const pending = pendingPdfRenders.get(res.requestId);
      if (pending) {
        clearTimeout(pending.timer);
        pendingPdfRenders.delete(res.requestId);
        pending.resolve(res);
      }
    },

    // Sync
    getSyncState: () =>
      isGuestMode() ? Promise.resolve(GUEST_DISABLED_SYNC_STATE) : syncEngine.getSyncState(),
    syncNow: (allowSecrets, forceMedia) =>
      isGuestMode()
        ? Promise.resolve(GUEST_DISABLED_SYNC_STATE)
        : syncEngine.syncNow(allowSecrets, forceMedia),
    syncOnFocus: async () => {
      if (isGuestMode()) return null;
      const now = Date.now();
      if (now - lastFocusSyncAt < 30_000) return null;
      lastFocusSyncAt = now;
      return syncEngine.syncNow();
    },
    resolveSyncConflict: (path, resolution) =>
      isGuestMode()
        ? Promise.resolve(GUEST_DISABLED_SYNC_STATE)
        : syncEngine.resolveSyncConflict(path, resolution),
    getConflictDiff: (path) => syncEngine.getConflictDiff(path),
    listPageVersions: (pageId, limit) =>
      isGuestMode() ? Promise.resolve([]) : syncEngine.listPageVersions(pageId, limit),
    getPageVersionDiff: (pageId, commitSha) => syncEngine.getPageVersionDiff(pageId, commitSha),
    restorePageVersion: (pageId, commitSha) => syncEngine.restorePageVersion(pageId, commitSha),
    listGithubRepos: () =>
      isGuestMode()
        ? Promise.resolve([])
        : githubApi.listAccessibleRepos(auth.getAuthMeta()?.defaultRepo),
    verifyGithubRepo: (repo, branch) => githubApi.verifyRepo(repo, branch),
    getGithubUser: async () => (isGuestMode() ? null : auth.getLastKnownUser()),
    logoutGithub: async () => {
      await bridge.logoutWithOptions({ keepLocalCache: false });
    },
    subscribeEvents: (handlers) => store.subscribeEvents(handlers),

    // Tasks
    listTasks: (filter) => store.listTasks(filter),
    getTask: (id) => store.getTask(id),
    createTask: (input) => store.createTask(input),
    updateTask: (id, patch) => store.updateTask(id, patch),
    toggleTask: (id, done) => store.toggleTask(id, done),
    rescheduleOverdueTasks: (todayYmd) => store.rescheduleOverdueTasks(todayYmd),
    deleteTask: (id) => store.deleteTask(id),
  };

  function dispose() {
    auth.dispose();
    syncEngine.dispose();
    media.revokeAllObjectUrls();
    pendingPdfRenders.forEach((p) => clearTimeout(p.timer));
    pendingPdfRenders.clear();
  }

  const bridge: WebRuntimeBridge = {
    getSnapshot: () => snapshot,
    subscribe(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    startLogin: () => auth.startLogin(),
    async loginAsGuest(code: string) {
      const res = await auth.loginAsGuest(code);
      if (!res.ok) {
        if (res.code === "GUEST_DISABLED") {
          updateSnapshot({ guestEnabled: false });
        }
        return { ok: false, error: res.error };
      }
      await activateGuestSession(res.data);
      return { ok: true };
    },
    selectRepo,
    async getLogoutSummary() {
      if (isGuestMode()) {
        return { dirtyCount: 0, noSyncCount: 0 };
      }
      const [dirtyCount, noSyncCount] = await Promise.all([
        syncEngine.getDirtyCount(),
        store.countNoSyncPages(),
      ]);
      return { dirtyCount, noSyncCount };
    },
    async logoutWithOptions({ syncFirst, keepLocalCache }) {
      const guestSession = isGuestMode();
      if (syncFirst && !guestSession) {
        const res = await syncEngine.syncNow();
        if (
          res.status === "conflict" ||
          res.status === "blockedSecrets" ||
          res.status === "error" ||
          res.status === "offline"
        ) {
          return {
            ok: false,
            error:
              res.status === "conflict"
                ? "Có xung đột đồng bộ cần xử lý trước khi đăng xuất."
                : res.status === "blockedSecrets"
                  ? "Phát hiện secret trong ghi chú — đồng bộ đã dừng."
                  : res.lastError || "Không đồng bộ được trước khi đăng xuất.",
          };
        }
      }
      const logoutRes = await auth.logout({
        keepLocalCache,
        wipeLocalData: async () => {
          media.revokeAllObjectUrls();
          if (guestSession) {
            await store.clearRepoData();
            settings.clearGuestSettings();
          } else {
            await kv.clearAll();
            settings.clearAllWebSettings();
          }
        },
      });
      if (!logoutRes.serverCleared) {
        return {
          ok: false,
          error:
            "Đã xóa dữ liệu cục bộ trên trình duyệt, nhưng không liên hệ được máy chủ để hủy cookie phiên (đang offline). Hãy thử đăng xuất lại khi có mạng.",
        };
      }
      settings.setMode("github");
      updateSnapshot({
        status: "unauthenticated",
        authMode: null,
        guestAi: null,
        user: null,
        authError: null,
      });
      return { ok: true };
    },
    async getCacheStats() {
      if (isGuestMode()) {
        const stats = await store.getCacheStats();
        return { ...stats, dirtyCount: 0 };
      }
      const [stats, dirtyCount] = await Promise.all([
        store.getCacheStats(),
        syncEngine.getDirtyCount(),
      ]);
      return { ...stats, dirtyCount };
    },
    async clearCacheAndResync() {
      if (isGuestMode()) {
        media.revokeAllObjectUrls();
        await store.clearRepoData();
        return;
      }
      media.revokeAllObjectUrls();
      await store.clearRepoData();
      await syncEngine.syncNow();
    },
    async clearGuestData() {
      if (!isGuestMode()) return;
      media.revokeAllObjectUrls();
      await store.clearRepoData();
    },
    hasUnsyncedChanges: () =>
      isGuestMode() ? Promise.resolve(false) : syncEngine.hasUnsyncedChanges(),
    isSyncing: () => (isGuestMode() ? false : syncEngine.isSyncing()),
    recoverImageLoadError: async () => (await auth.refreshSerialized()) === "ok",
    dispose,
  };

  return { client, bridge, bootstrap, dispose };
}
