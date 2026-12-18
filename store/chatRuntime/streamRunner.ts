import {
  getMizeClient,
  type ChatSessionSummary,
  type ChatUiMessage,
} from "@/src/client";
import { serializeMessagesForAi } from "@/lib/ai/chat-activity";
import { buildClientTimeContext } from "@/lib/tasks/selectors";
import {
  applyAiStreamEvent,
  type AssistantDraft,
  type ChatBodyOptions,
} from "@/lib/ai/stream-events";
import {
  activeRuns,
  cancelRunEntry,
  getMutationEpoch,
  getRuntimeGeneration,
  getSessionEpoch,
  makeId,
  nextRunSeq,
  trackLiveChain,
  type ActiveRunEntry,
  type SessionRuntime,
} from "./persistence";
import {
  applyAssistantToolEffects,
  applySingleImmediateToolEffect,
  isImmediateToolName,
  refreshToolEffectDomain,
} from "./toolEffects";

function toUiMessage(draft: AssistantDraft, stableId?: string): ChatUiMessage {
  return {
    id: stableId ?? draft.id,
    role: "assistant",
    content: draft.content,
    parts: draft.parts,
    createdAt: new Date(),
  };
}

function upsertAssistantDraft(
  messages: ChatUiMessage[],
  prevId: string,
  nextMsg: ChatUiMessage
): ChatUiMessage[] {
  const exists = messages.some((m) => m.id === prevId || m.id === nextMsg.id);
  return exists
    ? messages.map((m) => (m.id === prevId || m.id === nextMsg.id ? nextMsg : m))
    : [...messages, nextMsg];
}

function buildChatStreamRequest(
  sessionId: string,
  history: ChatUiMessage[],
  body: ChatBodyOptions
) {
  return {
    pageId: body.pageId ?? null,
    includeTree: body.includeTree !== false,
    includePageImages: body.includePageImages !== false,
    sessionId: body.sessionId ?? sessionId,
    clientTime: buildClientTimeContext(),
    ...(body.activeReminders && body.activeReminders.length > 0
      ? { activeReminders: body.activeReminders }
      : {}),
    ...(body.reviewEditsBeforeApply ? { reviewEditsBeforeApply: true } : {}),
    messages: serializeMessagesForAi(history),
  };
}

export interface StreamRunnerDeps {
  updateSession: (
    sessionId: string,
    updater: (cur: SessionRuntime) => SessionRuntime | null
  ) => void;
  persistSession: (
    sessionId: string,
    contextKey: string,
    messages: ChatUiMessage[],
    expectedEpoch?: number
  ) => Promise<ChatSessionSummary | null>;
  reportError: (message: string) => void;
}

function formatStreamErrorMessage(raw: unknown): string {
  const msg = raw instanceof Error ? raw.message : String(raw ?? "");
  const trimmed = msg.trim();
  if (!trimmed) {
    return "Kết nối AI bị gián đoạn. Bấm «Thử lại» để tiếp tục.";
  }
  const lower = trimmed.toLowerCase();
  if (
    lower.includes("network") ||
    lower.includes("connection") ||
    lower.includes("reset") ||
    lower.includes("broken pipe") ||
    lower.includes("unexpected eof") ||
    lower.includes("eof") ||
    lower.includes("socket") ||
    lower.includes("timed out")
  ) {
    return "Kết nối AI bị gián đoạn (có thể do đổi mạng hoặc app xuống nền). Bấm «Thử lại» để tiếp tục.";
  }
  return trimmed;
}

