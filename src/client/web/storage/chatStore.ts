import type {
  CachedChatFileMeta,
  CachedDocumentPage,
  CachedDocumentPutResult,
  ChatCacheStats,
  ChatMessageRecord,
  ChatSessionSummary,
} from "@/src/client/MizeClient";
import { newShortId } from "../domain/text";
import type { WebKVStore } from "./idb";

export interface CachedDocRecord {
  meta: CachedChatFileMeta;
  bytes: Uint8Array;
  pages: CachedDocumentPage[];
}

interface StoredSessionRecord extends ChatSessionSummary {
  repoKey: string;
}

interface StoredMessageRecord extends ChatMessageRecord {
  sessionId: string;
}

export interface WebChatStore {
  loadChatHistory(pageId: string): Promise<ChatMessageRecord[]>;
  saveChatHistory(pageId: string, messages: ChatMessageRecord[]): Promise<void>;
  listChatSessions(contextKey?: string | null): Promise<ChatSessionSummary[]>;
  loadChatSession(sessionId: string): Promise<ChatMessageRecord[]>;
  saveChatSession(
    sessionId: string,
    contextKey: string,
    title: string,
    messages: ChatMessageRecord[]
  ): Promise<ChatSessionSummary | null>;
  deleteChatSession(sessionId: string): Promise<void>;
  cacheChatDocument(input: {
    filename: string;
    mimeType?: string;
    bytes: Uint8Array;
    pages?: CachedDocumentPage[];
    totalPages?: number;
    isScanned?: boolean;
  }): Promise<CachedDocumentPutResult>;
  readCachedChatFileBytes(fileId: string): Promise<Uint8Array>;
  getCachedDocumentRecord(fileId: string): Promise<CachedDocRecord | undefined>;
  getChatCacheStats(): Promise<ChatCacheStats>;
  clearChatCache(): Promise<{ deletedCount: number; freedBytes: number }>;
}

export function createWebChatStore(kv: WebKVStore, getRepoKey: () => string): WebChatStore {
  const prefix = () => `${getRepoKey()}::`;
  const keyFor = (id: string) => `${prefix()}${id}`;

  return {
    async loadChatHistory(pageId) {
      const rows = await kv.listByPrefix<StoredMessageRecord>(
        "chat_messages",
        `${prefix()}legacy:${pageId}::`
      );
      return rows
        .map((r) => ({
          id: r.value.id,
          role: r.value.role,
          payloadJson: r.value.payloadJson,
          createdAt: r.value.createdAt,
        }))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },

    async saveChatHistory(pageId, messages) {
      const p = `${prefix()}legacy:${pageId}::`;
      await kv.deleteByPrefix("chat_messages", p);
      for (let i = 0; i < messages.length; i += 1) {
        const m = messages[i];
        await kv.put("chat_messages", `${p}${String(i).padStart(6, "0")}:${m.id}`, {
          ...m,
          sessionId: `legacy:${pageId}`,
        });
      }
    },

    async listChatSessions(contextKey) {
      const rows = await kv.listByPrefix<StoredSessionRecord>("chat_sessions", prefix());
      return rows
        .map((r) => r.value)
        .filter((s) => (!contextKey ? true : s.contextKey === contextKey))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },

    async loadChatSession(sessionId) {
      const rows = await kv.listByPrefix<StoredMessageRecord>(
        "chat_messages",
        `${prefix()}${sessionId}::`
      );
      return rows
        .map((r) => ({
          id: r.value.id,
          role: r.value.role,
          payloadJson: r.value.payloadJson,
          createdAt: r.value.createdAt,
        }))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },

    async saveChatSession(sessionId, contextKey, title, messages) {
      const p = `${prefix()}${sessionId}::`;
      await kv.deleteByPrefix("chat_messages", p);
      for (let i = 0; i < messages.length; i += 1) {
        const m = messages[i];
        await kv.put("chat_messages", `${p}${String(i).padStart(6, "0")}:${m.id}`, {
          ...m,
          sessionId,
        });
      }
      const existing = await kv.get<StoredSessionRecord>("chat_sessions", keyFor(sessionId));
      const now = new Date().toISOString();
      const summary: StoredSessionRecord = {
        id: sessionId,
        repoKey: getRepoKey(),
        contextKey,
        title: title.trim() || existing?.title || "Cuộc trò chuyện",
        messageCount: messages.length,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      await kv.put("chat_sessions", keyFor(sessionId), summary);
      return summary;
    },

    async deleteChatSession(sessionId) {
      await kv.delete("chat_sessions", keyFor(sessionId));
      await kv.deleteByPrefix("chat_messages", `${prefix()}${sessionId}::`);
    },

    async cacheChatDocument(input) {
      const fileId = `doc_${Date.now().toString(36)}_${newShortId()}`;
      const now = new Date().toISOString();
      const pages = input.pages ?? [];
      const totalPages = input.totalPages ?? pages.length;
      const ext = input.filename.split(".").pop()?.toLowerCase() ?? "bin";
      const meta: CachedChatFileMeta = {
        fileId,
        fileName: input.filename,
        kind: ext,
        mime: input.mimeType || "application/octet-stream",
        sizeBytes: input.bytes.byteLength,
        totalPages,
        isScanned: Boolean(input.isScanned),
        createdAt: now,
        lastAccessedAt: now,
      };
      await kv.put<CachedDocRecord>("chat_doc_cache", keyFor(fileId), {
        meta,
        bytes: input.bytes,
        pages,
      });
      const manifest = [
        `[Tệp đã lưu cache: ${meta.fileName} | fileId=${fileId} | ${totalPages} trang | ${meta.sizeBytes} bytes]`,
        pages
          .slice(0, 12)
          .map((p) => `- Trang ${p.page} (${p.label}): ${p.text.slice(0, 120).replace(/\s+/g, " ")}`)
          .join("\n"),
      ]
        .filter(Boolean)
        .join("\n");
      return { meta, manifest };
    },

    async readCachedChatFileBytes(fileId) {
      const rec = await kv.get<CachedDocRecord>("chat_doc_cache", keyFor(fileId));
      if (!rec) throw new Error(`Không tìm thấy tệp cache: ${fileId}`);
      return rec.bytes;
    },

    async getCachedDocumentRecord(fileId) {
      return kv.get<CachedDocRecord>("chat_doc_cache", keyFor(fileId));
    },

    async getChatCacheStats() {
      const rows = await kv.listByPrefix<CachedDocRecord>("chat_doc_cache", prefix());
      let totalBytes = 0;
      for (const r of rows) totalBytes += r.value.bytes.byteLength;
      return { fileCount: rows.length, totalBytes };
    },

    async clearChatCache() {
      const stats = await kv.listByPrefix<CachedDocRecord>("chat_doc_cache", prefix());
      let freedBytes = 0;
      for (const r of stats) freedBytes += r.value.bytes.byteLength;
      await kv.deleteByPrefix("chat_doc_cache", prefix());
      return { deletedCount: stats.length, freedBytes };
    },
  };
}
