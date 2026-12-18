import { create } from "zustand";
import type { ChatSessionSummary, ChatUiMessage } from "@/src/client";
import type { ChatAttachment } from "@/lib/ai/attachments";
import type { ChatBodyOptions } from "@/lib/ai/stream-events";
import {
  activeLiveChains,
  bumpMutationEpoch,
  bumpSessionEpoch,
  cancelRunEntry,
  deletePersistedSession,
  getRuntimeGeneration,
  getSessionEpoch,
  hasActiveAiStreams,
  isRunningStatus,
  isSessionBusy,
  loadPersistedToolDecisions,
  makeId,
  MAX_CACHED_IDLE_SESSIONS,
  persistSessionMessages,
  pruneIdleSessions,
  recordSummaryChange,
  resetRuntimeSingletons,
  savePersistedToolDecisions,
  stripSessionFromState,
  type ChatRunStatus,
  type AppliedPlanRecord,
  type ProposalDecision,
  type SessionRuntime,
  type ChatRuntimeError,
  type RevertBackup,
  type SummaryChangeEntry,
} from "./chatRuntime/persistence";
import { runSessionStream } from "./chatRuntime/streamRunner";

export {
  hasActiveAiStreams,
  isSessionBusy,
  loadPersistedToolDecisions,
  MAX_CACHED_IDLE_SESSIONS,
  savePersistedToolDecisions,
};
export type {
  AppliedPlanRecord,
  ChatRunStatus,
  ChatRuntimeError,
  ProposalDecision,
  RevertBackup,
  SessionRuntime,
  SummaryChangeEntry,
};

let runtimeErrorCounter = 0;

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
  resetEpoch: number;
  lastRuntimeError: ChatRuntimeError | null;

  setActiveSession: (sessionId: string, contextKey: string) => void;
  setContextMode: (mode: "follow" | "workspace" | string) => void;
  syncEmptySessionContext: (sessionId: string, contextKey: string) => void;
  setActiveSessionForThread: (threadKey: string, sessionId: string, contextKey: string) => void;
  getActiveSessionForThread: (
    threadKey: string
  ) => { sessionId: string; contextKey: string } | undefined;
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
  resetRuntime: () => void;
  resetRuntimeForTests: () => void;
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

  const updateSession = (
    sessionId: string,
    updater: (cur: SessionRuntime) => SessionRuntime | null
  ) => {
    set((state) => {
      const cur = state.sessions[sessionId];
      if (!cur) return state;
      const nextSession = updater(cur);
      if (!nextSession) return state;
      return {
        sessions: {
          ...state.sessions,
          [sessionId]: nextSession,
        },
      };
    });
  };

  const persistSession = (
    sessionId: string,
    contextKey: string,
    messages: ChatUiMessage[],
    expectedEpoch?: number
  ): Promise<ChatSessionSummary | null> =>
    persistSessionMessages(
      { sessionId, contextKey, messages, expectedEpoch },
      {
        onPersisted: (summary) => {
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
        },
        reportError,
      }
    );

  const streamDeps = { updateSession, persistSession, reportError };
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
    resetEpoch: 0,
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

    getActiveSessionForThread: (threadKey) => get().activeSessionByThread[threadKey],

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
        return {
          sessions: pruneIdleSessions(
            { ...state.sessions, [sessionId]: nextSession },
            state.activeSessionByThread,
            state.activeSession
          ),
        };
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
      const startGen = getRuntimeGeneration();
      await (activeLiveChains.get(sessionId) ?? Promise.resolve());
      if (getRuntimeGeneration() !== startGen) return;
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
      await runSessionStream(streamDeps, sessionId, contextKey, nextHistory, body);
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
      await runSessionStream(streamDeps, sessionId, contextKey, trimmed, body);
    },

    stopSession: (sessionId) => {
      const epoch = bumpSessionEpoch(sessionId);
      cancelRunEntry(sessionId);
      const cur = get().sessions[sessionId];
      if (!cur) return;
      updateSession(sessionId, (latest) => ({
        ...latest,
        status: "ready",
        error: undefined,
        lastTouchedAt: Date.now(),
      }));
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
      const startGen = getRuntimeGeneration();
      bumpSessionEpoch(sessionId);
      bumpMutationEpoch(sessionId);
      cancelRunEntry(sessionId);
      updateSession(sessionId, (cur) =>
        isRunningStatus(cur.status) ? { ...cur, status: "ready", lastTouchedAt: Date.now() } : null
      );
      await deletePersistedSession(sessionId);
      if (getRuntimeGeneration() !== startGen) return;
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
      updateSession(sessionId, (cur) => {
        if (cur.error === undefined && cur.status !== "error") return null;
        return {
          ...cur,
          error: undefined,
          status: cur.status === "error" ? "ready" : cur.status,
          lastTouchedAt: Date.now(),
        };
      });
    },

    resetRuntime: () => {
      resetRuntimeSingletons();
      set((state) => ({
        sessions: {},
        activeSession: null,
        contextMode: "follow",
        activeSessionByThread: {},
        undoneToolCallIds: {},
        proposalDecisions: {},
        revertBackups: {},
        summaryRevision: state.summaryRevision,
        summaryChanges: {},
        resetEpoch: state.resetEpoch + 1,
        lastRuntimeError: null,
      }));
    },

    resetRuntimeForTests: () => {
      get().resetRuntime();
    },
  };
});
