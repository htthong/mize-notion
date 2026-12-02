import type { ActiveReminderContext, AiStreamEvent, ChatMessagePart } from "@/src/client";

export interface ChatBodyOptions {
  pageId?: string | null;
  includeTree?: boolean;
  includePageImages?: boolean;
  sessionId?: string;
  activeReminders?: ActiveReminderContext[];
  reviewEditsBeforeApply?: boolean;
}

type ToolInvocationPart = Extract<ChatMessagePart, { type: "tool-invocation" }>;

export interface AssistantDraft {
  id: string;
  content: string;
  parts: ChatMessagePart[];
}

export function applyAiStreamEvent(draft: AssistantDraft, ev: AiStreamEvent): AssistantDraft {
  if (ev.type === "text-delta") {
    const nextContent = draft.content + ev.delta;
    const parts = [...draft.parts];
    const last = parts[parts.length - 1];
    if (last && last.type === "text") {
      parts[parts.length - 1] = { type: "text", text: last.text + ev.delta };
    } else {
      parts.push({ type: "text", text: ev.delta });
    }
    return { ...draft, content: nextContent, parts };
  }

  if (ev.type === "tool-call") {
    const idx = draft.parts.findIndex(
      (p) =>
        p.type === "tool-invocation" &&
        p.toolInvocation.toolCallId === ev.toolCallId &&
        p.toolInvocation.state !== "result"
    );
    if (idx >= 0) {
      const existing = draft.parts[idx] as ToolInvocationPart;
      const parts = [...draft.parts];
      parts[idx] = {
        type: "tool-invocation",
        toolInvocation: {
          ...existing.toolInvocation,
          state: "call",
          toolName: ev.toolName || existing.toolInvocation.toolName,
          args: ev.args,
        },
      };
      return { ...draft, parts };
    }
    const part: ToolInvocationPart = {
      type: "tool-invocation",
      toolInvocation: {
        state: "call",
        step: 0,
        toolCallId: ev.toolCallId,
        toolName: ev.toolName,
        args: ev.args,
      },
    };
    return { ...draft, parts: [...draft.parts, part] };
  }

  if (ev.type === "tool-result") {
    let matched = false;
    const parts = draft.parts.map((p) => {
      if (
        !matched &&
        p.type === "tool-invocation" &&
        p.toolInvocation.toolCallId === ev.toolCallId &&
        p.toolInvocation.state !== "result"
      ) {
        matched = true;
        return {
          type: "tool-invocation" as const,
          toolInvocation: {
            state: "result" as const,
            step: 0,
            toolCallId: ev.toolCallId,
            toolName: ev.toolName,
            args: p.toolInvocation.args,
            result: ev.result,
          },
        };
      }
      return p;
    });
    if (!matched) {
      parts.push({
        type: "tool-invocation",
        toolInvocation: {
          state: "result",
          step: 0,
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          args: {},
          result: ev.result,
        },
      });
    }
    return { ...draft, parts };
  }

  if (ev.type === "done") {
    return { ...draft, id: ev.messageId || draft.id };
  }

  return draft;
}
