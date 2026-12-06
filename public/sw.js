const CACHE_NAME = "mize-pwa-v1";
const CACHE_PREFIX = "mize-pwa-";
const MAX_ASSET_ENTRIES = 80;

const PRECACHE_URLS = [
  "/",
  "/manifest.webmanifest",
  "/favicon.svg",
  "/theme-init.js",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
];

const SHELL_STATIC_EXACT = new Set([
  "/manifest.webmanifest",
  "/favicon.svg",
  "/theme-init.js",
]);

function isNoStore(response) {
  const cc = response && response.headers && typeof response.headers.get === "function"
    ? response.headers.get("cache-control") || ""
    : "";
  return cc.toLowerCase().includes("no-store");
}

function isHtmlResponse(response) {
  const ct = response && response.headers && typeof response.headers.get === "function"
    ? response.headers.get("content-type") || ""
    : "";
  return ct.toLowerCase().includes("text/html");
}

function isCacheableBasicResponse(response) {
  return Boolean(
    response &&
      response.status === 200 &&
      response.type === "basic" &&
      !response.redirected &&
      !isNoStore(response)
  );
}

function isCacheableHtmlResponse(response) {
  return isCacheableBasicResponse(response) && isHtmlResponse(response);
}

function isCacheableAssetResponse(response) {
  return isCacheableBasicResponse(response) && !isHtmlResponse(response);
}

function extractEntryAssetsFromHtml(html) {
  const found = new Set();
  const re = /(?:src|href)=["'](\/assets\/[^"'\s?]+\.(?:js|css))["']/gi;
  let match;
  while ((match = re.exec(html)) !== null) {
    found.add(match[1]);
  }
  return Array.from(found);
}

async function matchInCurrentCache(req) {
  try {
    const cache = await caches.open(CACHE_NAME);
    return await cache.match(req);
  } catch {
    return undefined;
  }
}

async function trimAssetCache(cache) {
  try {
    const keys = await cache.keys();
    const assetKeys = keys.filter((req) => {
      try {
        return new URL(req.url).pathname.startsWith("/assets/");
      } catch {
        return false;
      }
    });
    const excess = assetKeys.length - MAX_ASSET_ENTRIES;
    if (excess > 0) {
      await Promise.all(assetKeys.slice(0, excess).map((req) => cache.delete(req)));
    }
  } catch {
    // Ignore storage/quota maintenance errors (e.g. private browsing).
  }
}

async function precacheUrl(cache, path, expectHtml) {
  const response = await fetch(path, { cache: "no-cache" });
  const valid = expectHtml
    ? isCacheableHtmlResponse(response)
    : isCacheableAssetResponse(response);
  if (!valid) return null;
  await cache.put(path, response.clone());
  return response;
}

function scheduleBackground(event, promise) {
  const safe = promise.catch(() => {
    // Cache writes are best-effort and must never break live network responses.
  });
  if (event && typeof event.waitUntil === "function") {
    event.waitUntil(safe);
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      try {
        const cache = await caches.open(CACHE_NAME);
        let entryAssets = [];

        await Promise.allSettled(
          PRECACHE_URLS.map(async (path) => {
            const expectHtml = path === "/";
            const response = await precacheUrl(cache, path, expectHtml);
            if (expectHtml && response && typeof response.text === "function") {
              try {
                const html = await response.text();
                entryAssets = extractEntryAssetsFromHtml(html);
              } catch {
                // Ignore HTML body parsing issues during best-effort precache.
              }
            }
          })
        );

        if (entryAssets.length > 0) {
          await Promise.allSettled(
            entryAssets.map((assetPath) => precacheUrl(cache, assetPath, false))
          );
          await trimAssetCache(cache);
        }
      } catch {
        // Best-effort precache; runtime navigation still works online.
      }
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .catch(() => {
        // Ignore cache cleanup errors if storage is unavailable.
      })
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (!request || request.method !== "GET") return;
  if (request.headers && typeof request.headers.has === "function" && request.headers.has("range")) {
    return;
  }

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // Never intercept cross-origin requests, /sw.js itself, or any /api routes (OAuth/GitHub/media/AI SSE).
  if (url.origin !== self.location.origin) return;
  if (url.pathname === "/sw.js" || url.pathname === "/api" || url.pathname.startsWith("/api/")) {
    return;
  }

  // 1. HTML navigations: network-first, offline fallback to cached "/".
  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(request);
          if (url.pathname === "/" && !url.search && isCacheableHtmlResponse(response)) {
            const copy = response.clone();
            scheduleBackground(
              event,
              caches.open(CACHE_NAME).then((cache) => cache.put("/", copy))
            );
          }
          return response;
        } catch (err) {
          const cached = await matchInCurrentCache("/");
          if (cached) return cached;
          throw err;
        }
      })()
    );
    return;
  }

  // 2. Content-hashed Vite bundles (/assets/*): cache-first with bounded cache eviction.
  if (url.pathname.startsWith("/assets/") && !url.search) {
    event.respondWith(
      (async () => {
        const cached = await matchInCurrentCache(request);
        if (cached) return cached;
        const response = await fetch(request);
        if (isCacheableAssetResponse(response)) {
          const copy = response.clone();
          scheduleBackground(
            event,
            caches.open(CACHE_NAME).then(async (cache) => {
              await cache.put(request, copy);
              await trimAssetCache(cache);
            })
          );
        }
        return response;
      })()
    );
    return;
  }

  // 3. Unhashed public shell assets: network-first with offline cache fallback.
  if (
    !url.search &&
    (SHELL_STATIC_EXACT.has(url.pathname) || url.pathname.startsWith("/icons/"))
  ) {
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(request);
          if (isCacheableAssetResponse(response)) {
            const copy = response.clone();
            scheduleBackground(
              event,
              caches.open(CACHE_NAME).then((cache) => cache.put(request, copy))
            );
          }
          return response;
        } catch (err) {
          const cached = await matchInCurrentCache(request);
          if (cached) return cached;
          throw err;
        }
      })()
    );
  }
});
