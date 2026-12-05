import type { PageMeta, TrashEntry } from "@/lib/pages/types";
import type { PlatformInfo } from "./platform";

export type { PlatformInfo } from "./platform";

export interface UnusedAssetItem {
  pageId: string;
  pageTitle: string;
  folder: string;
  fileName: string;
  sizeBytes: number;
}

export interface PageAssetInfo {
  fileName: string;
  relPath: string;
  mime: string;
  sizeBytes: number;
  referenced: boolean;
  alt?: string;
}

export interface ExtractedDocumentImage {
  name: string;
  mime: string;
  dataUrl: string;
  width: number;
  height: number;
  sizeBytes: number;
  sourceLabel?: string;
}

export interface CachedChatFileMeta {
  fileId: string;
  fileName: string;
  kind: string;
  mime: string;
  sizeBytes: number;
  totalPages: number;
  isScanned: boolean;
  createdAt: string;
  lastAccessedAt: string;
}

export interface CachedDocumentPage {
  page: number;
  label: string;
  text: string;
}

export interface CachedDocumentPutResult {
  meta: CachedChatFileMeta;
  manifest: string;
}

export interface ChatCacheStats {
  fileCount: number;
  totalBytes: number;
}

export interface NormalizedCrop {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DocumentRenderRequest {
  requestId: string;
  fileId: string;
  page: number;
  crop?: NormalizedCrop;
  showGrid: boolean;
  autoTrim: boolean;
  scale?: number;
}

export interface DocumentRenderResponse {
  requestId: string;
  ok: boolean;
  mime?: string;
  bytesBase64?: string;
  width?: number;
  height?: number;
  page?: number;
  totalPages?: number;
  error?: string;
}

export interface FullTextHit {
  id: string;
  title: string;
  icon?: string;
  parentId: string;
  updated: string;
  matchIn: "title" | "body" | "both";
  snippet: string;
}

export interface NotificationSettings {
  soundEnabled: boolean;
  osEnabled?: boolean;
  minimizeToTray?: boolean;
}

export interface PublicSyncSettings {
  enabled: boolean;
  repo: string;
  branch: string;
  autoSyncSec: number;
  oauthClientId?: string;
  wifiOnlyMedia?: boolean;
}

export interface MobileSettings {
  biometricLock: boolean;
}

export interface PublicSettings {
  version: 1 | 2;
  ai: { baseUrl: string; model: string };
  aiKeyConfigured: boolean;
  dataDir: string;
  sync?: PublicSyncSettings;
  githubTokenConfigured?: boolean;
  notifications?: NotificationSettings;
  mobile?: MobileSettings;
}

export interface SettingsPatch {
  ai?: { baseUrl?: unknown; apiKey?: unknown; model?: unknown };
  dataDir?: unknown;
  sync?: {
    enabled?: unknown;
    repo?: unknown;
    branch?: unknown;
    autoSyncSec?: unknown;
    oauthClientId?: unknown;
    githubToken?: unknown;
    wifiOnlyMedia?: unknown;
  };
  notifications?: {
    soundEnabled?: boolean;
    osEnabled?: boolean;
    minimizeToTray?: boolean;
  };
  mobile?: {
    biometricLock?: boolean;
  };
}

export interface ChatToolInvocation {
  state: "partial-call" | "call" | "result";
  step?: number;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  result?: unknown;
}

export type ChatMessagePart =
  | { type: "text"; text: string }
  | { type: "tool-invocation"; toolInvocation: ChatToolInvocation };

export interface ChatUiMessage {
  id: string;
  role: "user" | "assistant" | "system" | "data";
  content: string;
  parts?: ChatMessagePart[];
  createdAt?: Date | string;
  experimental_attachments?: AiChatAttachmentInput[];
}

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
    isTemplate?: boolean;
  };
  body: string;
}

