import type { StorageLike } from "../storage/settingsStore";
import type { AuthFetchFn } from "../sync/githubProxyApi";

export const MODELS_DEV_V2_CATALOG_URL = "https://models.dev/experimental/v2.0/api.json";
export const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
export const MODELS_METADATA_TTL_MS = 24 * 60 * 60 * 1000;
export const CATALOG_ERROR_COOLDOWN_MS = 5 * 60 * 1000;
export const CATALOG_FETCH_TIMEOUT_MS = 4000;
export const MODELS_METADATA_FETCH_TIMEOUT_MS = 2500;
export const CATALOG_STORAGE_KEY = "mize:web:opencode-reasoning-catalog:v1";
const CATALOG_CACHE_VERSION = 1;

export type OpenCodeProviderBucket = "opencode" | "opencode-go";

export const REASONING_EFFORT_ORDER = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type ReasoningEffort = (typeof REASONING_EFFORT_ORDER)[number];

const EFFORT_RANK: Record<ReasoningEffort, number> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

export interface ReasoningCapabilities {
  supported: boolean;
  effort: ReasoningEffort[];
  toggle?: boolean;
  defaultEffort?: ReasoningEffort;
  hasBudget?: boolean;
  requiresReasoningContent?: boolean;
}

export interface ResolvedReasoningPlan {
  candidates: ReasoningEffort[];
  requiresReasoningContent: boolean;
}

export type DowngradeOverride =
  | { kind: "maxAllowed"; effort: ReasoningEffort }
  | { kind: "omit" };

export interface CompactOpenCodeCatalog {
  version: number;
  etag?: string;
  fetchedAtMs: number;
  opencode: Record<string, ReasoningCapabilities>;
  "opencode-go": Record<string, ReasoningCapabilities>;
}

interface ModelsEndpointCacheEntry {
  fetchedAtMs: number | null;
  lastFailedAtMs: number | null;
  models: Record<string, ReasoningCapabilities>;
}

export interface OpenCodeReasoningRuntimeOptions {
  storage?: StorageLike;
  now?: () => number;
  catalogTtlMs?: number;
  modelsTtlMs?: number;
  errorCooldownMs?: number;
  catalogTimeoutMs?: number;
  modelsTimeoutMs?: number;
}

export interface OpenCodeReasoningRuntime {
  resolvePlan(input: {
    bucket: OpenCodeProviderBucket;
    baseUrl: string;
    apiKey: string;
    model: string;
    fetchAuth: AuthFetchFn;
    signal?: AbortSignal;
  }): Promise<ResolvedReasoningPlan>;
  activeEffort(
    bucket: OpenCodeProviderBucket,
    model: string,
    candidates: readonly ReasoningEffort[]
  ): ReasoningEffort | null;
  recordEffortRejection(
    bucket: OpenCodeProviderBucket,
    model: string,
    candidates: readonly ReasoningEffort[],
    failedEffort: ReasoningEffort,
    errText: string
  ): DowngradeOverride;
  ingestModelsEndpointResponse(baseUrl: string, json: unknown): void;
}

const OPENCODE_URL_RE = /(?:^|\/\/|\.)opencode\.ai(?:\/|:|$)/i;

function normalizeModelKey(model: string): string {
  return model.trim().toLowerCase();
}

function normalizeBaseUrlKey(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "").toLowerCase();
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

export function parseReasoningEffort(raw: unknown): ReasoningEffort | null {
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(EFFORT_RANK, norm)
    ? (norm as ReasoningEffort)
    : null;
}

