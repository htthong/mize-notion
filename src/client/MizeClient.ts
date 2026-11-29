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
    noSync?: boolean;
  };
  body: string;
}

export interface PagePatch {
  title?: string;
  body?: string;
  parentId?: string;
  icon?: string | null;
  noSync?: boolean;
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

export type SyncStatus =
  | "unconfigured"
  | "idle"
  | "syncing"
  | "dirty"
  | "conflict"
  | "blockedSecrets"
  | "offline"
  | "error";

export interface SecretFinding {
  pageId?: string;
  path: string;
  title: string;
  kind: string;
  maskedMatch: string;
  line: number;
}

export interface SyncConflict {
  pageId?: string;
  path: string;
  title: string;
  localSha: string;
  remoteSha: string;
  baseSha?: string;
  remotePreview?: string;
}

export interface SyncState {
  status: SyncStatus;
  repo?: string;
  branch: string;
  dirtyCount: number;
  lastSyncAt?: string;
  conflicts: SyncConflict[];
  secretWarnings?: SecretFinding[];
  lastError?: string;
}

export type SyncConflictResolution = "reload" | "overwrite" | "duplicate";

export interface GithubRepoSummary {
  fullName: string;
  private: boolean;
  defaultBranch: string;
  permissionsPush: boolean;
}

export interface GithubVerifyResult {
  ok: boolean;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  branchExists: boolean;
  isEmpty: boolean;
}

export interface GithubUserProfile {
  login: string;
  name?: string;
  avatarUrl?: string;
}

export interface DeviceFlowStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export type DeviceFlowPollResult =
  | { status: "pending" }
  | { status: "slowDown"; interval: number }
  | { status: "authorized"; user: GithubUserProfile }
  | { status: "expired" }
  | { status: "denied" }
  | { status: "error"; message: string };

export interface DiffLine {
  kind: "same" | "add" | "del";
  text: string;
}

export interface ConflictDiffView {
  path: string;
  title: string;
  localText: string;
  remoteText: string;
  diff: DiffLine[];
  stats: { added: number; removed: number };
}

export interface MizeEventHandlers {
  onPagesChanged?: (payload: PagesChangedEvent) => void;
  onSyncStatus?: (payload: SyncState) => void;
  onSyncConflict?: (payload: SyncConflict[]) => void;
  onSyncSecretWarning?: (payload: SecretFinding[]) => void;
}

export interface PagesClient {
  listPages(q?: string): Promise<IndexView>;
  createPage(title: string, parentId: string): Promise<PageMeta>;
  getPage(id: string): Promise<PageDetail>;
  updatePage(id: string, patch: PagePatch): Promise<PageMeta>;
  deletePage(id: string, permanent?: boolean): Promise<TrashEntry | { deleted: string }>;
  restorePage(id: string): Promise<PageMeta>;
  rebuildIndex(): Promise<RebuildResult>;
  searchContent(q: string): Promise<{ hits: FullTextHit[] }>;
}

export interface MediaClient {
  saveMedia(input: { pageId: string; filename: string; mime: string; base64: string }): Promise<{ path: string }>;
  scanUnusedMedia(): Promise<{ items: UnusedAssetItem[]; totalBytes: number }>;
  deleteUnusedMedia(items: { pageId: string; fileName: string }[]): Promise<{ deletedCount: number; freedBytes: number }>;
  mediaUrl(pageId: string, assetName: string): string;
  toDisplayBody(body: string, pageId: string): string;
  toStoredBody(body: string, pageId: string): string;
}

export interface SettingsClient {
  getSettings(): Promise<PublicSettings>;
  saveSettings(patch: SettingsPatch): Promise<PublicSettings>;
  browseDir(path: string): Promise<BrowseResponse>;
  makeDir(path: string, name: string): Promise<{ path: string }>;
  pickFolder?: () => Promise<string | null>;
  openExternalUrl?: (url: string) => Promise<void>;
  setWindowTheme?: (theme: "light" | "dark") => Promise<void>;
}

export interface AiClient {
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
}

export interface SyncClient {
  getSyncState?: () => Promise<SyncState>;
  syncNow?: (allowSecrets?: boolean) => Promise<SyncState>;
  resolveSyncConflict?: (path: string, resolution: SyncConflictResolution) => Promise<SyncState>;
  getConflictDiff?: (path: string) => Promise<ConflictDiffView>;
  listGithubRepos?: (token?: string) => Promise<GithubRepoSummary[]>;
  verifyGithubRepo?: (repo: string, branch: string, token?: string) => Promise<GithubVerifyResult>;
  getGithubUser?: () => Promise<GithubUserProfile | null>;
  loginGithubWithToken?: (token: string) => Promise<GithubUserProfile>;
  logoutGithub?: () => Promise<void>;
  createGithubRepo?: (name: string, privateRepo: boolean) => Promise<GithubRepoSummary>;
  startGithubDeviceFlow?: (clientId?: string) => Promise<DeviceFlowStart>;
  pollGithubDeviceFlow?: (
    deviceCode: string,
    interval: number,
    clientId?: string
  ) => Promise<DeviceFlowPollResult>;
  subscribeEvents?: (handlers: MizeEventHandlers) => () => void;
}

export interface MizeClient
  extends PagesClient,
    MediaClient,
    SettingsClient,
    AiClient,
    SyncClient {}
