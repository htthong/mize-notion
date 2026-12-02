import { create } from "zustand";
import {
  getMizeClient,
  type ChatSessionSummary,
  type ChatUiMessage,
} from "@/src/client";
import type { TaskItem } from "@/src/client/MizeClient";
import type { ChatAttachment } from "@/lib/ai/attachments";
import { serializeMessagesForAi } from "@/lib/ai/chat-activity";
import { deleteSession, saveSessionMessages } from "@/lib/ai/chat-history";
import type { RedoRevertStep } from "@/lib/ai/chat-revert";
import { editorRemote } from "@/lib/editor/editorRemote";
import { formatPageLinkLine } from "@/lib/pages/pagecard";
import { buildClientTimeContext } from "@/lib/tasks/selectors";
import {
  applyAiStreamEvent,
  type AssistantDraft,
  type ChatBodyOptions,
} from "@/src/hooks/useMizeChat";
import { useNotifications } from "@/store/useNotifications";
import { usePages } from "@/store/usePages";
import { useTasks } from "@/store/useTasks";

export type ChatRunStatus = "ready" | "submitted" | "streaming" | "error";

export interface AppliedPlanRecord {
  op: "create" | "update" | "complete" | "delete";
  taskId?: string;
  createdTask?: TaskItem;
  spawnedTaskId?: string;
  prevTask?: TaskItem;
}

export interface ProposalDecision {
  status: "accepted" | "rejected" | "undone";
  appliedCount?: number;
  appliedRecords?: AppliedPlanRecord[];
  appliedUpdated?: string;
  error?: string;
}

const TOOL_DECISIONS_STORAGE_KEY = "mize:chatToolDecisions:v1";
const MAX_PERSISTED_DECISIONS = 100;
const MAX_PERSISTED_UNDONE_IDS = 300;

function getBrowserStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function loadPersistedToolDecisions(
  storage: Pick<Storage, "getItem"> | null = getBrowserStorage()
): {
  undoneToolCallIds: Record<string, true>;
  proposalDecisions: Record<string, ProposalDecision>;
} {
  if (!storage) {
    return { undoneToolCallIds: {}, proposalDecisions: {} };
  }
  try {
    const raw = storage.getItem(TOOL_DECISIONS_STORAGE_KEY);
    if (!raw) return { undoneToolCallIds: {}, proposalDecisions: {} };
    const parsed = JSON.parse(raw) as unknown;
    const rec = asRecord(parsed);
    const undoneOut: Record<string, true> = {};
    if (Array.isArray(rec?.undoneIds)) {
      for (const id of rec.undoneIds.slice(-MAX_PERSISTED_UNDONE_IDS)) {
        if (typeof id === "string" && id.trim()) {
          undoneOut[id] = true;
        }
      }
    }
    const decisionsOut: Record<string, ProposalDecision> = {};
    const decRec = asRecord(rec?.decisions);
    if (decRec) {
      for (const [id, val] of Object.entries(decRec).slice(-MAX_PERSISTED_DECISIONS)) {
        const d = asRecord(val);
        const status = d?.status;
        if (
          typeof id === "string" &&
          (status === "accepted" || status === "rejected" || status === "undone")
        ) {
          decisionsOut[id] = {
            status,
            ...(typeof d?.appliedCount === "number" ? { appliedCount: d.appliedCount } : {}),
            ...(Array.isArray(d?.appliedRecords)
              ? { appliedRecords: d.appliedRecords as AppliedPlanRecord[] }
              : {}),
            ...(typeof d?.appliedUpdated === "string" ? { appliedUpdated: d.appliedUpdated } : {}),
            ...(typeof d?.error === "string" ? { error: d.error } : {}),
          };
        }
      }
    }
    return { undoneToolCallIds: undoneOut, proposalDecisions: decisionsOut };
  } catch {
    return { undoneToolCallIds: {}, proposalDecisions: {} };
  }
}

export function savePersistedToolDecisions(
  state: {
    undoneToolCallIds: Record<string, true>;
    proposalDecisions: Record<string, ProposalDecision>;
  },
  storage: Pick<Storage, "setItem"> | null = getBrowserStorage()
): void {
  if (!storage) return;
  try {
    const undoneIds = Object.keys(state.undoneToolCallIds).slice(-MAX_PERSISTED_UNDONE_IDS);
    const decisions: Record<string, ProposalDecision> = {};
    for (const [k, v] of Object.entries(state.proposalDecisions).slice(-MAX_PERSISTED_DECISIONS)) {
      decisions[k] = {
        status: v.status,
        ...(typeof v.appliedCount === "number" ? { appliedCount: v.appliedCount } : {}),
        ...(Array.isArray(v.appliedRecords) ? { appliedRecords: v.appliedRecords } : {}),
        ...(typeof v.appliedUpdated === "string" ? { appliedUpdated: v.appliedUpdated } : {}),
        ...(typeof v.error === "string" ? { error: v.error } : {}),
      };
    }
    storage.setItem(TOOL_DECISIONS_STORAGE_KEY, JSON.stringify({ undoneIds, decisions }));
  } catch {
    // ignore storage quota errors
  }
}

