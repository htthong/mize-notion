import fs from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const windowMocks = vi.hoisted(() => ({
  isMaximized: vi.fn(async () => false),
  minimize: vi.fn(async () => {}),
  toggleMaximize: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
  onResized: vi.fn(async () => () => {}),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => windowMocks,
}));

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
    if (!createState) {
      return (fn: unknown) => attach(createImpl(fn));
    }
    return attach(createImpl(createState));
  }) as unknown as typeof actual.create;
  return {
    ...actual,
    create: wrappedCreate,
  };
});

import { Shell } from "../components/Shell";
import { WindowControls } from "../components/WindowControls";
import { createTauriWindowActions } from "../src/client";
import {
  buildPlatformCapabilities,
  detectMobileUserAgent,
  getActivePlatformInfo,
  resetPlatformInfoOverride,
  setPlatformInfoOverride,
} from "../src/client";
import { CalendarView } from "../components/tasks/CalendarView";
import { TodayView } from "../components/tasks/TodayView";
import type { PageMeta } from "../lib/pages/types";
import { useNotifications } from "../store/useNotifications";
import { usePages } from "../store/usePages";
import { useTasks } from "../store/useTasks";
import { useWorkspaceView } from "../store/useWorkspaceView";

const ROOT_DIR = path.resolve(__dirname, "..");

function makePage(id: string, title: string): PageMeta {
  return {
    id,
    title,
    folder: `${id}_folder`,
    parentId: "",
    updated: "2026-12-01T00:00:00.000Z",
    linksOut: [],
    noSync: false,
  };
}

function countWindowControlGroups(html: string): number {
  return (html.match(/data-mize-window-controls/g) ?? []).length;
}

afterEach(() => {
  vi.clearAllMocks();
  resetPlatformInfoOverride();
  usePages.setState({ pages: {}, currentId: null });
  useTasks.setState({ tasks: [], error: null, loading: false });
  useWorkspaceView.setState({ view: "page", focusedTaskId: null });
  useNotifications.setState({ unread: [], history: [], aiPreviewDismissed: false });
});

describe("WindowControls component & Tauri actions", () => {
  it("renders empty string in non-Tauri Node environment by default", () => {
    const html = renderToStaticMarkup(createElement(WindowControls));
    expect(html).toBe("");
  });

  it("renders all three window control buttons, optional divider, and zero drag regions inside controls", () => {
    const withoutDivider = renderToStaticMarkup(
      createElement(WindowControls, { forceShow: true })
    );
    expect(countWindowControlGroups(withoutDivider)).toBe(1);
    expect(withoutDivider).toContain('aria-label="Thu nhỏ cửa sổ"');
    expect(withoutDivider).toContain('aria-label="Phóng to cửa sổ"');
    expect(withoutDivider).toContain('aria-label="Đóng cửa sổ"');
    expect(withoutDivider).not.toContain("data-tauri-drag-region");
    expect(withoutDivider).not.toContain("h-4 w-px");

    const withDivider = renderToStaticMarkup(
      createElement(WindowControls, { forceShow: true, showDivider: true })
    );
    expect(withDivider).toContain("h-4 w-px");
    expect(withDivider).not.toContain("data-tauri-drag-region");
  });

  it("delegates minimize, toggleMaximize, close, isMaximized, and onResized to Tauri window", async () => {
    const actions = createTauriWindowActions();
    await actions.isMaximized();
    await actions.minimize();
    await actions.toggleMaximize();
    await actions.close();
    const unlisten = await actions.onResized(() => {});
    unlisten();

    expect(windowMocks.isMaximized).toHaveBeenCalledTimes(1);
    expect(windowMocks.minimize).toHaveBeenCalledTimes(1);
    expect(windowMocks.toggleMaximize).toHaveBeenCalledTimes(1);
    expect(windowMocks.close).toHaveBeenCalledTimes(1);
    expect(windowMocks.onResized).toHaveBeenCalledTimes(1);
  });
});

