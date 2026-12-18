"use client";

import { useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { MAX_ATTACHMENTS_PER_MESSAGE } from "@/lib/ai/attachments";
import { formatSelectionPrompt } from "@/lib/ai/capture";
import { decideQueuedSelectionAction } from "@/lib/ai/chat-activity";
import {
  canUseCachedSession,
  createSessionId,
  listSessions,
  loadSessionMessages,
  shouldMintFreshSessionOnSend,
  shouldSkipSessionReload,
} from "@/lib/ai/chat-history";
import { prepareChatFileBundle, type PreparedAttachment } from "@/lib/ai/client-files";
import type { PageMeta } from "@/lib/pages/types";
import { getMizeClient, type ChatSessionSummary } from "@/src/client";
import { useAiCapture } from "@/store/useAiCapture";
import { isSessionBusy, useChatRuntime } from "@/store/useChatRuntime";
import { useNotifications } from "@/store/useNotifications";
import {
  AI_NOTIFICATION_CONTEXT_KEY,
  AI_NOTIFICATION_SESSION_ID,
  filterRegularChatSessions,
} from "../AiNotificationThread";
import { EMPTY_MESSAGES } from "./chatConstants";
import { useChatRevert } from "./useChatRevert";

function applySummaryChangesAfter(
  baseList: ChatSessionSummary[],
  minSeqExclusive: number,
  scope: "page" | "all",
  activeContextKey: string | null
): { list: ChatSessionSummary[]; latestSeq: number } {
  const { summaryRevision, summaryChanges } = useChatRuntime.getState();
  const pending = Object.entries(summaryChanges)
    .filter(([, entry]) => entry.seq > minSeqExclusive)
    .sort(([, a], [, b]) => a.seq - b.seq);
  let next = filterRegularChatSessions(baseList);
  for (const [sid, entry] of pending) {
    if (!entry.summary) {
      next = next.filter((s) => s.id !== sid);
      continue;
    }
    const s = entry.summary;
    if (s.contextKey === AI_NOTIFICATION_CONTEXT_KEY || s.id === AI_NOTIFICATION_SESSION_ID) {
      continue;
    }
    if (scope === "page" && s.contextKey !== activeContextKey) {
      continue;
    }
    next = [s, ...next.filter((item) => item.id !== s.id)];
  }
  return { list: next, latestSeq: Math.max(minSeqExclusive, summaryRevision) };
}

export function useChatSessions({
  pages,
  currentId,
  refresh,
  select,
  reviewEditsRef,
  textareaRef,
}: {
  pages: Record<string, PageMeta>;
  currentId: string | null;
  refresh: (q?: string) => Promise<void>;
  select: (id: string | null) => void;
  reviewEditsRef: MutableRefObject<boolean>;
  textareaRef: MutableRefObject<HTMLTextAreaElement | null>;
}) {
  const [hasKey, setHasKey] = useState<boolean | null>(null);
  const hasKeyRef = useRef<boolean | null>(hasKey);
  hasKeyRef.current = hasKey;

  const [opError, setOpError] = useState<string | null>(null);
  const [pendingFiles, setPendingFiles] = useState<PreparedAttachment[]>([]);
  const [pendingQuote, setPendingQuote] = useState<string | null>(null);
  const [processingFiles, setProcessingFiles] = useState(0);
  const pendingFilesRef = useRef<PreparedAttachment[]>([]);
  pendingFilesRef.current = pendingFiles;

  const currentIdRef = useRef(currentId);
  currentIdRef.current = currentId;
  const hadPagesRef = useRef(false);
  if (Object.keys(pages).length > 0) {
    hadPagesRef.current = true;
  }

  const threadKey = currentId ?? "__none__";
  const contextMode = useChatRuntime((s) => s.contextMode);
  const setContextMode = useChatRuntime((s) => s.setContextMode);

  useEffect(() => {
    if (
      contextMode !== "follow" &&
      contextMode !== "workspace" &&
      (hadPagesRef.current || Object.keys(pages).length > 0) &&
      !pages[contextMode]
    ) {
      setContextMode("follow");
    }
  }, [contextMode, pages, setContextMode]);

  const effectivePageId: string | null =
    contextMode === "follow"
      ? currentId
      : contextMode === "workspace"
        ? null
        : pages[contextMode]
          ? contextMode
          : currentId;
  const effectivePageIdRef = useRef<string | null>(effectivePageId);
  effectivePageIdRef.current = effectivePageId;

  const [activeSessionId, setActiveSessionId] = useState<string>(() => {
    const remembered = useChatRuntime.getState().activeSession;
    return remembered?.sessionId ?? createSessionId(threadKey);
  });
  const activeSessionIdRef = useRef(activeSessionId);
  const activeSessionContextRef = useRef<string>(
    useChatRuntime.getState().activeSession?.contextKey ?? threadKey
  );
  const loadSeqRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const isLoadingSessionRef = useRef(false);
  const [loadingSession, setLoadingSession] = useState(false);
  const [loadErrorSession, setLoadErrorSession] = useState<{
    sessionId: string;
    contextKey: string;
    messageCount: number;
    message: string;
  } | null>(null);

  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyScope, setHistoryScope] = useState<"page" | "all">("page");
  const historyScopeRef = useRef(historyScope);
  historyScopeRef.current = historyScope;
  const [sessions, setSessions] = useState<ChatSessionSummary[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(false);

  const runtimeSession = useChatRuntime((s) => s.sessions[activeSessionId]);
  const undoneToolCallIds = useChatRuntime((s) => s.undoneToolCallIds);
  const proposalDecisions = useChatRuntime((s) => s.proposalDecisions);
  const undone = useMemo(() => new Set(Object.keys(undoneToolCallIds)), [undoneToolCallIds]);
  const revertBackup = useChatRuntime((s) => s.revertBackups[activeSessionId] ?? null);
  const summaryRevision = useChatRuntime((s) => s.summaryRevision);
  const resetEpoch = useChatRuntime((s) => s.resetEpoch);
  const lastRuntimeError = useChatRuntime((s) => s.lastRuntimeError);
  const seenSummaryRevRef = useRef(useChatRuntime.getState().summaryRevision);
  const seenResetEpochRef = useRef(resetEpoch);

  const messages = runtimeSession?.messages ?? EMPTY_MESSAGES;
  const input = runtimeSession?.input ?? "";
  const status = runtimeSession?.status ?? "ready";
  const error = runtimeSession?.error;
  const busy = status === "streaming" || status === "submitted";

  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const curKeyRef = useRef<string>(threadKey);
  curKeyRef.current = threadKey;

  const {
    pendingRevert,
    setPendingRevert,
    revertingPages,
    executeRevert,
    handleRequestRevert,
    undoChatRevert,
  } = useChatRevert({
    activeSessionIdRef,
    activeSessionContextRef,
    effectivePageIdRef,
    messagesRef,
    messages,
    undone,
    proposalDecisions,
    revertBackup,
    refresh,
    select,
    textareaRef,
    setOpError,
    setPendingQuote,
    setSessions,
  });

  function refreshHasKey() {
    getMizeClient()
      .hasAiKey()
      .then((ok) => setHasKey(ok))
      .catch(() => setHasKey(false));
  }

  const setActiveSession = (id: string, ctxKey: string, rememberGlobal = true) => {
    activeSessionIdRef.current = id;
    activeSessionContextRef.current = ctxKey;
    setActiveSessionId(id);
    if (rememberGlobal) {
      useChatRuntime.getState().setActiveSession(id, ctxKey);
    }
  };

  const chatBody = () => ({
    pageId: effectivePageIdRef.current,
    includeTree: true,
    includePageImages: true,
    sessionId: activeSessionIdRef.current,
    reviewEditsBeforeApply: reviewEditsRef.current,
  });

  const refreshSessions = async (scope: "page" | "all" = historyScope) => {
    const seq = ++refreshSeqRef.current;
    const revBefore = useChatRuntime.getState().summaryRevision;
    setLoadingSessions(true);
    try {
      const ctx = scope === "page" ? (curKeyRef.current ?? "__none__") : null;
      const list = filterRegularChatSessions(await listSessions(ctx));
      if (refreshSeqRef.current !== seq) return;
      const merged = applySummaryChangesAfter(list, revBefore, scope, curKeyRef.current);
      seenSummaryRevRef.current = merged.latestSeq;
      setSessions(merged.list);
    } catch (e) {
      if (refreshSeqRef.current !== seq) return;
      setOpError(e instanceof Error ? e.message : "Không thể tải danh sách lịch sử.");
    } finally {
      if (refreshSeqRef.current === seq) {
        setLoadingSessions(false);
      }
    }
  };

  const loadSessionById = async (
    sessionId: string,
    sessionContextKey: string,
    expectedMessageCount: number
  ) => {
    const seq = ++loadSeqRef.current;
    isLoadingSessionRef.current = true;
    setLoadingSession(true);
    setLoadErrorSession(null);
    setPendingRevert(null);
    setActiveSession(sessionId, sessionContextKey, true);
    setPendingFiles([]);
    if (textareaRef.current) textareaRef.current.style.height = "";

    const existing = useChatRuntime.getState().sessions[sessionId];
    if (
      existing &&
      (isSessionBusy(existing) ||
        (existing.hydrated &&
          canUseCachedSession(
            { messages: existing.messages, input: existing.input },
            expectedMessageCount
          )))
    ) {
      isLoadingSessionRef.current = false;
      setLoadingSession(false);
      return;
    }

    try {
      const saved = await loadSessionMessages(sessionId);
      if (loadSeqRef.current !== seq) return;
      useChatRuntime.getState().ensureSession(sessionId, sessionContextKey, {
        hydrated: saved.length > 0 || expectedMessageCount === 0,
        messages: saved,
        input: "",
        force: true,
      });
      isLoadingSessionRef.current = false;
      setLoadingSession(false);
    } catch (e) {
      if (loadSeqRef.current !== seq) return;
      isLoadingSessionRef.current = false;
      setLoadingSession(false);
      const errMsg = e instanceof Error ? e.message : "Không thể tải lịch sử trò chuyện.";
      setLoadErrorSession({
        sessionId,
        contextKey: sessionContextKey,
        messageCount: expectedMessageCount,
        message: errMsg,
      });
      setOpError(errMsg);
    }
  };

  useEffect(() => {
    const runtime = useChatRuntime.getState();
    const remembered = runtime.activeSession;
    const rememberedState = remembered ? runtime.sessions[remembered.sessionId] : undefined;
    if (remembered) {
      if (rememberedState && (rememberedState.hydrated || isSessionBusy(rememberedState))) {
        isLoadingSessionRef.current = false;
        setLoadingSession(false);
        setLoadErrorSession(null);
        setActiveSession(remembered.sessionId, remembered.contextKey, true);
        return () => {
          loadSeqRef.current += 1;
        };
      }
      void loadSessionById(remembered.sessionId, remembered.contextKey, 1);
      return () => {
        loadSeqRef.current += 1;
      };
    }

    const seq = ++loadSeqRef.current;
    const initContextKey = effectivePageIdRef.current ?? "__none__";
    isLoadingSessionRef.current = true;
    setLoadingSession(true);
    setLoadErrorSession(null);

    void listSessions(null)
      .then(async (rawList) => {
        if (loadSeqRef.current !== seq) return;
        const list = filterRegularChatSessions(rawList);
        const latest = list[0];
        if (!latest) {
          const freshId = activeSessionIdRef.current || createSessionId(initContextKey);
          useChatRuntime.getState().ensureSession(freshId, initContextKey, {
            hydrated: true,
            messages: [],
            input: "",
          });
          setActiveSession(freshId, initContextKey, true);
          isLoadingSessionRef.current = false;
          setLoadingSession(false);
          return;
        }
        await loadSessionById(latest.id, latest.contextKey, latest.messageCount);
      })
      .catch((e) => {
        if (loadSeqRef.current !== seq) return;
        const freshId = activeSessionIdRef.current || createSessionId(initContextKey);
        useChatRuntime.getState().ensureSession(freshId, initContextKey, {
          hydrated: true,
          messages: [],
          input: "",
        });
        setActiveSession(freshId, initContextKey, true);
        isLoadingSessionRef.current = false;
        setLoadingSession(false);
        setOpError(e instanceof Error ? e.message : "Không thể tải danh sách lịch sử.");
      });

    return () => {
      loadSeqRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (resetEpoch === seenResetEpochRef.current) return;
    seenResetEpochRef.current = resetEpoch;
    loadSeqRef.current += 1;
    refreshSeqRef.current += 1;
    isLoadingSessionRef.current = false;
    setLoadingSession(false);
    setLoadingSessions(false);
    seenSummaryRevRef.current = useChatRuntime.getState().summaryRevision;
    setSessions([]);
    setPendingFiles([]);
    setPendingQuote(null);
    setPendingRevert(null);
    setLoadErrorSession(null);
    setOpError(null);
    const ctxKey = curKeyRef.current;
    const freshId = createSessionId(ctxKey);
    useChatRuntime.getState().ensureSession(freshId, ctxKey, {
      hydrated: true,
      messages: [],
      input: "",
    });
    setActiveSession(freshId, ctxKey, true);
  }, [resetEpoch]);

  useEffect(() => {
    if (summaryRevision <= seenSummaryRevRef.current) return;
    const minSeq = seenSummaryRevRef.current;
    seenSummaryRevRef.current = summaryRevision;
    setSessions((prev) =>
      applySummaryChangesAfter(prev, minSeq, historyScopeRef.current, curKeyRef.current).list
    );
  }, [summaryRevision]);

  useEffect(() => {
    if (!lastRuntimeError) return;
    setOpError(lastRuntimeError.message);
    useChatRuntime.getState().clearRuntimeError();
  }, [lastRuntimeError]);

  const queuedCaptureItems = useAiCapture((s) => s.queuedAttachments);
  useEffect(() => {
    if (queuedCaptureItems.length === 0) return;
    if (loadingSession || isLoadingSessionRef.current) return;
    const items = useAiCapture.getState().consumeQueuedAttachments();
    if (items.length === 0) return;
    setPendingFiles((prev) => {
      const combined = [...prev, ...items];
      if (combined.length > MAX_ATTACHMENTS_PER_MESSAGE) {
        setOpError(`Tối đa ${MAX_ATTACHMENTS_PER_MESSAGE} tệp đính kèm cho mỗi tin nhắn.`);
      }
      return combined.slice(0, MAX_ATTACHMENTS_PER_MESSAGE);
    });
    setHistoryOpen(false);
    useNotifications.getState().closeAiNotifications();
    window.setTimeout(() => textareaRef.current?.focus(), 20);
  }, [queuedCaptureItems, loadingSession, textareaRef]);

  function ensureWritableSession() {
    const prevId = activeSessionIdRef.current;
    const prevCtx = activeSessionContextRef.current || effectivePageIdRef.current || "__none__";
    const rt = useChatRuntime.getState().sessions[prevId];
    const ownerId = rt?.hydrated ? rt.sessionId : null;
    if (shouldMintFreshSessionOnSend(prevId, ownerId)) {
      const activeCtx = effectivePageIdRef.current ?? "__none__";
      const freshId = createSessionId(activeCtx);
      if (rt?.input) {
        useChatRuntime.getState().setSessionInput(prevId, prevCtx, "");
      }
      useChatRuntime.getState().ensureSession(freshId, activeCtx, {
        hydrated: true,
        messages: [],
        input: "",
      });
      setActiveSession(freshId, activeCtx, true);
      setLoadErrorSession(null);
    } else if ((rt?.messages.length ?? 0) === 0) {
      const nextCtx = effectivePageIdRef.current ?? "__none__";
      if (activeSessionContextRef.current !== nextCtx || rt?.contextKey !== nextCtx) {
        useChatRuntime.getState().syncEmptySessionContext(prevId, nextCtx);
        setActiveSession(prevId, nextCtx, true);
      }
    }
    setPendingRevert(null);
    useChatRuntime.getState().clearRevertBackup(activeSessionIdRef.current);
  }

  function appendUserMessage(prompt: string) {
    if (
      isSessionBusy(useChatRuntime.getState().sessions[activeSessionIdRef.current]) ||
      isLoadingSessionRef.current
    ) {
      return Promise.resolve();
    }
    ensureWritableSession();
    return useChatRuntime.getState().sendMessage({
      sessionId: activeSessionIdRef.current,
      contextKey: activeSessionContextRef.current || threadKey,
      content: prompt,
      body: chatBody(),
    });
  }

  const queuedSelection = useAiCapture((s) => s.pendingSelection);
  useEffect(() => {
    const action = decideQueuedSelectionAction({
      hasSelection: Boolean(queuedSelection?.text),
      selectionIntent: queuedSelection?.intent,
      loadingSession: loadingSession || isLoadingSessionRef.current,
      hasKey: hasKeyRef.current,
      sessionBusy: isSessionBusy(useChatRuntime.getState().sessions[activeSessionIdRef.current]),
    });
    if (action === "noop" || action === "wait") return;
    const sel = useAiCapture.getState().consumePendingSelection();
    if (!sel?.text) return;
    setHistoryOpen(false);
    useNotifications.getState().closeAiNotifications();
    if (action === "send_extract_tasks") {
      void appendUserMessage(
        formatSelectionPrompt(
          sel.text,
          "Tách đoạn trên thành danh sách công việc gắn với trang hiện tại và đề xuất lịch bằng proposeTaskPlan."
        )
      );
      return;
    }
    setPendingQuote(sel.text);
    window.setTimeout(() => textareaRef.current?.focus(), 20);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queuedSelection, loadingSession, hasKey]);

  useEffect(() => {
    refreshHasKey();
    const onSaved = () => refreshHasKey();
    window.addEventListener("mize:settings-saved", onSaved);
    return () => window.removeEventListener("mize:settings-saved", onSaved);
  }, []);

  useEffect(() => {
    if (Object.keys(pages).length === 0) void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!opError) return;
    const t = setTimeout(() => setOpError(null), 5000);
    return () => clearTimeout(t);
  }, [opError]);

  useEffect(() => {
    if (historyOpen) {
      void refreshSessions(historyScope);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [historyOpen, historyScope, threadKey]);

  const startNewChat = () => {
    loadSeqRef.current += 1;
    isLoadingSessionRef.current = false;
    setLoadingSession(false);
    setLoadErrorSession(null);
    setPendingRevert(null);
    const activeCtx = effectivePageIdRef.current ?? "__none__";
    const freshId = createSessionId(activeCtx);
    useChatRuntime.getState().ensureSession(freshId, activeCtx, {
      hydrated: true,
      messages: [],
      input: "",
    });
    setActiveSession(freshId, activeCtx, true);
    setPendingFiles([]);
    setPendingQuote(null);
    setHistoryOpen(false);
    if (textareaRef.current) textareaRef.current.style.height = "";
  };

  const selectHistorySession = async (summary: ChatSessionSummary) => {
    setHistoryOpen(false);
    setLoadErrorSession(null);
    setPendingRevert(null);

    const rt = useChatRuntime.getState().sessions[summary.id];
    if (
      !isSessionBusy(rt) &&
      shouldSkipSessionReload(
        activeSessionIdRef.current,
        summary.id,
        messagesRef.current.length,
        summary.messageCount,
        isLoadingSessionRef.current
      )
    ) {
      return;
    }

    await loadSessionById(summary.id, summary.contextKey, summary.messageCount);
  };

  const removeHistorySession = async (sessionId: string) => {
    try {
      await useChatRuntime.getState().deleteSessionRuntime(sessionId);
    } catch (e) {
      setOpError(e instanceof Error ? e.message : "Không thể xóa hội thoại.");
      return;
    }
    setSessions((prev) => prev.filter((s) => s.id !== sessionId));
    if (sessionId === activeSessionIdRef.current) {
      loadSeqRef.current += 1;
      isLoadingSessionRef.current = false;
      setLoadingSession(false);
      setLoadErrorSession(null);
      setPendingRevert(null);
      const activeCtx = effectivePageIdRef.current ?? "__none__";
      const freshId = createSessionId(activeCtx);
      useChatRuntime.getState().ensureSession(freshId, activeCtx, {
        hydrated: true,
        messages: [],
        input: "",
      });
      setActiveSession(freshId, activeCtx, true);
      setPendingFiles([]);
      setPendingQuote(null);
    }
  };

  async function addFiles(fileList: FileList | File[]) {
    const incoming = Array.from(fileList);
    if (incoming.length === 0) return;
    const remaining = MAX_ATTACHMENTS_PER_MESSAGE - pendingFilesRef.current.length;
    if (remaining <= 0) {
      setOpError(`Tối đa ${MAX_ATTACHMENTS_PER_MESSAGE} tệp đính kèm cho mỗi tin nhắn.`);
      return;
    }
    const batch = incoming.slice(0, remaining);
    if (incoming.length > remaining) {
      setOpError(`Chỉ nhận thêm ${remaining} tệp (tối đa ${MAX_ATTACHMENTS_PER_MESSAGE} tệp mỗi tin nhắn).`);
    }

    setProcessingFiles((n) => n + batch.length);
    try {
      const results = await Promise.allSettled(batch.map((f) => prepareChatFileBundle(f)));
      const ok: PreparedAttachment[] = [];
      const errors: string[] = [];
      for (const res of results) {
        if (res.status === "fulfilled") ok.push(...res.value);
        else errors.push(res.reason instanceof Error ? res.reason.message : "Không thể xử lý tệp.");
      }
      if (ok.length > 0) {
        const capLeft = Math.max(0, MAX_ATTACHMENTS_PER_MESSAGE - pendingFilesRef.current.length);
        if (ok.length > capLeft) {
          setOpError(`Chỉ nhận thêm ${capLeft} tệp/ảnh (tối đa ${MAX_ATTACHMENTS_PER_MESSAGE} mỗi tin nhắn).`);
        }
        setPendingFiles((prev) => [...prev, ...ok].slice(0, MAX_ATTACHMENTS_PER_MESSAGE));
      }
      if (errors.length > 0) {
        setOpError(errors[0]);
      }
    } finally {
      setProcessingFiles((n) => Math.max(0, n - batch.length));
    }
  }

  function removePendingFile(id: string) {
    setPendingFiles((prev) => prev.filter((f) => f.id !== id));
  }

  function submitMessage(_e?: React.SyntheticEvent) {
    if (busy || processingFiles > 0 || isLoadingSessionRef.current) return;
    const trimmed = input.trim();
    const quote = pendingQuote;
    const atts = pendingFiles.map((f) => f.attachment);
    if (!trimmed && !quote && atts.length === 0) return;

    ensureWritableSession();
    setPendingFiles([]);
    setPendingQuote(null);
    if (textareaRef.current) textareaRef.current.style.height = "";

    const body = chatBody();
    const experimental_attachments = atts.length > 0 ? atts : undefined;
    const content = quote
      ? formatSelectionPrompt(quote, trimmed || undefined)
      : trimmed || "Hãy xem và phân tích tệp đính kèm.";

    void useChatRuntime.getState().sendMessage({
      sessionId: activeSessionIdRef.current,
      contextKey: activeSessionContextRef.current || threadKey,
      content,
      body,
      experimental_attachments,
    });
  }

  return {
    threadKey,
    contextMode,
    setContextMode,
    effectivePageId,
    hasKey,
    opError,
    setOpError,
    pendingFiles,
    setPendingFiles,
    pendingQuote,
    setPendingQuote,
    processingFiles,
    activeSessionId,
    activeSessionIdRef,
    activeSessionContextRef,
    loadingSession,
    loadErrorSession,
    pendingRevert,
    setPendingRevert,
    revertingPages,
    historyOpen,
    setHistoryOpen,
    historyScope,
    setHistoryScope,
    sessions,
    loadingSessions,
    messages,
    input,
    status,
    error,
    busy,
    undone,
    proposalDecisions,
    revertBackup,
    chatBody,
    loadSessionById,
    startNewChat,
    selectHistorySession,
    removeHistorySession,
    addFiles,
    removePendingFile,
    submitMessage,
    appendUserMessage,
    executeRevert,
    handleRequestRevert,
    undoChatRevert,
    setSessionInput: (value: string) =>
      useChatRuntime
        .getState()
        .setSessionInput(
          activeSessionIdRef.current,
          activeSessionContextRef.current || threadKey,
          value
        ),
    stopActiveSession: () => useChatRuntime.getState().stopSession(activeSessionIdRef.current),
    reloadActiveSession: () =>
      useChatRuntime.getState().reloadSession({
        sessionId: activeSessionIdRef.current,
        contextKey: activeSessionContextRef.current || threadKey,
        body: chatBody(),
      }),
    clearRevertBackup: (sessionId: string) =>
      useChatRuntime.getState().clearRevertBackup(sessionId),
  };
}