export interface SessionRuntime {
  sessionId: string;
  contextKey: string;
  messages: ChatUiMessage[];
  input: string;
  status: ChatRunStatus;
  error?: string;
  hydrated: boolean;
  persistedRef: ChatUiMessage[] | null;
  lastTouchedAt: number;
}

export interface ChatRuntimeError {
  id: number;
  message: string;
}

export interface RevertBackup {
  sessionId: string;
  contextKey: string;
  previousMessages: ChatUiMessage[];
  redoSteps?: RedoRevertStep[];
  revertedToolCallIds?: string[];
  prevProposalDecisions?: Record<string, ProposalDecision>;
  warnings?: string[];
  cleanedAssetsCount?: number;
}

export interface SummaryChangeEntry {
  seq: number;
  summary: ChatSessionSummary | null;
}

interface ActiveRunEntry {
  runSeq: number;
  abort: (() => void) | null;
}

export const MAX_CACHED_IDLE_SESSIONS = 25;
const MAX_SUMMARY_CHANGE_HISTORY = 100;
const activeRuns = new Map<string, ActiveRunEntry>();
const sessionEpochs = new Map<string, number>();
const mutationEpochs = new Map<string, number>();
const activeLiveChains = new Map<string, Promise<void>>();
const persistQueues = new Map<string, Promise<unknown>>();
let runSeqCounter = 0;
let runtimeErrorCounter = 0;

function trackLiveChain(sessionId: string, p: Promise<void>) {
  const prev = activeLiveChains.get(sessionId) ?? Promise.resolve();
  const next = prev
    .catch(() => undefined)
    .then(() => p)
    .catch(() => undefined);
  const tail = next.finally(() => {
    if (activeLiveChains.get(sessionId) === tail) {
      activeLiveChains.delete(sessionId);
    }
  });
  activeLiveChains.set(sessionId, tail);
}

function enqueuePersist<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const prev = persistQueues.get(sessionId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  const tail = next
    .catch(() => undefined)
    .finally(() => {
      if (persistQueues.get(sessionId) === tail) {
        persistQueues.delete(sessionId);
      }
    });
  persistQueues.set(sessionId, tail);
  return next;
}

function bumpSessionEpoch(sessionId: string): number {
  const next = (sessionEpochs.get(sessionId) ?? 0) + 1;
  sessionEpochs.set(sessionId, next);
  return next;
}

function getSessionEpoch(sessionId: string): number {
  return sessionEpochs.get(sessionId) ?? 0;
}

function bumpMutationEpoch(sessionId: string): number {
  const next = (mutationEpochs.get(sessionId) ?? 0) + 1;
  mutationEpochs.set(sessionId, next);
  return next;
}

function getMutationEpoch(sessionId: string): number {
  return mutationEpochs.get(sessionId) ?? 0;
}

function makeId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
}

function isRunningStatus(status: ChatRunStatus): boolean {
  return status === "streaming" || status === "submitted";
}

export function isSessionBusy(session: SessionRuntime | undefined): boolean {
  return Boolean(session && isRunningStatus(session.status));
}

export function hasActiveAiStreams(sessions: Record<string, SessionRuntime>): boolean {
  for (const s of Object.values(sessions)) {
    if (isRunningStatus(s.status)) return true;
  }
  return false;
}

function pruneIdleSessions(
  sessions: Record<string, SessionRuntime>,
  activeByThread: Record<string, { sessionId: string; contextKey: string }>,
  activeSession: { sessionId: string; contextKey: string } | null = null
): Record<string, SessionRuntime> {
  const pinnedIds = new Set(Object.values(activeByThread).map((v) => v.sessionId));
  if (activeSession?.sessionId) {
    pinnedIds.add(activeSession.sessionId);
  }
  const evictable = Object.values(sessions)
    .filter((s) => !isRunningStatus(s.status) && !pinnedIds.has(s.sessionId))
    .sort((a, b) => a.lastTouchedAt - b.lastTouchedAt);

  if (evictable.length <= MAX_CACHED_IDLE_SESSIONS) {
    return sessions;
  }

  const next = { ...sessions };
  const removeCount = evictable.length - MAX_CACHED_IDLE_SESSIONS;
  for (let i = 0; i < removeCount; i++) {
    delete next[evictable[i].sessionId];
  }
  return next;
}

