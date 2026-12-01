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
export type {
  ActiveReminderContext,
  AiChatAttachmentInput,
  AiChatMessageInput,
  AiChatRequest,
  AiStreamEvent,
  BrowseEntry,
  BrowseResponse,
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
  CreateTaskInput,
  DocumentRenderRequest,
  DocumentRenderResponse,
  ExtractedDocumentImage,
  ExtractedDocumentResult,
  FullTextHit,
  IndexView,
  MizeClient,
  MizeEventHandlers,
  NormalizedCrop,
  PageAssetInfo,
  PageDetail,
  PagePatch,
  PagesChangedEvent,
  PublicSettings,
  PublicSyncSettings,
  RebuildResult,
  SettingsPatch,
  TaskFilter,
  TaskItem,
  TasksClient,
  TaskStatus,
  UnusedAssetItem,
  UpdateTaskInput,
} from "./MizeClient";
