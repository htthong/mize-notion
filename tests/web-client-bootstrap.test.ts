import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { createMemoryKVStore } from "../src/client/web/storage/idb";
import { createWebClientBundle } from "../src/client/web/webClient";
import { WebAuthGate, shouldWarnBeforeUnload } from "../components/shell/WebAuthGate";

describe("WebClient assembly", () => {
  it("implements core MizeClient domains while intentionally omitting NotificationsClient (2A)", async () => {
    const bundle = createWebClientBundle({
      kv: createMemoryKVStore(),
      fetchImpl: async () => new Response(JSON.stringify({ authenticated: false }), { status: 200 }),
    });
    const { client } = bundle;

    // NotificationsClient methods must be undefined on Web (Decision 2A)
    expect(client.getNotificationSnapshot).toBeUndefined();
    expect(client.upsertReminder).toBeUndefined();
    expect(client.scheduleTestReminder).toBeUndefined();

    // Core Pages, Tasks, Media, Sync, and AI methods are wired
    expect(typeof client.listPages).toBe("function");
    expect(typeof client.createTask).toBe("function");
    expect(typeof client.saveMedia).toBe("function");
    expect(typeof client.syncNow).toBe("function");
    expect(typeof client.startAiChat).toBe("function");
    expect(typeof client.extractDocument).toBe("function");

    const created = await client.createPage("Trang Web đầu tiên", "root");
    expect(created.title).toBe("Trang Web đầu tiên");
    expect((await client.listPages()).pages).toHaveLength(1);
    bundle.dispose();
  });
});

describe("WebAuthGate paper-style states & draft-close guard", () => {
  it("renders paper-style GitHub login screen and forbidden error clearly", () => {
    const html = renderToStaticMarkup(
      createElement(WebAuthGate, {
        snapshot: {
          status: "unauthenticated",
          user: null,
          repos: [],
          selectedRepo: "",
          selectedBranch: "main",
          authError: "forbidden",
        },
        onLogin: () => {},
        onSelectRepo: () => {},
      })
    );
    expect(html).toContain("bg-white");
    expect(html).toContain("Đăng nhập bằng GitHub");
    expect(html).toContain("không được phép");
  });

  it("preserves local drafts banner on session_expired and renders repo picker on select_repo", () => {
    const expiredHtml = renderToStaticMarkup(
      createElement(WebAuthGate, {
        snapshot: {
          status: "session_expired",
          user: { login: "htthong" },
          repos: [],
          selectedRepo: "htthong/mize-notes",
          selectedBranch: "main",
        },
        onLogin: () => {},
        onSelectRepo: () => {},
      })
    );
    expect(expiredHtml).toContain("bản nháp chưa đồng bộ");
    expect(expiredHtml).toContain("Đăng nhập lại bằng GitHub");

    const pickerHtml = renderToStaticMarkup(
      createElement(WebAuthGate, {
        snapshot: {
          status: "select_repo",
          user: { login: "htthong" },
          repos: [
            { fullName: "htthong/mize-notes", private: true, defaultBranch: "main", permissionsPush: true },
          ],
          selectedRepo: "htthong/mize-notes",
          selectedBranch: "main",
          appInstallUrl: "https://github.com/settings/installations/123",
        },
        onLogin: () => {},
        onSelectRepo: () => {},
      })
    );
    expect(pickerHtml).toContain("htthong/mize-notes");
    expect(pickerHtml).toContain("Mở kho ghi chú");
  });

  it("warns on beforeunload whenever dirty changes exist or sync is active", () => {
    expect(shouldWarnBeforeUnload(0, false)).toBe(false);
    expect(shouldWarnBeforeUnload(2, false)).toBe(true);
    expect(shouldWarnBeforeUnload(0, true)).toBe(true);
  });
});
