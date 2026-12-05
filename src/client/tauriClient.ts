import { Channel, convertFileSrc, invoke } from "@tauri-apps/api/core";
import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import type { PageMeta, TrashEntry } from "@/lib/pages/types";
import { getActivePlatformInfo, type PlatformInfo } from "./platform";
import type {
  AiChatRequest,
  AiStreamEvent,
  AndroidUpdateInfo,
  ApplyTemplateInput,
  BiometricStatus,
  BrowseResponse,
  BuiltinTemplate,
  CachedDocumentPage,
  CachedDocumentPutResult,
  ChatCacheStats,
  ChatMessageRecord,
  ChatSessionSummary,
  ConflictDiffView,
  CreateFromTemplateInput,
  CreateTaskInput,
  DeviceFlowPollResult,
  DeviceFlowStart,
  DocumentRenderRequest,
  ExtractedDocumentResult,
  FullTextHit,
  GithubRepoSummary,
  GithubUserProfile,
  GithubVerifyResult,
  IndexView,
  MobileIntentEvent,
  MizeClient,
  MizeEventHandlers,
  NotificationOpenTarget,
  NotificationPermissionState,
  NotificationSnapshot,
  PageAssetInfo,
  PageDetail,
  PagePatch,
  PagesChangedEvent,
  PageVersionDiffView,
  PageVersionEntry,
  PublicSettings,
  RebuildResult,
  ReminderItem,
  SecretFinding,
  SettingsPatch,
  SyncConflict,
  SyncConflictResolution,
  SyncState,
  TaskFilter,
  TaskItem,
  UnusedAssetItem,
  UpdateTaskInput,
  UpsertReminderInput,
} from "./MizeClient";

const DEFAULT_TAURI_MEDIA_ORIGIN = "http://mize-media.localhost";

