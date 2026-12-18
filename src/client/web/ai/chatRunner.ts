import type {
  AiChatMessageInput,
  AiChatRequest,
  AiStreamEvent,
  DocumentRenderRequest,
  DocumentRenderResponse,
} from "@/src/client/MizeClient";
import type { WebMediaManager } from "../media";
import type { WebSettingsStore } from "../storage/settingsStore";
import type { WorkspaceStore } from "../storage/workspaceStore";
import type { AuthFetchFn } from "../sync/githubProxyApi";
import { streamWebChatCompletion } from "./aiProxyClient";
import type { OpenCodeReasoningRuntime } from "./opencodeReasoning";
import {
  DEFAULT_MODEL,
  MAX_AUTO_COMPACTS,
  MAX_AUTO_PAGE_IMAGES,
  MAX_RECENT_TOOL_IMAGE_TURNS,
  MAX_STEP_INJECTED_IMAGES,
  StallDetector,
  StepBudget,
} from "./budget";
import { buildCompactedContinuation, ProgressLedger } from "./compaction";
import { buildContextPrompt, buildStaticSystemPrompt } from "./prompt";
import { executeWebTool, WEB_AI_TOOL_DEFINITIONS } from "./tools";
import {
  preloadPageImagesForVision,
  pruneOldToolImages,
  type OpenAiChatMessage,
} from "./vision";

type ChatLoopMessage = OpenAiChatMessage & {
  reasoning_content?: string;
};

export interface WebAiRunnerDeps {
  store: WorkspaceStore;
  media: WebMediaManager;
  settings: WebSettingsStore;
  fetchAuth: AuthFetchFn;
  allowEmptyApiKey?: () => boolean;
  requestPdfRender?: (req: DocumentRenderRequest) => Promise<DocumentRenderResponse>;
  reasoningRuntime?: OpenCodeReasoningRuntime;
}

function serializeIncomingMessages(messages: AiChatMessageInput[]): OpenAiChatMessage[] {
  const out: OpenAiChatMessage[] = [];
  for (const msg of messages) {
    if (msg.role !== "user" && msg.role !== "assistant" && msg.role !== "system") continue;
    const textParts: string[] = [];
    if (msg.content) textParts.push(msg.content);
    if (Array.isArray(msg.parts)) {
      for (const p of msg.parts) {
        if (p.type === "text" && p.text && !msg.content) textParts.push(p.text);
        else if (p.toolName && p.summary) textParts.push(`[${p.toolName}: ${p.summary}]`);
      }
    }
    const text = textParts.join("\n").trim();
    const imgAttachments = (msg.experimental_attachments ?? []).filter(
      (a) => a.url && (a.contentType?.startsWith("image/") || a.url.startsWith("data:image/"))
    );
    if (msg.role === "user" && imgAttachments.length > 0) {
      const content: unknown[] = [];
      if (text) content.push({ type: "text", text });
      for (const att of imgAttachments) {
        content.push({ type: "image_url", image_url: { url: att.url } });
      }
      out.push({ role: "user", content });
    } else if (text) {
      out.push({ role: msg.role, content: text });
    }
  }
  return out;
}

function lastUserText(messages: AiChatMessageInput[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === "user" && messages[i].content?.trim()) {
      return messages[i].content!.trim();
    }
  }
  return "";
}

function safeParseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export async function startWebAiChat(
  req: AiChatRequest,
  onEvent: (ev: AiStreamEvent) => void,
  deps: WebAiRunnerDeps
): Promise<{ abort: () => void; done: Promise<void> }> {
  const controller = new AbortController();

  const done = (async () => {
    const aiCfg = deps.settings.getAiConfig();
    if (!aiCfg.apiKey.trim() && !deps.allowEmptyApiKey?.()) {
      onEvent({
        type: "error",
        message: "Chưa cấu hình API key AI trên trình duyệt. Mở Cài đặt → Trợ lý AI để nhập key (BYOK).",
      });
      return;
    }

    const model = aiCfg.model.trim() || DEFAULT_MODEL;
    const [index, currentPage, tasks] = await Promise.all([
      deps.store.listPages(),
      req.pageId ? deps.store.getPage(req.pageId).catch(() => null) : Promise.resolve(null),
      deps.store.listTasks(),
    ]);

    const systemStatic = buildStaticSystemPrompt();
    const contextPrompt = buildContextPrompt({
      req,
      currentPage,
      allPages: index.pages,
      tasks,
    });

    let messages: ChatLoopMessage[] = [
      { role: "system", content: systemStatic },
      ...(contextPrompt ? [{ role: "system", content: contextPrompt }] : []),
      ...serializeIncomingMessages(req.messages),
    ];

    // Full Desktop parity: auto-preload up to MAX_AUTO_PAGE_IMAGES referenced in current page
    if (currentPage && req.includePageImages !== false) {
      const preloaded = await preloadPageImagesForVision(
        currentPage.meta.id,
        currentPage.body,
        deps.media,
        MAX_AUTO_PAGE_IMAGES
      );
      if (preloaded.length > 0) {
        const imgContent: unknown[] = [
          {
            type: "text",
            text: `Ảnh đính kèm đang có trong trang hiện tại (${preloaded.map((p) => p.fileName).join(", ")}):`,
          },
          ...preloaded.map((p) => ({ type: "image_url", image_url: { url: p.dataUrl } })),
        ];
        messages.splice(contextPrompt ? 2 : 1, 0, { role: "user", content: imgContent });
      }
    }

    const budget = new StepBudget();
    const stall = new StallDetector();
    const ledger = new ProgressLedger();
    let compactCount = 0;
    const originalUserPrompt = lastUserText(req.messages);

    try {
      while (true) {
        if (controller.signal.aborted) break;

        if (budget.isExhausted()) {
          if (compactCount < MAX_AUTO_COMPACTS) {
            compactCount += 1;
            const compactId = `compact_${compactCount}`;
            const summary = buildCompactedContinuation(ledger, originalUserPrompt);
            onEvent({
              type: "tool-call",
              toolCallId: compactId,
              toolName: "compactContext",
              args: { attempt: compactCount },
            });
            onEvent({
              type: "tool-result",
              toolCallId: compactId,
              toolName: "compactContext",
              result: { compacted: true, attempt: compactCount },
            });
            budget.resetAfterCompact();
            stall.reset();
            messages = [
              { role: "system", content: systemStatic },
              ...(contextPrompt ? [{ role: "system", content: contextPrompt }] : []),
              { role: "user", content: summary },
            ];
          } else {
            onEvent({
              type: "text-delta",
              delta: "\n\n_(Đã đạt giới hạn bước tự động — bạn có thể nhắn tiếp nếu muốn mình làm nốt phần còn lại.)_",
            });
            break;
          }
        }

        messages = pruneOldToolImages(messages, MAX_RECENT_TOOL_IMAGE_TURNS);

        if (budget.shouldWarnNearLimit()) {
          messages.push({
            role: "system",
            content:
              "Sắp chạm giới hạn số bước của lượt này. Hãy tổng hợp kết quả đã có và trả lời ngắn gọn cho người dùng.",
          });
        }

        const completion = await streamWebChatCompletion({
          fetchAuth: deps.fetchAuth,
          baseUrl: aiCfg.baseUrl,
          apiKey: aiCfg.apiKey,
          model,
          sessionId: req.sessionId,
          messages,
          tools: WEB_AI_TOOL_DEFINITIONS,
          signal: controller.signal,
          reasoningRuntime: deps.reasoningRuntime,
          onTextDelta: (delta) => onEvent({ type: "text-delta", delta }),
          onToolCallProgress: (id, name, argBytes) => {
            onEvent({
              type: "tool-call",
              toolCallId: id,
              toolName: name,
              args: { _streaming: true, _streamingBytes: argBytes },
            });
          },
        });

        if (completion.toolCalls.length === 0) {
          break;
        }

        const parsedCalls = completion.toolCalls.map((tc) => ({
          id: tc.id,
          name: tc.name,
          rawArgs: tc.arguments,
          args: safeParseArgs(tc.arguments),
        }));

        const assistantMsg: ChatLoopMessage = {
          role: "assistant",
          content: completion.text || null,
          tool_calls: parsedCalls.map((c) => ({
            id: c.id,
            type: "function",
            function: { name: c.name, arguments: c.rawArgs || "{}" },
          })),
        };
        if (completion.reasoningContent.length > 0) {
          assistantMsg.reasoning_content = completion.reasoningContent;
        } else if (completion.requiresReasoningReplay) {
          assistantMsg.reasoning_content = "";
        }
        messages.push(assistantMsg);

        const stepNum = budget.recordToolRound(parsedCalls.map((c) => c.name));
        const roundEntries: Array<{ name: string; args: Record<string, unknown>; result: unknown }> = [];
        const injectedImages: Array<{ label: string; dataUrl: string }> = [];

        for (const call of parsedCalls) {
          onEvent({
            type: "tool-call",
            toolCallId: call.id,
            toolName: call.name,
            args: call.args,
          });
          const out = await executeWebTool(call.name, call.args, {
            store: deps.store,
            media: deps.media,
            reviewEditsBeforeApply: Boolean(req.reviewEditsBeforeApply),
            requestPdfRender: deps.requestPdfRender,
          });
          onEvent({
            type: "tool-result",
            toolCallId: call.id,
            toolName: call.name,
            result: out.result,
          });
          roundEntries.push({ name: call.name, args: call.args, result: out.result });
          if (out.injectedImages) {
            for (const img of out.injectedImages) {
              if (injectedImages.length < MAX_STEP_INJECTED_IMAGES) {
                injectedImages.push(img);
              }
            }
          }
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: JSON.stringify(out.result),
          });
        }

        if (injectedImages.length > 0) {
          messages.push({
            role: "user",
            content: [
              {
                type: "text",
                text: `Hình ảnh trả về từ công cụ (${injectedImages.map((i) => i.label).join(", ")}):`,
              },
              ...injectedImages.map((i) => ({ type: "image_url", image_url: { url: i.dataUrl } })),
            ],
          });
        }

        ledger.recordRound(completion.text, roundEntries);
        onEvent({ type: "step-finish", step: stepNum });

        if (stall.recordRound(parsedCalls.map((c) => ({ name: c.name, args: c.args })))) {
          onEvent({
            type: "text-delta",
            delta: "\n\n_(Phát hiện lặp thao tác giống nhau — dừng vòng lặp để bạn kiểm tra lại yêu cầu.)_",
          });
          break;
        }
      }

      onEvent({
        type: "done",
        messageId: `web_ai_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      });
    } catch (err) {
      if (controller.signal.aborted) {
        onEvent({
          type: "done",
          messageId: `web_ai_aborted_${Date.now().toString(36)}`,
        });
        return;
      }
      onEvent({
        type: "error",
        message: err instanceof Error ? err.message : "Kết nối AI gặp sự cố.",
      });
    }
  })();

  return {
    abort: () => controller.abort(),
    done,
  };
}
