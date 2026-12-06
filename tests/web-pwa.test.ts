import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  registerWebServiceWorker,
  shouldRegisterServiceWorker,
} from "../src/client/web/pwa";

afterEach(() => {
  vi.unstubAllGlobals();
});

const ROOT_DIR = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(ROOT_DIR, "public");

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readPngInfo(filePath: string): { width: number; height: number; colorType: number } {
  const buf = fs.readFileSync(filePath);
  expect(buf.length).toBeGreaterThan(29);
  expect(buf.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
  expect(buf.subarray(12, 16).toString("ascii")).toBe("IHDR");
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    colorType: buf.readUInt8(25),
  };
}

describe("PWA manifest and icon assets", () => {
  it("provides a valid standalone web app manifest with separated any and maskable PNG icons", () => {
    const manifestPath = path.join(PUBLIC_DIR, "manifest.webmanifest");
    expect(fs.existsSync(manifestPath)).toBe(true);

    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      id?: string;
      name?: string;
      short_name?: string;
      start_url?: string;
      scope?: string;
      display?: string;
      display_override?: string[];
      background_color?: string;
      theme_color?: string;
      icons?: Array<{ src: string; sizes: string; type: string; purpose?: string }>;
    };

    expect(manifest.id).toBe("/");
    expect(manifest.name).toBe("Mize — Local-first Notes");
    expect(manifest.short_name).toBe("Mize");
    expect(manifest.start_url).toBe("/");
    expect(manifest.scope).toBe("/");
    expect(manifest.display).toBe("standalone");
    expect(manifest.display_override).toContain("standalone");
    expect(manifest.background_color).toBe("#141416");
    expect(manifest.theme_color).toBe("#141416");

    const icons = manifest.icons ?? [];
    expect(icons.length).toBeGreaterThanOrEqual(4);

    for (const icon of icons) {
      expect(icon.type).toBe("image/png");
      // Never combine "any maskable" in a single icon entry (Chrome/MDN anti-pattern).
      expect(icon.purpose).not.toBe("any maskable");
      expect(icon.purpose).not.toBe("maskable any");
      expect(icon.src.startsWith("/icons/")).toBe(true);

      const relPath = icon.src.replace(/^\//, "");
      const absPath = path.join(PUBLIC_DIR, relPath);
      expect(fs.existsSync(absPath)).toBe(true);

      const [expectedW, expectedH] = icon.sizes.split("x").map(Number);
      const info = readPngInfo(absPath);
      expect(info.width).toBe(expectedW);
      expect(info.height).toBe(expectedH);
      if (icon.purpose === "maskable") {
        // Maskable icons must be opaque RGB (no transparent corners).
        expect(info.colorType).toBe(2);
      }
    }

    const hasIcon = (sizes: string, purpose: string) =>
      icons.some((i) => i.sizes === sizes && i.purpose === purpose);

    expect(hasIcon("192x192", "any")).toBe(true);
    expect(hasIcon("512x512", "any")).toBe(true);
    expect(hasIcon("192x192", "maskable")).toBe(true);
    expect(hasIcon("512x512", "maskable")).toBe(true);
  });

  it("provides a 180x180 opaque apple-touch-icon PNG for iOS Home Screen", () => {
    const touchIconPath = path.join(PUBLIC_DIR, "icons", "apple-touch-icon.png");
    expect(fs.existsSync(touchIconPath)).toBe(true);
    const info = readPngInfo(touchIconPath);
    expect(info.width).toBe(180);
    expect(info.height).toBe(180);
    expect(info.colorType).toBe(2);
  });
});

