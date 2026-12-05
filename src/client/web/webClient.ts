import type {
  DocumentRenderRequest,
  DocumentRenderResponse,
  GithubRepoSummary,
  MizeClient,
  SettingsPatch,
} from "@/src/client/MizeClient";
import type { WebAuthSnapshot, WebRuntimeBridge } from "@/src/client";
import { listWebAiModels } from "./ai/aiProxyClient";
import { startWebAiChat } from "./ai/chatRunner";
import { extractWebDocument } from "./ai/docExtract";
import { createWebAuthCoordinator } from "./auth";
import { createWebMediaManager, type RepoRef } from "./media";
import { createIndexedDbKVStore, type WebKVStore } from "./storage/idb";
import { createWebSettingsStore, type StorageLike } from "./storage/settingsStore";
import { createWorkspaceStore } from "./storage/workspaceStore";
import { createGithubProxyApi } from "./sync/githubProxyApi";
import { createWebSyncEngine } from "./sync/syncEngine";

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
    user: null,
    repos: [],
    selectedRepo: initialSyncCfg.repo,
    selectedBranch: initialSyncCfg.branch,
    authError: readAuthErrorFromUrl(),
  };

  function updateSnapshot(patch: Partial<WebAuthSnapshot>) {
    snapshot = { ...snapshot, ...patch };
    listeners.forEach((cb) => cb(snapshot));
  }

  let mediaRef: ReturnType<typeof createWebMediaManager> | null = null;

  const auth = createWebAuthCoordinator({
    fetchImpl: opts.fetchImpl,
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

  async function selectRepo(repo: string, branch?: string): Promise<void> {
    const cleanRepo = repo.trim();
    const cleanBranch = branch?.trim() || snapshot.selectedBranch || "main";
    if (!cleanRepo) return;
    media.revokeAllObjectUrls();
    settings.setSelectedRepo(cleanRepo, cleanBranch);
    store.setRepoKey(`${cleanRepo}@${cleanBranch}`);
    await store.listPages();
    updateSnapshot({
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
      if (me.expired) {
        updateSnapshot({
          status: "session_expired",
          user: me.user ?? snapshot.user,
          appInstallUrl: me.appInstallUrl,
        });
        return snapshot;
      }
      if (!me.authenticated || !me.user) {
        // Offline / 5xx with existing local cached repo -> allow offline access to cached notes
        const cachedCfg = settings.getSyncConfig();
        if (me.networkError && cachedCfg.repo) {
          const cachedIndex = await store.listPages();
          if (cachedIndex.pages.length > 0 || cachedIndex.trash.length > 0) {
            updateSnapshot({
              selectedRepo: cachedCfg.repo,
              selectedBranch: cachedCfg.branch,
              status: "ready",
            });
            return snapshot;
          }
        }
        updateSnapshot({
          status: "unauthenticated",
          user: null,
          appInstallUrl: me.appInstallUrl,
        });
        return snapshot;
      }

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
      updateSnapshot({ status: "unauthenticated", user: null });
      return snapshot;
    }
  }

  let lastFocusSyncAt = 0;

  const client: MizeClient = {
    // Pages
    listPages: (q) => store.listPages(q),
    createPage: (title, parentId) => store.createPage(title, parentId),
    getPage: (id) => store.getPage(id),
    updatePage: (id, patch) => store.updatePage(id, patch),
    deletePage: (id, permanent) => store.deletePage(id, permanent),
    restorePage: (id) => store.restorePage(id),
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
      const next = settings.getSyncConfig();
      if (next.repo && (next.repo !== prev.repo || next.branch !== prev.branch)) {
        await selectRepo(next.repo, next.branch);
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

    // AI (BYOK)
    hasAiKey: async () => Boolean(settings.getAiConfig().apiKey.trim()),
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
    getSyncState: () => syncEngine.getSyncState(),
    syncNow: (allowSecrets, forceMedia) => syncEngine.syncNow(allowSecrets, forceMedia),
    syncOnFocus: async () => {
      const now = Date.now();
      if (now - lastFocusSyncAt < 30_000) return null;
      lastFocusSyncAt = now;
      return syncEngine.syncNow();
    },
    resolveSyncConflict: (path, resolution) => syncEngine.resolveSyncConflict(path, resolution),
    getConflictDiff: (path) => syncEngine.getConflictDiff(path),
    listPageVersions: (pageId, limit) => syncEngine.listPageVersions(pageId, limit),
    getPageVersionDiff: (pageId, commitSha) => syncEngine.getPageVersionDiff(pageId, commitSha),
    restorePageVersion: (pageId, commitSha) => syncEngine.restorePageVersion(pageId, commitSha),
    listGithubRepos: () => githubApi.listAccessibleRepos(auth.getAuthMeta()?.defaultRepo),
    verifyGithubRepo: (repo, branch) => githubApi.verifyRepo(repo, branch),
    getGithubUser: async () => auth.getLastKnownUser(),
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
    selectRepo,
    async getLogoutSummary() {
      const [dirtyCount, noSyncCount] = await Promise.all([
        syncEngine.getDirtyCount(),
        store.countNoSyncPages(),
      ]);
      return { dirtyCount, noSyncCount };
    },
    async logoutWithOptions({ syncFirst, keepLocalCache }) {
      if (syncFirst) {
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
          await kv.clearAll();
          settings.clearAllWebSettings();
        },
      });
      if (!logoutRes.serverCleared) {
        return {
          ok: false,
          error:
            "Đã xóa dữ liệu cục bộ trên trình duyệt, nhưng không liên hệ được máy chủ để hủy cookie phiên (đang offline). Hãy thử đăng xuất lại khi có mạng.",
        };
      }
      updateSnapshot({ status: "unauthenticated", user: null, authError: null });
      return { ok: true };
    },
    async getCacheStats() {
      const [stats, dirtyCount] = await Promise.all([
        store.getCacheStats(),
        syncEngine.getDirtyCount(),
      ]);
      return { ...stats, dirtyCount };
    },
    async clearCacheAndResync() {
      media.revokeAllObjectUrls();
      await store.clearRepoData();
      await syncEngine.syncNow();
    },
    hasUnsyncedChanges: () => syncEngine.hasUnsyncedChanges(),
    isSyncing: () => syncEngine.isSyncing(),
    recoverImageLoadError: async () => (await auth.refreshSerialized()) === "ok",
    dispose,
  };

  return { client, bridge, bootstrap, dispose };
}
