import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  canUseCachedSession,
  dedupeMessagesById,
  deleteSession,
  deriveSessionTitle,
  formatRelativeTimeVi,
  LEGACY_STORAGE_PREFIX,
  listSessions,
  loadSessionMessages,
  saveSessionMessages,
  shouldMintFreshSessionOnSend,
  shouldSkipSessionReload,
} from "../lib/ai/chat-history";
import {
  resetMizeClient,
  setMizeClient,
  tauriClient,
  type ChatMessageRecord,
  type ChatSessionSummary,
  type ChatUiMessage,
} from "../src/client";

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

function makeMsg(id: string, role: "user" | "assistant", content: string): ChatUiMessage {
  return { id, role, content, parts: [{ type: "text", text: content }] };
}

describe("chat-history helpers", () => {
  const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;

  beforeEach(() => {
    setMizeClient({
      ...tauriClient,
      listChatSessions: undefined,
      loadChatSession: undefined,
      saveChatSession: undefined,
      deleteChatSession: undefined,
    });
    (globalThis as { localStorage?: Storage }).localStorage = makeMemoryStorage();
  });

  afterEach(() => {
    resetMizeClient();
    if (prevStorage === undefined) {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    } else {
      (globalThis as { localStorage?: Storage }).localStorage = prevStorage;
    }
  });

  it("derives concise titles from first user message and truncates long prompts", () => {
    expect(deriveSessionTitle([])).toBe("Cuộc trò chuyện mới");
    expect(
      deriveSessionTitle([
        makeMsg("m0", "assistant", "Chào bạn"),
        makeMsg("m1", "user", "  Tóm tắt   lộ trình   Q4  "),
      ])
    ).toBe("Tóm tắt lộ trình Q4");

    const longPrompt = "A".repeat(75);
    const derived = deriveSessionTitle([makeMsg("m2", "user", longPrompt)]);
    expect(derived).toBe(`${"A".repeat(60)}…`);
  });

  it("formats Vietnamese relative timestamps cleanly", () => {
    const now = new Date("2026-11-29T12:00:00Z");
    expect(formatRelativeTimeVi("2026-11-29T11:59:40Z", now)).toBe("Vừa xong");
    expect(formatRelativeTimeVi("2026-11-29T11:45:00Z", now)).toBe("15 phút trước");
    expect(formatRelativeTimeVi("2026-11-29T09:00:00Z", now)).toBe("3 giờ trước");
    expect(formatRelativeTimeVi("2026-11-28T10:00:00Z", now)).toBe("Hôm qua");
  });

  it("supports multi-session CRUD in localStorage and migrates legacy threads", async () => {
    const s1 = await saveSessionMessages("sess-a", "page-1", [
      makeMsg("u1", "user", "Hỏi phiên 1"),
      makeMsg("a1", "assistant", "Đáp 1"),
    ]);
    expect(s1?.title).toBe("Hỏi phiên 1");
    expect(s1?.messageCount).toBe(2);

    await new Promise((r) => setTimeout(r, 5));

    await saveSessionMessages("sess-b", "page-1", [makeMsg("u2", "user", "Hỏi phiên 2")]);
    await saveSessionMessages("sess-c", "page-2", [makeMsg("u3", "user", "Trang khác")]);

    const p1Sessions = await listSessions("page-1");
    expect(p1Sessions.map((s) => s.id)).toEqual(["sess-b", "sess-a"]);

    const allSessions = await listSessions(null);
    expect(allSessions).toHaveLength(3);

    const loadedA = await loadSessionMessages("sess-a");
    expect(loadedA.map((m) => m.id)).toEqual(["u1", "a1"]);

    await deleteSession("sess-a");
    expect((await listSessions("page-1")).map((s) => s.id)).toEqual(["sess-b"]);
    expect(await loadSessionMessages("sess-a")).toEqual([]);

    // Legacy v1 key migration
    globalThis.localStorage.setItem(
      `${LEGACY_STORAGE_PREFIX}page-legacy`,
      JSON.stringify([makeMsg("lu1", "user", "Lịch sử cũ")])
    );
    const migrated = await listSessions("page-legacy");
    expect(migrated).toHaveLength(1);
    expect(migrated[0].title).toBe("Lịch sử cũ");
    expect((await loadSessionMessages(migrated[0].id)).map((m) => m.id)).toEqual(["lu1"]);
  });

  it("guards against poisoned empty caches, empty reload skips, and duplicate message IDs", () => {
    expect(canUseCachedSession(undefined, 0)).toBe(false);
    expect(canUseCachedSession({ messages: [], input: "" }, 3)).toBe(false);
    expect(canUseCachedSession({ messages: [], input: "" }, 0)).toBe(true);
    expect(canUseCachedSession({ messages: [makeMsg("m1", "user", "hi")], input: "" }, 1)).toBe(true);

    expect(shouldSkipSessionReload("s1", "s1", 0, 2, false)).toBe(false);
    expect(shouldSkipSessionReload("s1", "s1", 2, 2, true)).toBe(false);
    expect(shouldSkipSessionReload("s1", "s2", 2, 2, false)).toBe(false);
    expect(shouldSkipSessionReload("s1", "s1", 2, 2, false)).toBe(true);

    expect(shouldMintFreshSessionOnSend("s1", null)).toBe(true);
    expect(shouldMintFreshSessionOnSend("s2", "s1")).toBe(true);
    expect(shouldMintFreshSessionOnSend("s2", "s2")).toBe(false);

    const deduped = dedupeMessagesById([
      makeMsg("dup", "user", "first"),
      makeMsg("dup", "assistant", "second"),
      { ...makeMsg("", "user", "empty id"), id: "" },
    ]);
    expect(new Set(deduped.map((m) => m.id)).size).toBe(3);
    expect(deduped[0].id).toBe("dup");
    expect(deduped[1].id).toBe("dup__2");
  });

  it("roundtrips chat sessions cleanly through MizeClient with deduplicated record IDs", async () => {
    const store = new Map<string, { summary: ChatSessionSummary; records: ChatMessageRecord[] }>();
    setMizeClient({
      ...tauriClient,
      listChatSessions: async (ctx) =>
        Array.from(store.values())
          .map((x) => x.summary)
          .filter((s) => (ctx ? s.contextKey === ctx : true)),
      loadChatSession: async (sid) => store.get(sid)?.records ?? [],
      saveChatSession: async (sid, contextKey, title, records) => {
        const summary: ChatSessionSummary = {
          id: sid,
          contextKey,
          title,
          messageCount: records.length,
          createdAt: "2026-11-30T00:00:00Z",
          updatedAt: "2026-11-30T00:00:01Z",
        };
        store.set(sid, { summary, records });
        return summary;
      },
      deleteChatSession: async (sid) => {
        store.delete(sid);
      },
    });

    await saveSessionMessages("sess-ipc", "page-9", [
      makeMsg("same", "user", "Câu hỏi"),
      makeMsg("same", "assistant", "Câu trả lời"),
    ]);

    const loaded = await loadSessionMessages("sess-ipc");
    expect(loaded).toHaveLength(2);
    expect(new Set(loaded.map((m) => m.id)).size).toBe(2);
    expect(loaded[1].content).toBe("Câu trả lời");

    // Read-side deduplication even when stored records already contain colliding/empty IDs
    store.set("sess-legacy-dups", {
      summary: {
        id: "sess-legacy-dups",
        contextKey: "page-9",
        title: "Old",
        messageCount: 2,
        createdAt: "2026-11-30T00:00:00Z",
        updatedAt: "2026-11-30T00:00:00Z",
      },
      records: [
        {
          id: "rec-1",
          role: "user",
          payloadJson: JSON.stringify({ role: "user", content: "One", parts: [] }),
          createdAt: "2026-11-30T00:00:00Z",
        },
        {
          id: "rec-1",
          role: "assistant",
          payloadJson: JSON.stringify({ id: "rec-1", role: "assistant", content: "Two", parts: [] }),
          createdAt: "2026-11-30T00:00:01Z",
        },
      ],
    });
    const loadedDups = await loadSessionMessages("sess-legacy-dups");
    expect(loadedDups).toHaveLength(2);
    expect(loadedDups[0].id).toBe("rec-1");
    expect(loadedDups[1].id).toBe("rec-1__2");
  });
});
