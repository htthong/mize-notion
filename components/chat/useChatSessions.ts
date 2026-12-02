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
import { computeRevertPlan, type RevertPlan } from "@/lib/ai/chat-revert";
import { prepareChatFileBundle, type PreparedAttachment } from "@/lib/ai/client-files";
import { editorRemote } from "@/lib/editor/editorRemote";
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
import { EMPTY_MESSAGES, revertRestoreSignature } from "./chatConstants";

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
  const pagesRef = useRef(pages);
  pagesRef.current = pages;

  const threadKey = currentId ?? "__none__";
  const [activeSessionId, setActiveSessionId] = useState<string>(() => {
    const remembered = useChatRuntime.getState().getActiveSessionForThread(threadKey);
    return remembered?.sessionId ?? createSessionId(threadKey);
  });
  const activeSessionIdRef = useRef(activeSessionId);
  const activeSessionContextRef = useRef<string>(
    useChatRuntime.getState().getActiveSessionForThread(threadKey)?.contextKey ?? threadKey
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
  const [pendingRevert, setPendingRevert] = useState<{ messageId: string; plan: RevertPlan } | null>(
    null
  );
  const [revertingPages, setRevertingPages] = useState(false);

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
  const lastRuntimeError = useChatRuntime((s) => s.lastRuntimeError);
  const seenSummaryRevRef = useRef(useChatRuntime.getState().summaryRevision);

  const messages = runtimeSession?.messages ?? EMPTY_MESSAGES;
  const input = runtimeSession?.input ?? "";
  const status = runtimeSession?.status ?? "ready";
  const error = runtimeSession?.error;
  const busy = status === "streaming" || status === "submitted";

  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const curKeyRef = useRef<string | null>(null);
  const pendingSelectSessionRef = useRef<{
    sessionId: string;
    contextKey: string;
    messageCount: number;
  } | null>(null);

  function refreshHasKey() {
    getMizeClient()
      .hasAiKey()
      .then((ok) => setHasKey(ok))
      .catch(() => setHasKey(false));
  }

  const setActiveSession = (id: string, ctxKey: string, rememberForThread = true) => {
    activeSessionIdRef.current = id;
    activeSessionContextRef.current = ctxKey;
    setActiveSessionId(id);
    if (rememberForThread) {
      useChatRuntime
        .getState()
        .setActiveSessionForThread(curKeyRef.current ?? threadKey, id, ctxKey);
    }
  };

  const chatBody = () => ({
    pageId: currentIdRef.current,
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
    const prev = curKeyRef.current;
    if (prev !== null && prev !== threadKey) {
      setPendingFiles([]);
      setPendingQuote(null);
      setPendingRevert(null);
    }
    curKeyRef.current = threadKey;
    if (textareaRef.current) textareaRef.current.style.height = "";

    const pending = pendingSelectSessionRef.current;
    if (pending && pending.contextKey === threadKey) {
      pendingSelectSessionRef.current = null;
      void loadSessionById(pending.sessionId, pending.contextKey, pending.messageCount);
      return () => {
        loadSeqRef.current += 1;
      };
    }

    const runtime = useChatRuntime.getState();
    const remembered = runtime.getActiveSessionForThread(threadKey);
    const rememberedState = remembered ? runtime.sessions[remembered.sessionId] : undefined;
    if (remembered && rememberedState && (rememberedState.hydrated || isSessionBusy(rememberedState))) {
      loadSeqRef.current += 1;
      isLoadingSessionRef.current = false;
      setLoadingSession(false);
      setLoadErrorSession(null);
      setActiveSession(remembered.sessionId, remembered.contextKey, true);
      return () => {
        loadSeqRef.current += 1;
      };
    }

    const seq = ++loadSeqRef.current;
    isLoadingSessionRef.current = true;
    setLoadingSession(true);
    setLoadErrorSession(null);
    setActiveSession(createSessionId(threadKey), threadKey, false);

    void listSessions(threadKey)
      .then(async (rawList) => {
        if (loadSeqRef.current !== seq || curKeyRef.current !== threadKey) return;
        const list = filterRegularChatSessions(rawList);
        if (historyScopeRef.current === "page") setSessions(list);
        const latest = list[0];
        if (!latest) {
          const freshId = createSessionId(threadKey);
          useChatRuntime.getState().ensureSession(freshId, threadKey, {
            hydrated: true,
            messages: [],
            input: "",
          });
          setActiveSession(freshId, threadKey, true);
          isLoadingSessionRef.current = false;
          setLoadingSession(false);
          return;
        }
        await loadSessionById(latest.id, latest.contextKey, latest.messageCount);
      })
      .catch((e) => {
        if (loadSeqRef.current !== seq) return;
        const freshId = createSessionId(threadKey);
        useChatRuntime.getState().ensureSession(freshId, threadKey, {
          hydrated: true,
          messages: [],
          input: "",
        });
        setActiveSession(freshId, threadKey, true);
        isLoadingSessionRef.current = false;
        setLoadingSession(false);
        setOpError(e instanceof Error ? e.message : "Không thể tải danh sách lịch sử.");
      });

    return () => {
      loadSeqRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadKey]);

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
  }, [queuedCaptureItems, textareaRef]);

  function ensureWritableSession() {
    const prevId = activeSessionIdRef.current;
    const prevCtx = activeSessionContextRef.current || threadKey;
    const rt = useChatRuntime.getState().sessions[prevId];
    const ownerId = rt?.hydrated ? rt.sessionId : null;
    if (shouldMintFreshSessionOnSend(prevId, ownerId)) {
      const activeThread = curKeyRef.current ?? threadKey;
      const freshId = createSessionId(activeThread);
      if (rt?.input) {
        useChatRuntime.getState().setSessionInput(prevId, prevCtx, "");
      }
      useChatRuntime.getState().ensureSession(freshId, activeThread, {
        hydrated: true,
        messages: [],
        input: "",
      });
      setActiveSession(freshId, activeThread, true);
      setLoadErrorSession(null);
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
    pendingSelectSessionRef.current = null;
    isLoadingSessionRef.current = false;
    setLoadingSession(false);
    setLoadErrorSession(null);
    setPendingRevert(null);
    const freshId = createSessionId(threadKey);
    useChatRuntime.getState().ensureSession(freshId, threadKey, {
      hydrated: true,
      messages: [],
      input: "",
    });
    setActiveSession(freshId, threadKey, true);
    setPendingFiles([]);
    setPendingQuote(null);
    setHistoryOpen(false);
    if (textareaRef.current) textareaRef.current.style.height = "";
  };

  const selectHistorySession = async (summary: ChatSessionSummary) => {
    const seq = ++loadSeqRef.current;
    setHistoryOpen(false);
    setLoadErrorSession(null);
    setPendingRevert(null);

    if (loadSeqRef.current !== seq) return;
    const activeThreadKey = curKeyRef.current ?? "__none__";
    if (summary.contextKey !== activeThreadKey) {
      const canSwitchContext =
        summary.contextKey === "__none__" || Boolean(pagesRef.current[summary.contextKey]);
      if (canSwitchContext) {
        pendingSelectSessionRef.current = {
          sessionId: summary.id,
          contextKey: summary.contextKey,
          messageCount: summary.messageCount,
        };
        select(summary.contextKey === "__none__" ? null : summary.contextKey);
        return;
      }
      await loadSessionById(summary.id, summary.contextKey, summary.messageCount);
      return;
    }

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
      pendingSelectSessionRef.current = null;
      isLoadingSessionRef.current = false;
      setLoadingSession(false);
      setLoadErrorSession(null);
      setPendingRevert(null);
      const freshId = createSessionId(threadKey);
      useChatRuntime.getState().ensureSession(freshId, threadKey, {
        hydrated: true,
        messages: [],
        input: "",
      });
      setActiveSession(freshId, threadKey, true);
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

  async function executeRevert(
    targetMessageId: string,
    restorePages: boolean,
    confirmedSignature?: string
  ) {
    const sid = activeSessionIdRef.current;
    const ctx = activeSessionContextRef.current || threadKey;
    const runtime = useChatRuntime.getState();
    if (isSessionBusy(runtime.sessions[sid])) {
      runtime.stopSession(sid);
    }
    await runtime.waitForSessionEffects(sid);

    const latestMsgs = useChatRuntime.getState().sessions[sid]?.messages ?? messagesRef.current;
    const targetIdx = latestMsgs.findIndex((m) => m.id === targetMessageId);
    if (targetIdx < 0) {
      setPendingRevert(null);
      return;
    }
    const latestUndone = new Set(Object.keys(useChatRuntime.getState().undoneToolCallIds));
    const freshPlan = computeRevertPlan(
      latestMsgs,
      targetIdx,
      latestUndone,
      useChatRuntime.getState().proposalDecisions
    );
    if (!freshPlan) {
      setPendingRevert(null);
      return;
    }
    const freshSignature = revertRestoreSignature(freshPlan);
    if (
      (!restorePages && confirmedSignature === undefined && freshPlan.pageRestores.length > 0) ||
      (restorePages && confirmedSignature !== undefined && freshSignature !== confirmedSignature)
    ) {
      setPendingRevert({ messageId: targetMessageId, plan: freshPlan });
      return;
    }

    const previousMessages = [...latestMsgs];
    const pageForwardSnapshots: { pageId: string; afterBody: string; toolCallIds: string[] }[] = [];

    if (restorePages && freshPlan.pageRestores.length > 0) {
      setRevertingPages(true);
      try {
        for (const r of freshPlan.pageRestores) {
          const curPage = await getMizeClient().getPage(r.pageId);
          pageForwardSnapshots.push({
            pageId: r.pageId,
            afterBody: curPage.body,
            toolCallIds: r.toolCallIds,
          });
        }
        for (const r of freshPlan.pageRestores) {
          await getMizeClient().updatePage(r.pageId, { body: r.prevBody });
          if (r.pageId === currentIdRef.current) {
            editorRemote.setBody?.(r.prevBody, { force: true });
          }
        }
        useChatRuntime
          .getState()
          .markToolsUndone(freshPlan.pageRestores.flatMap((r) => r.toolCallIds));
        await refresh();
      } catch (e) {
        setOpError(e instanceof Error ? e.message : "Không thể hoàn tác thay đổi trên trang.");
        setRevertingPages(false);
        return;
      }
      setRevertingPages(false);
    }

    setPendingRevert(null);
    if (!useChatRuntime.getState().sessions[sid]) {
      return;
    }
    if (activeSessionIdRef.current === sid) {
      setPendingQuote(null);
    }
    const summary = await useChatRuntime
      .getState()
      .revertSession(sid, ctx, freshPlan.keptMessages, freshPlan.restoredInput);

    if (!summary && freshPlan.keptMessages.length === 0) {
      setSessions((prev) => prev.filter((s) => s.id !== sid));
    }
    useChatRuntime.getState().setRevertBackup({
      sessionId: sid,
      contextKey: ctx,
      previousMessages,
      ...(pageForwardSnapshots.length > 0 ? { pageRestores: pageForwardSnapshots } : {}),
    });

    if (activeSessionIdRef.current === sid) {
      window.setTimeout(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.style.height = "auto";
          el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
        }
      }, 20);
    }
  }

  function handleRequestRevert(targetIndex: number) {
    const target = messages[targetIndex];
    if (!target) return;
    const plan = computeRevertPlan(messages, targetIndex, undone, proposalDecisions);
    if (!plan) return;
    if (plan.pageRestores.length > 0) {
      setPendingRevert({ messageId: target.id, plan });
      return;
    }
    void executeRevert(target.id, false);
  }

  async function undoChatRevert() {
    const backup = revertBackup;
    if (!backup) return;
    if (backup.pageRestores && backup.pageRestores.length > 0) {
      setRevertingPages(true);
      try {
        const updatedByToolId = new Map<string, string>();
        for (const r of backup.pageRestores) {
          const saved = await getMizeClient().updatePage(r.pageId, { body: r.afterBody });
          if (typeof saved?.updated === "string" && saved.updated) {
            for (const tcId of r.toolCallIds) {
              updatedByToolId.set(tcId, saved.updated);
            }
          }
          if (r.pageId === currentIdRef.current) {
            editorRemote.setBody?.(r.afterBody, { force: true });
          }
        }
        const rt = useChatRuntime.getState();
        rt.unmarkToolsUndone(backup.pageRestores.flatMap((r) => r.toolCallIds));
        updatedByToolId.forEach((appliedUpdated, tcId) => {
          const prev = rt.proposalDecisions[tcId];
          if (prev?.status === "accepted" && prev.appliedUpdated !== undefined) {
            rt.setProposalDecision(tcId, { ...prev, appliedUpdated });
          }
        });
        await refresh();
      } catch (e) {
        setOpError(e instanceof Error ? e.message : "Không thể khôi phục trang.");
        setRevertingPages(false);
        return;
      }
      setRevertingPages(false);
    }
    await useChatRuntime
      .getState()
      .revertSession(backup.sessionId, backup.contextKey, backup.previousMessages, "");
    useChatRuntime.getState().clearRevertBackup(backup.sessionId);
    if (textareaRef.current) textareaRef.current.style.height = "";
  }

  return {
    threadKey,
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
