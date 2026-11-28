import type { UnusedAssetItem } from "@/lib/media/ports";
import type { FullTextHit } from "@/lib/pages/search";
import type { PageMeta, TrashEntry } from "@/lib/pages/types";
import type { PublicSettings, SettingsPatch } from "@/lib/settings";

export interface IndexView {
  pages: PageMeta[];
  trash: TrashEntry[];
}

export interface PageDetail {
  meta: {
    id: string;
    title: string;
    parentId: string;
    created: string;
    updated: string;
    icon?: string;
  };
  body: string;
}

export interface PagePatch {
  title?: string;
  body?: string;
  parentId?: string;
  icon?: string | null;
  renameFolder?: boolean;
  unlinkChildId?: string;
}

export interface RebuildResult {
  count: number;
  trashCount: number;
  rebuiltAt: string;
}

export interface BrowseEntry {
  name: string;
  hasPages: boolean;
  hasIndex: boolean;
}

export interface BrowseResponse {
  path: string;
  parent: string | null;
  entries: BrowseEntry[];
  drives: string[];
}

export interface ExtractedDocumentResult {
  name?: string;
  label?: string;
  text: string;
  truncated?: boolean;
  sizeBytes?: number;
}

export type AiStreamEvent =
  | { type: "text-delta"; delta: string }
  | { type: "tool-call"; toolCallId: string; toolName: string; args: Record<string, unknown> }
  | { type: "tool-result"; toolCallId: string; toolName: string; result: unknown }
  | { type: "step-finish"; step: number }
  | { type: "done"; messageId: string }
  | { type: "error"; message: string };

export interface AiChatAttachmentInput {
  name?: string;
  contentType?: string;
  url: string;
}

export interface AiChatMessageInput {
  role: string;
  content?: string;
  parts?: Array<{ type: string; text?: string }>;
  experimental_attachments?: AiChatAttachmentInput[];
}

export interface AiChatRequest {
  pageId: string | null;
  includeTree: boolean;
  sessionId?: string;
  messages: AiChatMessageInput[];
}

export interface ChatMessageRecord {
  id: string;
  role: string;
  payloadJson: string;
  createdAt: string;
}

export interface PagesChangedEvent {
  reason: string;
  touchedIds: string[];
}

export interface MizeEventHandlers {
  onPagesChanged?: (payload: PagesChangedEvent) => void;
}

export interface MizeClient {
  listPages(q?: string): Promise<IndexView>;
  createPage(title: string, parentId: string): Promise<PageMeta>;
  getPage(id: string): Promise<PageDetail>;
  updatePage(id: string, patch: PagePatch): Promise<PageMeta>;
  deletePage(id: string, permanent?: boolean): Promise<TrashEntry | { deleted: string }>;
  restorePage(id: string): Promise<PageMeta>;
  rebuildIndex(): Promise<RebuildResult>;
  searchContent(q: string): Promise<{ hits: FullTextHit[] }>;

  saveMedia(input: { pageId: string; filename: string; mime: string; base64: string }): Promise<{ path: string }>;
  scanUnusedMedia(): Promise<{ items: UnusedAssetItem[]; totalBytes: number }>;
  deleteUnusedMedia(items: { pageId: string; fileName: string }[]): Promise<{ deletedCount: number; freedBytes: number }>;
  mediaUrl(pageId: string, assetName: string): string;
  toDisplayBody(body: string, pageId: string): string;
  toStoredBody(body: string, pageId: string): string;

  getSettings(): Promise<PublicSettings>;
  saveSettings(patch: SettingsPatch): Promise<PublicSettings>;
  browseDir(path: string): Promise<BrowseResponse>;
  makeDir(path: string, name: string): Promise<{ path: string }>;
  pickFolder?: () => Promise<string | null>;

  hasAiKey(): Promise<boolean>;
  listModels(input?: { baseUrl?: string; apiKey?: string }): Promise<string[]>;
  extractDocument(file: File): Promise<ExtractedDocumentResult>;
  chatEndpoint(): string;
  startAiChat?: (
    req: AiChatRequest,
    onEvent: (ev: AiStreamEvent) => void
  ) => Promise<{ abort: () => void; done: Promise<void> }>;
  loadChatHistory?: (pageId: string) => Promise<ChatMessageRecord[]>;
  saveChatHistory?: (pageId: string, messages: ChatMessageRecord[]) => Promise<void>;
  subscribeEvents?: (handlers: MizeEventHandlers) => () => void;
}