export function isOpencodeBaseUrl(baseUrl: string): boolean {
  const trimmed = baseUrl.trim();
  if (!trimmed || !OPENCODE_URL_RE.test(trimmed)) return false;
  const schemeIdx = trimmed.indexOf("://");
  const withoutScheme = schemeIdx >= 0 ? trimmed.slice(schemeIdx + 3) : trimmed;
  const beforeQuery = withoutScheme.split(/[?#]/, 1)[0] ?? "";
  const slashIdx = beforeQuery.indexOf("/");
  const rawHost = slashIdx >= 0 ? beforeQuery.slice(0, slashIdx) : beforeQuery;
  const atIdx = rawHost.lastIndexOf("@");
  const hostNoAuth = atIdx >= 0 ? rawHost.slice(atIdx + 1) : rawHost;
  const host = (hostNoAuth.split(":", 1)[0] ?? "").trim().replace(/\.$/, "").toLowerCase();
  return host === "opencode.ai" || host.endsWith(".opencode.ai");
}

export function detectOpencodeProviderBucket(baseUrl: string): OpenCodeProviderBucket | null {
  const trimmed = baseUrl.trim();
  if (!isOpencodeBaseUrl(trimmed)) return null;

  const schemeIdx = trimmed.indexOf("://");
  const withoutScheme = schemeIdx >= 0 ? trimmed.slice(schemeIdx + 3) : trimmed;
  const beforeQuery = withoutScheme.split(/[?#]/, 1)[0] ?? "";
  const slashIdx = beforeQuery.indexOf("/");
  const rawPath = slashIdx >= 0 ? beforeQuery.slice(slashIdx + 1) : "";
  const segments = rawPath
    .split("/")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  if ((segments[0] === "zen" || segments[0] === "inference") && segments[1] === "go") {
    return "opencode-go";
  }
  return "opencode";
}

export function resolveReasoningEffortCandidates(
  caps: ReasoningCapabilities
): ReasoningEffort[] {
  if (!caps.supported) return [];
  const unique = new Set<ReasoningEffort>();
  for (const raw of caps.effort) {
    const parsed = parseReasoningEffort(raw);
    if (parsed && EFFORT_RANK[parsed] > EFFORT_RANK.none) {
      unique.add(parsed);
    }
  }
  return Array.from(unique).sort((a, b) => EFFORT_RANK[b] - EFFORT_RANK[a]);
}

export function resolveMaxReasoningEffort(
  caps: ReasoningCapabilities
): ReasoningEffort | null {
  return resolveReasoningEffortCandidates(caps)[0] ?? null;
}

export function offlineFallbackCapabilities(
  bucket: OpenCodeProviderBucket,
  model: string
): ReasoningCapabilities | null {
  const key = normalizeModelKey(model);
  if (bucket === "opencode-go" && key === "deepseek-v4.1-flash") {
    return {
      supported: true,
      effort: ["low", "medium", "high", "max"],
      requiresReasoningContent: true,
    };
  }
  if (bucket === "opencode" && key === "big-pickle") {
    return {
      supported: true,
      effort: [],
      toggle: true,
      requiresReasoningContent: false,
    };
  }
  return null;
}

function modelRequiresReasoningContentFallback(normModel: string): boolean {
  return (
    normModel.startsWith("deepseek-v4") ||
    normModel.startsWith("deepseek-r1") ||
    normModel.startsWith("deepseek-reasoner")
  );
}

function extractRequiresReasoningContent(
  modelObj: Record<string, unknown>,
  reasoningObj?: Record<string, unknown>
): boolean {
  const compat = modelObj.compat;
  if (isPlainRecord(compat) && compat.requiresReasoningContentOnAssistantMessages === true) {
    return true;
  }
  if (reasoningObj && reasoningObj.requiresReasoningContentOnAssistantMessages === true) {
    return true;
  }
  const interleaved = modelObj.interleaved;
  if (interleaved === true) return true;
  if (
    isPlainRecord(interleaved) &&
    typeof interleaved.field === "string" &&
    interleaved.field.trim().toLowerCase() === "reasoning_content"
  ) {
    return true;
  }
  return false;
}

function parseReasoningValue(
  modelObj: Record<string, unknown>,
  reasoningVal: unknown
): ReasoningCapabilities | null {
  if (typeof reasoningVal === "boolean") {
    return {
      supported: reasoningVal,
      effort: [],
      requiresReasoningContent: extractRequiresReasoningContent(modelObj),
    };
  }
  if (!isPlainRecord(reasoningVal)) return null;

  const supported = reasoningVal.supported === true;
  const effort: ReasoningEffort[] = [];
  if (Array.isArray(reasoningVal.effort)) {
    for (const item of reasoningVal.effort) {
      const parsed = parseReasoningEffort(item);
      if (parsed) effort.push(parsed);
    }
  }
  const toggle = typeof reasoningVal.toggle === "boolean" ? reasoningVal.toggle : undefined;
  const defaultEffort = parseReasoningEffort(reasoningVal.default) ?? undefined;
  const hasBudget =
    reasoningVal.budget !== undefined &&
    reasoningVal.budget !== null &&
    reasoningVal.budget !== false;

  return {
    supported,
    effort,
    ...(toggle !== undefined ? { toggle } : {}),
    ...(defaultEffort !== undefined ? { defaultEffort } : {}),
    ...(hasBudget ? { hasBudget: true } : {}),
    requiresReasoningContent: extractRequiresReasoningContent(modelObj, reasoningVal),
  };
}

function parseCatalogModelEntry(modelVal: unknown): ReasoningCapabilities {
  if (!isPlainRecord(modelVal)) {
    return { supported: false, effort: [] };
  }
  const caps = isPlainRecord(modelVal.capabilities) ? modelVal.capabilities : undefined;
  const reasoningVal =
    caps && "reasoning" in caps
      ? caps.reasoning
      : "reasoning" in modelVal
        ? modelVal.reasoning
        : undefined;
  if (reasoningVal !== undefined) {
    const parsed = parseReasoningValue(modelVal, reasoningVal);
    if (parsed) return parsed;
  }
  return {
    supported: false,
    effort: [],
    requiresReasoningContent: extractRequiresReasoningContent(modelVal),
  };
}

function parseProviderModelsMap(providerVal: unknown): Record<string, ReasoningCapabilities> {
  const out: Record<string, ReasoningCapabilities> = {};
  if (!isPlainRecord(providerVal)) return out;
  const modelsVal = providerVal.models;

  if (isPlainRecord(modelsVal)) {
    for (const [rawKey, modelVal] of Object.entries(modelsVal)) {
      const caps = parseCatalogModelEntry(modelVal);
      const normKey = normalizeModelKey(rawKey);
      if (normKey) out[normKey] = caps;
      if (isPlainRecord(modelVal) && typeof modelVal.id === "string") {
        const normId = normalizeModelKey(modelVal.id);
        if (normId && normId !== normKey) out[normId] = caps;
      }
    }
  } else if (Array.isArray(modelsVal)) {
    for (const modelVal of modelsVal) {
      if (!isPlainRecord(modelVal) || typeof modelVal.id !== "string") continue;
      const normId = normalizeModelKey(modelVal.id);
      if (normId) out[normId] = parseCatalogModelEntry(modelVal);
    }
  }
  return out;
}

export function parseModelsDevV2Catalog(
  raw: unknown,
  etag: string | undefined,
  fetchedAtMs: number
): CompactOpenCodeCatalog | null {
  if (!isPlainRecord(raw)) return null;
  if (!("opencode" in raw) && !("opencode-go" in raw)) return null;
  return {
    version: CATALOG_CACHE_VERSION,
    ...(etag ? { etag } : {}),
    fetchedAtMs,
    opencode: parseProviderModelsMap(raw.opencode),
    "opencode-go": parseProviderModelsMap(raw["opencode-go"]),
  };
}

export function parseModelsEndpointCapabilities(
  raw: unknown
): Record<string, ReasoningCapabilities> {
  const out: Record<string, ReasoningCapabilities> = {};
  if (!isPlainRecord(raw) || !Array.isArray(raw.data)) return out;
  for (const item of raw.data) {
    if (!isPlainRecord(item) || typeof item.id !== "string") continue;
    const normId = normalizeModelKey(item.id);
    if (!normId) continue;
    const caps = isPlainRecord(item.capabilities) ? item.capabilities : undefined;
    const reasoningVal =
      caps && "reasoning" in caps
        ? caps.reasoning
        : isPlainRecord(item.reasoning) || typeof item.reasoning === "boolean"
          ? item.reasoning
          : undefined;
    if (reasoningVal !== undefined) {
      const parsed = parseReasoningValue(item, reasoningVal);
      if (parsed) out[normId] = parsed;
    }
  }
  return out;
}

export function isReasoningEffort400Error(status: number, errText: string): boolean {
  if (status !== 400) return false;
  let combined = errText.toLowerCase();
  try {
    const parsed = JSON.parse(errText) as unknown;
    if (isPlainRecord(parsed) && isPlainRecord(parsed.error)) {
      const errObj = parsed.error;
      if (typeof errObj.param === "string" && errObj.param.trim().toLowerCase() === "reasoning_effort") {
        return true;
      }
      for (const field of ["message", "code", "type", "param"] as const) {
        const val = errObj[field];
        if (typeof val === "string") {
          combined += ` ${val.toLowerCase()}`;
        }
      }
    }
  } catch {
    // Plain-text 400 response body — inspect raw error text directly.
  }

  if (combined.includes("reasoning_effort") || combined.includes("reasoning effort")) {
    return true;
  }
  if (combined.includes("reasoning_content")) {
    return false;
  }
  if (!combined.includes("reasoning")) {
    return false;
  }
  return [
    "effort",
    "invalid",
    "unsupported",
    "unknown",
    "unrecognized",
    "not allowed",
    "must be one of",
    "expected one of",
    "enum",
  ].some((kw) => combined.includes(kw));
}

export function isUnsupportedEffortParameterError(errText: string): boolean {
  const lower = errText.toLowerCase();
  return [
    "unsupported parameter",
    "unknown parameter",
    "unrecognized request argument",
    "extra inputs are not permitted",
    "additional properties are not allowed",
    "does not support reasoning_effort",
    "does not support reasoning effort",
  ].some((phrase) => lower.includes(phrase));
}

function defaultStorage(): StorageLike {
  if (typeof window !== "undefined" && window.localStorage) {
    return window.localStorage;
  }
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function createAbortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(createAbortError());

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

function readPersistedCatalog(storage: StorageLike): CompactOpenCodeCatalog | null {
  try {
    const raw = storage.getItem(CATALOG_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (
      !isPlainRecord(parsed) ||
      parsed.version !== CATALOG_CACHE_VERSION ||
      typeof parsed.fetchedAtMs !== "number" ||
      !Number.isFinite(parsed.fetchedAtMs) ||
      !isPlainRecord(parsed.opencode) ||
      !isPlainRecord(parsed["opencode-go"])
    ) {
      return null;
    }
    return parsed as unknown as CompactOpenCodeCatalog;
  } catch {
    // Corrupted or unreadable localStorage entry — discard and treat as cache miss.
    return null;
  }
}

function persistCatalog(storage: StorageLike, catalog: CompactOpenCodeCatalog): void {
  try {
    storage.setItem(CATALOG_STORAGE_KEY, JSON.stringify(catalog));
  } catch {
    // Quota/private-mode storage failures degrade gracefully to in-memory cache.
  }
}

export function createOpenCodeReasoningRuntime(
  options: OpenCodeReasoningRuntimeOptions = {}
): OpenCodeReasoningRuntime {
  const storage = options.storage ?? defaultStorage();
  const now = options.now ?? (() => Date.now());
  const catalogTtlMs = options.catalogTtlMs ?? CATALOG_TTL_MS;
  const modelsTtlMs = options.modelsTtlMs ?? MODELS_METADATA_TTL_MS;
  const errorCooldownMs = options.errorCooldownMs ?? CATALOG_ERROR_COOLDOWN_MS;
  const catalogTimeoutMs = options.catalogTimeoutMs ?? CATALOG_FETCH_TIMEOUT_MS;
  const modelsTimeoutMs = options.modelsTimeoutMs ?? MODELS_METADATA_FETCH_TIMEOUT_MS;

  let storageLoaded = false;
  let cachedCatalog: CompactOpenCodeCatalog | null = null;
  let lastCatalogFailMs: number | null = null;
  let inFlightCatalogFetch: Promise<CompactOpenCodeCatalog | null> | null = null;

  const modelsCache = new Map<string, ModelsEndpointCacheEntry>();
  const inFlightModelsFetch = new Map<string, Promise<Record<string, ReasoningCapabilities>>>();
  const sessionDowngrades = new Map<string, DowngradeOverride>();

  function downgradeKey(bucket: OpenCodeProviderBucket, model: string): string {
    return `${bucket}::${normalizeModelKey(model)}`;
  }

  function loadStorageOnce(): void {
    if (storageLoaded) return;
    storageLoaded = true;
    if (!cachedCatalog) {
      cachedCatalog = readPersistedCatalog(storage);
    }
  }

  function ensureCatalogFreshShared(
    fetchAuth: AuthFetchFn
  ): Promise<CompactOpenCodeCatalog | null> {
    loadStorageOnce();
    const curNow = now();
    if (cachedCatalog && curNow - cachedCatalog.fetchedAtMs < catalogTtlMs) {
      return Promise.resolve(cachedCatalog);
    }
    if (lastCatalogFailMs !== null && curNow - lastCatalogFailMs < errorCooldownMs) {
      return Promise.resolve(cachedCatalog);
    }
    if (inFlightCatalogFetch) {
      return inFlightCatalogFetch;
    }

    const existing = cachedCatalog;
    const etagToSend = existing?.etag?.trim() || undefined;

    const shared = (async (): Promise<CompactOpenCodeCatalog | null> => {
      const internalController = new AbortController();
      const timer = setTimeout(() => internalController.abort(), catalogTimeoutMs);
      try {
        const res = await fetchAuth("/api/ai/proxy", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: internalController.signal,
          body: JSON.stringify({
            targetUrl: MODELS_DEV_V2_CATALOG_URL,
            method: "GET",
            ...(etagToSend ? { ifNoneMatch: etagToSend } : {}),
          }),
        });

        const fetchedAt = now();
        const upstreamStatus = res.headers.get("X-Upstream-Status")?.trim();
        const isNotModified = res.status === 304 || upstreamStatus === "304";
        const respEtag = res.headers.get("ETag")?.trim() || undefined;

        if (isNotModified && existing) {
          const refreshed: CompactOpenCodeCatalog = {
            ...existing,
            fetchedAtMs: fetchedAt,
            ...(respEtag ? { etag: respEtag } : {}),
          };
          cachedCatalog = refreshed;
          lastCatalogFailMs = null;
          persistCatalog(storage, refreshed);
          return refreshed;
        }

        if (!res.ok) {
          lastCatalogFailMs = fetchedAt;
          return cachedCatalog;
        }

        const json = (await res.json()) as unknown;
        const parsed = parseModelsDevV2Catalog(json, respEtag, fetchedAt);
        if (!parsed) {
          lastCatalogFailMs = fetchedAt;
          return cachedCatalog;
        }

        const shouldClearDowngrades =
          existing !== null && (!existing.etag || existing.etag !== parsed.etag);
        cachedCatalog = parsed;
        lastCatalogFailMs = null;
        if (shouldClearDowngrades) {
          sessionDowngrades.clear();
        }
        persistCatalog(storage, parsed);
        return parsed;
      } catch {
        // Network/timeout/parse failure degrades safely to stale catalog or offline preset fallback.
        lastCatalogFailMs = now();
        return cachedCatalog;
      } finally {
        clearTimeout(timer);
        inFlightCatalogFetch = null;
      }
    })();

    inFlightCatalogFetch = shared;
    return shared;
  }

  function lookupModelsEndpointShared(
    baseUrl: string,
    apiKey: string,
    fetchAuth: AuthFetchFn
  ): Promise<Record<string, ReasoningCapabilities>> {
    const baseKey = normalizeBaseUrlKey(baseUrl);
    if (!baseKey) return Promise.resolve({});

    const curNow = now();
    const existing = modelsCache.get(baseKey);
    if (existing) {
      if (existing.fetchedAtMs !== null && curNow - existing.fetchedAtMs < modelsTtlMs) {
        return Promise.resolve(existing.models);
      }
      if (existing.lastFailedAtMs !== null && curNow - existing.lastFailedAtMs < errorCooldownMs) {
        return Promise.resolve(existing.models);
      }
    }

    const active = inFlightModelsFetch.get(baseKey);
    if (active) return active;

    const cleanBase = baseUrl.trim().replace(/\/+$/, "");
    const shared = (async (): Promise<Record<string, ReasoningCapabilities>> => {
      const internalController = new AbortController();
      const timer = setTimeout(() => internalController.abort(), modelsTimeoutMs);
      try {
        const res = await fetchAuth("/api/ai/proxy", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: internalController.signal,
          body: JSON.stringify({
            targetUrl: `${cleanBase}/models`,
            method: "GET",
            apiKey: apiKey.trim(),
          }),
        });
        const attemptMs = now();
        if (!res.ok) {
          modelsCache.set(baseKey, {
            fetchedAtMs: existing?.fetchedAtMs ?? null,
            lastFailedAtMs: attemptMs,
            models: existing?.models ?? {},
          });
          return existing?.models ?? {};
        }
        const json = (await res.json()) as unknown;
        const parsed = parseModelsEndpointCapabilities(json);
        // Cache even empty capability maps so standard OpenAI /models endpoints are not re-queried every step.
        modelsCache.set(baseKey, {
          fetchedAtMs: attemptMs,
          lastFailedAtMs: null,
          models: parsed,
        });
        return parsed;
      } catch {
        // Optional /models metadata lookup failure never blocks chat; apply failure cooldown.
        modelsCache.set(baseKey, {
          fetchedAtMs: existing?.fetchedAtMs ?? null,
          lastFailedAtMs: now(),
          models: existing?.models ?? {},
        });
        return existing?.models ?? {};
      } finally {
        clearTimeout(timer);
        inFlightModelsFetch.delete(baseKey);
      }
    })();

    inFlightModelsFetch.set(baseKey, shared);
    return shared;
  }

  return {
    async resolvePlan({ bucket, baseUrl, apiKey, model, fetchAuth, signal }) {
      const normModel = normalizeModelKey(model);
      if (!normModel) {
        return { candidates: [], requiresReasoningContent: false };
      }

      const catalog = await raceWithAbort(ensureCatalogFreshShared(fetchAuth), signal);
      let resolvedCaps: ReasoningCapabilities | null = catalog?.[bucket]?.[normModel] ?? null;

      if (!resolvedCaps) {
        const endpointModels = await raceWithAbort(
          lookupModelsEndpointShared(baseUrl, apiKey, fetchAuth),
          signal
        );
        resolvedCaps = endpointModels[normModel] ?? null;
      }

      if (!resolvedCaps) {
        resolvedCaps = offlineFallbackCapabilities(bucket, normModel);
      }

      const candidates = resolvedCaps ? resolveReasoningEffortCandidates(resolvedCaps) : [];
      const requiresReasoningContent = Boolean(
        resolvedCaps &&
          (resolvedCaps.requiresReasoningContent ||
            (resolvedCaps.supported && modelRequiresReasoningContentFallback(normModel)))
      );

      return { candidates, requiresReasoningContent };
    },

    activeEffort(bucket, model, candidates) {
      if (candidates.length === 0) return null;
      const override = sessionDowngrades.get(downgradeKey(bucket, model));
      if (!override) return candidates[0] ?? null;
      if (override.kind === "omit") return null;
      const maxRank = EFFORT_RANK[override.effort];
      return candidates.find((c) => EFFORT_RANK[c] <= maxRank) ?? null;
    },

    recordEffortRejection(bucket, model, candidates, failedEffort, errText) {
      let next: DowngradeOverride;
      if (isUnsupportedEffortParameterError(errText)) {
        next = { kind: "omit" };
      } else {
        const failedRank = EFFORT_RANK[failedEffort];
        const lower = candidates.find((c) => EFFORT_RANK[c] < failedRank);
        next = lower ? { kind: "maxAllowed", effort: lower } : { kind: "omit" };
      }
      sessionDowngrades.set(downgradeKey(bucket, model), next);
      return next;
    },

    ingestModelsEndpointResponse(baseUrl, json) {
      if (detectOpencodeProviderBucket(baseUrl) === null) return;
      const baseKey = normalizeBaseUrlKey(baseUrl);
      if (!baseKey) return;
      const parsed = parseModelsEndpointCapabilities(json);
      modelsCache.set(baseKey, {
        fetchedAtMs: now(),
        lastFailedAtMs: null,
        models: parsed,
      });
    },
  };
}

let defaultRuntimeSingleton: OpenCodeReasoningRuntime | null = null;

export function getDefaultOpenCodeReasoningRuntime(): OpenCodeReasoningRuntime {
  if (!defaultRuntimeSingleton) {
    defaultRuntimeSingleton = createOpenCodeReasoningRuntime();
  }
  return defaultRuntimeSingleton;
}
