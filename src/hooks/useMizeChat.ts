"use client";

import { useCallback, useRef, useState } from "react";
import {
  getMizeClient,
  type ActiveReminderContext,
  type AiChatRequest,
  type AiStreamEvent,
  type ChatMessagePart,
  type ChatUiMessage,
} from "@/src/client";
import type { ChatAttachment } from "@/lib/ai/attachments";
import { serializeMessagesForAi } from "@/lib/ai/chat-activity";
import { buildClientTimeContext } from "@/lib/tasks/selectors";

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

function toUiMessage(draft: AssistantDraft, stableId?: string): ChatUiMessage {
  return {
    id: stableId ?? draft.id,
    role: "assistant",
    content: draft.content,
    parts: draft.parts,
    createdAt: new Date(),
  };
}

function makeId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function useMizeChat(options: { onFinish?: (message: ChatUiMessage) => void }) {
  const { onFinish } = options;

  const [messages, setMessages] = useState<ChatUiMessage[]>([]);
  const [input, setInput] = useState("");
  const [status, setStatus] = useState<"ready" | "submitted" | "streaming" | "error">("ready");
  const [error, setError] = useState<Error | undefined>(undefined);

  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const abortRef = useRef<(() => void) | null>(null);
  const runCounterRef = useRef(0);
  const onFinishRef = useRef(onFinish);
  onFinishRef.current = onFinish;

  const handleInputChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement | HTMLInputElement>) => {
      setInput(e.target.value);
    },
    []
  );

  const stop = useCallback(() => {
    runCounterRef.current++;
    abortRef.current?.();
    abortRef.current = null;
    setError(undefined);
    setStatus("ready");
  }, []);

  const runStream = useCallback(
    async (history: ChatUiMessage[], body?: ChatBodyOptions) => {
      const startChat = getMizeClient().startAiChat;
      if (!startChat) return;

      const runSeq = ++runCounterRef.current;
      abortRef.current?.();
      abortRef.current = null;

      setError(undefined);
      setStatus("submitted");

      const stableId = makeId("asst");
      let draft: AssistantDraft = {
        id: stableId,
        content: "",
        parts: [],
      };
      let hasStreamed = false;

      const upsertDraft = (prev: ChatUiMessage[], msg: ChatUiMessage): ChatUiMessage[] => {
        const exists = prev.some((m) => m.id === msg.id);
        return exists ? prev.map((m) => (m.id === msg.id ? msg : m)) : [...prev, msg];
      };

      const syncAssistant = () => {
        if (runSeq !== runCounterRef.current) return;
        hasStreamed = true;
        const msg = toUiMessage(draft, stableId);
        setMessages((prev) => upsertDraft(prev, msg));
      };

      const req: AiChatRequest = {
        pageId: body?.pageId ?? null,
        includeTree: body?.includeTree !== false,
        includePageImages: body?.includePageImages !== false,
        sessionId: body?.sessionId,
        clientTime: buildClientTimeContext(),
        ...(body?.activeReminders ? { activeReminders: body.activeReminders } : {}),
        ...(body?.reviewEditsBeforeApply ? { reviewEditsBeforeApply: true } : {}),
        messages: serializeMessagesForAi(history),
      };

      let streamErr: string | null = null;
      let finishedDone = false;

      try {
        const handle = await startChat(req, (ev) => {
          if (runSeq !== runCounterRef.current) return;
          if (ev.type === "error") {
            streamErr = ev.message;
            return;
          }
          if (ev.type === "step-finish") {
            return;
          }
          setStatus("streaming");
          draft = applyAiStreamEvent(draft, ev);
          if (ev.type === "done") {
            finishedDone = true;
            hasStreamed = true;
            const finalMsg = toUiMessage(draft, stableId);
            setMessages((prev) => upsertDraft(prev, finalMsg));
            return;
          }
          syncAssistant();
        });

        if (runSeq !== runCounterRef.current) {
          handle.abort();
          return;
        }
        abortRef.current = handle.abort;
        await handle.done;

        if (runSeq !== runCounterRef.current) return;
        abortRef.current = null;

        if (streamErr) {
          throw new Error(streamErr);
        }

        setStatus("ready");
        if (finishedDone || hasStreamed) {
          onFinishRef.current?.(toUiMessage(draft, stableId));
        }
      } catch (e) {
        if (runSeq !== runCounterRef.current) return;
        abortRef.current = null;
        setStatus("error");
        setError(e instanceof Error ? e : new Error(String(e)));
      }
    },
    []
  );

  const append = useCallback(
    async (
      msg: { role: "user"; content: string },
      opts?: { body?: ChatBodyOptions; experimental_attachments?: ChatAttachment[] }
    ) => {
      const userMsg: ChatUiMessage = {
        id: makeId("usr"),
        role: "user",
        content: msg.content,
        parts: [{ type: "text", text: msg.content }],
        createdAt: new Date(),
        ...(opts?.experimental_attachments
          ? { experimental_attachments: opts.experimental_attachments }
          : {}),
      };

      const nextHistory = [...messagesRef.current, userMsg];
      setMessages(nextHistory);
      await runStream(nextHistory, opts?.body);
    },
    [runStream]
  );

  const handleSubmit = useCallback(
    (
      e?: React.SyntheticEvent,
      opts?: { body?: ChatBodyOptions; experimental_attachments?: ChatAttachment[] }
    ) => {
      e?.preventDefault?.();
      const trimmed = input.trim();
      if (!trimmed && !opts?.experimental_attachments?.length) return;
      setInput("");
      void append({ role: "user", content: trimmed }, opts);
    },
    [append, input]
  );

  const reload = useCallback(
    async (opts?: { body?: ChatBodyOptions }) => {
      const cur = messagesRef.current;
      let lastUserIdx = -1;
      for (let i = cur.length - 1; i >= 0; i--) {
        if (cur[i]?.role === "user") {
          lastUserIdx = i;
          break;
        }
      }
      if (lastUserIdx < 0) return;
      const trimmedHistory = cur.slice(0, lastUserIdx + 1);
      setMessages(trimmedHistory);
      await runStream(trimmedHistory, opts?.body);
    },
    [runStream]
  );

  return {
    messages,
    input,
    setInput,
    handleInputChange,
    handleSubmit,
    append,
    reload,
    stop,
    status,
    error,
    setMessages,
  };
}
