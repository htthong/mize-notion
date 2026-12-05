import type { MizeClient } from "./MizeClient";
import { createTauriClient, isTauriRuntime } from "./tauriClient";

export const tauriClient: MizeClient = createTauriClient();

let activeClient: MizeClient = tauriClient;

export function getMizeClient(): MizeClient {
  return activeClient;
}

export function setMizeClient(client: MizeClient): void {
  activeClient = client;
}

export function resetMizeClient(): void {
  activeClient = tauriClient;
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
