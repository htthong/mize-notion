import type { AuthFetchFn } from "../sync/githubProxyApi";
import {
  detectOpencodeProviderBucket,
  getDefaultOpenCodeReasoningRuntime,
  isOpencodeBaseUrl,
  isReasoningEffort400Error,
  type OpenCodeReasoningRuntime,
  type ReasoningEffort,
  type ResolvedReasoningPlan,
} from "./opencodeReasoning";

const DEFAULT_OPENAI_BASE = "https://api.openai.com/v1";

export interface StreamToolCallAccum {
  id: string;
  name: string;
  arguments: string;
}

export interface StreamCompletionResult {
  text: string;
  reasoningContent: string;
  toolCalls: StreamToolCallAccum[];
  finishReason: string | null;
  requiresReasoningReplay?: boolean;
}

export function resolveProviderBaseUrl(raw?: string): string {
  const clean = raw?.trim().replace(/\/+$/, "") ?? "";
  return clean || DEFAULT_OPENAI_BASE;
}

function buildExtraHeaders(baseUrl: string, sessionId?: string): Record<string, string> {
  const headers: Record<string, string> = {};
  if (baseUrl.includes("openrouter.ai")) {
    headers["X-Title"] = "Mize-Notion";
    if (typeof window !== "undefined" && window.location?.origin) {
      headers["HTTP-Referer"] = window.location.origin;
    }
  }
  if (isOpencodeBaseUrl(baseUrl) && sessionId) {
    headers["x-opencode-session"] = sessionId;
  }
  return headers;
}

function formatProxyErrorMessage(status: number, rawText: string): string {
  let msg = `AI provider lỗi (HTTP ${status})`;
  if (!rawText.trim()) return msg;
  try {
    const errJson = JSON.parse(rawText) as { error?: string | { message?: string } };
    if (typeof errJson.error === "string" && errJson.error.trim()) {
      msg = errJson.error;
    } else if (errJson.error && typeof errJson.error === "object" && errJson.error.message) {
      msg = errJson.error.message;
    }
  } catch {
    // Non-JSON upstream error response — surface a trimmed plain-text snippet.
    msg = rawText.trim().slice(0, 240);
  }
  return msg;
}

function pickReasoningPiece(primary: unknown, alias: unknown): string {
  if (typeof primary === "string" && primary.length > 0) return primary;
  if (typeof alias === "string" && alias.length > 0) return alias;
  return "";
}

export async function listWebAiModels(
  fetchAuth: AuthFetchFn,
  input: {
    baseUrl?: string;
    apiKey?: string;
    reasoningRuntime?: OpenCodeReasoningRuntime;
  }
): Promise<string[]> {
  const baseUrl = resolveProviderBaseUrl(input.baseUrl);
  const res = await fetchAuth("/api/ai/proxy", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      targetUrl: `${baseUrl}/models`,
      method: "GET",
      apiKey: input.apiKey ?? "",
      extraHeaders: buildExtraHeaders(baseUrl),
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(errText || `Không tải được danh sách model (HTTP ${res.status})`);
  }
  const json = (await res.json()) as { data?: Array<{ id?: string }> };
  if (detectOpencodeProviderBucket(baseUrl) !== null) {
    try {
      const runtime = input.reasoningRuntime ?? getDefaultOpenCodeReasoningRuntime();
      runtime.ingestModelsEndpointResponse(baseUrl, json);
    } catch {
      // Ignore unexpected /models capability shapes so model listing never fails.
    }
  }
  return (json.data ?? [])
    .map((m) => m.id?.trim() ?? "")
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
}

