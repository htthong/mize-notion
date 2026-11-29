import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  deleteSession,
  deriveSessionTitle,
  formatRelativeTimeVi,
  LEGACY_STORAGE_PREFIX,
  listSessions,
  loadSessionMessages,
  saveSessionMessages,
} from "../lib/ai/chat-history";
import { resetMizeClient, setMizeClient, tauriClient, type ChatUiMessage } from "../src/client";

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
});