export interface PagePatch {
  title?: string;
  body?: string;
  parentId?: string;
  icon?: string | null;
  noSync?: boolean;
  isTemplate?: boolean;
  renameFolder?: boolean;
  unlinkChildId?: string;
}

export interface BuiltinTemplate {
  id: string;
  name: string;
  tagline: string;
  icon: string;
  defaultTitle: string;
  body: string;
}

export type TemplateSourceKind = "builtin" | "custom";

export interface CreateFromTemplateInput {
  kind: TemplateSourceKind;
  templateId: string;
  parentId: string;
  title?: string;
  localDate?: string;
  weekLabel?: string;
}

export interface ApplyTemplateInput {
  pageId: string;
  kind: TemplateSourceKind;
  templateId: string;
  title?: string;
  localDate?: string;
  weekLabel?: string;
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
  pageCount?: number;
  images?: ExtractedDocumentImage[];
  totalImagesFound?: number;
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
  parts?: Array<{ type: string; text?: string; toolName?: string; summary?: string }>;
  experimental_attachments?: AiChatAttachmentInput[];
}

export interface ClientTimeContext {
  localDate: string;
  localTime: string;
  utcOffsetMinutes: number;
  timeZone?: string;
}

export interface ActiveReminderContext {
  id: string;
  title: string;
  fireAt: string;
  targetKind?: string;
  targetId?: string;
}

export interface AiChatRequest {
  pageId: string | null;
  includeTree: boolean;
  includePageImages?: boolean;
  sessionId?: string;
  clientTime?: ClientTimeContext;
  activeReminders?: ActiveReminderContext[];
  reviewEditsBeforeApply?: boolean;
  messages: AiChatMessageInput[];
}

export interface ChatMessageRecord {
  id: string;
  role: string;
  payloadJson: string;
  createdAt: string;
}

