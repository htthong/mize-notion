import { describe, expect, it } from "vitest";
import { createMemoryKVStore } from "../src/client/web/storage/idb";
import { createWebSettingsStore } from "../src/client/web/storage/settingsStore";
import { createWorkspaceStore } from "../src/client/web/storage/workspaceStore";
import { createWebMediaManager } from "../src/client/web/media";

describe("web storage & workspace CRUD", () => {
  it("creates, updates, links, soft-deletes, restores, and permanently deletes pages", async () => {
    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");

    const root = await store.createPage("Kế hoạch Q4", "root");
    const child = await store.createPage("Thí nghiệm 1", root.id);

    await store.updatePage(root.id, {
      body: `Nội dung chính\n\n[[page:${child.id}|${child.title}]]\n`,
      icon: "lucide:layers",
      noSync: true,
    });

    const listed = await store.listPages();
    expect(listed.pages.map((p) => p.id)).toContain(root.id);
    expect(listed.pages.find((p) => p.id === root.id)?.linksOut).toEqual([child.id]);
    expect(await store.countNoSyncPages()).toBe(1);

    // Unlink child detaches it to root
    await store.updatePage(root.id, { unlinkChildId: child.id });
    const childAfter = await store.getPage(child.id);
    expect(childAfter.meta.parentId).toBe("root");

    // Soft delete moves to trash, restore brings back
    const trashed = await store.deletePage(child.id, false);
    expect("deletedFrom" in trashed).toBe(true);
    expect((await store.listPages()).trash.map((t) => t.id)).toContain(child.id);

    await store.restorePage(child.id);
    expect((await store.listPages()).pages.map((p) => p.id)).toContain(child.id);

    // Permanent delete removes completely
    await store.deletePage(child.id, true);
    expect((await store.listPages()).pages.map((p) => p.id)).not.toContain(child.id);
  });

  it("manages tasks including repeat completion, overdue rescheduling, and filtering", async () => {
    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main", {
      now: () => new Date(2026, 11, 5, 7, 0, 0, 0),
    });

    const t1 = await store.createTask({
      title: "Đọc paper sáng",
      dueDate: "2026-12-01",
      dueTime: "08:00",
      reminderAt: "2026-12-01T01:00:00.000Z",
      repeat: "daily",
      notes: "Chương 1",
    });
    expect(t1.status).toBe("todo");

    const moved = await store.rescheduleOverdueTasks("2026-12-05");
    expect(moved).toHaveLength(1);
    expect(moved[0].dueDate).toBe("2026-12-05");

    // Toggling repeating task done schedules next occurrence
    const doneTask = await store.toggleTask(t1.id, true);
    expect(doneTask.status).toBe("done");
    const allTasks = await store.listTasks();
    expect(allTasks.length).toBe(2);
    expect(allTasks.some((t) => t.status === "todo" && t.dueDate === "2026-12-06")).toBe(true);
  });

  it("persists and wipes browser-local settings and BYOK AI key cleanly", async () => {
    const mem = new Map<string, string>();
    const settings = createWebSettingsStore({
      getItem: (k) => mem.get(k) ?? null,
      setItem: (k, v) => {
        mem.set(k, v);
      },
      removeItem: (k) => {
        mem.delete(k);
      },
    });

    await settings.saveSettings({
      ai: { baseUrl: "https://openrouter.ai/api/v1", model: "claude-sonnet", apiKey: "sk-or-123" },
      sync: { repo: "htthong/mize-notes", branch: "main", autoSyncSec: 20, enabled: true },
    });
    const pub = await settings.getSettings();
    expect(pub.aiKeyConfigured).toBe(true);
    expect(pub.ai.model).toBe("claude-sonnet");
    expect(settings.getAiConfig().apiKey).toBe("sk-or-123");

    settings.clearAllWebSettings();
    expect(settings.getAiConfig().apiKey).toBe("");
    expect((await settings.getSettings()).aiKeyConfigured).toBe(false);
  });
});

describe("web media manager", () => {
  it("saves assets locally, rewrites display/stored URLs cleanly, and cleans unused media", async () => {
    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");
    const media = createWebMediaManager({
      store,
      getRepoRef: () => ({ owner: "htthong", repo: "mize-notes", branch: "main" }),
    });

    const page = await store.createPage("Thí nghiệm ảnh", "root");
    const pngBase64 = btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47));
    const saved = await media.saveMedia({
      pageId: page.id,
      filename: "loss.png",
      mime: "image/png",
      base64: pngBase64,
    });
    expect(saved.path).toMatch(/^\.\/assets\/.+\.png$/);
    const assetName = saved.path.replace("./assets/", "");

    // Display body converts ./assets/... to blob or /api/media/... and back to ./assets/...
    const rawMd = `![loss](${saved.path})`;
    const display = media.toDisplayBody(rawMd, page.id);
    expect(display).not.toContain("./assets/");
    expect(media.toStoredBody(display, page.id)).toBe(rawMd);

    // Stripping cache-busting query params from /api/media/ URLs still restores ./assets/...
    const proxyDisplay = `![loss](/api/media/htthong/mize-notes/main/pages/${page.folder}/assets/${encodeURIComponent(assetName)}?rev=2)`;
    expect(media.toStoredBody(proxyDisplay, page.id)).toBe(rawMd);

    // Unused scan finds asset before referencing in page body
    const unused = await media.scanUnusedMedia();
    expect(unused.items.some((i) => i.fileName === assetName)).toBe(true);

    // Deleting unused removes it
    const del = await media.deleteUnusedMedia([{ pageId: page.id, fileName: assetName }]);
    expect(del.deletedCount).toBe(1);
    expect((await media.scanUnusedMedia()).items).toHaveLength(0);
  });
});