describe("Shell & view headers window controls integration", () => {
  it("renders zero window control groups in Node when forceWindowControls is unset", () => {
    usePages.setState({
      pages: { p1: makePage("p1", "Trang test") },
      currentId: "p1",
    });

    for (const view of ["page", "today", "calendar"] as const) {
      useWorkspaceView.setState({ view });
      expect(
        countWindowControlGroups(
          renderToStaticMarkup(
            createElement(Shell, { initialViewport: "desktop", initialLeftOpen: true })
          )
        )
      ).toBe(0);
      expect(
        countWindowControlGroups(
          renderToStaticMarkup(
            createElement(Shell, { initialViewport: "desktop", initialLeftOpen: false })
          )
        )
      ).toBe(0);
      expect(
        countWindowControlGroups(
          renderToStaticMarkup(createElement(Shell, { initialViewport: "tablet" }))
        )
      ).toBe(0);
      expect(
        countWindowControlGroups(
          renderToStaticMarkup(
            createElement(Shell, { initialViewport: "mobile", initialMobileTab: "page" })
          )
        )
      ).toBe(0);
    }
  });

  it("renders exactly one window control group and drag regions when forceWindowControls is enabled across all views & viewports", () => {
    usePages.setState({
      pages: { p1: makePage("p1", "Trang test") },
      currentId: "p1",
    });

    for (const view of ["page", "today", "calendar"] as const) {
      useWorkspaceView.setState({ view });

      for (const html of [
        renderToStaticMarkup(
          createElement(Shell, {
            initialViewport: "desktop",
            initialLeftOpen: true,
            forceWindowControls: true,
          })
        ),
        renderToStaticMarkup(
          createElement(Shell, {
            initialViewport: "desktop",
            initialLeftOpen: false,
            forceWindowControls: true,
          })
        ),
        renderToStaticMarkup(
          createElement(Shell, {
            initialViewport: "tablet",
            forceWindowControls: true,
          })
        ),
        renderToStaticMarkup(
          createElement(Shell, {
            initialViewport: "mobile",
            initialMobileTab: "page",
            forceWindowControls: true,
          })
        ),
        renderToStaticMarkup(
          createElement(Shell, {
            initialViewport: "mobile",
            initialMobileTab: "tree",
            forceWindowControls: true,
          })
        ),
        renderToStaticMarkup(
          createElement(Shell, {
            initialViewport: "mobile",
            initialMobileTab: "ai",
            forceWindowControls: true,
          })
        ),
      ]) {
        expect(countWindowControlGroups(html)).toBe(1);
        expect(html).toContain("data-tauri-drag-region");
      }
    }

    // Empty welcome state (no page selected) with sidebar open and collapsed
    usePages.setState({ pages: {}, currentId: null });
    useWorkspaceView.setState({ view: "page" });
    for (const initialLeftOpen of [true, false]) {
      const html = renderToStaticMarkup(
        createElement(Shell, {
          initialViewport: "desktop",
          initialLeftOpen,
          forceWindowControls: true,
        })
      );
      expect(countWindowControlGroups(html)).toBe(1);
      expect(html).toContain("data-tauri-drag-region");
    }
  });

  it("renders drag region and optional windowControls slot inside TodayView and CalendarView headers", () => {
    const todayHtml = renderToStaticMarkup(
      createElement(TodayView, {
        windowControls: createElement(WindowControls, { forceShow: true }),
      })
    );
    expect(countWindowControlGroups(todayHtml)).toBe(1);
    expect(todayHtml).toContain("data-tauri-drag-region");
    expect(todayHtml).toContain("pl-4 pr-0");

    const calHtml = renderToStaticMarkup(
      createElement(CalendarView, {
        windowControls: createElement(WindowControls, { forceShow: true, showDivider: true }),
      })
    );
    expect(countWindowControlGroups(calHtml)).toBe(1);
    expect(calHtml).toContain("data-tauri-drag-region");
    expect(calHtml).toContain("pl-4 pr-0");
  });
});

describe("Desktop Tauri config, icons, capabilities & web favicon", () => {
  it("configures frameless main window and valid bundle icon paths in src-tauri/tauri.conf.json", () => {
    const confPath = path.join(ROOT_DIR, "src-tauri", "tauri.conf.json");
    const conf = JSON.parse(fs.readFileSync(confPath, "utf8")) as {
      app: { windows: Array<Record<string, unknown>> };
      bundle: { icon: string[] };
    };

    const mainWin = conf.app.windows[0];
    expect(mainWin.label).toBe("main");
    expect(mainWin.decorations).toBe(false);
    expect(mainWin.shadow).toBe(true);
    expect(typeof mainWin.title).toBe("string");

    expect(Array.isArray(conf.bundle.icon)).toBe(true);
    expect(conf.bundle.icon.length).toBeGreaterThanOrEqual(3);
    for (const rel of conf.bundle.icon) {
      const fullPath = path.join(ROOT_DIR, "src-tauri", rel);
      expect(fs.existsSync(fullPath)).toBe(true);
      expect(fs.statSync(fullPath).size).toBeGreaterThan(200);
    }
  });

  it("grants required Tauri v2 window permissions in src-tauri/capabilities/default.json", () => {
    const capPath = path.join(ROOT_DIR, "src-tauri", "capabilities", "default.json");
    const cap = JSON.parse(fs.readFileSync(capPath, "utf8")) as {
      platforms?: string[];
      permissions: string[];
    };

    expect(cap.platforms).toEqual(["linux", "macOS", "windows"]);

    for (const perm of [
      "core:default",
      "dialog:default",
      "opener:default",
      "notification:default",
      "core:window:allow-minimize",
      "core:window:allow-maximize",
      "core:window:allow-unmaximize",
      "core:window:allow-toggle-maximize",
      "core:window:allow-close",
      "core:window:allow-start-dragging",
    ]) {
      expect(cap.permissions).toContain(perm);
    }
  });

  it("configures mobile capability and Android minSdkVersion >= 26", () => {
    const mobileCapPath = path.join(ROOT_DIR, "src-tauri", "capabilities", "mobile.json");
    expect(fs.existsSync(mobileCapPath)).toBe(true);
    const mobileCap = JSON.parse(fs.readFileSync(mobileCapPath, "utf8")) as {
      platforms: string[];
      permissions: string[];
    };
    expect(mobileCap.platforms).toEqual(["android", "iOS"]);
    for (const perm of ["core:default", "opener:default", "notification:default"]) {
      expect(mobileCap.permissions).toContain(perm);
    }

    const androidConfPath = path.join(ROOT_DIR, "src-tauri", "tauri.android.conf.json");
    expect(fs.existsSync(androidConfPath)).toBe(true);
    const androidConf = JSON.parse(fs.readFileSync(androidConfPath, "utf8")) as {
      bundle?: { android?: { minSdkVersion?: number } };
    };
    expect(androidConf.bundle?.android?.minSdkVersion).toBeGreaterThanOrEqual(26);
  });

  it("ships unified M favicon in public/favicon.svg and viewport-fit=cover in index.html", () => {
    const svgPath = path.join(ROOT_DIR, "public", "favicon.svg");
    const htmlPath = path.join(ROOT_DIR, "index.html");
    expect(fs.existsSync(svgPath)).toBe(true);
    const svg = fs.readFileSync(svgPath, "utf8");
    expect(svg).toContain("#18181b");
    expect(svg).toContain("<polygon");

    const indexHtml = fs.readFileSync(htmlPath, "utf8");
    expect(indexHtml).toContain('href="/favicon.svg"');
    expect(indexHtml).toContain("viewport-fit=cover");
  });
});