export interface ChatSessionSummary {
  id: string;
  contextKey: string;
  title: string;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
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

export interface PageVersionEntry {
  commitSha: string;
  shortSha: string;
  message: string;
  authorName: string;
  committedAt: string;
  htmlUrl?: string;
}

export interface PageVersionDiffView {
  commitSha: string;
  path: string;
  versionTitle: string;
  versionBody: string;
  currentTitle: string;
  currentBody: string;
  diff: DiffLine[];
  stats: { added: number; removed: number };
}

export type ReminderStatus = "scheduled" | "fired" | "missed" | "dismissed";

export type ReminderTargetKind = "task" | "page";

export interface ReminderItem {
  id: string;
  sourceKey?: string;
  title: string;
  body?: string;
  fireAt: string;
  snoozedFrom?: string;
  status: ReminderStatus;
  popupAcked: boolean;
  targetKind?: ReminderTargetKind;
  targetId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertReminderInput {
  id?: string;
  sourceKey?: string;
  title: string;
  body?: string;
  fireAt: string;
  targetKind?: ReminderTargetKind;
  targetId?: string;
}

export type NotificationPermissionState =
  | "granted"
  | "denied"
  | "prompt"
  | "prompt-with-rationale"
  | "unsupported";

export interface NotificationOpenTarget {
  reminderId?: string;
  targetKind?: ReminderTargetKind;
  targetId?: string;
  openThread: boolean;
}

export interface AndroidUpdateInfo {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseUrl: string;
  downloadUrl?: string;
  notes: string;
}

export interface SharedFileEntry {
  path: string;
  name: string;
  mimeType: string;
  size: number;
}

export type MobileIntentEvent =
  | { kind: "shareText"; text: string; subject?: string }
  | { kind: "shareFiles"; files: SharedFileEntry[] }
  | { kind: "shortcut"; action: string };

export interface BiometricStatus {
  available: boolean;
  enrolled: boolean;
}

export interface NotificationSnapshot {
  unread: ReminderItem[];
  missedPopup: ReminderItem[];
  scheduled: ReminderItem[];
  history?: ReminderItem[];
}

export type TaskStatus = "todo" | "done";

export type TaskRepeat = "daily" | "weekdays" | "weekly";

export interface TaskItem {
  id: string;
  fileName: string;
  title: string;
  status: TaskStatus;
  dueDate?: string;
  dueTime?: string;
  reminderAt?: string;
  repeat?: TaskRepeat;
  pageId?: string;
  notes: string;
  completedAt?: string;
  created: string;
  updated: string;
}

export interface CreateTaskInput {
  title: string;
  dueDate?: string;
  dueTime?: string;
  reminderAt?: string;
  repeat?: TaskRepeat;
  pageId?: string;
  notes?: string;
}

export interface UpdateTaskInput {
  title?: string;
  dueDate?: string | null;
  dueTime?: string | null;
  reminderAt?: string | null;
  repeat?: TaskRepeat | null;
  pageId?: string | null;
  notes?: string;
  status?: TaskStatus;
}

export interface TaskFilter {
  status?: TaskStatus;
  pageId?: string;
  fromDate?: string;
  toDate?: string;
  includeUndated?: boolean;
}

export interface MizeEventHandlers {
  onPagesChanged?: (payload: PagesChangedEvent) => void;
  onSyncStatus?: (payload: SyncState) => void;
  onSyncConflict?: (payload: SyncConflict[]) => void;
  onSyncSecretWarning?: (payload: SecretFinding[]) => void;
  onSyncCloseBlocked?: (payload: { reason: "conflict" | "secrets" }) => void;
  onPdfRenderRequest?: (payload: DocumentRenderRequest) => void;
  onNotificationsChanged?: () => void;
  onReminderTriggered?: (payload: ReminderItem) => void;
  onOpenAiNotifications?: () => void;
  onPrepareClose?: () => void;
  onTasksChanged?: () => void;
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
  listTemplates?: () => Promise<BuiltinTemplate[]>;
  createPageFromTemplate?: (input: CreateFromTemplateInput) => Promise<PageMeta>;
  applyTemplateToPage?: (input: ApplyTemplateInput) => Promise<PageDetail>;
  cloneBuiltinTemplate?: (templateId: string) => Promise<PageMeta>;
  savePageAsTemplate?: (pageId: string) => Promise<PageMeta>;
}

export interface MediaClient {
  saveMedia(input: { pageId: string; filename: string; mime: string; base64: string }): Promise<{ path: string }>;
  scanUnusedMedia(): Promise<{ items: UnusedAssetItem[]; totalBytes: number }>;
  deleteUnusedMedia(items: { pageId: string; fileName: string }[]): Promise<{ deletedCount: number; freedBytes: number }>;
  listPageAssets?: (pageId: string) => Promise<PageAssetInfo[]>;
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
  getPlatformInfo?: () => Promise<PlatformInfo>;
  checkAndroidUpdate?: () => Promise<AndroidUpdateInfo>;
}

export interface AiClient {
  hasAiKey(): Promise<boolean>;
  listModels(input?: { baseUrl?: string; apiKey?: string }): Promise<string[]>;
  extractDocument(
    file: File,
    options?: { extractImages?: boolean; maxImages?: number }
  ): Promise<ExtractedDocumentResult>;
  startAiChat?: (
    req: AiChatRequest,
    onEvent: (ev: AiStreamEvent) => void
  ) => Promise<{ abort: () => void; done: Promise<void> }>;
  loadChatHistory?: (pageId: string) => Promise<ChatMessageRecord[]>;
  saveChatHistory?: (pageId: string, messages: ChatMessageRecord[]) => Promise<void>;
  listChatSessions?: (contextKey?: string | null) => Promise<ChatSessionSummary[]>;
  loadChatSession?: (sessionId: string) => Promise<ChatMessageRecord[]>;
  saveChatSession?: (
    sessionId: string,
    contextKey: string,
    title: string,
    messages: ChatMessageRecord[]
  ) => Promise<ChatSessionSummary | null>;
  deleteChatSession?: (sessionId: string) => Promise<void>;
  cacheChatDocument?: (input: {
    filename: string;
    mimeType?: string;
    bytes: Uint8Array;
    pages?: CachedDocumentPage[];
    totalPages?: number;
    isScanned?: boolean;
  }) => Promise<CachedDocumentPutResult>;
  readCachedChatFileBytes?: (fileId: string) => Promise<Uint8Array>;
  getChatCacheStats?: () => Promise<ChatCacheStats>;
  clearChatCache?: () => Promise<{ deletedCount: number; freedBytes: number }>;
  respondPdfRender?: (res: DocumentRenderResponse) => Promise<void>;
}

export interface SyncClient {
  getSyncState?: () => Promise<SyncState>;
  syncNow?: (allowSecrets?: boolean, forceMedia?: boolean) => Promise<SyncState>;
  syncOnResume?: (minIntervalSec?: number) => Promise<SyncState>;
  syncOnBackground?: (timeoutMs?: number) => Promise<SyncState>;
  syncOnFocus?: () => Promise<SyncState | null>;
  forceCloseApp?: () => Promise<void>;
  resetCloseHold?: () => Promise<void>;
  resolveSyncConflict?: (path: string, resolution: SyncConflictResolution) => Promise<SyncState>;
  getConflictDiff?: (path: string) => Promise<ConflictDiffView>;
  listPageVersions?: (pageId: string, limit?: number) => Promise<PageVersionEntry[]>;
  getPageVersionDiff?: (pageId: string, commitSha: string) => Promise<PageVersionDiffView>;
  restorePageVersion?: (pageId: string, commitSha: string) => Promise<PageDetail>;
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

export interface NotificationsClient {
  getNotificationSnapshot?: () => Promise<NotificationSnapshot>;
  upsertReminder?: (input: UpsertReminderInput) => Promise<ReminderItem>;
  snoozeReminder?: (id: string, newFireAt: string) => Promise<ReminderItem>;
  dismissReminder?: (id: string) => Promise<ReminderItem>;
  dismissAllNotifications?: () => Promise<number>;
  ackMissedPopup?: (ids: string[]) => Promise<number>;
  deleteReminder?: (id: string) => Promise<void>;
  scheduleTestReminder?: (delaySecs?: number, title?: string) => Promise<ReminderItem>;
  consumeTrayOpenNotifications?: () => Promise<boolean>;
  signalCloseReady?: () => Promise<void>;
  getNotificationPermission?: () => Promise<NotificationPermissionState>;
  requestNotificationPermission?: () => Promise<NotificationPermissionState>;
  openNotificationSettings?: () => Promise<void>;
  consumeNotificationOpenTarget?: () => Promise<NotificationOpenTarget | null>;
}

export interface MobileClient {
  consumeMobilePendingIntents?: () => Promise<MobileIntentEvent[]>;
  readSharedFileBytes?: (path: string) => Promise<Uint8Array>;
  getBiometricStatus?: () => Promise<BiometricStatus>;
  authenticateBiometric?: (reason: string) => Promise<boolean>;
}

export interface TasksClient {
  listTasks(filter?: TaskFilter): Promise<TaskItem[]>;
  getTask(id: string): Promise<TaskItem | null>;
  createTask(input: CreateTaskInput): Promise<TaskItem>;
  updateTask(id: string, patch: UpdateTaskInput): Promise<TaskItem>;
  toggleTask(id: string, done: boolean): Promise<TaskItem>;
  rescheduleOverdueTasks(todayYmd: string): Promise<TaskItem[]>;
  deleteTask(id: string): Promise<boolean>;
}

export interface MizeClient
  extends PagesClient,
    MediaClient,
    SettingsClient,
    AiClient,
    SyncClient,
    NotificationsClient,
    MobileClient,
    TasksClient {}
