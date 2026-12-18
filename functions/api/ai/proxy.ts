import type { PagesHandler } from "../_lib/cfTypes";
import {
  assertMutationCsrf,
  jsonResponse,
  readSessionCookie,
  readTrimmedGuestEnv,
} from "../_lib/session";
import {
  filterAiForwardHeaders,
  isOpencodeHostname,
  validateAiProxyTargetUrl,
} from "../_lib/ssrf";

const MODELS_DEV_V2_CATALOG_URL = "https://models.dev/experimental/v2.0/api.json";

interface AiProxyRequestBody {
  targetUrl?: string;
  method?: "GET" | "POST";
  apiKey?: string;
  extraHeaders?: Record<string, string>;
  ifNoneMatch?: string;
  body?: unknown;
}

export const onRequestPost: PagesHandler = async ({ request, env }) => {
  const csrfErr = assertMutationCsrf(request);
  if (csrfErr) return csrfErr;

  const session = await readSessionCookie(request, env);
  if (!session) {
    return jsonResponse({ code: "SESSION_MISSING", error: "Not authenticated" }, 401);
  }

  let payload: AiProxyRequestBody;
  try {
    payload = (await request.json()) as AiProxyRequestBody;
  } catch {
    return jsonResponse({ error: "Invalid JSON payload" }, 400);
  }

  const method = payload.method === "GET" ? "GET" : "POST";
  const trimmedTarget = typeof payload.targetUrl === "string" ? payload.targetUrl.trim() : "";

  if (method === "GET" && trimmedTarget === MODELS_DEV_V2_CATALOG_URL) {
    const catalogHeaders = new Headers({
      Accept: "application/json",
      "User-Agent": "Mize-Notion-Web/1.0",
    });
    const rawInm = typeof payload.ifNoneMatch === "string" ? payload.ifNoneMatch.trim() : "";
    if (rawInm && rawInm.length <= 256 && !/[\r\n]/.test(rawInm)) {
      catalogHeaders.set("If-None-Match", rawInm);
    }

    let upstream: Response;
    try {
      upstream = await fetch(MODELS_DEV_V2_CATALOG_URL, {
        method: "GET",
        headers: catalogHeaders,
        redirect: "manual",
        signal: request.signal,
      });
    } catch {
      return jsonResponse({ error: "Failed to reach model capability catalog" }, 502);
    }

    const outHeaders = new Headers({
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    const etag = upstream.headers.get("ETag");
    if (etag) outHeaders.set("ETag", etag);

    // RFC 9110 §15.4.5: avoid returning HTTP 304 directly to a POST /api/ai/proxy request.
    if (upstream.status === 304) {
      outHeaders.set("Content-Type", "application/json; charset=utf-8");
      outHeaders.set("X-Upstream-Status", "304");
      return new Response(JSON.stringify({ notModified: true }), {
        status: 200,
        headers: outHeaders,
      });
    }

    if (upstream.status >= 300 && upstream.status < 400) {
      return jsonResponse({ error: "Upstream redirect is not allowed" }, 502);
    }

    const ct = upstream.headers.get("Content-Type");
    if (ct) outHeaders.set("Content-Type", ct);

    return new Response(upstream.body, {
      status: upstream.status,
      headers: outHeaders,
    });
  }

  const validated = validateAiProxyTargetUrl(trimmedTarget);
  if (!validated.ok) {
    return jsonResponse({ error: validated.reason }, 400);
  }

  const upstreamHeaders = new Headers({
    Accept: method === "POST" ? "text/event-stream, application/json" : "application/json",
    "User-Agent": "Mize-Notion-Web/1.0",
    ...filterAiForwardHeaders(payload.extraHeaders),
  });
  if (method === "POST") {
    upstreamHeaders.set("Content-Type", "application/json");
  }
  const clientApiKey = typeof payload.apiKey === "string" ? payload.apiKey.trim() : "";
  const serverGuestKey =
    !clientApiKey &&
    session.role === "guest" &&
    isOpencodeHostname(validated.url.hostname)
      ? readTrimmedGuestEnv(env).opencodeApiKey
      : "";
  const effectiveApiKey = clientApiKey || serverGuestKey;
  if (effectiveApiKey && !/[\r\n]/.test(effectiveApiKey)) {
    upstreamHeaders.set("Authorization", `Bearer ${effectiveApiKey}`);
  }

  let upstream: Response;
  try {
    upstream = await fetch(validated.url.toString(), {
      method,
      headers: upstreamHeaders,
      body: method === "POST" ? JSON.stringify(payload.body ?? {}) : undefined,
      redirect: "manual",
      signal: request.signal,
    });
  } catch {
    return jsonResponse({ error: "Failed to reach AI provider" }, 502);
  }

  if (upstream.status >= 300 && upstream.status < 400) {
    return jsonResponse({ error: "Upstream redirect is not allowed" }, 502);
  }

  const outHeaders = new Headers({
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  const ct = upstream.headers.get("Content-Type");
  if (ct) outHeaders.set("Content-Type", ct);

  return new Response(upstream.body, {
    status: upstream.status,
    headers: outHeaders,
  });
};