function getTauriMediaOrigin(): string {
  if (isTauriRuntime()) {
    try {
      const origin = convertFileSrc("", "mize-media").replace(/\/+$/, "");
      if (origin) return origin;
    } catch {
      // fall through to default
    }
  }
  return DEFAULT_TAURI_MEDIA_ORIGIN;
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    const end = Math.min(i + chunk, bytes.length);
    const chars: string[] = [];
    for (let j = i; j < end; j++) {
      chars.push(String.fromCharCode(bytes[j]));
    }
    binary += chars.join("");
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function createTauriClient(): MizeClient {
  return {
    listPages: (q = "") =>
      invoke<IndexView>("pages_list", { q: q.trim() ? q : null }),

    createPage: (title, parentId) =>
      invoke<PageMeta>("pages_create", { title, parentId }),

    getPage: (id) => invoke<PageDetail>("pages_get", { id }),

    updatePage: (id, patch: PagePatch) =>
      invoke<PageMeta>("pages_update", { id, patch }),

    deletePage: (id, permanent = false) =>
      invoke<TrashEntry | { deleted: string }>("pages_delete", {
        id,
        permanent: Boolean(permanent),
      }),

    restorePage: (id) => invoke<PageMeta>("pages_restore", { id }),

    rebuildIndex: () => invoke<RebuildResult>("pages_rebuild"),

    searchContent: async (q) => {
      const hits = await invoke<FullTextHit[]>("pages_search", { q });
      return { hits };
    },

    listTemplates: () => invoke<BuiltinTemplate[]>("pages_list_templates"),

    createPageFromTemplate: (input: CreateFromTemplateInput) =>
      invoke<PageMeta>("pages_create_from_template", { input }),

    applyTemplateToPage: (input: ApplyTemplateInput) =>
      invoke<PageDetail>("pages_apply_template", { input }),

    cloneBuiltinTemplate: (templateId: string) =>
      invoke<PageMeta>("pages_clone_builtin_template", { templateId }),

    savePageAsTemplate: (pageId: string) =>
      invoke<PageMeta>("pages_save_as_template", { pageId }),

    saveMedia: (input) =>
      invoke<{ path: string }>("media_save", { input }),

    scanUnusedMedia: () =>
      invoke<{ items: UnusedAssetItem[]; totalBytes: number }>("media_scan_unused"),

    deleteUnusedMedia: (items) =>
      invoke<{ deletedCount: number; freedBytes: number }>("media_delete_unused", { items }),

    listPageAssets: (pageId) =>
      invoke<PageAssetInfo[]>("media_list_page_assets", { pageId }),

    mediaUrl: (pageId, assetName) =>
      `${getTauriMediaOrigin()}/${pageId}/assets/${assetName}`,

    toDisplayBody: (body, pageId) =>
      body.split("(./assets/").join(`(${getTauriMediaOrigin()}/${pageId}/assets/`),

    toStoredBody: (body, pageId) =>
      body.split(`(${getTauriMediaOrigin()}/${pageId}/assets/`).join("(./assets/"),

    getSettings: () => invoke<PublicSettings>("settings_get"),

    saveSettings: (patch: SettingsPatch) =>
      invoke<PublicSettings>("settings_update", { patch }),

    browseDir: (path) => invoke<BrowseResponse>("fs_browse", { path }),

    makeDir: (path, name) => invoke<{ path: string }>("fs_mkdir", { path, name }),

    pickFolder: async () => {
      if (getActivePlatformInfo().isMobile) return null;
      const picked = await open({
        directory: true,
        multiple: false,
        title: "Chọn thư mục dữ liệu Mize",
      });
      return typeof picked === "string" ? picked : null;
    },

    openExternalUrl: (url: string) => invoke<void>("open_external_url", { url }),

    setWindowTheme: (theme: "light" | "dark") =>
      invoke<void>("window_set_theme", { theme }),

    getPlatformInfo: () => invoke<PlatformInfo>("app_platform_info"),

    checkAndroidUpdate: () => invoke<AndroidUpdateInfo>("app_check_android_update"),

    hasAiKey: () => invoke<boolean>("ai_has_key"),

    listModels: (input) =>
      invoke<string[]>("ai_list_models", {
        baseUrl: input?.baseUrl ?? null,
        apiKey: input?.apiKey?.trim() || null,
      }),

    extractDocument: async (file, options) => {
      const buf = new Uint8Array(await file.arrayBuffer());
      const bytesBase64 = bytesToBase64(buf);
      return invoke<ExtractedDocumentResult>("ai_extract_document", {
        filename: file.name,
        mimeType: file.type || null,
        bytesBase64,
        extractImages: options?.extractImages ?? null,
        maxImages: options?.maxImages ?? null,
      });
    },

    startAiChat: async (req: AiChatRequest, onEvent: (ev: AiStreamEvent) => void) => {
      const runId =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const channel = new Channel<AiStreamEvent>();
      channel.onmessage = (ev) => {
        onEvent(ev);
      };
      const done = invoke<void>("ai_chat_stream", {
        runId,
        request: req,
        onEvent: channel,
      });
      return {
        abort: () => {
          void invoke("ai_chat_abort", { runId });
        },
        done,
      };
    },

    loadChatHistory: (pageId: string) =>
      invoke<ChatMessageRecord[]>("chat_history_load", { pageId }),

    saveChatHistory: (pageId: string, messages: ChatMessageRecord[]) =>
      invoke<void>("chat_history_save", { pageId, messages }),

    listChatSessions: (contextKey?: string | null) =>
      invoke<ChatSessionSummary[]>("chat_sessions_list", {
        contextKey: contextKey ?? null,
      }),

    loadChatSession: (sessionId: string) =>
      invoke<ChatMessageRecord[]>("chat_session_load", { sessionId }),

    saveChatSession: (
      sessionId: string,
      contextKey: string,
      title: string,
      messages: ChatMessageRecord[]
    ) =>
      invoke<ChatSessionSummary | null>("chat_session_save", {
        sessionId,
        contextKey,
        title,
        messages,
      }),

    deleteChatSession: (sessionId: string) =>
      invoke<void>("chat_session_delete", { sessionId }),

    cacheChatDocument: async (input) =>
      invoke<CachedDocumentPutResult>("chat_file_cache_put", {
        filename: input.filename,
        mimeType: input.mimeType,
        bytesBase64: bytesToBase64(input.bytes),
        pages: input.pages as CachedDocumentPage[] | undefined,
        totalPages: input.totalPages,
        isScanned: input.isScanned,
      }),
    readCachedChatFileBytes: async (fileId: string) => {
      const b64 = await invoke<string>("chat_file_read_bytes", { fileId });
      return base64ToBytes(b64);
    },
    getChatCacheStats: () => invoke<ChatCacheStats>("chat_cache_stats"),
    clearChatCache: () =>
      invoke<{ deletedCount: number; freedBytes: number }>("chat_cache_clear"),
    respondPdfRender: (res) =>
      invoke<void>("ai_render_pdf_response", {
        requestId: res.requestId,
        ok: res.ok,
        mime: res.mime,
        bytesBase64: res.bytesBase64,
        width: res.width,
        height: res.height,
        page: res.page,
        totalPages: res.totalPages,
        error: res.error,
      }),

    getSyncState: () => invoke<SyncState>("sync_get_state"),

    syncNow: (allowSecrets = false, forceMedia = false) =>
      invoke<SyncState>("sync_now", {
        allowSecrets: Boolean(allowSecrets),
        forceMedia: Boolean(forceMedia),
      }),

    syncOnResume: (minIntervalSec = 30) =>
      invoke<SyncState>("sync_on_resume", { minIntervalSec }),

    syncOnBackground: (timeoutMs = 4000) =>
      invoke<SyncState>("sync_on_background", { timeoutMs }),

    syncOnFocus: () => invoke<SyncState | null>("sync_on_focus"),

    forceCloseApp: () => invoke<void>("app_force_close"),

    resetCloseHold: () => invoke<void>("app_reset_close_hold"),

    resolveSyncConflict: (path: string, resolution: SyncConflictResolution) =>
      invoke<SyncState>("sync_resolve_conflict", { path, resolution }),

    getConflictDiff: (path: string) =>
      invoke<ConflictDiffView>("sync_get_conflict_diff", { path }),

    listPageVersions: (pageId: string, limit?: number) =>
      invoke<PageVersionEntry[]>("sync_list_page_versions", {
        pageId,
        limit: limit ?? null,
      }),

    getPageVersionDiff: (pageId: string, commitSha: string) =>
      invoke<PageVersionDiffView>("sync_get_page_version_diff", {
        pageId,
        commitSha,
      }),

    restorePageVersion: (pageId: string, commitSha: string) =>
      invoke<PageDetail>("sync_restore_page_version", {
        pageId,
        commitSha,
      }),

    listGithubRepos: (token?: string) =>
      invoke<GithubRepoSummary[]>("sync_github_list_repos", {
        token: token?.trim() || null,
      }),

    verifyGithubRepo: (repo: string, branch: string, token?: string) =>
      invoke<GithubVerifyResult>("sync_github_verify", {
        repo,
        branch,
        token: token?.trim() || null,
      }),

    getGithubUser: () => invoke<GithubUserProfile | null>("sync_github_get_user"),

    loginGithubWithToken: (token: string) =>
      invoke<GithubUserProfile>("sync_github_login_token", { token }),

    logoutGithub: () => invoke<void>("sync_github_logout"),

    createGithubRepo: (name: string, privateRepo: boolean) =>
      invoke<GithubRepoSummary>("sync_github_create_repo", {
        name,
        private: privateRepo,
      }),

    startGithubDeviceFlow: (clientId?: string) =>
      invoke<DeviceFlowStart>("sync_github_device_start", {
        clientId: clientId?.trim() || null,
      }),

    pollGithubDeviceFlow: (deviceCode: string, interval: number, clientId?: string) =>
      invoke<DeviceFlowPollResult>("sync_github_device_poll", {
        clientId: clientId?.trim() || null,
        deviceCode,
        interval,
      }),

    getNotificationSnapshot: () =>
      invoke<NotificationSnapshot>("notifications_snapshot"),

    upsertReminder: (input: UpsertReminderInput) =>
      invoke<ReminderItem>("notifications_upsert_reminder", { input }),

    snoozeReminder: (id: string, newFireAt: string) =>
      invoke<ReminderItem>("notifications_snooze", { id, newFireAt }),

    dismissReminder: (id: string) =>
      invoke<ReminderItem>("notifications_dismiss", { id }),

    dismissAllNotifications: () =>
      invoke<number>("notifications_dismiss_all"),

    ackMissedPopup: (ids: string[]) =>
      invoke<number>("notifications_ack_popup", { ids }),

    deleteReminder: (id: string) =>
      invoke<void>("notifications_delete", { id }),

    scheduleTestReminder: (delaySecs?: number, title?: string) =>
      invoke<ReminderItem>("notifications_schedule_test", {
        delaySecs: delaySecs ?? null,
        title: title ?? null,
      }),

    consumeTrayOpenNotifications: () => invoke<boolean>("tray_consume_open_notifications"),

    getNotificationPermission: () =>
      invoke<NotificationPermissionState>("notifications_permission_state"),

    requestNotificationPermission: () =>
      invoke<NotificationPermissionState>("notifications_request_permission"),

    openNotificationSettings: () => invoke<void>("notifications_open_settings"),

    consumeNotificationOpenTarget: () =>
      invoke<NotificationOpenTarget | null>("notifications_consume_open_target"),

    consumeMobilePendingIntents: () =>
      invoke<MobileIntentEvent[]>("mobile_consume_pending_intents"),

    readSharedFileBytes: async (path: string) => {
      const raw = await invoke<ArrayBuffer | Uint8Array | number[]>(
        "mobile_read_shared_file",
        { path }
      );
      if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
      if (ArrayBuffer.isView(raw)) {
        return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      }
      return new Uint8Array(raw);
    },

    getBiometricStatus: () => invoke<BiometricStatus>("mobile_biometric_status"),

    authenticateBiometric: (reason: string) =>
      invoke<boolean>("mobile_biometric_authenticate", { reason }),

    signalCloseReady: () => emit("mize:close-ready"),

    listTasks: (filter?: TaskFilter) =>
      invoke<TaskItem[]>("tasks_list", { filter: filter ?? null }),

    getTask: (id: string) => invoke<TaskItem | null>("tasks_get", { id }),

    createTask: (input: CreateTaskInput) =>
      invoke<TaskItem>("tasks_create", { input }),

    updateTask: (id: string, patch: UpdateTaskInput) =>
      invoke<TaskItem>("tasks_update", { id, patch }),

    toggleTask: (id: string, done: boolean) =>
      invoke<TaskItem>("tasks_toggle", { id, done }),

    rescheduleOverdueTasks: (todayYmd: string) =>
      invoke<TaskItem[]>("tasks_reschedule_overdue", { todayYmd }),

    deleteTask: (id: string) => invoke<boolean>("tasks_delete", { id }),

    subscribeEvents: (handlers: MizeEventHandlers) => {
      let disposed = false;
      const unlisteners: UnlistenFn[] = [];

      const bind = <T>(eventName: string, cb?: (payload: T) => void) => {
        if (!cb) return;
        void listen<T>(eventName, (ev) => {
          if (!disposed) cb(ev.payload);
        }).then((fn) => {
          if (disposed) fn();
          else unlisteners.push(fn);
        });
      };

      bind<PagesChangedEvent>("pages:changed", handlers.onPagesChanged);
      bind<SyncState>("sync:status", handlers.onSyncStatus);
      bind<SyncConflict[]>("sync:conflict", handlers.onSyncConflict);
      bind<SecretFinding[]>("sync:secret-warning", handlers.onSyncSecretWarning);
      bind<{ reason: "conflict" | "secrets" }>(
        "sync:close-blocked",
        handlers.onSyncCloseBlocked
      );
      bind<DocumentRenderRequest>("ai:render-pdf-request", handlers.onPdfRenderRequest);
      bind<unknown>(
        "notifications:changed",
        handlers.onNotificationsChanged
          ? () => handlers.onNotificationsChanged?.()
          : undefined
      );
      bind<ReminderItem>("notifications:triggered", handlers.onReminderTriggered);
      bind<unknown>(
        "tray:open-ai-notifications",
        handlers.onOpenAiNotifications
          ? () => handlers.onOpenAiNotifications?.()
          : undefined
      );
      bind<unknown>(
        "mize:prepare-close",
        handlers.onPrepareClose ? () => handlers.onPrepareClose?.() : undefined
      );
      bind<unknown>(
        "tasks:changed",
        handlers.onTasksChanged
          ? () => handlers.onTasksChanged?.()
          : undefined
      );

      return () => {
        disposed = true;
        while (unlisteners.length > 0) {
          unlisteners.pop()?.();
        }
      };
    },
  };
}