describe("PWA HTML metadata, theme-init sync, and Cloudflare Pages headers", () => {
  it("wires manifest, theme-color, apple/mobile PWA meta tags without inline scripts in index.html", () => {
    const html = fs.readFileSync(path.join(ROOT_DIR, "index.html"), "utf8");

    expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
    expect(html).toContain('<meta name="theme-color" content="#141416" />');
    expect(html).toContain('<meta name="mobile-web-app-capable" content="yes" />');
    expect(html).toContain('<meta name="apple-mobile-web-app-capable" content="yes" />');
    // Must stay "default" so iOS light mode keeps dark readable status bar glyphs.
    expect(html).toContain('<meta name="apple-mobile-web-app-status-bar-style" content="default" />');
    expect(html).toContain('<meta name="apple-mobile-web-app-title" content="Mize" />');
    expect(html).toContain('<link rel="apple-touch-icon" sizes="180x180" href="/icons/apple-touch-icon.png" />');
    expect(html).toContain('<link rel="icon" type="image/png" sizes="192x192" href="/icons/icon-192.png" />');
    expect(html).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg" />');

    // Enforce CSP compatibility: every <script> tag in index.html must load an external src.
    const scriptTags = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) ?? [];
    expect(scriptTags.length).toBeGreaterThan(0);
    for (const tag of scriptTags) {
      expect(tag).toMatch(/\bsrc="/i);
      const inner = tag.replace(/^<script\b[^>]*>/i, "").replace(/<\/script>$/i, "").trim();
      expect(inner).toBe("");
    }
  });

  it("synchronizes meta[name=theme-color] synchronously in public/theme-init.js even when localStorage throws", () => {
    const script = fs.readFileSync(path.join(PUBLIC_DIR, "theme-init.js"), "utf8");

    const runInit = (
      storedTheme: string | null | "throw",
      prefersDark: boolean
    ) => {
      let darkClass = false;
      let colorScheme = "";
      let metaThemeColor = "#141416";
      const sandbox = {
        localStorage: {
          getItem: (k: string) => {
            if (storedTheme === "throw") throw new Error("SecurityError");
            return k === "mize:theme" ? storedTheme : null;
          },
        },
        window: {
          matchMedia: () => ({ matches: prefersDark }),
        },
        document: {
          documentElement: {
            classList: {
              toggle: (_cls: string, force: boolean) => {
                darkClass = Boolean(force);
              },
            },
            style: {
              set colorScheme(v: string) {
                colorScheme = v;
              },
              get colorScheme() {
                return colorScheme;
              },
            },
          },
          querySelector: (sel: string) =>
            sel === 'meta[name="theme-color"]'
              ? {
                  setAttribute: (name: string, value: string) => {
                    if (name === "content") metaThemeColor = value;
                  },
                }
              : null,
        },
      };
      vm.runInNewContext(script, sandbox);
      return { darkClass, colorScheme, metaThemeColor };
    };

    expect(runInit("light", true)).toEqual({
      darkClass: false,
      colorScheme: "light",
      metaThemeColor: "#ffffff",
    });
    expect(runInit("dark", false)).toEqual({
      darkClass: true,
      colorScheme: "dark",
      metaThemeColor: "#141416",
    });
    expect(runInit(null, false)).toEqual({
      darkClass: false,
      colorScheme: "light",
      metaThemeColor: "#ffffff",
    });
    expect(runInit(null, true)).toEqual({
      darkClass: true,
      colorScheme: "dark",
      metaThemeColor: "#141416",
    });
    expect(runInit("throw", false)).toEqual({
      darkClass: false,
      colorScheme: "light",
      metaThemeColor: "#ffffff",
    });
  });

  it("configures Cloudflare Pages _headers for manifest-src CSP and no-cache on sw.js and manifest", () => {
    const headers = fs.readFileSync(path.join(PUBLIC_DIR, "_headers"), "utf8");

    expect(headers).toContain("manifest-src 'self'");
    expect(headers).toMatch(/\/sw\.js\r?\n\s+Cache-Control:\s*no-cache/);
    expect(headers).toMatch(
      /\/manifest\.webmanifest\r?\n[\s\S]*?Content-Type:\s*application\/manifest\+json;\s*charset=utf-8/
    );
    expect(headers).toMatch(
      /\/manifest\.webmanifest\r?\n[\s\S]*?Cache-Control:\s*no-cache/
    );
  });
});