async function insertSubPageCardLine(parentId: string, childId: string, childTitle: string) {
  const detail = await getMizeClient().getPage(parentId);
  if (detail.body.includes(`[[page:${childId}|`)) return;
  const linkLine = formatPageLinkLine(childId, childTitle);
  const base = detail.body.replace(/\s+$/, "");
  const newBody = base ? `${base}\n\n${linkLine}\n` : `${linkLine}\n`;
  await getMizeClient().updatePage(parentId, { body: newBody });
  if (parentId === usePages.getState().currentId) {
    editorRemote.setBody?.(newBody);
  }
}

const TASK_MUTATION_TOOLS = new Set([
  "createTask",
  "updateTask",
  "completeTask",
  "rescheduleTasks",
  "deleteTask",
]);

function applySingleImmediateToolEffect(
  toolName: string,
  result: unknown
): "page" | "task" | null {
  if (toolName === "compactContext") return null;
  const r = asRecord(result);
  if (!r || typeof r.error === "string" || r.needsConfirm === true || r.proposal === true) {
    return null;
  }

  if (TASK_MUTATION_TOOLS.has(toolName)) {
    if (toolName === "rescheduleTasks" && typeof r.count === "number" && r.count === 0) {
      return null;
    }
    return "task";
  }

  if (
    (toolName === "updateContent" ||
      (toolName === "saveDocumentImageToPage" && r.appended === true)) &&
    typeof r.body === "string"
  ) {
    const meta = asRecord(r.meta);
    const targetId =
      typeof meta?.id === "string"
        ? meta.id
        : typeof r.pageId === "string"
          ? r.pageId
          : null;
    if (targetId && targetId === usePages.getState().currentId) {
      editorRemote.setBody?.(r.body);
    }
    return "page";
  }

  if (toolName === "moveToTrash" && typeof r.id === "string" && "deletedFrom" in r) {
    const pagesState = usePages.getState();
    if (r.id === pagesState.currentId) {
      const df = typeof r.deletedFrom === "string" ? r.deletedFrom : "root";
      pagesState.select(df !== "root" && pagesState.pages[df] ? df : null);
    }
    return "page";
  }

  if (
    toolName === "renamePage" &&
    typeof r.id === "string" &&
    typeof r.title === "string"
  ) {
    if (r.id === usePages.getState().currentId) {
      editorRemote.setTitle?.(r.title);
    }
    return "page";
  }

  return null;
}

function isImmediateToolName(toolName: string): boolean {
  return (
    toolName === "updateContent" ||
    toolName === "saveDocumentImageToPage" ||
    toolName === "moveToTrash" ||
    toolName === "renamePage" ||
    TASK_MUTATION_TOOLS.has(toolName)
  );
}

