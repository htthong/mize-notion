import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("zustand", async () => {
  const actual = await vi.importActual<typeof import("zustand")>("zustand");
  const attach = <T,>(store: {
    getState: () => T;
    setState: unknown;
    subscribe: unknown;
    getInitialState: () => T;
  }) => {
    const hook = (selector?: (s: T) => unknown) =>
      selector ? selector(store.getState()) : store.getState();
    return Object.assign(hook, store);
  };
  const wrappedCreate = ((createState?: unknown) => {
    const createImpl = actual.create as unknown as (fn: unknown) => {
      getState: () => unknown;
      setState: unknown;
      subscribe: unknown;
      getInitialState: () => unknown;
    };
    if (!createState) return (fn: unknown) => attach(createImpl(fn));
    return attach(createImpl(createState));
  }) as unknown as typeof actual.create;
  return { ...actual, create: wrappedCreate };
});

import { Shell } from "../components/Shell";
import { AiSettingsTab } from "../components/settings/AiSettingsTab";
import { GeneralSettingsTab } from "../components/settings/GeneralSettingsTab";
import { GithubSettingsTab } from "../components/settings/GithubSettingsTab";
import { WebLogoutConfirmModal } from "../components/settings/WebLogoutConfirmModal";
import {
  resetMizeClient,
  resetPlatformInfoOverride,
  setPlatformInfoOverride,
  setWebRuntimeBridge,
} from "../src/client";

afterEach(() => {
  resetMizeClient();
  resetPlatformInfoOverride();
  setWebRuntimeBridge(null);
});

describe("responsive web shell across Desktop, Tablet, and Mobile", () => {
  it("renders quick Search and Settings controls in the Tablet web header when window controls are off", () => {
    setPlatformInfoOverride({ isMobile: false, os: "macos" });
    const html = renderToStaticMarkup(
      createElement(Shell, { initialViewport: "tablet", forceWindowControls: false })
    );
    expect(html).toContain("Mở cây trang");
    expect(html).toContain('aria-label="Tìm nhanh"');
    expect(html).toContain('aria-label="Cài đặt"');
  });

  it("renders Mobile 4-tab bottom navigation without desktop window controls on mobile web", () => {
    setPlatformInfoOverride({ isMobile: true, os: "android" });
    const html = renderToStaticMarkup(
      createElement(Shell, { initialViewport: "mobile", forceWindowControls: false })
    );
    expect(html).toContain("Điều hướng di động");
    expect(html).toContain(">Cây<");
    expect(html).toContain(">Trang<");
    expect(html).toContain(">Việc<");
    expect(html).toContain(">AI<");
  });
});