interface MockSwResponse {
  status: number;
  ok: boolean;
  type: string;
  redirected: boolean;
  body: string;
  headers: {
    get: (name: string) => string | null;
  };
  text: () => Promise<string>;
  clone: () => MockSwResponse;
}

function makeSwResponse(
  body: string,
  opts: Partial<{
    status: number;
    type: string;
    redirected: boolean;
    contentType: string;
    cacheControl: string;
  }> = {}
): MockSwResponse {
  const status = opts.status ?? 200;
  const type = opts.type ?? "basic";
  const redirected = opts.redirected ?? false;
  const contentType = opts.contentType ?? "application/octet-stream";
  const cacheControl = opts.cacheControl ?? "";
  const headerMap = new Map<string, string>([
    ["content-type", contentType],
    ...(cacheControl ? ([["cache-control", cacheControl]] as Array<[string, string]>) : []),
  ]);
  const res: MockSwResponse = {
    status,
    ok: status >= 200 && status < 300,
    type,
    redirected,
    body,
    headers: {
      get: (name: string) => headerMap.get(name.toLowerCase()) ?? null,
    },
    text: async () => body,
    clone: () => makeSwResponse(body, opts),
  };
  return res;
}

const DEFAULT_HTML = [
  "<!doctype html><html><head>",
  '<script type="module" crossorigin src="/assets/index-ENTRY1.js"></script>',
  '<link rel="stylesheet" crossorigin href="/assets/index-ENTRY1.css">',
  "</head><body></body></html>",
].join("");

