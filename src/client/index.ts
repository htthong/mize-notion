import type {
  GithubRepoSummary,
  GithubUserProfile,
  MizeClient,
} from "./MizeClient";
import { setWebRuntimeFlag } from "./platform";
import { createTauriClient, isTauriRuntime } from "./tauriClient";

export type WebAuthMode = "github" | "guest";

export interface GuestAiInfo {
  configured: boolean;
  defaultBaseUrl: string;
  defaultModel: string;
}

export interface WebAuthSnapshot {
  status: "loading" | "unauthenticated" | "session_expired" | "select_repo" | "ready";
  authMode?: WebAuthMode | null;
  guestEnabled?: boolean;
  guestAi?: GuestAiInfo | null;
  user: GithubUserProfile | null;
  repos: GithubRepoSummary[];
  selectedRepo: string;
  selectedBranch: string;
  appInstallUrl?: string;
  authError?: string | null;
}

export interface WebLogoutSummary {
  dirtyCount: number;
  noSyncCount: number;
}

export interface WebRuntimeBridge {
  getSnapshot(): WebAuthSnapshot;
  subscribe(cb: (snap: WebAuthSnapshot) => void): () => void;
  startLogin(): void;
  loginAsGuest(code: string): Promise<{ ok: boolean; error?: string }>;
  selectRepo(repo: string, branch?: string): Promise<void>;
  getLogoutSummary(): Promise<WebLogoutSummary>;
  logoutWithOptions(opts: {
    syncFirst?: boolean;
    keepLocalCache: boolean;
  }): Promise<{ ok: boolean; error?: string }>;
  getCacheStats(): Promise<{ fileCount: number; totalBytes: number; dirtyCount: number }>;
  clearCacheAndResync(): Promise<void>;
  clearGuestData(): Promise<void>;
  hasUnsyncedChanges(): Promise<boolean>;
  isSyncing(): boolean;
  recoverImageLoadError(): Promise<boolean>;
  dispose(): void;
}

export const tauriClient: MizeClient = createTauriClient();

let activeClient: MizeClient = tauriClient;
let activeWebBridge: WebRuntimeBridge | null = null;

export function getMizeClient(): MizeClient {
  return activeClient;
}

export function setMizeClient(client: MizeClient): void {
  activeClient = client;
}

export function resetMizeClient(): void {
  activeClient = tauriClient;
}

export function getWebRuntimeBridge(): WebRuntimeBridge | null {
  return activeWebBridge;
}

export function setWebRuntimeBridge(bridge: WebRuntimeBridge | null): void {
  activeWebBridge = bridge;
  setWebRuntimeFlag(bridge !== null);
}

export async function loadWebRuntime(): Promise<{
  client: MizeClient;
  bridge: WebRuntimeBridge;
}> {
  const mod = await import("./web");
  return mod.initWebRuntime();
}

export { createTauriClient, isTauriRuntime };
export {
  buildPlatformCapabilities,
  canUsePageWidthPref,
  detectMobileUserAgent,
  getActivePlatformInfo,
  getPlatformCapabilities,
  resetPlatformInfoOverride,
  setPlatformInfoOverride,
  type PlatformCapabilities,
  type PlatformInfo,
  type PlatformOs,
  type ViewportKind,
} from "./platform";
export { createTauriWindowActions, type WindowControlActions } from "./windowControls";
export type {
  ActiveReminderContext,
  AiChatAttachmentInput,
  AiChatMessageInput,
  AiChatRequest,
  AiStreamEvent,
  AndroidUpdateInfo,
  ApplyTemplateInput,
  BiometricStatus,
  BrowseEntry,
  BrowseResponse,
  BuiltinTemplate,
  CachedChatFileMeta,
  CachedDocumentPage,
  CachedDocumentPutResult,
  ChatCacheStats,
  ChatMessagePart,
  ChatMessageRecord,
  ChatSessionSummary,
  ChatToolInvocation,
  ChatUiMessage,
  ClientTimeContext,
  ConflictDiffView,
  CreateFromTemplateInput,
  CreateTaskInput,
  DiffLine,
  DocumentRenderRequest,
  DocumentRenderResponse,
  ExtractedDocumentImage,
  ExtractedDocumentResult,
  FullTextHit,
  IndexView,
  MobileIntentEvent,
  MobileSettings,
  MizeClient,
  MizeEventHandlers,
  NormalizedCrop,
  NotificationOpenTarget,
  NotificationPermissionState,
  PageAssetInfo,
  PageDetail,
  PagePatch,
  PagesChangedEvent,
  PageVersionDiffView,
  PageVersionEntry,
  PublicSettings,
  PublicSyncSettings,
  RebuildResult,
  SettingsPatch,
  SharedFileEntry,
  SyncState,
  TaskFilter,
  TaskItem,
  TasksClient,
  TaskStatus,
  TemplateSourceKind,
  UnusedAssetItem,
  UpdateTaskInput,
} from "./MizeClient";
