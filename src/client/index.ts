import type { MizeClient } from "./MizeClient";
import { createHttpClient, httpClient } from "./httpClient";
import { createTauriClient, isTauriRuntime } from "./tauriClient";

let activeClient: MizeClient = httpClient;

export function getMizeClient(): MizeClient {
  return activeClient;
}

export function setMizeClient(client: MizeClient): void {
  activeClient = client;
}

export function resetMizeClient(): void {
  activeClient = httpClient;
}

export { createHttpClient, createTauriClient, httpClient, isTauriRuntime };
export type {
  AiChatAttachmentInput,
  AiChatMessageInput,
  AiChatRequest,
  AiStreamEvent,
  BrowseEntry,
  BrowseResponse,
  ChatMessageRecord,
  ExtractedDocumentResult,
  IndexView,
  MizeClient,
  MizeEventHandlers,
  PageDetail,
  PagePatch,
  PagesChangedEvent,
  RebuildResult,
} from "./MizeClient";