describe("Platform capabilities & mobile WindowControls guard", () => {
  it("detects mobile vs desktop user agents and disables desktop-only capabilities on Android/iOS", () => {
    const androidInfo = detectMobileUserAgent(
      "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36"
    );
    expect(androidInfo).toEqual({ isMobile: true, os: "android" });

    const iosInfo = detectMobileUserAgent(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148"
    );
    expect(iosInfo).toEqual({ isMobile: true, os: "ios" });

    const desktopInfo = detectMobileUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36"
    );
    expect(desktopInfo).toEqual({ isMobile: false, os: "windows" });

    const androidCaps = buildPlatformCapabilities(androidInfo, true);
    expect(androidCaps.supportsWindowControls).toBe(false);
    expect(androidCaps.supportsTray).toBe(false);
    expect(androidCaps.supportsCustomDataDir).toBe(false);
    expect(androidCaps.supportsScreenCapture).toBe(false);
    expect(androidCaps.supportsPageWidthPref).toBe(false);

    const iosCaps = buildPlatformCapabilities(iosInfo, true);
    expect(iosCaps.supportsWindowControls).toBe(false);
    expect(iosCaps.supportsTray).toBe(false);
    expect(iosCaps.supportsCustomDataDir).toBe(false);
    expect(iosCaps.supportsScreenCapture).toBe(false);

    const desktopCaps = buildPlatformCapabilities(desktopInfo, true);
    expect(desktopCaps.supportsWindowControls).toBe(true);
    expect(desktopCaps.supportsTray).toBe(true);
    expect(desktopCaps.supportsCustomDataDir).toBe(true);
    expect(desktopCaps.supportsScreenCapture).toBe(true);
    expect(desktopCaps.supportsPageWidthPref).toBe(true);
  });

  it("renders nothing from WindowControls on mobile even inside Tauri runtime", () => {
    const hadWindow = "window" in globalThis;
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = { __TAURI_INTERNALS__: {} };

    try {
      setPlatformInfoOverride({ isMobile: false, os: "windows" });
      const desktopHtml = renderToStaticMarkup(createElement(WindowControls));
      expect(countWindowControlGroups(desktopHtml)).toBe(1);

      setPlatformInfoOverride({ isMobile: true, os: "android" });
      const mobileHtml = renderToStaticMarkup(createElement(WindowControls));
      expect(mobileHtml).toBe("");
    } finally {
      resetPlatformInfoOverride();
      if (hadWindow) {
        (globalThis as { window?: unknown }).window = prevWindow;
      } else {
        delete (globalThis as { window?: unknown }).window;
      }
    }
  });

  it("applies runtime platform override via getActivePlatformInfo and resets cleanly", () => {
    try {
      setPlatformInfoOverride({ isMobile: true, os: "ios" });
      expect(getActivePlatformInfo()).toEqual({ isMobile: true, os: "ios" });

      resetPlatformInfoOverride();
      expect(getActivePlatformInfo().isMobile).toBe(false);
    } finally {
      resetPlatformInfoOverride();
    }
  });
});
