import type { PagesHandler } from "../_lib/cfTypes";
import { assertMutationCsrf, jsonResponse, readSessionCookie } from "../_lib/session";
import { filterAiForwardHeaders, validateAiProxyTargetUrl } from "../_lib/ssrf";

interface AiProxyRequestBody {
  targetUrl?: string;
  method?: "GET" | "POST";
  apiKey?: string;
  extraHeaders?: Record<string, string>;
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
  const validated = validateAiProxyTargetUrl(payload.targetUrl ?? "");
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
  const apiKey = typeof payload.apiKey === "string" ? payload.apiKey.trim() : "";
  if (apiKey && !/[\r\n]/.test(apiKey)) {
    upstreamHeaders.set("Authorization", `Bearer ${apiKey}`);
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
