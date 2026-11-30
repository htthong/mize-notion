import {
  getMizeClient,
  type ChatMessageRecord,
  type ChatSessionSummary,
  type ChatUiMessage,
} from "@/src/client";
import { prepareMessagesForStorage, type ChatAttachment } from "./attachments";

export const CHAT_MAX_MESSAGES = 100;
export const SESSION_INDEX_KEY = "mize:chat:sessions:v2";
export const SESSION_MSG_PREFIX = "mize:chat:session:v2:";
export const LEGACY_STORAGE_PREFIX = "mize:chat:v1:";

export function createSessionId(contextKey: string): string {
  const cleanCtx = contextKey.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24) || "ctx";
  const rand = Math.random().toString(36).slice(2, 7);
  return `s-${cleanCtx}-${Date.now().toString(36)}-${rand}`;
}

function extractMessageText(msg: ChatUiMessage): string {
  if (typeof msg.content === "string" && msg.content.trim()) {
    return msg.content;
  }
  const partText = (msg.parts ?? [])
    .filter((p) => p.type === "text")
    .map((p) => (p.type === "text" ? p.text : ""))
    .join(" ");
  if (partText.trim()) return partText;

  const atts = (msg as ChatUiMessage & { experimental_attachments?: ChatAttachment[] })
    .experimental_attachments;
  if (Array.isArray(atts) && atts.length > 0) {
    const firstName = atts.find((a) => typeof a?.name === "string" && a.name.trim())?.name;
    if (firstName) return `Tệp: ${firstName}`;
  }
  return "";
}

export function deriveSessionTitle(messages: ChatUiMessage[]): string {
  for (const m of messages) {
    if (m.role !== "user") continue;
    const collapsed = extractMessageText(m).replace(/\s+/g, " ").trim();
    if (!collapsed) continue;
    const chars = Array.from(collapsed);
    return chars.length > 60 ? `${chars.slice(0, 60).join("")}…` : collapsed;
  }
  return "Cuộc trò chuyện mới";
}