async function applyAssistantToolEffects(
  msg: ChatUiMessage,
  reportError: (msg: string) => void,
  alreadyAppliedIds?: ReadonlySet<string>
): Promise<void> {
  let hasUnappliedPageResults = false;
  let hasUnappliedTaskResults = false;
  const subPageCreations: { parentId: string; id: string; title: string }[] = [];
  const trashedIds = new Set<string>();
  try {
    for (const part of msg.parts ?? []) {
      if (part.type !== "tool-invocation") continue;
      const inv = part.toolInvocation;
      if (inv.state !== "result") continue;
      if (inv.toolName === "compactContext") continue;
      const r = asRecord(inv.result);
      if (!r || typeof r.error === "string" || r.needsConfirm === true || r.proposal === true) {
        continue;
      }

      if (inv.toolName === "moveToTrash" && typeof r.id === "string" && "deletedFrom" in r) {
        trashedIds.add(r.id);
      }
      if (alreadyAppliedIds?.has(inv.toolCallId)) continue;

      if (TASK_MUTATION_TOOLS.has(inv.toolName)) {
        if (!(inv.toolName === "rescheduleTasks" && typeof r.count === "number" && r.count === 0)) {
          hasUnappliedTaskResults = true;
        }
        continue;
      }

      hasUnappliedPageResults = true;

      if (
        (inv.toolName === "createSubPage" || inv.toolName === "createPageFromTemplate") &&
        typeof r.id === "string" &&
        typeof r.parentId === "string" &&
        r.parentId !== "root" &&
        typeof r.title === "string"
      ) {
        subPageCreations.push({ parentId: r.parentId, id: r.id, title: r.title });
      } else {
        applySingleImmediateToolEffect(inv.toolName, inv.result);
      }
    }

    // Apply subpage card insertions after all body replacements so an earlier
    // createSubPage followed by updateContent does not overwrite the card UI.
    for (const sub of subPageCreations) {
      if (trashedIds.has(sub.parentId)) continue;
      await insertSubPageCardLine(sub.parentId, sub.id, sub.title);
    }
  } catch (e) {
    reportError(e instanceof Error ? e.message : "Lỗi cập nhật trang từ phản hồi AI.");
  }

  if (hasUnappliedPageResults) {
    try {
      await usePages.getState().refresh();
    } catch (e) {
      reportError(e instanceof Error ? e.message : "Không thể làm mới danh sách trang.");
    }
  }
  if (hasUnappliedTaskResults) {
    try {
      await useTasks.getState().refresh();
      void useNotifications.getState().refresh();
    } catch (e) {
      reportError(e instanceof Error ? e.message : "Không thể làm mới danh sách công việc.");
    }
  }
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

interface ChatRuntimeState {
  sessions: Record<string, SessionRuntime>;
  activeSession: { sessionId: string; contextKey: string } | null;
  contextMode: "follow" | "workspace" | string;
  activeSessionByThread: Record<string, { sessionId: string; contextKey: string }>;
  undoneToolCallIds: Record<string, true>;
  proposalDecisions: Record<string, ProposalDecision>;
  revertBackups: Record<string, RevertBackup>;
  summaryRevision: number;
  summaryChanges: Record<string, SummaryChangeEntry>;
  lastRuntimeError: ChatRuntimeError | null;

  setActiveSession: (sessionId: string, contextKey: string) => void;
  setContextMode: (mode: "follow" | "workspace" | string) => void;
  syncEmptySessionContext: (sessionId: string, contextKey: string) => void;
  setActiveSessionForThread: (threadKey: string, sessionId: string, contextKey: string) => void;
  getActiveSessionForThread: (threadKey: string) => { sessionId: string; contextKey: string } | undefined;
  ensureSession: (
    sessionId: string,
    contextKey: string,
    opts?: {
      hydrated?: boolean;
      messages?: ChatUiMessage[];
      input?: string;
      force?: boolean;
    }
  ) => void;
  setSessionInput: (sessionId: string, contextKey: string, input: string) => void;
  sendMessage: (params: {
    sessionId: string;
    contextKey: string;
    content: string;
    body: ChatBodyOptions;
    experimental_attachments?: ChatAttachment[];
  }) => Promise<void>;
  reloadSession: (params: {
    sessionId: string;
    contextKey: string;
    body: ChatBodyOptions;
  }) => Promise<void>;
  stopSession: (sessionId: string) => void;
  waitForSessionEffects: (sessionId: string) => Promise<void>;
  revertSession: (
    sessionId: string,
    contextKey: string,
    keptMessages: ChatUiMessage[],
    restoredInput: string
  ) => Promise<ChatSessionSummary | null>;
  markToolsUndone: (ids: string[]) => void;
  unmarkToolsUndone: (ids: string[]) => void;
  setProposalDecision: (toolCallId: string, decision: ProposalDecision) => void;
  setRevertBackup: (backup: RevertBackup) => void;
  clearRevertBackup: (sessionId?: string) => void;
  removeSessionState: (sessionId: string) => void;
  deleteSessionRuntime: (sessionId: string) => Promise<void>;
  clearRuntimeError: () => void;
  clearSessionError: (sessionId: string) => void;
  resetRuntimeForTests: () => void;
}

function recordSummaryChange(
  state: Pick<ChatRuntimeState, "summaryRevision" | "summaryChanges">,
  sessionId: string,
  summary: ChatSessionSummary | null
): {
  summaryRevision: number;
  summaryChanges: Record<string, SummaryChangeEntry>;
} {
  const seq = state.summaryRevision + 1;
  const minKeep = seq - MAX_SUMMARY_CHANGE_HISTORY;
  const nextChanges: Record<string, SummaryChangeEntry> = {};
  for (const [sid, entry] of Object.entries(state.summaryChanges)) {
    if (entry.seq > minKeep) {
      nextChanges[sid] = entry;
    }
  }
  nextChanges[sessionId] = { seq, summary };
  return {
    summaryRevision: seq,
    summaryChanges: nextChanges,
  };
}

function stripSessionFromState(
  state: Pick<
    ChatRuntimeState,
    "sessions" | "activeSession" | "activeSessionByThread" | "revertBackups"
  >,
  sessionId: string
) {
  const nextSessions = { ...state.sessions };
  delete nextSessions[sessionId];
  const nextActiveSession =
    state.activeSession?.sessionId === sessionId ? null : state.activeSession;
  const nextActiveByThread: Record<string, { sessionId: string; contextKey: string }> = {};
  for (const [k, v] of Object.entries(state.activeSessionByThread)) {
    if (v.sessionId !== sessionId) {
      nextActiveByThread[k] = v;
    }
  }
  const nextRevertBackups = { ...state.revertBackups };
  delete nextRevertBackups[sessionId];
  return {
    sessions: nextSessions,
    activeSession: nextActiveSession,
    activeSessionByThread: nextActiveByThread,
    revertBackups: nextRevertBackups,
  };
}

export const useChatRuntime = create<ChatRuntimeState>()((set, get) => {
  const reportError = (message: string) => {
    set({
      lastRuntimeError: {
        id: ++runtimeErrorCounter,
        message,
      },
    });
  };

  const persistSession = (
    sessionId: string,
    contextKey: string,
    messages: ChatUiMessage[],
    expectedEpoch?: number
  ): Promise<ChatSessionSummary | null> => {
    if (expectedEpoch !== undefined && getSessionEpoch(sessionId) !== expectedEpoch) {
      return Promise.resolve(null);
    }
    return enqueuePersist(sessionId, async () => {
      try {
        if (expectedEpoch !== undefined && getSessionEpoch(sessionId) !== expectedEpoch) {
          return null;
        }
        const summary = await saveSessionMessages(sessionId, contextKey, messages);
        if (expectedEpoch !== undefined && getSessionEpoch(sessionId) !== expectedEpoch) {
          return summary;
        }
        set((state) => {
          const cur = state.sessions[sessionId];
          const nextSessions = cur
            ? {
                ...state.sessions,
                [sessionId]: {
                  ...cur,
                  persistedRef: messages,
                },
              }
            : state.sessions;
          return {
            sessions: nextSessions,
            ...recordSummaryChange(state, sessionId, summary),
          };
        });
        return summary;
      } catch (e) {
        if (expectedEpoch === undefined || getSessionEpoch(sessionId) === expectedEpoch) {
          reportError(e instanceof Error ? e.message : "Không thể lưu lịch sử trò chuyện.");
        }
        return null;
      }
    });
  };

  const cancelRunEntry = (sessionId: string) => {
    const existing = activeRuns.get(sessionId);
    if (existing) {
      activeRuns.delete(sessionId);
      existing.abort?.();
    }
  };

  const runSessionStream = async (
    sessionId: string,
    contextKey: string,
    history: ChatUiMessage[],
    body: ChatBodyOptions
  ) => {
    const startChat = getMizeClient().startAiChat;
    if (!startChat) {
      set((state) => {
        const cur = state.sessions[sessionId];
        if (!cur) return state;
        return {
          sessions: {
            ...state.sessions,
            [sessionId]: { ...cur, status: "ready" },
          },
        };
      });
      return;
    }

    cancelRunEntry(sessionId);
    const streamEpoch = getSessionEpoch(sessionId);
    const mutationEpoch = getMutationEpoch(sessionId);
    const runSeq = ++runSeqCounter;
    const runEntry: ActiveRunEntry = { runSeq, abort: null };
    activeRuns.set(sessionId, runEntry);

    const isCurrentRun = () =>
      activeRuns.get(sessionId)?.runSeq === runSeq && getSessionEpoch(sessionId) === streamEpoch;

    const stableMsgId = makeId("asst");
    let draft: AssistantDraft = {
      id: stableMsgId,
      content: "",
      parts: [],
    };
    let hasStreamed = false;
    let streamErr: string | null = null;
    let finishedDone = false;

    const req = {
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

        set((state) => {
          const cur = state.sessions[sessionId];
          if (!cur || !isCurrentRun()) return state;
          return {
            sessions: {
              ...state.sessions,
              [sessionId]: {
                ...cur,
                status: ev.type === "done" ? cur.status : "streaming",
                messages: upsertAssistantDraft(cur.messages, stableMsgId, msg),
                lastTouchedAt: Date.now(),
              },
            },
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
              if (getMutationEpoch(sessionId) !== mutationEpoch) return;
              try {
                const effectKind = applySingleImmediateToolEffect(ev.toolName, ev.result);
                if (effectKind === "page") {
                  await usePages.getState().refresh();
                } else if (effectKind === "task") {
                  await useTasks.getState().refresh();
                  void useNotifications.getState().refresh();
                }
              } catch (e) {
                reportError(
                  e instanceof Error ? e.message : "Lỗi cập nhật trang từ phản hồi AI."
                );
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

      set((state) => {
        const cur = state.sessions[sessionId];
        if (!cur) return state;
        finalMessages =
          finishedDone || hasStreamed
            ? upsertAssistantDraft(cur.messages, stableMsgId, finalMsg)
            : cur.messages;
        return {
          sessions: {
            ...state.sessions,
            [sessionId]: {
              ...cur,
              messages: finalMessages,
              lastTouchedAt: Date.now(),
            },
          },
        };
      });

      const finishWork = (async () => {
        if (finalMessages) {
          await persistSession(sessionId, contextKey, finalMessages, streamEpoch);
        }
        await liveEffectsChain;
        if (getMutationEpoch(sessionId) === mutationEpoch && (finishedDone || hasStreamed)) {
          await applyAssistantToolEffects(finalMsg, reportError, appliedLiveToolIds);
        }
      })();
      trackLiveChain(sessionId, finishWork);
      await finishWork;

      if (!isCurrentRun()) return;
      activeRuns.delete(sessionId);

      set((state) => {
        const cur = state.sessions[sessionId];
        if (!cur) return state;
        return {
          sessions: {
            ...state.sessions,
            [sessionId]: {
              ...cur,
              status: "ready",
              error: undefined,
              lastTouchedAt: Date.now(),
            },
          },
        };
      });
    } catch (e) {
      if (!isCurrentRun()) return;
      activeRuns.delete(sessionId);
      const errMsg = e instanceof Error ? e.message : String(e);
      let curMessages: ChatUiMessage[] | null = null;

      set((state) => {
        const cur = state.sessions[sessionId];
        if (!cur) return state;
        curMessages = cur.messages;
        return {
          sessions: {
            ...state.sessions,
            [sessionId]: {
              ...cur,
              status: "error",
              error: errMsg,
              lastTouchedAt: Date.now(),
            },
          },
        };
      });

      const errWork = (async () => {
        if (curMessages && (curMessages as ChatUiMessage[]).length > 0) {
          await persistSession(sessionId, contextKey, curMessages, streamEpoch);
        }
        await liveEffectsChain;
        if (getMutationEpoch(sessionId) === mutationEpoch && hasStreamed) {
          await applyAssistantToolEffects(
            toUiMessage(draft, stableMsgId),
            reportError,
            appliedLiveToolIds
          );
        }
      })();
      trackLiveChain(sessionId, errWork);
      await errWork;
    }
  };

  const initialToolDecisions = loadPersistedToolDecisions();

  return {
    sessions: {},
    activeSession: null,
    contextMode: "follow",
    activeSessionByThread: {},
    undoneToolCallIds: initialToolDecisions.undoneToolCallIds,
    proposalDecisions: initialToolDecisions.proposalDecisions,
    revertBackups: {},
    summaryRevision: 0,
    summaryChanges: {},
    lastRuntimeError: null,

    setActiveSession: (sessionId, contextKey) => {
      set({ activeSession: { sessionId, contextKey } });
    },

    setContextMode: (mode) => {
      set({ contextMode: mode });
    },

    syncEmptySessionContext: (sessionId, contextKey) => {
      set((state) => {
        const cur = state.sessions[sessionId];
        const updateSession =
          cur && cur.messages.length === 0 && cur.contextKey !== contextKey;
        const updateActive =
          state.activeSession?.sessionId === sessionId &&
          state.activeSession.contextKey !== contextKey &&
          (!cur || cur.messages.length === 0);
        if (!updateSession && !updateActive) return state;
        return {
          ...(updateSession && cur
            ? {
                sessions: {
                  ...state.sessions,
                  [sessionId]: { ...cur, contextKey },
                },
              }
            : {}),
          ...(updateActive && state.activeSession
            ? {
                activeSession: { sessionId, contextKey },
              }
            : {}),
        };
      });
    },

    setActiveSessionForThread: (threadKey, sessionId, contextKey) => {
      set((state) => ({
        activeSessionByThread: {
          ...state.activeSessionByThread,
          [threadKey]: { sessionId, contextKey },
        },
      }));
    },

    getActiveSessionForThread: (threadKey) => {
      return get().activeSessionByThread[threadKey];
    },

    ensureSession: (sessionId, contextKey, opts) => {
      set((state) => {
        const existing = state.sessions[sessionId];
        if (existing && !opts?.force) {
          if (isRunningStatus(existing.status)) return state;
          if (existing.hydrated && !opts?.hydrated) return state;
        }
        const nextMessages = opts?.messages ?? existing?.messages ?? [];
        const nextSession: SessionRuntime = {
          sessionId,
          contextKey,
          messages: nextMessages,
          input: opts?.input ?? existing?.input ?? "",
          status: existing && isRunningStatus(existing.status) ? existing.status : "ready",
          error: existing?.error,
          hydrated: opts?.hydrated ?? existing?.hydrated ?? false,
          persistedRef: opts?.hydrated ? nextMessages : existing?.persistedRef ?? null,
          lastTouchedAt: Date.now(),
        };
        const updated = pruneIdleSessions(
          { ...state.sessions, [sessionId]: nextSession },
          state.activeSessionByThread,
          state.activeSession
        );
        return { sessions: updated };
      });
    },

    setSessionInput: (sessionId, contextKey, input) => {
      set((state) => {
        const existing = state.sessions[sessionId];
        if (existing && existing.input === input) return state;
        const nextSession: SessionRuntime = existing
          ? { ...existing, input, lastTouchedAt: Date.now() }
          : {
              sessionId,
              contextKey,
              messages: [],
              input,
              status: "ready",
              hydrated: false,
              persistedRef: null,
              lastTouchedAt: Date.now(),
            };
        return {
          sessions: { ...state.sessions, [sessionId]: nextSession },
        };
      });
    },

    sendMessage: async ({ sessionId, contextKey, content, body, experimental_attachments }) => {
      await (activeLiveChains.get(sessionId) ?? Promise.resolve());
      const epoch = bumpSessionEpoch(sessionId);
      const userMsg: ChatUiMessage = {
        id: makeId("usr"),
        role: "user",
        content,
        parts: [{ type: "text", text: content }],
        createdAt: new Date(),
        ...(experimental_attachments && experimental_attachments.length > 0
          ? { experimental_attachments }
          : {}),
      };

      let nextHistory: ChatUiMessage[] = [];
      set((state) => {
        const cur = state.sessions[sessionId];
        const prevMsgs = cur?.messages ?? [];
        nextHistory = [...prevMsgs, userMsg];
        const nextSession: SessionRuntime = {
          sessionId,
          contextKey: cur?.contextKey ?? contextKey,
          messages: nextHistory,
          input: "",
          status: "submitted",
          error: undefined,
          hydrated: true,
          persistedRef: cur?.persistedRef ?? null,
          lastTouchedAt: Date.now(),
        };
        const nextBackups = { ...state.revertBackups };
        delete nextBackups[sessionId];
        return {
          sessions: pruneIdleSessions(
            { ...state.sessions, [sessionId]: nextSession },
            state.activeSessionByThread,
            state.activeSession
          ),
          revertBackups: nextBackups,
        };
      });

      await persistSession(sessionId, contextKey, nextHistory, epoch);
      if (getSessionEpoch(sessionId) !== epoch) return;
      await runSessionStream(sessionId, contextKey, nextHistory, body);
    },

    reloadSession: async ({ sessionId, contextKey, body }) => {
      const cur = get().sessions[sessionId];
      if (!cur) return;
      let lastUserIdx = -1;
      for (let i = cur.messages.length - 1; i >= 0; i--) {
        if (cur.messages[i]?.role === "user") {
          lastUserIdx = i;
          break;
        }
      }
      if (lastUserIdx < 0) return;
      const epoch = bumpSessionEpoch(sessionId);
      bumpMutationEpoch(sessionId);
      const trimmed = cur.messages.slice(0, lastUserIdx + 1);
      set((state) => {
        const latest = state.sessions[sessionId];
        if (!latest) return state;
        const nextBackups = { ...state.revertBackups };
        delete nextBackups[sessionId];
        return {
          sessions: {
            ...state.sessions,
            [sessionId]: {
              ...latest,
              messages: trimmed,
              status: "submitted",
              error: undefined,
              lastTouchedAt: Date.now(),
            },
          },
          revertBackups: nextBackups,
        };
      });
      await persistSession(sessionId, contextKey, trimmed, epoch);
      if (getSessionEpoch(sessionId) !== epoch) return;
      await runSessionStream(sessionId, contextKey, trimmed, body);
    },

    stopSession: (sessionId) => {
      const epoch = bumpSessionEpoch(sessionId);
      cancelRunEntry(sessionId);
      const cur = get().sessions[sessionId];
      if (!cur) return;
      set((state) => {
        const latest = state.sessions[sessionId];
        if (!latest) return state;
        return {
          sessions: {
            ...state.sessions,
            [sessionId]: {
              ...latest,
              status: "ready",
              error: undefined,
              lastTouchedAt: Date.now(),
            },
          },
        };
      });
      if (cur.messages.length > 0 && cur.messages !== cur.persistedRef) {
        void persistSession(sessionId, cur.contextKey, cur.messages, epoch);
      }
    },

    waitForSessionEffects: async (sessionId) => {
      await (activeLiveChains.get(sessionId) ?? Promise.resolve());
    },

    revertSession: async (sessionId, contextKey, keptMessages, restoredInput) => {
      const epoch = bumpSessionEpoch(sessionId);
      bumpMutationEpoch(sessionId);
      cancelRunEntry(sessionId);
      set((state) => {
        const cur = state.sessions[sessionId];
        const nextSession: SessionRuntime = {
          sessionId,
          contextKey: cur?.contextKey ?? contextKey,
          messages: keptMessages,
          input: restoredInput,
          status: "ready",
          error: undefined,
          hydrated: true,
          persistedRef: keptMessages,
          lastTouchedAt: Date.now(),
        };
        return {
          sessions: { ...state.sessions, [sessionId]: nextSession },
        };
      });
      return persistSession(sessionId, contextKey, keptMessages, epoch);
    },

    markToolsUndone: (ids) => {
      if (ids.length === 0) return;
      set((state) => {
        let changed = false;
        const next = { ...state.undoneToolCallIds };
        for (const id of ids) {
          if (id && !next[id]) {
            next[id] = true;
            changed = true;
          }
        }
        if (!changed) return state;
        savePersistedToolDecisions({
          undoneToolCallIds: next,
          proposalDecisions: state.proposalDecisions,
        });
        return { undoneToolCallIds: next };
      });
    },

    unmarkToolsUndone: (ids) => {
      if (ids.length === 0) return;
      set((state) => {
        let changed = false;
        const next = { ...state.undoneToolCallIds };
        for (const id of ids) {
          if (id && next[id]) {
            delete next[id];
            changed = true;
          }
        }
        if (!changed) return state;
        savePersistedToolDecisions({
          undoneToolCallIds: next,
          proposalDecisions: state.proposalDecisions,
        });
        return { undoneToolCallIds: next };
      });
    },

    setProposalDecision: (toolCallId, decision) => {
      if (!toolCallId) return;
      set((state) => {
        const nextDecisions = {
          ...state.proposalDecisions,
          [toolCallId]: decision,
        };
        savePersistedToolDecisions({
          undoneToolCallIds: state.undoneToolCallIds,
          proposalDecisions: nextDecisions,
        });
        return { proposalDecisions: nextDecisions };
      });
    },

    setRevertBackup: (backup) => {
      set((state) => ({
        revertBackups: {
          ...state.revertBackups,
          [backup.sessionId]: backup,
        },
      }));
    },

    clearRevertBackup: (sessionId) => {
      set((state) => {
        if (!sessionId) {
          return Object.keys(state.revertBackups).length > 0 ? { revertBackups: {} } : state;
        }
        if (!state.revertBackups[sessionId]) return state;
        const next = { ...state.revertBackups };
        delete next[sessionId];
        return { revertBackups: next };
      });
    },

    removeSessionState: (sessionId) => {
      bumpSessionEpoch(sessionId);
      bumpMutationEpoch(sessionId);
      cancelRunEntry(sessionId);
      set((state) => ({
        ...stripSessionFromState(state, sessionId),
        ...recordSummaryChange(state, sessionId, null),
      }));
    },

    deleteSessionRuntime: async (sessionId) => {
      bumpSessionEpoch(sessionId);
      bumpMutationEpoch(sessionId);
      cancelRunEntry(sessionId);
      set((state) => {
        const cur = state.sessions[sessionId];
        if (!cur || !isRunningStatus(cur.status)) return state;
        return {
          sessions: {
            ...state.sessions,
            [sessionId]: { ...cur, status: "ready", lastTouchedAt: Date.now() },
          },
        };
      });
      await enqueuePersist(sessionId, () => deleteSession(sessionId));
      set((state) => ({
        ...stripSessionFromState(state, sessionId),
        ...recordSummaryChange(state, sessionId, null),
      }));
    },

    clearRuntimeError: () => {
      if (get().lastRuntimeError !== null) {
        set({ lastRuntimeError: null });
      }
    },

    clearSessionError: (sessionId) => {
      if (!sessionId) return;
      set((state) => {
        const cur = state.sessions[sessionId];
        if (!cur || (cur.error === undefined && cur.status !== "error")) {
          return state;
        }
        return {
          sessions: {
            ...state.sessions,
            [sessionId]: {
              ...cur,
              error: undefined,
              status: cur.status === "error" ? "ready" : cur.status,
              lastTouchedAt: Date.now(),
            },
          },
        };
      });
    },

    resetRuntimeForTests: () => {
      Array.from(activeRuns.values()).forEach((entry) => {
        entry.abort?.();
      });
      activeRuns.clear();
      sessionEpochs.clear();
      mutationEpochs.clear();
      activeLiveChains.clear();
      persistQueues.clear();
      try {
        getBrowserStorage()?.removeItem(TOOL_DECISIONS_STORAGE_KEY);
      } catch {
        // ignore storage errors
      }
      set({
        sessions: {},
        activeSession: null,
        contextMode: "follow",
        activeSessionByThread: {},
        undoneToolCallIds: {},
        proposalDecisions: {},
        revertBackups: {},
        summaryRevision: 0,
        summaryChanges: {},
        lastRuntimeError: null,
      });
    },
  };
});