describe("Settings tabs in Web mode", () => {
  it("hides Thông báo nhắc hẹn & local dataDir in GeneralSettingsTab on Web and renders browser cache block", () => {
    setPlatformInfoOverride({ isMobile: false, os: "windows" });
    setWebRuntimeBridge({
      getSnapshot: () => ({
        status: "ready",
        user: { login: "htthong" },
        repos: [],
        selectedRepo: "htthong/mize-notes",
        selectedBranch: "main",
      }),
      subscribe: () => () => {},
      startLogin: () => {},
      loginAsGuest: async () => ({ ok: true }),
      selectRepo: async () => {},
      getLogoutSummary: async () => ({ dirtyCount: 0, noSyncCount: 0 }),
      logoutWithOptions: async () => ({ ok: true }),
      getCacheStats: async () => ({ fileCount: 12, totalBytes: 24576, dirtyCount: 0 }),
      clearCacheAndResync: async () => {},
      clearGuestData: async () => {},
      hasUnsyncedChanges: async () => false,
      isSyncing: () => false,
      recoverImageLoadError: async () => true,
      dispose: () => {},
    });

    const html = renderToStaticMarkup(
      createElement(GeneralSettingsTab, {
        dataDir: "github://htthong/mize-notes@main",
        setDataDir: () => {},
        dirStatus: null,
        checkDir: async () => {},
        onStartBrowse: () => {},
        themePref: "light",
        setThemePref: () => {},
        pageWidthPref: "standard",
        setPageWidthPref: () => {},
        soundEnabled: true,
        onToggleSoundEnabled: () => {},
        osEnabled: false,
        onToggleOsEnabled: () => {},
        minimizeToTray: false,
        onToggleMinimizeToTray: () => {},
        inputCls: "",
      })
    );

    expect(html).not.toContain("Thông báo nhắc hẹn");
    expect(html).not.toContain("Thử nhắc sau 5 giây");
    expect(html).not.toContain("Thư mục lưu ghi chú");
    expect(html).toContain("Bộ nhớ trình duyệt");
    expect(html).toContain("Xóa cache &amp; tải lại từ GitHub");
  });

  it("hides PAT paste & Device Flow in GithubSettingsTab on Web and shows GitHub App manage link", () => {
    setPlatformInfoOverride({ isMobile: false, os: "windows" });
    setWebRuntimeBridge({
      getSnapshot: () => ({
        status: "ready",
        user: { login: "htthong", name: "Thanh Thong" },
        repos: [{ fullName: "htthong/mize-notes", private: true, defaultBranch: "main", permissionsPush: true }],
        selectedRepo: "htthong/mize-notes",
        selectedBranch: "main",
        appInstallUrl: "https://github.com/settings/installations/123",
      }),
      subscribe: () => () => {},
      startLogin: () => {},
      loginAsGuest: async () => ({ ok: true }),
      selectRepo: async () => {},
      getLogoutSummary: async () => ({ dirtyCount: 2, noSyncCount: 1 }),
      logoutWithOptions: async () => ({ ok: true }),
      getCacheStats: async () => ({ fileCount: 1, totalBytes: 100, dirtyCount: 2 }),
      clearCacheAndResync: async () => {},
      clearGuestData: async () => {},
      hasUnsyncedChanges: async () => true,
      isSyncing: () => false,
      recoverImageLoadError: async () => true,
      dispose: () => {},
    });

    const html = renderToStaticMarkup(
      createElement(GithubSettingsTab, {
        syncEnabled: true,
        setSyncEnabled: () => {},
        syncRepo: "htthong/mize-notes",
        setSyncRepo: () => {},
        syncBranch: "main",
        setSyncBranch: () => {},
        syncAutoSec: "15",
        setSyncAutoSec: () => {},
        oauthClientId: "",
        setOauthClientId: () => {},
        tokenConfigured: true,
        setTokenConfigured: () => {},
        inputCls: "",
      })
    );

    expect(html).not.toContain("Dán token");
    expect(html).not.toContain("Tạo OAuth App");
    expect(html).toContain("@htthong");
    expect(html).toContain("Quản lý quyền repository trên GitHub App");
  });

  it("renders WebLogoutConfirmModal with dirty/noSync warnings, Sync & Sign Out button, and unchecked personal-device checkbox (1A)", () => {
    const html = renderToStaticMarkup(
      createElement(WebLogoutConfirmModal, {
        summary: { dirtyCount: 3, noSyncCount: 1 },
        busy: false,
        error: null,
        keepLocalCache: false,
        onToggleKeepLocalCache: () => {},
        onSyncAndLogout: () => {},
        onConfirmLogout: () => {},
        onCancel: () => {},
      })
    );

    expect(html).toContain("3 thay đổi chưa đồng bộ");
    expect(html).toContain("1 trang");
    expect(html).toContain("noSync");
    expect(html).toContain("Đồng bộ rồi đăng xuất");
    expect(html).toContain("Giữ lại cache &amp; AI key trên máy cá nhân này");
  });

  it("shows browser-local BYOK note in AiSettingsTab on Web", () => {
    setPlatformInfoOverride({ isMobile: false, os: "windows" });
    setWebRuntimeBridge({
      getSnapshot: () => ({
        status: "ready",
        user: { login: "htthong" },
        repos: [],
        selectedRepo: "htthong/mize-notes",
        selectedBranch: "main",
      }),
      subscribe: () => () => {},
      startLogin: () => {},
      loginAsGuest: async () => ({ ok: true }),
      selectRepo: async () => {},
      getLogoutSummary: async () => ({ dirtyCount: 0, noSyncCount: 0 }),
      logoutWithOptions: async () => ({ ok: true }),
      getCacheStats: async () => ({ fileCount: 0, totalBytes: 0, dirtyCount: 0 }),
      clearCacheAndResync: async () => {},
      clearGuestData: async () => {},
      hasUnsyncedChanges: async () => false,
      isSyncing: () => false,
      recoverImageLoadError: async () => true,
      dispose: () => {},
    });
    const html = renderToStaticMarkup(
      createElement(AiSettingsTab, {
        baseUrl: "",
        setBaseUrl: () => {},
        model: "gpt-4o-mini",
        setModel: () => {},
        apiKey: "",
        setApiKey: () => {},
        keyConfigured: false,
        onDeleteKey: () => {},
        saving: false,
        inputCls: "",
      })
    );
    expect(html).toContain("API key chỉ lưu trên trình duyệt này (BYOK)");
  });
});
