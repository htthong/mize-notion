"use client";

import { useCallback, useRef, useState } from "react";
import { useChat } from "@ai-sdk/react";
import type { Message, UIMessage } from "ai";
import { getMizeClient, type AiChatRequest, type AiStreamEvent } from "@/src/client";
import type { ChatAttachment } from "@/lib/ai/attachments";

export interface ChatBodyOptions {
  pageId?: string | null;
  includeTree?: boolean;
  sessionId?: string;
}

type MessagePart = NonNullable<UIMessage["parts"]>[number];
type ToolInvocationPart = Extract<MessagePart, { type: "tool-invocation" }>;

export interface AssistantDraft {
  id: string;
  content: string;
  parts: MessagePart[];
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
      if (p.type === "tool-invocation" && p.toolInvocation.toolCallId === ev.toolCallId) {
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

function toUiMessage(draft: AssistantDraft): UIMessage {
  return {
    id: draft.id,
    role: "assistant",
    content: draft.content,
    parts: draft.parts,
    createdAt: new Date(),
  } as UIMessage;
}

function makeId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function useMizeChat(options: { onFinish?: (message: Message) => void }) {
  const { onFinish } = options;
  const web = useChat({
    api: getMizeClient().chatEndpoint(),
    onFinish,
  });

  const [messages, setMessages] = useState<UIMessage[]>([]);
  const [input, setInput] = useState("");
  const [status, setStatus] = useState<"ready" | "submitted" | "streaming" | "error">("ready");
  const [error, setError] = useState<Error | undefined>(undefined);

  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const abortRef = useRef<(() => void) | null>(null);
  const runCounterRef = useRef(0);
  const onFinishRef = useRef(onFinish);
  onFinishRef.current = onFinish;

  const isNative = Boolean(getMizeClient().startAiChat);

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
    setStatus("ready");
  }, []);

  const runStream = useCallback(
    async (history: UIMessage[], body?: ChatBodyOptions) => {
      const startChat = getMizeClient().startAiChat;
      if (!startChat) return;

      const runSeq = ++runCounterRef.current;
      abortRef.current?.();
      abortRef.current = null;

      setError(undefined);
      setStatus("submitted");

      let draft: AssistantDraft = {
        id: makeId("asst"),
        content: "",
        parts: [],
      };
      let assistantInserted = false;

      const syncAssistant = () => {
        if (runSeq !== runCounterRef.current) return;
        const msg = toUiMessage(draft);
        setMessages((prev) => {
          if (!assistantInserted) {
            assistantInserted = true;
            return [...prev, msg];
          }
          return prev.map((m) => (m.id === draft.id || m.id === msg.id ? msg : m));
        });
      };

      const req: AiChatRequest = {
        pageId: body?.pageId ?? null,
        includeTree: body?.includeTree !== false,
        sessionId: body?.sessionId,
        messages: history.map((m) => ({
          role: m.role,
          content: m.content,
          parts: (m.parts ?? []).map((p) =>
            p.type === "text" ? { type: "text", text: p.text } : { type: p.type }
          ),
          experimental_attachments: (
            m as UIMessage & { experimental_attachments?: ChatAttachment[] }
          ).experimental_attachments,
        })),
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
          setStatus("streaming");
          const prevId = draft.id;
          draft = applyAiStreamEvent(draft, ev);
          if (ev.type === "done") {
            finishedDone = true;
            const finalMsg = toUiMessage(draft);
            setMessages((prev) => {
              if (!assistantInserted) {
                assistantInserted = true;
                return [...prev, finalMsg];
              }
              return prev.map((m) => (m.id === prevId || m.id === finalMsg.id ? finalMsg : m));
            });
            return;
          }
          syncAssistant();
        });

        abortRef.current = handle.abort;
        await handle.done;

        if (runSeq !== runCounterRef.current) return;
        abortRef.current = null;

        if (streamErr) {
          throw new Error(streamErr);
        }

        setStatus("ready");
        if (finishedDone || assistantInserted) {
          onFinishRef.current?.(toUiMessage(draft));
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
      const userMsg = {
        id: makeId("usr"),
        role: "user",
        content: msg.content,
        parts: [{ type: "text", text: msg.content }],
        createdAt: new Date(),
        ...(opts?.experimental_attachments
          ? { experimental_attachments: opts.experimental_attachments }
          : {}),
      } as UIMessage & { experimental_attachments?: ChatAttachment[] };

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

  if (!isNative) {
    return web;
  }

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
