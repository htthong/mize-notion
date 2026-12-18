import {
  type ChatSessionSummary,
  type ChatUiMessage,
} from "@/src/client";
import type { TaskItem } from "@/src/client/MizeClient";
import { deleteSession, saveSessionMessages } from "@/lib/ai/chat-history";
import type { RedoRevertStep } from "@/lib/ai/chat-revert";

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

export interface ActiveRunEntry {
  runSeq: number;
  abort: (() => void) | null;
}

export const TOOL_DECISIONS_STORAGE_KEY = "mize:chatToolDecisions:v1";
const MAX_PERSISTED_DECISIONS = 100;
const MAX_PERSISTED_UNDONE_IDS = 300;
export const MAX_CACHED_IDLE_SESSIONS = 25;
const MAX_SUMMARY_CHANGE_HISTORY = 100;

// Shared singleton maps across chatRuntime modules so epoch/queue state stays unified.
export const activeRuns = new Map<string, ActiveRunEntry>();
export const sessionEpochs = new Map<string, number>();
export const mutationEpochs = new Map<string, number>();
export const activeLiveChains = new Map<string, Promise<void>>();
export const persistQueues = new Map<string, Promise<unknown>>();
let runSeqCounter = 0;

export function nextRunSeq(): number {
  return ++runSeqCounter;
}

export function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
}

export function getBrowserStorage(): Storage | null {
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

export function clearPersistedToolDecisions(): void {
  try {
    getBrowserStorage()?.removeItem(TOOL_DECISIONS_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

export function trackLiveChain(sessionId: string, p: Promise<void>): void {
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

export function enqueuePersist<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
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

export function bumpSessionEpoch(sessionId: string): number {
  const next = (sessionEpochs.get(sessionId) ?? 0) + 1;
  sessionEpochs.set(sessionId, next);
  return next;
}

export function getSessionEpoch(sessionId: string): number {
  return sessionEpochs.get(sessionId) ?? 0;
}

export function bumpMutationEpoch(sessionId: string): number {
  const next = (mutationEpochs.get(sessionId) ?? 0) + 1;
  mutationEpochs.set(sessionId, next);
  return next;
}

export function getMutationEpoch(sessionId: string): number {
  return mutationEpochs.get(sessionId) ?? 0;
}

export function makeId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function isRunningStatus(status: ChatRunStatus): boolean {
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

export function pruneIdleSessions(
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

export function recordSummaryChange(
  state: { summaryRevision: number; summaryChanges: Record<string, SummaryChangeEntry> },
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

export function stripSessionFromState(
  state: {
    sessions: Record<string, SessionRuntime>;
    activeSession: { sessionId: string; contextKey: string } | null;
    activeSessionByThread: Record<string, { sessionId: string; contextKey: string }>;
    revertBackups: Record<string, RevertBackup>;
  },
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

export function cancelRunEntry(sessionId: string): void {
  const existing = activeRuns.get(sessionId);
  if (existing) {
    activeRuns.delete(sessionId);
    existing.abort?.();
  }
}

let runtimeGeneration = 0;

export function getRuntimeGeneration(): number {
  return runtimeGeneration;
}

export function resetRuntimeSingletons(): void {
  runtimeGeneration += 1;
  Array.from(activeRuns.values()).forEach((entry) => {
    entry.abort?.();
  });
  activeRuns.clear();
  sessionEpochs.clear();
  mutationEpochs.clear();
  activeLiveChains.clear();
  persistQueues.clear();
  clearPersistedToolDecisions();
}

export function persistSessionMessages(
  params: {
    sessionId: string;
    contextKey: string;
    messages: ChatUiMessage[];
    expectedEpoch?: number;
  },
  callbacks: {
    onPersisted: (summary: ChatSessionSummary | null) => void;
    reportError: (message: string) => void;
  }
): Promise<ChatSessionSummary | null> {
  const { sessionId, contextKey, messages, expectedEpoch } = params;
  const startGen = getRuntimeGeneration();
  const isStale = () =>
    getRuntimeGeneration() !== startGen ||
    (expectedEpoch !== undefined && getSessionEpoch(sessionId) !== expectedEpoch);
  if (isStale()) {
    return Promise.resolve(null);
  }
  return enqueuePersist(sessionId, async () => {
    try {
      if (isStale()) {
        return null;
      }
      const summary = await saveSessionMessages(sessionId, contextKey, messages);
      if (isStale()) {
        return summary;
      }
      callbacks.onPersisted(summary);
      return summary;
    } catch (e) {
      if (!isStale()) {
        callbacks.reportError(
          e instanceof Error ? e.message : "Không thể lưu lịch sử trò chuyện."
        );
      }
      return null;
    }
  });
}

export function deletePersistedSession(sessionId: string): Promise<void> {
  return enqueuePersist(sessionId, () => deleteSession(sessionId));
}