export async function streamWebChatCompletion(deps: {
  fetchAuth: AuthFetchFn;
  baseUrl?: string;
  apiKey: string;
  model: string;
  sessionId?: string;
  messages: unknown[];
  tools: unknown[];
  signal?: AbortSignal;
  reasoningRuntime?: OpenCodeReasoningRuntime;
  onTextDelta: (delta: string) => void;
  onToolCallProgress?: (id: string, name: string, argBytes: number) => void;
}): Promise<StreamCompletionResult> {
  const baseUrl = resolveProviderBaseUrl(deps.baseUrl);
  const bucket = detectOpencodeProviderBucket(baseUrl);
  const runtime = deps.reasoningRuntime ?? getDefaultOpenCodeReasoningRuntime();

  let reasoningPlan: ResolvedReasoningPlan | null = null;
  if (bucket) {
    reasoningPlan = await runtime.resolvePlan({
      bucket,
      baseUrl,
      apiKey: deps.apiKey,
      model: deps.model,
      fetchAuth: deps.fetchAuth,
      signal: deps.signal,
    });
  }

  const requiresReasoningReplay = Boolean(reasoningPlan?.requiresReasoningContent);
  const maxAttempts = reasoningPlan ? reasoningPlan.candidates.length + 1 : 1;
  let res: Response | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const activeEffort: ReasoningEffort | null =
      bucket && reasoningPlan
        ? runtime.activeEffort(bucket, deps.model, reasoningPlan.candidates)
        : null;

    const requestBody: Record<string, unknown> = {
      model: deps.model,
      stream: true,
      messages: deps.messages,
      tools: deps.tools,
      tool_choice: "auto",
    };
    if (activeEffort) {
      requestBody.reasoning_effort = activeEffort;
    }

    const attemptRes = await deps.fetchAuth("/api/ai/proxy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: deps.signal,
      body: JSON.stringify({
        targetUrl: `${baseUrl}/chat/completions`,
        method: "POST",
        apiKey: deps.apiKey,
        extraHeaders: buildExtraHeaders(baseUrl, deps.sessionId),
        body: requestBody,
      }),
    });

    if (attemptRes.ok) {
      res = attemptRes;
      break;
    }

    const rawErrText = await attemptRes.text().catch(() => "");
    if (
      bucket &&
      reasoningPlan &&
      activeEffort &&
      attempt + 1 < maxAttempts &&
      isReasoningEffort400Error(attemptRes.status, rawErrText)
    ) {
      runtime.recordEffortRejection(
        bucket,
        deps.model,
        reasoningPlan.candidates,
        activeEffort,
        rawErrText
      );
      continue;
    }

    throw new Error(formatProxyErrorMessage(attemptRes.status, rawErrText));
  }

  if (!res) {
    throw new Error("AI provider lỗi (HTTP 400)");
  }

  const contentType = res.headers.get("Content-Type") ?? "";
  if (contentType.includes("application/json") && !contentType.includes("text/event-stream")) {
    const json = (await res.json()) as {
      choices?: Array<{
        finish_reason?: string;
        message?: {
          content?: string;
          reasoning_content?: string | null;
          reasoning?: string | null;
          tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
        };
      }>;
    };
    const choice = json.choices?.[0];
    const text = choice?.message?.content ?? "";
    const reasoningContent = pickReasoningPiece(
      choice?.message?.reasoning_content,
      choice?.message?.reasoning
    );
    if (text) deps.onTextDelta(text);
    const toolCalls: StreamToolCallAccum[] = (choice?.message?.tool_calls ?? []).map((tc, i) => ({
      id: tc.id || `tc_${i}`,
      name: tc.function?.name || "",
      arguments: tc.function?.arguments || "{}",
    }));
    return {
      text,
      reasoningContent,
      toolCalls,
      finishReason: choice?.finish_reason ?? "stop",
      requiresReasoningReplay,
    };
  }

  const reader = res.body?.getReader();
  if (!reader) {
    return {
      text: "",
      reasoningContent: "",
      toolCalls: [],
      finishReason: "stop",
      requiresReasoningReplay,
    };
  }

  const decoder = new TextDecoder();
  let buffer = "";
  let fullText = "";
  let fullReasoning = "";
  let finishReason: string | null = null;
  const toolByIndex = new Map<number, StreamToolCallAccum>();

  const processLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line || !line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    let chunk: {
      error?: { message?: string } | string;
      choices?: Array<{
        finish_reason?: string | null;
        delta?: {
          content?: string | null;
          reasoning_content?: string | null;
          reasoning?: string | null;
          tool_calls?: Array<{
            index?: number;
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
      }>;
    };
    try {
      chunk = JSON.parse(payload);
    } catch {
      // Ignore malformed/non-JSON SSE keepalive fragments cleanly.
      return;
    }
    if (chunk.error) {
      const errMsg =
        typeof chunk.error === "string"
          ? chunk.error
          : chunk.error.message || "LLM provider returned an error";
      throw new Error(errMsg);
    }
    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta;
    if (!delta) return;

    const reasoningPiece = pickReasoningPiece(delta.reasoning_content, delta.reasoning);
    if (reasoningPiece.length > 0) {
      fullReasoning += reasoningPiece;
    }
    if (typeof delta.content === "string" && delta.content.length > 0) {
      fullText += delta.content;
      deps.onTextDelta(delta.content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0;
        let acc = toolByIndex.get(idx);
        if (!acc) {
          acc = { id: tc.id || `tc_${idx}`, name: "", arguments: "" };
          toolByIndex.set(idx, acc);
        }
        if (tc.id) acc.id = tc.id;
        if (tc.function?.name) acc.name += tc.function.name;
        if (tc.function?.arguments) acc.arguments += tc.function.arguments;
        if (acc.name && deps.onToolCallProgress) {
          deps.onToolCallProgress(acc.id, acc.name, acc.arguments.length);
        }
      }
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      processLine(line);
      nl = buffer.indexOf("\n");
    }
  }
  if (buffer.trim()) processLine(buffer);

  const orderedTools = Array.from(toolByIndex.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v)
    .filter((v) => Boolean(v.name));

  return {
    text: fullText,
    reasoningContent: fullReasoning,
    toolCalls: orderedTools,
    finishReason,
    requiresReasoningReplay,
  };
}