function createSwHarness(
  options: {
    origin?: string;
    quotaErrorOnPut?: boolean;
    quotaErrorOnOpen?: boolean;
    installFetchImpl?: (input: string) => Promise<MockSwResponse>;
  } = {}
) {
  const origin = options.origin ?? "https://mize-notion.pages.dev";
  const swPath = path.join(PUBLIC_DIR, "sw.js");
  const swCode = fs.readFileSync(swPath, "utf8");

  const stores = new Map<string, Map<string, MockSwResponse>>();
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  let skipWaitingCalled = false;
  let clientsClaimCalled = false;

  const normalizeKey = (req: string | { url: string }) => {
    const raw = typeof req === "string" ? req : req.url;
    return new URL(raw, origin).href;
  };

  const makeCache = (name: string) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const map = stores.get(name)!;
    return {
      put: async (req: string | { url: string }, res: MockSwResponse) => {
        if (options.quotaErrorOnPut) {
          throw new Error("QuotaExceededError");
        }
        map.set(normalizeKey(req), res);
      },
      match: async (req: string | { url: string }) => map.get(normalizeKey(req)),
      keys: async () => Array.from(map.keys()).map((url) => ({ url })),
      delete: async (req: string | { url: string }) => map.delete(normalizeKey(req)),
    };
  };

  const cachesApi = {
    open: async (name: string) => {
      if (options.quotaErrorOnOpen) {
        throw new Error("QuotaExceededError");
      }
      return makeCache(name);
    },
    match: async (req: string | { url: string }) => {
      const key = normalizeKey(req);
      for (const map of Array.from(stores.values())) {
        const hit = map.get(key);
        if (hit) return hit;
      }
      return undefined;
    },
    keys: async () => Array.from(stores.keys()),
    delete: async (name: string) => stores.delete(name),
  };

  const defaultInstallFetch = async (input: string): Promise<MockSwResponse> => {
    const pathname = new URL(input, origin).pathname;
    if (pathname === "/") {
      return makeSwResponse(DEFAULT_HTML, { contentType: "text/html; charset=utf-8" });
    }
    if (pathname.endsWith(".js")) {
      return makeSwResponse(`js:${pathname}`, { contentType: "application/javascript" });
    }
    if (pathname.endsWith(".css")) {
      return makeSwResponse(`css:${pathname}`, { contentType: "text/css" });
    }
    if (pathname.endsWith(".webmanifest")) {
      return makeSwResponse('{"display":"standalone"}', {
        contentType: "application/manifest+json; charset=utf-8",
      });
    }
    if (pathname.endsWith(".svg")) {
      return makeSwResponse("<svg/>", { contentType: "image/svg+xml" });
    }
    return makeSwResponse(`bin:${pathname}`, { contentType: "image/png" });
  };

  const fetchMock = vi.fn<
    (req: string | { url: string; method?: string; mode?: string }, init?: unknown) => Promise<MockSwResponse>
  >(async (req) => {
    if (typeof req === "string") {
      return (options.installFetchImpl ?? defaultInstallFetch)(req);
    }
    return defaultInstallFetch(req.url);
  });

  const selfObj = {
    location: { origin },
    addEventListener: (type: string, cb: (event: unknown) => void) => {
      const list = listeners.get(type) ?? [];
      list.push(cb);
      listeners.set(type, list);
    },
    skipWaiting: async () => {
      skipWaitingCalled = true;
    },
    clients: {
      claim: async () => {
        clientsClaimCalled = true;
      },
    },
  };

  vm.runInNewContext(swCode, {
    self: selfObj,
    caches: cachesApi,
    fetch: fetchMock,
    URL,
    Set,
    Promise,
    Array,
  });

  async function dispatchLifecycle(type: "install" | "activate") {
    const waits: Promise<unknown>[] = [];
    for (const cb of listeners.get(type) ?? []) {
      cb({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
    }
    await Promise.all(waits);
  }

  async function dispatchFetch(req: {
    url: string;
    method?: string;
    mode?: string;
    headers?: Map<string, string>;
  }) {
    let responded = false;
    let responsePromise: Promise<MockSwResponse> | null = null;
    const waits: Promise<unknown>[] = [];
    const requestObj = {
      url: req.url,
      method: req.method ?? "GET",
      mode: req.mode ?? "cors",
      headers: req.headers ?? new Map<string, string>(),
    };
    for (const cb of listeners.get("fetch") ?? []) {
      cb({
        request: requestObj,
        respondWith: (p: Promise<MockSwResponse>) => {
          responded = true;
          responsePromise = Promise.resolve(p);
        },
        waitUntil: (p: Promise<unknown>) => waits.push(p),
      });
    }
    let result: MockSwResponse | undefined;
    let error: unknown;
    if (responsePromise) {
      try {
        result = await responsePromise;
      } catch (err) {
        error = err;
      }
    }
    await Promise.all(waits);
    return { responded, result, error };
  }

  return {
    stores,
    fetchMock,
    dispatchLifecycle,
    dispatchFetch,
    get skipWaitingCalled() {
      return skipWaitingCalled;
    },
    get clientsClaimCalled() {
      return clientsClaimCalled;
    },
  };
}

describe("Web-only Service Worker registration guard", () => {
  it("only allows registration on secure production non-Tauri web runtimes", () => {
    expect(
      shouldRegisterServiceWorker({
        isProd: true,
        isTauri: false,
        isSecureContext: true,
        hasServiceWorker: true,
      })
    ).toBe(true);

    expect(
      shouldRegisterServiceWorker({
        isProd: true,
        isTauri: true,
        isSecureContext: true,
        hasServiceWorker: true,
      })
    ).toBe(false);

    expect(
      shouldRegisterServiceWorker({
        isProd: false,
        isTauri: false,
        isSecureContext: true,
        hasServiceWorker: true,
      })
    ).toBe(false);

    expect(
      shouldRegisterServiceWorker({
        isProd: true,
        isTauri: false,
        isSecureContext: false,
        hasServiceWorker: true,
      })
    ).toBe(false);

    expect(
      shouldRegisterServiceWorker({
        isProd: true,
        isTauri: false,
        isSecureContext: true,
        hasServiceWorker: false,
      })
    ).toBe(false);
  });

  it("registers /sw.js with scope / and updateViaCache none on prod web and skips Tauri", () => {
    const register = vi.fn().mockResolvedValue({});
    vi.stubGlobal("window", {
      isSecureContext: true,
      addEventListener: vi.fn(),
    });
    vi.stubGlobal("navigator", {
      serviceWorker: { register },
    });
    vi.stubGlobal("document", { readyState: "complete" });

    registerWebServiceWorker({ isProd: true });
    expect(register).toHaveBeenCalledWith("/sw.js", { scope: "/", updateViaCache: "none" });

    register.mockClear();
    vi.stubGlobal("window", {
      __TAURI_INTERNALS__: {},
      isSecureContext: true,
      addEventListener: vi.fn(),
    });
    registerWebServiceWorker({ isProd: true });
    expect(register).not.toHaveBeenCalled();
  });

  it("defers registration until window load when document is still loading and reports async and sync errors safely", async () => {
    const err = new Error("sw denied");
    const register = vi.fn().mockRejectedValue(err);
    const onError = vi.fn();
    let loadHandler: (() => void) | null = null;
    vi.stubGlobal("window", {
      isSecureContext: true,
      addEventListener: (event: string, cb: () => void) => {
        if (event === "load") loadHandler = cb;
      },
    });
    vi.stubGlobal("navigator", {
      serviceWorker: { register },
    });
    vi.stubGlobal("document", { readyState: "loading" });

    registerWebServiceWorker({ isProd: true, onError });
    expect(register).not.toHaveBeenCalled();
    expect(loadHandler).not.toBeNull();

    loadHandler!();
    await Promise.resolve();
    await Promise.resolve();
    expect(register).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(err);

    // Synchronous SecurityError thrown by restricted browser profile getter must never propagate
    const syncErr = new Error("SecurityError: serviceWorker disabled");
    const syncOnError = vi.fn();
    const restrictedNav = {};
    Object.defineProperty(restrictedNav, "serviceWorker", {
      get() {
        throw syncErr;
      },
      enumerable: true,
      configurable: true,
    });
    vi.stubGlobal("navigator", restrictedNav);
    vi.stubGlobal("document", { readyState: "complete" });

    expect(() => registerWebServiceWorker({ isProd: true, onError: syncOnError })).not.toThrow();
    expect(syncOnError).toHaveBeenCalledWith(syncErr);
  });
});

describe("public/sw.js fetch routing and cache safety", () => {
  it("precaches shell and HTML entry bundles per-URL (tolerating partial failure) and prunes only stale mize-pwa-* caches", async () => {
    const sw = createSwHarness({
      installFetchImpl: async (input) => {
        if (input === "/icons/icon-512.png") {
          throw new Error("flaky mobile icon fetch");
        }
        if (input === "/") {
          return makeSwResponse(DEFAULT_HTML, { contentType: "text/html; charset=utf-8" });
        }
        if (input.endsWith(".js")) {
          return makeSwResponse("entry-js", { contentType: "application/javascript" });
        }
        if (input.endsWith(".css")) {
          return makeSwResponse("entry-css", { contentType: "text/css" });
        }
        return makeSwResponse(`ok:${input}`, { contentType: "application/octet-stream" });
      },
    });
    sw.stores.set(
      "mize-pwa-v0",
      new Map([["https://mize-notion.pages.dev/", makeSwResponse("old", { contentType: "text/html" })]])
    );
    sw.stores.set(
      "other-app-cache",
      new Map([["https://mize-notion.pages.dev/x", makeSwResponse("keep")]])
    );

    await sw.dispatchLifecycle("install");
    expect(sw.skipWaitingCalled).toBe(true);
    const cur = sw.stores.get("mize-pwa-v1");
    expect(cur?.has("https://mize-notion.pages.dev/")).toBe(true);
    expect(cur?.has("https://mize-notion.pages.dev/manifest.webmanifest")).toBe(true);
    expect(cur?.has("https://mize-notion.pages.dev/icons/icon-512.png")).toBe(false);
    // Entry bundles parsed from "/" HTML are precached for visit #1 offline boot
    expect(cur?.has("https://mize-notion.pages.dev/assets/index-ENTRY1.js")).toBe(true);
    expect(cur?.has("https://mize-notion.pages.dev/assets/index-ENTRY1.css")).toBe(true);

    await sw.dispatchLifecycle("activate");
    expect(sw.clientsClaimCalled).toBe(true);
    expect(sw.stores.has("mize-pwa-v0")).toBe(false);
    expect(sw.stores.has("mize-pwa-v1")).toBe(true);
    expect(sw.stores.has("other-app-cache")).toBe(true);
  });

  it("never intercepts /api, /api/*, OAuth routes, POST, Range, cross-origin, or /sw.js", async () => {
    const sw = createSwHarness();
    await sw.dispatchLifecycle("install");
    sw.fetchMock.mockClear();

    const bypassCases = [
      { url: "https://mize-notion.pages.dev/api", mode: "navigate" },
      { url: "https://mize-notion.pages.dev/api/auth/login", mode: "navigate" },
      { url: "https://mize-notion.pages.dev/api/auth/callback?code=123", mode: "navigate" },
      { url: "https://mize-notion.pages.dev/api/auth/me" },
      { url: "https://mize-notion.pages.dev/api/github/repos/u/r" },
      { url: "https://mize-notion.pages.dev/api/media/u/r/main/pages/p/assets/a.png" },
      { url: "https://mize-notion.pages.dev/api/ai/proxy", method: "POST" },
      { url: "https://mize-notion.pages.dev/sw.js" },
      { url: "https://github.com/login/oauth/authorize", mode: "navigate" },
      { url: "https://mize-notion.pages.dev/assets/x.js", method: "POST" },
      {
        url: "https://mize-notion.pages.dev/assets/video-or-chunk.bin",
        headers: new Map([["range", "bytes=0-1023"]]),
      },
    ];

    for (const c of bypassCases) {
      const res = await sw.dispatchFetch(c);
      expect(res.responded).toBe(false);
    }
    expect(sw.fetchMock).not.toHaveBeenCalled();
  });

  it("uses network-first for navigations, avoids caching query/error/no-store/redirected responses, and falls back to scoped cache offline", async () => {
    const sw = createSwHarness();
    await sw.dispatchLifecycle("install");
    sw.fetchMock.mockClear();

    // Clean root HTML navigation updates cached "/"
    sw.fetchMock.mockResolvedValueOnce(
      makeSwResponse("fresh-shell-v2", { contentType: "text/html; charset=utf-8" })
    );
    const onlineRoot = await sw.dispatchFetch({
      url: "https://mize-notion.pages.dev/",
      mode: "navigate",
    });
    expect(onlineRoot.responded).toBe(true);
    expect(onlineRoot.result?.body).toBe("fresh-shell-v2");
    expect(sw.stores.get("mize-pwa-v1")?.get("https://mize-notion.pages.dev/")?.body).toBe(
      "fresh-shell-v2"
    );

    // OAuth error query navigation must NOT overwrite cached "/"
    sw.fetchMock.mockResolvedValueOnce(
      makeSwResponse("auth-error-page", { contentType: "text/html" })
    );
    const authErrNav = await sw.dispatchFetch({
      url: "https://mize-notion.pages.dev/?auth_error=forbidden",
      mode: "navigate",
    });
    expect(authErrNav.result?.body).toBe("auth-error-page");
    expect(sw.stores.get("mize-pwa-v1")?.get("https://mize-notion.pages.dev/")?.body).toBe(
      "fresh-shell-v2"
    );

    // Server 500, no-store, redirected, or non-HTML responses must NOT overwrite cached "/"
    sw.fetchMock.mockResolvedValueOnce(
      makeSwResponse("server-error", { status: 500, contentType: "text/html" })
    );
    await sw.dispatchFetch({ url: "https://mize-notion.pages.dev/", mode: "navigate" });
    sw.fetchMock.mockResolvedValueOnce(
      makeSwResponse("no-store-html", {
        contentType: "text/html",
        cacheControl: "no-store",
      })
    );
    await sw.dispatchFetch({ url: "https://mize-notion.pages.dev/", mode: "navigate" });
    sw.fetchMock.mockResolvedValueOnce(
      makeSwResponse("redirected-html", {
        contentType: "text/html",
        redirected: true,
      })
    );
    await sw.dispatchFetch({ url: "https://mize-notion.pages.dev/", mode: "navigate" });
    expect(sw.stores.get("mize-pwa-v1")?.get("https://mize-notion.pages.dev/")?.body).toBe(
      "fresh-shell-v2"
    );

    // Offline navigation falls back cleanly to cached "/" from CACHE_NAME only
    sw.fetchMock.mockRejectedValueOnce(new Error("offline"));
    const offlineNav = await sw.dispatchFetch({
      url: "https://mize-notion.pages.dev/",
      mode: "navigate",
    });
    expect(offlineNav.result?.body).toBe("fresh-shell-v2");
  });

  it("rejects Cloudflare SPA 200 text/html fallback, opaque, redirected, and no-store responses from /assets/* and shell caches", async () => {
    const sw = createSwHarness();
    await sw.dispatchLifecycle("install");
    sw.fetchMock.mockClear();

    // Missing old chunk -> Cloudflare Pages SPA returns 200 OK text/html: must NOT be cached!
    const oldChunkUrl = "https://mize-notion.pages.dev/assets/CalendarView-OLD.js";
    sw.fetchMock.mockResolvedValueOnce(
      makeSwResponse("<!doctype html><html>spa fallback</html>", {
        contentType: "text/html; charset=utf-8",
      })
    );
    const spaFallback = await sw.dispatchFetch({ url: oldChunkUrl });
    expect(spaFallback.result?.status).toBe(200);
    expect(sw.stores.get("mize-pwa-v1")?.has(oldChunkUrl)).toBe(false);

    // Opaque / redirected / no-store asset responses must NOT be cached
    const opaqueUrl = "https://mize-notion.pages.dev/assets/opaque.js";
    sw.fetchMock.mockResolvedValueOnce(
      makeSwResponse("x", { type: "opaque", contentType: "application/javascript" })
    );
    await sw.dispatchFetch({ url: opaqueUrl });
    expect(sw.stores.get("mize-pwa-v1")?.has(opaqueUrl)).toBe(false);

    const noStoreUrl = "https://mize-notion.pages.dev/assets/nostore.js";
    sw.fetchMock.mockResolvedValueOnce(
      makeSwResponse("x", {
        contentType: "application/javascript",
        cacheControl: "private, no-store",
      })
    );
    await sw.dispatchFetch({ url: noStoreUrl });
    expect(sw.stores.get("mize-pwa-v1")?.has(noStoreUrl)).toBe(false);

    // HTML fallback for an unhashed shell asset must NOT overwrite cached manifest
    const originalManifest = sw.stores
      .get("mize-pwa-v1")
      ?.get("https://mize-notion.pages.dev/manifest.webmanifest")?.body;
    sw.fetchMock.mockResolvedValueOnce(
      makeSwResponse("<html>fallback</html>", { contentType: "text/html" })
    );
    await sw.dispatchFetch({ url: "https://mize-notion.pages.dev/manifest.webmanifest" });
    expect(
      sw.stores.get("mize-pwa-v1")?.get("https://mize-notion.pages.dev/manifest.webmanifest")?.body
    ).toBe(originalManifest);
  });

  it("caches hashed /assets/* cache-first, trims excess assets without deleting shell entries, and never returns HTML on offline miss", async () => {
    const sw = createSwHarness();
    await sw.dispatchLifecycle("install");
    sw.fetchMock.mockClear();

    const assetUrl = "https://mize-notion.pages.dev/assets/index-ABC123.js";
    sw.fetchMock.mockResolvedValueOnce(
      makeSwResponse("console.log('ok')", { contentType: "application/javascript" })
    );

    const first = await sw.dispatchFetch({ url: assetUrl });
    expect(first.responded).toBe(true);
    expect(first.result?.body).toBe("console.log('ok')");
    expect(sw.fetchMock).toHaveBeenCalledTimes(1);

    // Second fetch served straight from cache without hitting network
    const second = await sw.dispatchFetch({ url: assetUrl });
    expect(second.result?.body).toBe("console.log('ok')");
    expect(sw.fetchMock).toHaveBeenCalledTimes(1);

    // Uncached chunk while offline must reject (NOT fall back to cached "/" HTML)
    sw.fetchMock.mockRejectedValueOnce(new Error("offline"));
    const miss = await sw.dispatchFetch({
      url: "https://mize-notion.pages.dev/assets/missing-chunk.js",
    });
    expect(miss.responded).toBe(true);
    expect(miss.result).toBeUndefined();
    expect(miss.error).toBeInstanceOf(Error);

    // Bounded cache eviction keeps /assets/* entries <= 80 AND preserves "/" and shell entries
    for (let i = 0; i < 85; i += 1) {
      sw.fetchMock.mockResolvedValueOnce(
        makeSwResponse(`chunk-${i}`, { contentType: "application/javascript" })
      );
      await sw.dispatchFetch({
        url: `https://mize-notion.pages.dev/assets/chunk-${i}.js`,
      });
    }
    const curCache = sw.stores.get("mize-pwa-v1");
    const cachedAssets = Array.from(curCache?.keys() ?? []).filter((k) =>
      new URL(k).pathname.startsWith("/assets/")
    );
    expect(cachedAssets.length).toBeLessThanOrEqual(80);
    expect(curCache?.has("https://mize-notion.pages.dev/")).toBe(true);
    expect(curCache?.has("https://mize-notion.pages.dev/manifest.webmanifest")).toBe(true);
    expect(curCache?.has("https://mize-notion.pages.dev/theme-init.js")).toBe(true);
  });

  it("scopes offline lookups to CACHE_NAME and survives CacheStorage QuotaExceededError during live requests", async () => {
    const sw = createSwHarness();
    sw.stores.set(
      "stale-unrelated-cache",
      new Map([
        [
          "https://mize-notion.pages.dev/assets/poison.js",
          makeSwResponse("stale-other-bucket", { contentType: "application/javascript" }),
        ],
      ])
    );
    sw.fetchMock.mockResolvedValueOnce(
      makeSwResponse("fresh-from-network", { contentType: "application/javascript" })
    );
    const scoped = await sw.dispatchFetch({
      url: "https://mize-notion.pages.dev/assets/poison.js",
    });
    expect(scoped.result?.body).toBe("fresh-from-network");

    // QuotaExceededError on cache.put must never break live online responses
    const quotaSw = createSwHarness({ quotaErrorOnPut: true });
    quotaSw.fetchMock.mockResolvedValueOnce(
      makeSwResponse("live-html", { contentType: "text/html" })
    );
    const liveNav = await quotaSw.dispatchFetch({
      url: "https://mize-notion.pages.dev/",
      mode: "navigate",
    });
    expect(liveNav.error).toBeUndefined();
    expect(liveNav.result?.body).toBe("live-html");

    quotaSw.fetchMock.mockResolvedValueOnce(
      makeSwResponse("live-js", { contentType: "application/javascript" })
    );
    const liveAsset = await quotaSw.dispatchFetch({
      url: "https://mize-notion.pages.dev/assets/live.js",
    });
    expect(liveAsset.error).toBeUndefined();
    expect(liveAsset.result?.body).toBe("live-js");
  });

  it("uses network-first with offline fallback for unhashed public shell files", async () => {
    const sw = createSwHarness();
    await sw.dispatchLifecycle("install");
    sw.fetchMock.mockClear();

    sw.fetchMock.mockResolvedValueOnce(
      makeSwResponse('{"display":"standalone","updated":true}', {
        contentType: "application/manifest+json; charset=utf-8",
      })
    );
    const fresh = await sw.dispatchFetch({
      url: "https://mize-notion.pages.dev/manifest.webmanifest",
    });
    expect(fresh.result?.body).toBe('{"display":"standalone","updated":true}');

    sw.fetchMock.mockRejectedValueOnce(new Error("offline"));
    const fallback = await sw.dispatchFetch({
      url: "https://mize-notion.pages.dev/manifest.webmanifest",
    });
    expect(fallback.result?.body).toBe('{"display":"standalone","updated":true}');
  });
});