export async function runSessionStream(
  deps: StreamRunnerDeps,
  sessionId: string,
  contextKey: string,
  history: ChatUiMessage[],
  body: ChatBodyOptions
): Promise<void> {
  const startChat = getMizeClient().startAiChat;
  if (!startChat) {
    deps.updateSession(sessionId, (cur) => ({ ...cur, status: "ready" }));
    return;
  }

  cancelRunEntry(sessionId);
  const startGeneration = getRuntimeGeneration();
  const streamEpoch = getSessionEpoch(sessionId);
  const mutationEpoch = getMutationEpoch(sessionId);
  const runSeq = nextRunSeq();
  const runEntry: ActiveRunEntry = { runSeq, abort: null };
  activeRuns.set(sessionId, runEntry);

  const isCurrentRun = () =>
    getRuntimeGeneration() === startGeneration &&
    activeRuns.get(sessionId)?.runSeq === runSeq &&
    getSessionEpoch(sessionId) === streamEpoch;

  const stableMsgId = makeId("asst");
  let draft: AssistantDraft = {
    id: stableMsgId,
    content: "",
    parts: [],
  };
  let hasStreamed = false;
  let streamErr: string | null = null;
  let finishedDone = false;

  const req = buildChatStreamRequest(sessionId, history, body);
  const appliedLiveToolIds = new Set<string>();
  let liveEffectsChain: Promise<void> = Promise.resolve();

  try {
    const handle = await startChat(req, (ev) => {
      if (!isCurrentRun()) return;
      if (ev.type === "error") {
        streamErr = ev.message;
        return;
      }
      if (ev.type === "step-finish") {
        return;
      }
      draft = applyAiStreamEvent(draft, ev);
      if (ev.type === "done") {
        finishedDone = true;
      }
      hasStreamed = true;
      const msg = toUiMessage(draft, stableMsgId);

      deps.updateSession(sessionId, (cur) => {
        if (!isCurrentRun()) return null;
        return {
          ...cur,
          status: ev.type === "done" ? cur.status : "streaming",
          messages: upsertAssistantDraft(cur.messages, stableMsgId, msg),
          lastTouchedAt: Date.now(),
        };
      });

      if (
        ev.type === "tool-result" &&
        isImmediateToolName(ev.toolName) &&
        !appliedLiveToolIds.has(ev.toolCallId)
      ) {
        appliedLiveToolIds.add(ev.toolCallId);
        liveEffectsChain = liveEffectsChain
          .catch(() => undefined)
          .then(async () => {
            if (
              getRuntimeGeneration() !== startGeneration ||
              getMutationEpoch(sessionId) !== mutationEpoch
            ) {
              return;
            }
            try {
              const effectKind = applySingleImmediateToolEffect(ev.toolName, ev.result);
              if (effectKind) {
                await refreshToolEffectDomain(effectKind);
              }
            } catch (e) {
              if (getRuntimeGeneration() === startGeneration) {
                deps.reportError(
                  e instanceof Error ? e.message : "Lỗi cập nhật trang từ phản hồi AI."
                );
              }
            }
          });
        trackLiveChain(sessionId, liveEffectsChain);
      }
    });

    if (!isCurrentRun()) {
      handle.abort();
      return;
    }
    runEntry.abort = handle.abort;
    await handle.done;

    if (!isCurrentRun()) return;

    if (streamErr) {
      throw new Error(streamErr);
    }

    const finalMsg = toUiMessage(draft, stableMsgId);
    let finalMessages: ChatUiMessage[] | null = null;

    deps.updateSession(sessionId, (cur) => {
      finalMessages =
        finishedDone || hasStreamed
          ? upsertAssistantDraft(cur.messages, stableMsgId, finalMsg)
          : cur.messages;
      return {
        ...cur,
        messages: finalMessages,
        lastTouchedAt: Date.now(),
      };
    });

    const finishWork = (async () => {
      if (finalMessages) {
        await deps.persistSession(sessionId, contextKey, finalMessages, streamEpoch);
      }
      await liveEffectsChain;
      if (
        getRuntimeGeneration() === startGeneration &&
        getMutationEpoch(sessionId) === mutationEpoch &&
        (finishedDone || hasStreamed)
      ) {
        await applyAssistantToolEffects(finalMsg, deps.reportError, appliedLiveToolIds);
      }
    })();
    trackLiveChain(sessionId, finishWork);
    await finishWork;

    if (!isCurrentRun()) return;
    activeRuns.delete(sessionId);

    deps.updateSession(sessionId, (cur) => ({
      ...cur,
      status: "ready",
      error: undefined,
      lastTouchedAt: Date.now(),
    }));
  } catch (e) {
    if (!isCurrentRun()) return;
    activeRuns.delete(sessionId);
    const errMsg = formatStreamErrorMessage(e);
    let curMessages: ChatUiMessage[] | null = null;

    deps.updateSession(sessionId, (cur) => {
      curMessages = cur.messages;
      return {
        ...cur,
        status: "error",
        error: errMsg,
        lastTouchedAt: Date.now(),
      };
    });

    const errWork = (async () => {
      if (curMessages && (curMessages as ChatUiMessage[]).length > 0) {
        await deps.persistSession(sessionId, contextKey, curMessages, streamEpoch);
      }
      await liveEffectsChain;
      if (
        getRuntimeGeneration() === startGeneration &&
        getMutationEpoch(sessionId) === mutationEpoch &&
        hasStreamed
      ) {
        await applyAssistantToolEffects(
          toUiMessage(draft, stableMsgId),
          deps.reportError,
          appliedLiveToolIds
        );
      }
    })();
    trackLiveChain(sessionId, errWork);
    await errWork;
  }
}
