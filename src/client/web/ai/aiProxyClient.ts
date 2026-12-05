import type { AuthFetchFn } from "../sync/githubProxyApi";

const DEFAULT_OPENAI_BASE = "https://api.openai.com/v1";

export interface StreamToolCallAccum {
  id: string;
  name: string;
  arguments: string;
}

export interface StreamCompletionResult {
  text: string;
  toolCalls: StreamToolCallAccum[];
  finishReason: string | null;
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
  if (baseUrl.includes("opencode.ai") && sessionId) {
    headers["x-opencode-session"] = sessionId;
  }
  return headers;
}

export async function listWebAiModels(
  fetchAuth: AuthFetchFn,
  input: { baseUrl?: string; apiKey?: string }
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
  onTextDelta: (delta: string) => void;
  onToolCallProgress?: (id: string, name: string, argBytes: number) => void;
}): Promise<StreamCompletionResult> {
  const baseUrl = resolveProviderBaseUrl(deps.baseUrl);
  const res = await deps.fetchAuth("/api/ai/proxy", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: deps.signal,
    body: JSON.stringify({
      targetUrl: `${baseUrl}/chat/completions`,
      method: "POST",
      apiKey: deps.apiKey,
      extraHeaders: buildExtraHeaders(baseUrl, deps.sessionId),
      body: {
        model: deps.model,
        stream: true,
        messages: deps.messages,
        tools: deps.tools,
        tool_choice: "auto",
      },
    }),
  });

  if (!res.ok) {
    let msg = `AI provider lỗi (HTTP ${res.status})`;
    try {
      const errJson = (await res.json()) as { error?: string | { message?: string } };
      if (typeof errJson.error === "string") msg = errJson.error;
      else if (errJson.error?.message) msg = errJson.error.message;
    } catch {
      const txt = await res.text().catch(() => "");
      if (txt.trim()) msg = txt.trim().slice(0, 240);
    }
    throw new Error(msg);
  }

  const contentType = res.headers.get("Content-Type") ?? "";
  if (contentType.includes("application/json") && !contentType.includes("text/event-stream")) {
    const json = (await res.json()) as {
      choices?: Array<{
        finish_reason?: string;
        message?: {
          content?: string;
          tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
        };
      }>;
    };
    const choice = json.choices?.[0];
    const text = choice?.message?.content ?? "";
    if (text) deps.onTextDelta(text);
    const toolCalls: StreamToolCallAccum[] = (choice?.message?.tool_calls ?? []).map((tc, i) => ({
      id: tc.id || `tc_${i}`,
      name: tc.function?.name || "",
      arguments: tc.function?.arguments || "{}",
    }));
    return { text, toolCalls, finishReason: choice?.finish_reason ?? "stop" };
  }

  const reader = res.body?.getReader();
  if (!reader) {
    return { text: "", toolCalls: [], finishReason: "stop" };
  }

  const decoder = new TextDecoder();
  let buffer = "";
  let fullText = "";
  let finishReason: string | null = null;
  const toolByIndex = new Map<number, StreamToolCallAccum>();

  const processLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line || !line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    let chunk: {
      choices?: Array<{
        finish_reason?: string | null;
        delta?: {
          content?: string | null;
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
      return;
    }
    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta;
    if (!delta) return;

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

  return { text: fullText, toolCalls: orderedTools, finishReason };
}