export function formatRelativeTimeVi(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const diffMs = Math.max(0, now.getTime() - date.getTime());
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return "Vừa xong";
  if (diffMin < 60) return `${diffMin} phút trước`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours} giờ trước`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays === 1) return "Hôm qua";
  if (diffDays < 7) return `${diffDays} ngày trước`;
  const dd = String(date.getDate()).padStart(2, "0");
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  return `${dd}/${mm}`;
}

function getStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function dedupeMessagesById(messages: ChatUiMessage[]): ChatUiMessage[] {
  const seen = new Set<string>();
  return messages.map((m, idx) => {
    const base = typeof m.id === "string" && m.id.trim() ? m.id.trim() : `msg-${idx}`;
    let uniqueId = base;
    let suffix = 1;
    while (seen.has(uniqueId)) {
      suffix += 1;
      uniqueId = `${base}__${suffix}`;
    }
    seen.add(uniqueId);
    return uniqueId === m.id ? m : { ...m, id: uniqueId };
  });
}

export function canUseCachedSession(
  cached: { messages: ChatUiMessage[]; input: string } | undefined,
  expectedMessageCount: number
): boolean {
  return cached !== undefined && (cached.messages.length > 0 || expectedMessageCount === 0);
}

export function shouldSkipSessionReload(
  activeId: string,
  targetId: string,
  currentMessageCount: number,
  expectedMessageCount: number,
  isLoading: boolean
): boolean {
  return (
    activeId === targetId &&
    !isLoading &&
    (currentMessageCount > 0 || expectedMessageCount === 0)
  );
}

export function shouldMintFreshSessionOnSend(
  activeSessionId: string,
  messagesOwnerSessionId: string | null
): boolean {
  return messagesOwnerSessionId !== activeSessionId;
}

function compactMessages(messages: ChatUiMessage[]): ChatUiMessage[] {
  if (messages.length === 0) return [];
  return prepareMessagesForStorage(
    messages.slice(-CHAT_MAX_MESSAGES) as (ChatUiMessage & {
      experimental_attachments?: ChatAttachment[];
    })[]
  );
}

function toRecords(messages: ChatUiMessage[]): ChatMessageRecord[] {
  const compact = dedupeMessagesById(compactMessages(messages));
  return compact.map((m) => ({
    id: m.id,
    role: m.role,
    payloadJson: JSON.stringify(m),
    createdAt:
      m.createdAt instanceof Date
        ? m.createdAt.toISOString()
        : typeof m.createdAt === "string"
          ? m.createdAt
          : new Date().toISOString(),
  }));
}

function parseRecords(records: ChatMessageRecord[]): ChatUiMessage[] {
  const parsed = records
    .map((r) => {
      try {
        const obj = JSON.parse(r.payloadJson);
        if (!obj || typeof obj !== "object") return null;
        const msg = obj as ChatUiMessage;
        if (typeof msg.id !== "string" || !msg.id.trim()) {
          return { ...msg, id: r.id };
        }
        return msg;
      } catch {
        return null;
      }
    })
    .filter((m): m is ChatUiMessage => m !== null);
  return dedupeMessagesById(parsed);
}

function readLocalIndex(storage: Storage): ChatSessionSummary[] {
  try {
    const raw = storage.getItem(SESSION_INDEX_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ChatSessionSummary[]) : [];
  } catch {
    return [];
  }
}

function writeLocalIndex(storage: Storage, list: ChatSessionSummary[]) {
  try {
    storage.setItem(SESSION_INDEX_KEY, JSON.stringify(list));
  } catch {
    /* ignore storage quota errors */
  }
}

function migrateLegacyLocalStorage(storage: Storage) {
  try {
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (k && k.startsWith(LEGACY_STORAGE_PREFIX)) {
        keys.push(k);
      }
    }
    if (keys.length === 0) return;

    const index = readLocalIndex(storage);
    let changed = false;

    for (const fullKey of keys) {
      const contextKey = fullKey.slice(LEGACY_STORAGE_PREFIX.length);
      if (!contextKey) continue;
      const legacyId = `legacy-${contextKey}`;
      const raw = storage.getItem(fullKey);
      storage.removeItem(fullKey);
      if (!raw) continue;

      if (index.some((s) => s.id === legacyId || s.contextKey === contextKey)) {
        continue;
      }
      let msgs: ChatUiMessage[] = [];
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) msgs = parsed as ChatUiMessage[];
      } catch {
        continue;
      }
      if (msgs.length === 0) continue;

      const compact = dedupeMessagesById(compactMessages(msgs));
      const now = new Date().toISOString();
      const firstTs =
        typeof compact[0]?.createdAt === "string"
          ? compact[0].createdAt
          : compact[0]?.createdAt instanceof Date
            ? compact[0].createdAt.toISOString()
            : now;

      storage.setItem(`${SESSION_MSG_PREFIX}${legacyId}`, JSON.stringify(compact));
      index.push({
        id: legacyId,
        contextKey,
        title: deriveSessionTitle(compact),
        messageCount: compact.length,
        createdAt: firstTs,
        updatedAt: now,
      });
      changed = true;
    }

    if (changed) {
      writeLocalIndex(storage, index);
    }
  } catch {
    /* ignore storage errors */
  }
}

export async function listSessions(contextKey?: string | null): Promise<ChatSessionSummary[]> {
  const client = getMizeClient();
  if (client.listChatSessions) {
    return client.listChatSessions(contextKey ?? null);
  }
  const storage = getStorage();
  if (!storage) return [];
  migrateLegacyLocalStorage(storage);
  const all = readLocalIndex(storage);
  const filtered =
    contextKey !== undefined && contextKey !== null
      ? all.filter((s) => s.contextKey === contextKey)
      : all;
  return [...filtered].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function loadSessionMessages(sessionId: string): Promise<ChatUiMessage[]> {
  const client = getMizeClient();
  if (client.loadChatSession) {
    const records = await client.loadChatSession(sessionId);
    return parseRecords(records);
  }
  const storage = getStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(`${SESSION_MSG_PREFIX}${sessionId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? dedupeMessagesById(parsed as ChatUiMessage[]) : [];
  } catch {
    return [];
  }
}

export async function saveSessionMessages(
  sessionId: string,
  contextKey: string,
  messages: ChatUiMessage[]
): Promise<ChatSessionSummary | null> {
  const title = deriveSessionTitle(messages);
  const client = getMizeClient();
  if (client.saveChatSession) {
    return client.saveChatSession(sessionId, contextKey, title, toRecords(messages));
  }
  const storage = getStorage();
  if (!storage) return null;
  migrateLegacyLocalStorage(storage);
  const index = readLocalIndex(storage);

  if (messages.length === 0) {
    storage.removeItem(`${SESSION_MSG_PREFIX}${sessionId}`);
    writeLocalIndex(
      storage,
      index.filter((s) => s.id !== sessionId)
    );
    return null;
  }

  const compact = dedupeMessagesById(compactMessages(messages));
  const now = new Date().toISOString();
  const prev = index.find((s) => s.id === sessionId);
  const summary: ChatSessionSummary = {
    id: sessionId,
    contextKey,
    title,
    messageCount: compact.length,
    createdAt: prev?.createdAt ?? now,
    updatedAt: now,
  };

  try {
    storage.setItem(`${SESSION_MSG_PREFIX}${sessionId}`, JSON.stringify(compact));
    const next = [summary, ...index.filter((s) => s.id !== sessionId)];
    writeLocalIndex(storage, next);
  } catch {
    /* ignore storage quota errors */
  }
  return summary;
}

export async function deleteSession(sessionId: string): Promise<void> {
  const client = getMizeClient();
  if (client.deleteChatSession) {
    await client.deleteChatSession(sessionId);
    return;
  }
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(`${SESSION_MSG_PREFIX}${sessionId}`);
    const next = readLocalIndex(storage).filter((s) => s.id !== sessionId);
    writeLocalIndex(storage, next);
  } catch {
    /* ignore */
  }
}
