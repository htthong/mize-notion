import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  resetPlatformInfoOverride,
  setPlatformInfoOverride,
  setWebRuntimeBridge,
  type WebAuthSnapshot,
  type WebRuntimeBridge,
} from "../src/client";
import { WebAuthGate } from "../components/shell/WebAuthGate";
import { buildWebShellSessionKey } from "../components/shell/WebAppHost";
import { ShellSyncBar } from "../components/shell/ShellSyncBar";
import { AiSettingsTab } from "../components/settings/AiSettingsTab";
import { GeneralSettingsTab } from "../components/settings/GeneralSettingsTab";
import { WebLogoutConfirmModal } from "../components/settings/WebLogoutConfirmModal";
import { EditorHeader } from "../components/editor/EditorHeader";
import { TreePageRow } from "../components/tree/TreePageRow";
import { Tree } from "../components/Tree";

function makeStubBridge(snapshot: WebAuthSnapshot): WebRuntimeBridge {
  return {
    getSnapshot: () => snapshot,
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
    recoverImageLoadError: async () => false,
    dispose: () => {},
  };
}

afterEach(() => {
  setWebRuntimeBridge(null);
  resetPlatformInfoOverride();
});

describe("Guest UI surfaces", () => {
  it("WebAuthGate hides Guest passcode form when guestEnabled is false/omitted and renders it when true", () => {
    const disabledHtml = renderToStaticMarkup(
      createElement(WebAuthGate, {
        snapshot: {
          status: "unauthenticated",
          guestEnabled: false,
          user: null,
          repos: [],
          selectedRepo: "",
          selectedBranch: "main",
        },
        onLogin: () => {},
        onSelectRepo: () => {},
      })
    );
    expect(disabledHtml).not.toContain("Vào chế độ Guest");
    expect(disabledHtml).not.toContain("Nhập mã trải nghiệm Guest");

    const enabledHtml = renderToStaticMarkup(
      createElement(WebAuthGate, {
        snapshot: {
          status: "unauthenticated",
          guestEnabled: true,
          user: null,
          repos: [],
          selectedRepo: "",
          selectedBranch: "main",
        },
        onLogin: () => {},
        onGuestLogin: async () => ({ ok: true }),
        onSelectRepo: () => {},
      })
    );
    expect(enabledHtml).toContain("Đăng nhập bằng GitHub");
    expect(enabledHtml).toContain("Nhập mã trải nghiệm Guest");
    expect(enabledHtml).toContain("Vào chế độ Guest");
  });

  it("WebAuthGate renders Guest-specific expiry banner when a Guest session expires or is revoked", () => {
    const expiredGuestHtml = renderToStaticMarkup(
      createElement(WebAuthGate, {
        snapshot: {
          status: "session_expired",
          authMode: "guest",
          guestEnabled: true,
          user: { login: "guest", name: "Guest" },
          repos: [],
          selectedRepo: "",
          selectedBranch: "",
        },
        onLogin: () => {},
        onGuestLogin: async () => ({ ok: true }),
        onSelectRepo: () => {},
      })
    );
    expect(expiredGuestHtml).toContain("Phiên Guest đã hết hạn");
    expect(expiredGuestHtml).toContain("Vào chế độ Guest");
  });

  it("AiSettingsTab shows hidden server-key notice on OpenCode in Guest mode without exposing or allowing deletion of server key", () => {
    setPlatformInfoOverride({ os: "windows", isMobile: false });
    setWebRuntimeBridge(
      makeStubBridge({
        status: "ready",
        authMode: "guest",
        guestEnabled: true,
        guestAi: {
          configured: true,
          defaultBaseUrl: "https://opencode.ai/zen/go/v1",
          defaultModel: "deepseek-v4.1-flash",
        },
        user: { login: "guest", name: "Guest" },
        repos: [],
        selectedRepo: "",
        selectedBranch: "",
      })
    );

    const openCodeHtml = renderToStaticMarkup(
      createElement(AiSettingsTab, {
        baseUrl: "https://opencode.ai/zen/go/v1",
        setBaseUrl: () => {},
        model: "deepseek-v4.1-flash",
        setModel: () => {},
        apiKey: "",
        setApiKey: () => {},
        keyConfigured: false,
        onDeleteKey: () => {},
        saving: false,
        inputCls: "input",
      })
    );
    expect(openCodeHtml).toContain("máy chủ");
    expect(openCodeHtml).toContain("không hiển thị trên trình duyệt");
    expect(openCodeHtml).not.toContain("Xóa key");

    const openAiHtml = renderToStaticMarkup(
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
        inputCls: "input",
      })
    );
    expect(openAiHtml).toContain("BYOK");
    expect(openAiHtml).toContain("OpenCode");

    const overrideHtml = renderToStaticMarkup(
      createElement(AiSettingsTab, {
        baseUrl: "https://opencode.ai/zen/go/v1",
        setBaseUrl: () => {},
        model: "deepseek-v4.1-flash",
        setModel: () => {},
        apiKey: "",
        setApiKey: () => {},
        keyConfigured: true,
        onDeleteKey: () => {},
        saving: false,
        inputCls: "input",
      })
    );
    expect(overrideHtml).toContain("Xóa key");
    expect(overrideHtml).not.toContain("Đang dùng OpenCode API key do máy chủ cung cấp");
    expect(overrideHtml).toContain("ghi đè");

    // Unconfigured server key (guestAi.configured = false) must not falsely claim a server OpenCode key exists
    setWebRuntimeBridge(
      makeStubBridge({
        status: "ready",
        authMode: "guest",
        guestEnabled: true,
        guestAi: {
          configured: false,
          defaultBaseUrl: "https://opencode.ai/zen/go/v1",
          defaultModel: "deepseek-v4.1-flash",
        },
        user: { login: "guest", name: "Guest" },
        repos: [],
        selectedRepo: "",
        selectedBranch: "",
      })
    );
    const noServerKeyHtml = renderToStaticMarkup(
      createElement(AiSettingsTab, {
        baseUrl: "https://opencode.ai/zen/go/v1",
        setBaseUrl: () => {},
        model: "deepseek-v4.1-flash",
        setModel: () => {},
        apiKey: "",
        setApiKey: () => {},
        keyConfigured: false,
        onDeleteKey: () => {},
        saving: false,
        inputCls: "input",
      })
    );
    expect(noServerKeyHtml).not.toContain("Key OpenCode mặc định được giữ ẩn ở máy chủ");
    expect(noServerKeyHtml).toContain("BYOK");
  });

  it("ShellSyncBar renders calm Guest indicator instead of GitHub sync status in Guest mode", () => {
    setPlatformInfoOverride({ os: "windows", isMobile: false });
    setWebRuntimeBridge(
      makeStubBridge({
        status: "ready",
        authMode: "guest",
        guestEnabled: true,
        user: { login: "guest", name: "Guest" },
        repos: [],
        selectedRepo: "",
        selectedBranch: "",
      })
    );

    const html = renderToStaticMarkup(
      createElement(ShellSyncBar, {
        onOpenSettings: () => {},
      })
    );
    expect(html).toContain("Chế độ Guest");
    expect(html).toContain("Lưu trên trình duyệt");
    expect(html).not.toContain("Kết nối GitHub");
  });

  it("WebLogoutConfirmModal adapts copy cleanly for exiting Guest mode without GitHub sync buttons", () => {
    const html = renderToStaticMarkup(
      createElement(WebLogoutConfirmModal, {
        isGuest: true,
        summary: { dirtyCount: 0, noSyncCount: 0 },
        busy: false,
        error: null,
        keepLocalCache: false,
        onToggleKeepLocalCache: () => {},
        onSyncAndLogout: () => {},
        onConfirmLogout: () => {},
        onCancel: () => {},
      })
    );
    expect(html).toContain("Thoát chế độ Guest");
    expect(html).not.toContain("Đồng bộ rồi đăng xuất");
    expect(html).not.toContain("GitHub");
  });

  it("GeneralSettingsTab shows Guest browser storage & exit controls instead of GitHub cache resync", () => {
    setPlatformInfoOverride({ os: "windows", isMobile: false });
    setWebRuntimeBridge(
      makeStubBridge({
        status: "ready",
        authMode: "guest",
        guestEnabled: true,
        user: { login: "guest", name: "Guest" },
        repos: [],
        selectedRepo: "",
        selectedBranch: "",
      })
    );

    const html = renderToStaticMarkup(
      createElement(GeneralSettingsTab, {
        dataDir: "guest://local",
        setDataDir: () => {},
        dirStatus: null,
        checkDir: async () => {},
        onStartBrowse: () => {},
        themePref: "system",
        setThemePref: () => {},
        pageWidthPref: "standard",
        setPageWidthPref: () => {},
        soundEnabled: true,
        onToggleSoundEnabled: () => {},
        inputCls: "input",
      })
    );
    expect(html).toContain("Chế độ Guest (Lưu trên trình duyệt)");
    expect(html).toContain("Xóa toàn bộ ghi chú Guest");
    expect(html).toContain("Thoát chế độ Guest");
    expect(html).not.toContain("Xóa cache &amp; tải lại từ GitHub");
  });

  it("Review Important #6: hides GitHub Sync UI on mobile Tree, EditorHeader, and TreePageRow in Guest mode", () => {
    setPlatformInfoOverride({ os: "windows", isMobile: true });
    setWebRuntimeBridge(
      makeStubBridge({
        status: "ready",
        authMode: "guest",
        guestEnabled: true,
        user: { login: "guest", name: "Guest" },
        repos: [],
        selectedRepo: "",
        selectedBranch: "",
      })
    );

    const treeHtml = renderToStaticMarkup(createElement(Tree, {}));
    expect(treeHtml).toContain("Chế độ Guest");
    expect(treeHtml).not.toContain("Chưa bật GitHub Sync");

    const editorHeaderHtml = renderToStaticMarkup(
      createElement(EditorHeader, {
        leftCollapsed: false,
        crumbs: [],
        title: "Guest Page",
        saveStatus: "saved",
        savedTimeText: "10:00",
        noSync: false,
        togglingNoSync: false,
        pageWidthPref: "standard",
        tocItems: [],
        tocOpen: false,
        onSelectCrumb: () => {},
        onToggleNoSync: () => {},
        onChangePageWidth: () => {},
        onSetTocOpen: () => {},
      })
    );
    expect(editorHeaderHtml).not.toContain("sync GitHub");
    expect(editorHeaderHtml).not.toContain("Không sync");

    const guestPage = {
      id: "g1",
      title: "Guest Row",
      parentId: "root",
      folder: "guest-row_g1",
      updated: "2026-12-18T00:00:00Z",
      linksOut: [],
    };
    const rowHtml = renderToStaticMarkup(
      createElement(TreePageRow, {
        page: guestPage,
        depth: 0,
        idx: { version: 1, updatedAt: "2026-12-18T00:00:00Z", pages: { g1: guestPage }, trash: [] },
        pages: { g1: guestPage },
        searching: false,
        queryText: "",
        collapsed: new Set<string>(),
        workspaceView: "page",
        currentId: "g1",
        menuOpen: "g1",
        renaming: null,
        draft: "",
        draggingId: null,
        dragOverId: null,
        draggingIdRef: { current: null },
        dragRafRef: { current: null },
        onSetDraggingId: () => {},
        onSetDragOverId: () => {},
        onClearDragState: () => {},
        onMovePageTo: () => {},
        onPick: () => {},
        onRowKeyDown: () => {},
        onToggleCollapse: () => {},
        onSetDraft: () => {},
        onCommitRename: () => {},
        onCancelRename: () => {},
        onStartRename: () => {},
        onSetMenuOpen: () => {},
        onCreateChild: () => {},
        onSetMoveTarget: () => {},
        onSaveAsTemplate: () => {},
        onToggleNoSync: () => {},
        onCopyId: () => {},
        onSetSoftDeleteTarget: () => {},
      })
    );
    expect(rowHtml).not.toContain("sync GitHub");
    expect(rowHtml).toContain("Copy ID");
  });

  it("Round 2 Important #1 & Minor #2: WebAppHost shell key changes on repo/branch switch and AiSettingsTab preserves Desktop copy", () => {
    const repoAKey = buildWebShellSessionKey({
      status: "ready",
      authMode: "github",
      user: { login: "htthong" },
      repos: [],
      selectedRepo: "htthong/repoA",
      selectedBranch: "main",
    });
    const repoBKey = buildWebShellSessionKey({
      status: "ready",
      authMode: "github",
      user: { login: "htthong" },
      repos: [],
      selectedRepo: "htthong/repoB",
      selectedBranch: "main",
    });
    const branchDevKey = buildWebShellSessionKey({
      status: "ready",
      authMode: "github",
      user: { login: "htthong" },
      repos: [],
      selectedRepo: "htthong/repoA",
      selectedBranch: "dev",
    });
    const guestKey = buildWebShellSessionKey({
      status: "ready",
      authMode: "guest",
      user: { login: "guest", name: "Guest" },
      repos: [],
      selectedRepo: "",
      selectedBranch: "",
    });
    expect(repoAKey).not.toBe(repoBKey);
    expect(repoAKey).not.toBe(branchDevKey);
    expect(repoAKey).not.toBe(guestKey);

    // Desktop (no webBridge) keeps OS Keychain-neutral API key label (not "trên trình duyệt")
    setWebRuntimeBridge(null);
    setPlatformInfoOverride({ os: "windows", isMobile: false });
    const desktopAiHtml = renderToStaticMarkup(
      createElement(AiSettingsTab, {
        baseUrl: "",
        setBaseUrl: () => {},
        model: "gpt-4o-mini",
        setModel: () => {},
        apiKey: "",
        setApiKey: () => {},
        keyConfigured: true,
        onDeleteKey: () => {},
        saving: false,
        inputCls: "input",
      })
    );
    expect(desktopAiHtml).toContain("đã lưu — để trống để giữ nguyên");
    expect(desktopAiHtml).not.toContain("đã lưu trên trình duyệt");
  });
});
