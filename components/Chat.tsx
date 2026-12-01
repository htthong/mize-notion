"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUp,
  ArrowUpRight,
  Bell,
  Calendar,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Crop,
  Eye,
  FileCode,
  FileSpreadsheet,
  FileText,
  GitBranch,
  History,
  Image as ImageIcon,
  KeyRound,
  Loader2,
  Maximize2,
  MessageSquare,
  Minimize2,
  Paperclip,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Wand2,
  X,
} from "lucide-react";
import { useNotifications } from "@/store/useNotifications";
import { usePages } from "@/store/usePages";
import { useAiCapture } from "@/store/useAiCapture";
import { useTasks } from "@/store/useTasks";
import { useWorkspaceView } from "@/store/useWorkspaceView";
import { isSessionBusy, useChatRuntime } from "@/store/useChatRuntime";
import { editorRemote } from "@/lib/editor/editorRemote";
import {
  getMizeClient,
  type ChatSessionSummary,
  type ChatToolInvocation,
  type ChatUiMessage,
} from "@/src/client";
import { computeLineDiff, diffStats } from "@/lib/pages/diff";
import { formatUnreadBadgeCount } from "@/lib/notifications/format";
import {
  analyzeAssistantMessage,
  decideQueuedSelectionAction,
  formatConfirmCard,
} from "@/lib/ai/chat-activity";
import { computeRevertPlan, type RevertPlan } from "@/lib/ai/chat-revert";
import {
  AI_NOTIFICATION_CONTEXT_KEY,
  AI_NOTIFICATION_SESSION_ID,
  AiNotificationThread,
  filterRegularChatSessions,
} from "./AiNotificationThread";
import { ChatTaskCard, undoTaskToolResult } from "./tasks/ChatTaskCard";
import { ChatMarkdown } from "./ChatMarkdown";
import {
  ContentDiffProposalCard,
  executeContentDiffAccept,
  executeContentDiffUndo,
} from "./ContentDiffProposalCard";
import {
  TaskPlanProposalCard,
  executeTaskPlanAccept,
  executeTaskPlanUndo,
} from "./tasks/TaskPlanProposalCard";
import {
  ACCEPTED_FILE_INPUT,
  formatFileSize,
  MAX_ATTACHMENTS_PER_MESSAGE,
  type AttachmentKind,
} from "@/lib/ai/attachments";
import { formatSelectionPrompt } from "@/lib/ai/capture";
import { prepareChatFileBundle, type PreparedAttachment } from "@/lib/ai/client-files";
import { ImageCropModal } from "./ImageCropModal";
import { Tooltip } from "./Tooltip";
import {
  canUseCachedSession,
  createSessionId,
  formatRelativeTimeVi,
  listSessions,
  loadSessionMessages,
  shouldMintFreshSessionOnSend,
  shouldSkipSessionReload,
} from "@/lib/ai/chat-history";

const QUICK_PROMPTS = [
  {
    label: "Tóm tắt trang",
    hint: "Rút gọn ý chính",
    prompt: "Tóm tắt ngắn gọn các ý chính của trang hiện tại.",
    Icon: FileText,
    tint: "bg-indigo-500/10 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-400",
  },
  {
    label: "Tạo checklist",
    hint: "Các đầu việc cụ thể",
    prompt: "Dựa trên nội dung trang hiện tại, đề xuất và thêm một checklist các việc cần làm cụ thể.",
    Icon: CheckSquare,
    tint: "bg-emerald-500/10 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-400",
  },
  {
    label: "Chuẩn hóa văn phong",
    hint: "Rõ ràng & mạch lạc hơn",
    prompt: "Biên tập lại nội dung trang hiện tại cho rõ ràng, mạch lạc hơn nhưng giữ nguyên ý và các thẻ trang con.",
    Icon: Wand2,
    tint: "bg-violet-500/10 text-violet-600 dark:bg-violet-500/15 dark:text-violet-400",
  },
  {
    label: "Tách trang con",
    hint: "Gợi ý cấu trúc cây",
    prompt: "Đề xuất các phần trong trang hiện tại nên tách thành trang con để dễ quản lý hơn.",
    Icon: GitBranch,
    tint: "bg-amber-500/10 text-amber-600 dark:bg-amber-500/15 dark:text-amber-400",
  },
];

const TASK_QUICK_PROMPTS = [
  {
    label: "Lên lịch hôm nay",
    hint: "Chia khung giờ trống hợp lý",
    prompt:
      "Xem toàn bộ công việc quá hạn, hôm nay và chưa xếp ngày, rồi dùng proposeTaskPlan sắp xếp khung giờ hợp lý cho hôm nay.",
    Icon: Calendar,
    tint: "bg-indigo-500/10 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-400",
  },
  {
    label: "Dọn việc cuối ngày",
    hint: "Dời các việc chưa xong",
    prompt:
      "Kiểm tra các công việc còn tồn hôm nay và quá hạn, dùng proposeTaskPlan đề xuất dời sang ngày mai hoặc tuần này cho gọn.",
    Icon: Clock,
    tint: "bg-emerald-500/10 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-400",
  },
];

function AttachmentIcon({ kind, className }: { kind: AttachmentKind; className?: string }) {
  if (kind === "image") return <ImageIcon className={className} strokeWidth={1.75} />;
  if (kind === "xlsx") return <FileSpreadsheet className={className} strokeWidth={1.75} />;
  if (kind === "text") return <FileCode className={className} strokeWidth={1.75} />;
  return <FileText className={className} strokeWidth={1.75} />;
}

const EMPTY_MESSAGES: ChatUiMessage[] = [];

type ToolResult = Record<string, unknown>;

function asResult(v: unknown): ToolResult | null {
  return v && typeof v === "object" ? (v as ToolResult) : null;
}

function messageText(m: ChatUiMessage): string {
  if (m.content) return m.content;
  return (m.parts ?? [])
    .filter((p) => p.type === "text")
    .map((p) => (p.type === "text" ? p.text : ""))
    .join("");
}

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

function HistorySessionRow({
  summary,
  isActive,
  historyScope,
  contextLabel,
  onSelect,
  onRemove,
}: {
  summary: ChatSessionSummary;
  isActive: boolean;
  historyScope: "page" | "all";
  contextLabel: string;
  onSelect: (summary: ChatSessionSummary) => void;
  onRemove: (sessionId: string) => void;
}) {
  const rt = useChatRuntime((s) => s.sessions[summary.id]);
  const rowStreaming = isSessionBusy(rt);
  const displayCount = rt && rt.messages.length > 0 ? rt.messages.length : summary.messageCount;

  return (
    <li className="group relative">
      <button
        type="button"
        onClick={() => onSelect(summary)}
        className={`flex w-full flex-col gap-1 rounded-xl border px-3 py-2 pr-8 text-left transition ${
          isActive
            ? "border-indigo-300/90 bg-indigo-50/70 dark:border-indigo-500/40 dark:bg-indigo-500/12"
            : "border-transparent hover:border-zinc-200/80 hover:bg-zinc-50 dark:hover:border-white/[0.07] dark:hover:bg-white/[0.04]"
        }`}
      >
        <div className="flex items-center gap-1.5">
          <span
            className={`min-w-0 truncate text-[12.5px] font-medium ${
              isActive ? "text-indigo-900 dark:text-indigo-200" : "text-zinc-800 dark:text-zinc-200"
            }`}
          >
            {summary.title}
          </span>
          {rowStreaming && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-indigo-100 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300">
              <Loader2 className="h-2.5 w-2.5 animate-spin" />
              Đang trả lời
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-zinc-500 dark:text-zinc-400">
          <span>{formatRelativeTimeVi(summary.updatedAt)}</span>
          <span>·</span>
          <span>{displayCount} tin nhắn</span>
          {historyScope === "all" && (
            <>
              <span>·</span>
              <span className="max-w-[130px] truncate rounded bg-zinc-200/70 px-1.5 py-0.5 text-[10px] font-medium text-zinc-600 dark:bg-white/[0.08] dark:text-zinc-300">
                {contextLabel}
              </span>
            </>
          )}
        </div>
      </button>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onRemove(summary.id);
        }}
        aria-label={`Xóa hội thoại ${summary.title}`}
        title="Xóa hội thoại này"
        className="absolute right-2 top-2.5 flex h-6 w-6 items-center justify-center rounded-md text-zinc-400 opacity-0 transition hover:bg-red-50 hover:text-red-600 group-hover:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100 dark:hover:bg-red-950/50 dark:hover:text-red-400"
      >
        <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
      </button>
    </li>
  );
}

export interface ChatProps {
  onClose?: () => void;
  expanded?: boolean;
  onToggleExpand?: () => void;
}

export function Chat({ onClose, expanded = false, onToggleExpand }: ChatProps) {
  const { pages, currentId, refresh, select } = usePages();
  const workspaceView = useWorkspaceView((s) => s.view);
  const unreadReminders = useNotifications((s) => s.unread);
  const aiThreadOpen = useNotifications((s) => s.aiThreadOpen);
  const [cropModalTarget, setCropModalTarget] = useState<PreparedAttachment | null>(null);
  const [hasKey, setHasKey] = useState<boolean | null>(null);
  const hasKeyRef = useRef<boolean | null>(hasKey);
  hasKeyRef.current = hasKey;
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  function refreshHasKey() {
    getMizeClient()
      .hasAiKey()
      .then((ok) => setHasKey(ok))
      .catch(() => setHasKey(false));
  }
  const [opError, setOpError] = useState<string | null>(null);
  const [expandedDiffs, setExpandedDiffs] = useState<Set<string>>(new Set());
  const [expandedActivities, setExpandedActivities] = useState<Set<string>>(new Set());
  const [pendingFiles, setPendingFiles] = useState<PreparedAttachment[]>([]);
  const [pendingQuote, setPendingQuote] = useState<string | null>(null);
  const [reviewEdits, setReviewEdits] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    return window.localStorage.getItem("mize:reviewEdits") === "1";
  });
  const reviewEditsRef = useRef(reviewEdits);
  reviewEditsRef.current = reviewEdits;
  const [processingFiles, setProcessingFiles] = useState(0);
  const [draggingOver, setDraggingOver] = useState(false);
  const listRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const dragDepthRef = useRef(0);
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
  const [historyQuery, setHistoryQuery] = useState("");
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

  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const inputRef = useRef(input);
  inputRef.current = input;
  const statusRef = useRef(status);
  statusRef.current = status;

  const curKeyRef = useRef<string | null>(null);
  const pendingSelectSessionRef = useRef<{
    sessionId: string;
    contextKey: string;
    messageCount: number;
  } | null>(null);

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
  }, [queuedCaptureItems]);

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

  const revertRestoreSignature = (plan: RevertPlan) =>
    plan.pageRestores.map((r) => `${r.pageId}:${r.toolCallIds.join(",")}`).join("|");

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

  const toggleDiff = (id: string) => {
    setExpandedDiffs((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleActivity = (messageId: string) => {
    setExpandedActivities((prev) => {
      const next = new Set(prev);
      if (next.has(messageId)) next.delete(messageId);
      else next.add(messageId);
      return next;
    });
  };

  const copyPartText = (key: string, text: string) => {
    void navigator.clipboard.writeText(text).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
    });
  };

  useEffect(() => {
    refreshHasKey();
    const onSaved = () => refreshHasKey();
    window.addEventListener("mize:settings-saved", onSaved);
    return () => window.removeEventListener("mize:settings-saved", onSaved);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (Object.keys(pages).length === 0) void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, status]);

  useEffect(() => {
    if (!opError) return;
    const t = setTimeout(() => setOpError(null), 5000);
    return () => clearTimeout(t);
  }, [opError]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (!input) {
      el.style.height = "";
      return;
    }
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [activeSessionId, input, historyOpen]);

  async function undoUpdate(pageId: string, prevBody: string, toolCallId: string) {
    try {
      await getMizeClient().updatePage(pageId, { body: prevBody });
      if (pageId === currentIdRef.current) {
        editorRemote.setBody?.(prevBody, { force: true });
      }
      useChatRuntime.getState().markToolsUndone([toolCallId]);
      await refresh();
    } catch (e) {
      setOpError((e as Error).message);
    }
  }

  async function undoTaskAction(inv: ChatToolInvocation) {
    if (inv.state !== "result") return;
    const r = asResult(inv.result);
    if (!r) return;
    try {
      const ok = await undoTaskToolResult(inv.toolName, r, useTasks.getState());
      if (ok) {
        useChatRuntime.getState().markToolsUndone([inv.toolCallId]);
      }
    } catch (e) {
      setOpError(e instanceof Error ? e.message : "Không thể hoàn tác thao tác công việc.");
    }
  }

  const busy = status === "streaming" || status === "submitted";
  const sortedPages = Object.values(pages).sort((a, b) => a.title.localeCompare(b.title, "vi"));
  const current = currentId ? pages[currentId] : undefined;

  const contextLabel = (contextKey: string) => {
    if (contextKey === "__none__") return "Toàn workspace";
    return pages[contextKey]?.title ?? "Trang đã xóa";
  };

  const normalizedHistoryQuery = historyQuery.trim().toLowerCase();
  const filteredSessions = normalizedHistoryQuery
    ? sessions.filter(
        (s) =>
          s.title.toLowerCase().includes(normalizedHistoryQuery) ||
          contextLabel(s.contextKey).toLowerCase().includes(normalizedHistoryQuery)
      )
    : sessions;

  useEffect(() => {
    if (historyOpen) {
      void refreshSessions(historyScope);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [historyOpen, historyScope, threadKey]);

  if (aiThreadOpen) {
    return (
      <AiNotificationThread
        onBackToChat={() => useNotifications.getState().closeAiNotifications()}
        onClose={onClose}
      />
    );
  }

  const unreadBadge = formatUnreadBadgeCount(unreadReminders.length);

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      onDragEnter={(e) => {
        if (!e.dataTransfer?.types?.includes("Files")) return;
        e.preventDefault();
        dragDepthRef.current += 1;
        setDraggingOver(true);
      }}
      onDragOver={(e) => {
        if (!e.dataTransfer?.types?.includes("Files")) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(e) => {
        if (!e.dataTransfer?.types?.includes("Files")) return;
        e.preventDefault();
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setDraggingOver(false);
      }}
      onDrop={(e) => {
        if (!e.dataTransfer?.files?.length) return;
        e.preventDefault();
        dragDepthRef.current = 0;
        setDraggingOver(false);
        void addFiles(e.dataTransfer.files);
      }}
    >
      {draggingOver && (
        <div className="pointer-events-none absolute inset-2 z-20 flex flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-indigo-400 bg-indigo-50/95 text-xs font-medium text-indigo-700 backdrop-blur-sm dark:border-indigo-500 dark:bg-indigo-950/85 dark:text-indigo-200">
          <Upload className="h-5 w-5" strokeWidth={1.75} />
          <span>Thả tệp hoặc ảnh để đính kèm</span>
        </div>
      )}

      {/* Integrated Assistant Header */}
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-200/70 bg-zinc-50/60 px-3.5 py-2.5 dark:border-white/[0.07] dark:bg-white/[0.02]">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-indigo-500 via-violet-500 to-purple-600 text-white shadow-sm">
            <Sparkles className="h-3.5 w-3.5" strokeWidth={2} />
          </div>
          <div className="min-w-0">
            <div className="text-[13px] font-semibold leading-tight text-zinc-900 dark:text-zinc-100">
              Mize AI
            </div>
            <div className="truncate text-[11px] leading-tight text-zinc-500 dark:text-zinc-400">
              {current ? current.title : "Không gian ghi chú"}
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={() => useNotifications.getState().openAiNotifications()}
            title={unreadBadge ? "Mở luồng thông báo AI" : "Luồng thông báo AI"}
            aria-label={
              unreadBadge
                ? `Thông báo nhắc hẹn (${unreadReminders.length} chưa đọc)`
                : "Thông báo nhắc hẹn"
            }
            className={`relative flex h-7 items-center justify-center gap-1 rounded-lg transition ${
              unreadBadge
                ? "bg-red-50 px-1.5 text-red-600 ring-1 ring-red-500/30 hover:bg-red-100 dark:bg-red-500/15 dark:text-red-300 dark:hover:bg-red-500/25"
                : "w-7 text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100"
            }`}
          >
            <Bell className="h-3.5 w-3.5 shrink-0" strokeWidth={1.85} />
            {unreadBadge && (
              <span className="inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-red-500 px-1 text-[10px] font-semibold leading-none text-white">
                {unreadBadge}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setHistoryOpen((v) => !v)}
            aria-pressed={historyOpen}
            title="Lịch sử chat"
            aria-label="Lịch sử chat"
            className={`flex h-7 w-7 items-center justify-center rounded-lg transition ${
              historyOpen
                ? "bg-indigo-50 text-indigo-600 ring-1 ring-indigo-500/25 dark:bg-indigo-500/15 dark:text-indigo-300"
                : "text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100"
            }`}
          >
            <History className="h-3.5 w-3.5" strokeWidth={1.85} />
          </button>
          {(messages.length > 0 || historyOpen) && (
            <button
              type="button"
              onClick={startNewChat}
              title="Cuộc trò chuyện mới"
              aria-label="Cuộc trò chuyện mới"
              className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={1.9} />
            </button>
          )}
          {onToggleExpand && (
            <button
              type="button"
              onClick={onToggleExpand}
              title={expanded ? "Thu nhỏ khung" : "Mở rộng khung"}
              aria-label={expanded ? "Thu nhỏ khung" : "Mở rộng khung"}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100"
            >
              {expanded ? (
                <Minimize2 className="h-3.5 w-3.5" strokeWidth={1.85} />
              ) : (
                <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.85} />
              )}
            </button>
          )}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              title="Thu gọn (Esc / Ctrl+J)"
              aria-label="Thu gọn Trợ lý AI"
              className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100"
            >
              <X className="h-4 w-4" strokeWidth={1.85} />
            </button>
          )}
        </div>
      </header>

      {hasKey === false && (
        <div
          role="alert"
          className="mx-3 mt-2.5 rounded-xl border border-amber-200/90 bg-amber-50/80 p-2.5 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/35 dark:text-amber-200"
        >
          <div className="flex items-start gap-2">
            <KeyRound className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" strokeWidth={1.75} />
            <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
              <p className="leading-snug">Chưa cấu hình API key AI.</p>
              <button
                type="button"
                onClick={() => window.dispatchEvent(new Event("mize:open-settings"))}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-amber-300/80 bg-white px-2 py-1 text-[11px] font-medium text-amber-900 transition hover:bg-amber-100 dark:border-amber-700/60 dark:bg-white/[0.06] dark:text-amber-200 dark:hover:bg-amber-900/40"
              >
                Cài đặt AI
                <ArrowUpRight className="h-3 w-3" />
              </button>
            </div>
          </div>
        </div>
      )}

      {opError && (
        <div
          role="alert"
          className="mx-3 mt-2 flex items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50/80 px-2.5 py-1.5 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
        >
          <span className="min-w-0 flex-1">{opError}</span>
          <button
            type="button"
            onClick={() => setOpError(null)}
            aria-label="Đóng thông báo lỗi"
            className="shrink-0 rounded p-0.5 text-red-500 transition hover:bg-red-100 dark:hover:bg-red-900/50"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {historyOpen ? (
        <div
          className="flex min-h-0 flex-1 flex-col"
          aria-label="Lịch sử trò chuyện"
        >
          <div className="shrink-0 space-y-2 border-b border-zinc-200/70 bg-zinc-50/40 px-3 py-2.5 dark:border-white/[0.06] dark:bg-white/[0.015]">
            <div className="flex items-center justify-between gap-2">
              <div className="inline-flex rounded-lg bg-zinc-200/70 p-0.5 dark:bg-white/[0.06]">
                <button
                  type="button"
                  onClick={() => setHistoryScope("page")}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                    historyScope === "page"
                      ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-800 dark:text-zinc-100"
                      : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                  }`}
                >
                  Trang hiện tại
                </button>
                <button
                  type="button"
                  onClick={() => setHistoryScope("all")}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                    historyScope === "all"
                      ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-800 dark:text-zinc-100"
                      : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                  }`}
                >
                  Tất cả
                </button>
              </div>
              <button
                type="button"
                onClick={startNewChat}
                className="inline-flex items-center gap-1 rounded-lg bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-zinc-800 dark:bg-indigo-500 dark:hover:bg-indigo-400"
              >
                <Plus className="h-3 w-3" strokeWidth={2} />
                Chat mới
              </button>
            </div>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" strokeWidth={1.75} />
              <input
                type="search"
                value={historyQuery}
                onChange={(e) => setHistoryQuery(e.target.value)}
                placeholder="Tìm cuộc trò chuyện…"
                aria-label="Tìm cuộc trò chuyện"
                className="w-full rounded-lg border border-zinc-200/90 bg-white py-1.5 pl-8 pr-2.5 text-xs text-zinc-800 outline-none transition placeholder:text-zinc-400 focus:border-indigo-400 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-100 dark:placeholder:text-zinc-500"
              />
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-2.5 py-2">
            {loadingSessions && sessions.length === 0 ? (
              <div className="flex items-center justify-center gap-2 py-10 text-xs text-zinc-400">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>Đang tải lịch sử…</span>
              </div>
            ) : filteredSessions.length === 0 ? (
              <div className="flex flex-col items-center px-3 py-10 text-center">
                <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-zinc-100 text-zinc-400 dark:bg-white/[0.05] dark:text-zinc-500">
                  <MessageSquare className="h-4 w-4" strokeWidth={1.75} />
                </div>
                <p className="mt-2.5 text-xs font-medium text-zinc-700 dark:text-zinc-300">
                  {normalizedHistoryQuery
                    ? "Không tìm thấy cuộc trò chuyện nào"
                    : "Chưa có lịch sử trò chuyện"}
                </p>
                <p className="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400">
                  {normalizedHistoryQuery
                    ? "Thử từ khóa khác hoặc chuyển sang tab Tất cả."
                    : "Các cuộc hội thoại của bạn sẽ tự động được lưu tại đây."}
                </p>
                {!normalizedHistoryQuery && (
                  <button
                    type="button"
                    onClick={startNewChat}
                    className="mt-3 inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
                  >
                    <Plus className="h-3 w-3" strokeWidth={2} />
                    Bắt đầu cuộc trò chuyện mới
                  </button>
                )}
              </div>
            ) : (
              <ul className="space-y-1">
                {filteredSessions.map((s) => (
                  <HistorySessionRow
                    key={s.id}
                    summary={s}
                    isActive={s.id === activeSessionId}
                    historyScope={historyScope}
                    contextLabel={contextLabel(s.contextKey)}
                    onSelect={(item) => void selectHistorySession(item)}
                    onRemove={(id) => void removeHistorySession(id)}
                  />
                ))}
              </ul>
            )}
          </div>
        </div>
      ) : (
        <>
          {/* Conversation Thread */}
          <div
            ref={listRef}
            className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3 text-[13px]"
            aria-live="polite"
            aria-label="Hội thoại"
          >
        {loadingSession && messages.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-12 text-xs text-zinc-400">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>Đang tải cuộc trò chuyện…</span>
          </div>
        ) : loadErrorSession && messages.length === 0 ? (
          <div className="flex flex-col items-center px-3 py-10 text-center">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-red-50 text-red-500 ring-1 ring-red-200 dark:bg-red-950/40 dark:text-red-400 dark:ring-red-900/60">
              <AlertTriangle className="h-4 w-4" strokeWidth={1.75} />
            </div>
            <p className="mt-2.5 text-xs font-medium text-zinc-800 dark:text-zinc-200">
              Không thể tải cuộc trò chuyện này
            </p>
            <p className="mt-1 max-w-[260px] text-[11px] text-zinc-500 dark:text-zinc-400">
              {loadErrorSession.message}
            </p>
            <div className="mt-3 flex items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  void loadSessionById(
                    loadErrorSession.sessionId,
                    loadErrorSession.contextKey,
                    loadErrorSession.messageCount
                  )
                }
                className="rounded-lg bg-zinc-900 px-3 py-1 text-[11px] font-medium text-white transition hover:bg-zinc-800 dark:bg-indigo-500 dark:hover:bg-indigo-400"
              >
                Thử tải lại
              </button>
              <button
                type="button"
                onClick={startNewChat}
                className="rounded-lg border border-zinc-200 bg-white px-3 py-1 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200"
              >
                Chat mới
              </button>
            </div>
          </div>
        ) : messages.length === 0 ? (
          <div className="flex flex-col items-center px-1 pb-2 pt-5 text-center">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-gradient-to-br from-indigo-500/15 via-violet-500/10 to-purple-500/15 text-indigo-600 ring-1 ring-indigo-500/20 dark:text-indigo-400">
              <Sparkles className="h-5 w-5" strokeWidth={1.75} />
            </div>
            <h3 className="mt-3 text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              Mình có thể giúp gì?
            </h3>
            <p className="mt-1 max-w-[290px] text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
              {workspaceView === "today" || workspaceView === "calendar"
                ? "Nhắn AI để sắp xếp lịch, dời việc tồn hoặc thêm nhắc hẹn mới."
                : current
                  ? `Đang đọc ngữ cảnh “${current.title}”. Hỏi hoặc chọn nhanh gợi ý bên dưới.`
                  : "Chọn một trang ở cột bên trái hoặc hỏi về toàn bộ workspace."}
            </p>
            {workspaceView === "today" || workspaceView === "calendar" ? (
              <div className="mt-4 grid w-full grid-cols-2 gap-2 text-left">
                {TASK_QUICK_PROMPTS.map(({ label, hint, prompt, Icon, tint }) => (
                  <button
                    key={label}
                    type="button"
                    disabled={busy || loadingSession}
                    onClick={() => void appendUserMessage(prompt)}
                    className="group flex flex-col gap-1.5 rounded-xl border border-zinc-200/80 bg-zinc-50/70 p-2.5 transition hover:border-indigo-300/80 hover:bg-white hover:shadow-sm active:scale-[0.99] disabled:opacity-50 dark:border-white/[0.08] dark:bg-white/[0.03] dark:hover:border-indigo-500/40 dark:hover:bg-white/[0.06]"
                  >
                    <div className={`flex h-6 w-6 items-center justify-center rounded-md ${tint}`}>
                      <Icon className="h-3.5 w-3.5" strokeWidth={1.85} />
                    </div>
                    <div>
                      <div className="text-[12px] font-medium text-zinc-800 group-hover:text-zinc-950 dark:text-zinc-200 dark:group-hover:text-white">
                        {label}
                      </div>
                      <div className="text-[10.5px] text-zinc-500 dark:text-zinc-400">{hint}</div>
                    </div>
                  </button>
                ))}
              </div>
            ) : (
              current && (
                <div className="mt-4 grid w-full grid-cols-2 gap-2 text-left">
                  {QUICK_PROMPTS.map(({ label, hint, prompt, Icon, tint }) => (
                    <button
                      key={label}
                      type="button"
                      disabled={busy || loadingSession}
                      onClick={() => void appendUserMessage(prompt)}
                      className="group flex flex-col gap-1.5 rounded-xl border border-zinc-200/80 bg-zinc-50/70 p-2.5 transition hover:border-indigo-300/80 hover:bg-white hover:shadow-sm active:scale-[0.99] disabled:opacity-50 dark:border-white/[0.08] dark:bg-white/[0.03] dark:hover:border-indigo-500/40 dark:hover:bg-white/[0.06]"
                    >
                      <div className={`flex h-6 w-6 items-center justify-center rounded-md ${tint}`}>
                        <Icon className="h-3.5 w-3.5" strokeWidth={1.85} />
                      </div>
                      <div>
                        <div className="text-[12px] font-medium text-zinc-800 group-hover:text-zinc-950 dark:text-zinc-200 dark:group-hover:text-white">
                          {label}
                        </div>
                        <div className="text-[10.5px] text-zinc-500 dark:text-zinc-400">{hint}</div>
                      </div>
                    </button>
                  ))}
                </div>
              )
            )}
          </div>
        ) : null}

        <div className="space-y-4">
          {messages.map((m, idx) =>
            m.role === "user" ? (
              <div key={m.id} className="group flex animate-fade-in flex-col items-end gap-1.5">
                <div className="flex w-full items-center justify-end gap-1.5">
                  <Tooltip
                    label="Quay lại tin nhắn này"
                    description="Hoàn tác đoạn chat về trước tin nhắn này và đưa nội dung vào ô nhập để sửa lại."
                  >
                    <button
                      type="button"
                      disabled={revertingPages}
                      onClick={() => handleRequestRevert(idx)}
                      aria-label="Quay lại tin nhắn này"
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-400 opacity-0 transition hover:bg-zinc-200/70 hover:text-zinc-700 group-hover:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100 disabled:opacity-30 dark:hover:bg-white/[0.08] dark:hover:text-zinc-200"
                    >
                      <RotateCcw className="h-3 w-3" strokeWidth={1.85} />
                    </button>
                  </Tooltip>
                  <div className="flex max-w-[86%] flex-col gap-1.5 rounded-2xl rounded-br-sm bg-zinc-900 px-3.5 py-2.5 text-[13px] leading-relaxed text-white shadow-sm dark:bg-indigo-600">
                    {Array.isArray(m.experimental_attachments) && m.experimental_attachments.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {m.experimental_attachments.map((att, attIdx) => {
                          const isImg =
                            typeof att.contentType === "string" &&
                            att.contentType.startsWith("image/") &&
                            typeof att.url === "string" &&
                            att.url.startsWith("data:image/");
                          if (isImg) {
                            return (
                              <div
                                key={`${att.name ?? "img"}-${attIdx}`}
                                className="overflow-hidden rounded-lg border border-white/15 bg-black/20"
                              >
                                <img
                                  src={att.url}
                                  alt={att.name ?? "Ảnh đính kèm"}
                                  className="max-h-40 max-w-full object-contain"
                                />
                                {att.name && (
                                  <p className="truncate px-1.5 py-0.5 text-[10px] text-white/80">
                                    {att.name}
                                  </p>
                                )}
                              </div>
                            );
                          }
                          return (
                            <span
                              key={`${att.name ?? "file"}-${attIdx}`}
                              className="inline-flex max-w-full items-center gap-1 rounded-md bg-white/15 px-2 py-0.5 text-[11px] text-white/95"
                            >
                              <FileText className="h-3 w-3 shrink-0" strokeWidth={1.75} />
                              <span className="truncate">{att.name ?? "Tệp đính kèm"}</span>
                            </span>
                          );
                        })}
                      </div>
                    )}
                    {messageText(m) && <p className="whitespace-pre-wrap">{messageText(m)}</p>}
                  </div>
                </div>
                {pendingRevert?.messageId === m.id && (
                  <div
                    role="group"
                    aria-label="Xác nhận quay lại tin nhắn"
                    className="w-full max-w-[94%] rounded-xl border border-amber-200/90 bg-amber-50/85 p-2.5 text-xs text-amber-950 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-100"
                  >
                    <p className="font-medium leading-snug">
                      Sau tin nhắn này AI đã sửa {pendingRevert.plan.pageRestores.length} trang (
                      {pendingRevert.plan.pageRestores
                        .map((r) => r.pageTitle ?? pages[r.pageId]?.title ?? r.pageId)
                        .join(", ")}
                      ). Bạn muốn xử lý thế nào?
                    </p>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        disabled={revertingPages}
                        onClick={() =>
                          void executeRevert(
                            pendingRevert.messageId,
                            true,
                            revertRestoreSignature(pendingRevert.plan)
                          )
                        }
                        className="rounded-lg bg-amber-600 px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-amber-700 disabled:opacity-50"
                      >
                        {revertingPages ? "Đang hoàn tác…" : "Hoàn tác cả trang & chat"}
                      </button>
                      <button
                        type="button"
                        disabled={revertingPages}
                        onClick={() =>
                          void executeRevert(
                            pendingRevert.messageId,
                            false,
                            revertRestoreSignature(pendingRevert.plan)
                          )
                        }
                        className="rounded-lg border border-amber-300/90 bg-white/90 px-2.5 py-1 text-[11px] font-medium text-amber-900 transition hover:bg-white disabled:opacity-50 dark:border-amber-700/60 dark:bg-white/[0.06] dark:text-amber-100"
                      >
                        Chỉ quay lại chat
                      </button>
                      <button
                        type="button"
                        disabled={revertingPages}
                        onClick={() => setPendingRevert(null)}
                        className="rounded-lg px-2 py-1 text-[11px] text-zinc-600 transition hover:bg-black/5 dark:text-zinc-300 dark:hover:bg-white/[0.06]"
                      >
                        Hủy
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              (() => {
                const isLastStreamingMsg = busy && idx === messages.length - 1;
                const activity = analyzeAssistantMessage(m, isLastStreamingMsg);
                const isActivityExpanded = expandedActivities.has(m.id);

                return (
                  <div key={m.id} className="flex animate-fade-in items-start gap-2.5">
                    <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-indigo-500/15 to-violet-500/20 text-indigo-600 ring-1 ring-indigo-500/20 dark:text-indigo-400">
                      <Sparkles className="h-3 w-3" strokeWidth={2} />
                    </div>
                    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                      {activity.hasActivity && (
                        <div>
                          <button
                            type="button"
                            onClick={() => toggleActivity(m.id)}
                            aria-expanded={isActivityExpanded}
                            aria-label="Chi tiết các bước thực hiện của AI"
                            className={`flex w-full items-center gap-2 rounded-xl border px-2.5 py-1.5 text-left text-xs transition ${
                              activity.isActivityRunning
                                ? "border-indigo-200/90 bg-indigo-50/75 text-indigo-800 hover:bg-indigo-100/70 dark:border-indigo-500/35 dark:bg-indigo-500/10 dark:text-indigo-200 dark:hover:bg-indigo-500/15"
                                : activity.errorCount > 0 || activity.hasInterrupted
                                  ? "border-amber-200/90 bg-amber-50/60 text-amber-900 hover:bg-amber-100/60 dark:border-amber-800/50 dark:bg-amber-950/30 dark:text-amber-200 dark:hover:bg-amber-950/45"
                                  : "border-zinc-200/80 bg-zinc-50/80 text-zinc-600 hover:bg-zinc-100/80 dark:border-white/[0.08] dark:bg-white/[0.03] dark:text-zinc-300 dark:hover:bg-white/[0.06]"
                            }`}
                          >
                            {activity.isActivityRunning ? (
                              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-indigo-600 dark:text-indigo-400" />
                            ) : activity.errorCount > 0 || activity.hasInterrupted ? (
                              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                            ) : (
                              <Check className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" strokeWidth={2.2} />
                            )}
                            <span className="min-w-0 flex-1 truncate font-medium">
                              {activity.latestActionLabel}
                            </span>
                            <span className="shrink-0 rounded-full bg-black/[0.06] px-1.5 py-0.5 text-[10px] font-medium dark:bg-white/[0.08]">
                              {activity.groups.length} bước
                            </span>
                            {isActivityExpanded ? (
                              <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-65" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-65" />
                            )}
                          </button>

                          {isActivityExpanded && (
                            <div className="mt-1.5 max-h-72 space-y-2.5 overflow-y-auto rounded-xl border border-zinc-200/80 bg-white/85 p-2.5 text-xs shadow-soft dark:border-white/[0.08] dark:bg-white/[0.03]">
                              {activity.groups.map((group) => (
                                <div key={group.key} className="space-y-1">
                                  <div className="flex items-center gap-1.5 font-medium text-zinc-800 dark:text-zinc-200">
                                    {group.hasRunning ? (
                                      <Loader2 className="h-3 w-3 shrink-0 animate-spin text-indigo-500" />
                                    ) : group.errorCount > 0 || group.hasInterrupted ? (
                                      <AlertTriangle className="h-3 w-3 shrink-0 text-amber-500" />
                                    ) : (
                                      <Check className="h-3 w-3 shrink-0 text-emerald-500" strokeWidth={2.2} />
                                    )}
                                    <span className="min-w-0 flex-1 truncate">
                                      {group.hasRunning ? group.activeTitle : group.title}
                                    </span>
                                    {group.items.length > 1 && (
                                      <span className="shrink-0 rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[10px] text-zinc-600 dark:bg-white/[0.08] dark:text-zinc-300">
                                        ×{group.items.length}
                                      </span>
                                    )}
                                  </div>

                                  {group.thoughts.length > 0 && (
                                    <div className="space-y-0.5 border-l-2 border-zinc-200 pl-2.5 text-[11px] italic text-zinc-500 dark:border-white/[0.1] dark:text-zinc-400">
                                      {group.thoughts.map((thought, tIdx) => (
                                        <p key={tIdx} className="whitespace-pre-wrap break-words leading-snug">
                                          {thought}
                                        </p>
                                      ))}
                                    </div>
                                  )}

                                  <ul className="space-y-1 pl-4">
                                    {group.items.map((item) => {
                                      const running =
                                        !item.interrupted &&
                                        (item.invocation.state === "call" ||
                                          item.invocation.state === "partial-call");
                                      const thumbUrl = item.thumbTarget
                                        ? getMizeClient().mediaUrl(
                                            item.thumbTarget.pageId,
                                            item.thumbTarget.fileName
                                          )
                                        : null;
                                      const itemLabel = item.interrupted
                                        ? `${item.doneLabel.replace(/…$/, "")} (chưa hoàn tất)`
                                        : running
                                          ? item.runningLabel
                                          : item.doneLabel;
                                      return (
                                        <li key={item.key} className="text-[11px] text-zinc-600 dark:text-zinc-300">
                                          <div className="flex items-center gap-2">
                                            {thumbUrl && (
                                              <img
                                                src={thumbUrl}
                                                alt={item.thumbTarget?.fileName ?? "Ảnh"}
                                                className="h-6 w-6 shrink-0 rounded border border-zinc-200/70 object-cover dark:border-white/[0.08]"
                                              />
                                            )}
                                            <span
                                              className={`min-w-0 flex-1 truncate ${
                                                item.interrupted
                                                  ? "text-amber-700 dark:text-amber-300"
                                                  : ""
                                              }`}
                                            >
                                              {itemLabel}
                                            </span>
                                            {item.detail && (
                                              <span className="shrink-0 font-mono text-[10px] text-zinc-500 dark:text-zinc-400">
                                                {item.detail}
                                              </span>
                                            )}
                                          </div>
                                          {item.error && (
                                            <p className="mt-0.5 break-words text-[10.5px] text-red-600 dark:text-red-400">
                                              Lỗi: {item.error}
                                              {typeof asResult(item.invocation.result)?.currentBody === "string"
                                                ? " (đã rebase — model sẽ thử lại)"
                                                : ""}
                                            </p>
                                          )}
                                        </li>
                                      );
                                    })}
                                  </ul>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      {activity.confirmParts.map((part, i) => {
                        const inv = part.toolInvocation;
                        const confirmInfo = formatConfirmCard(inv);
                        return (
                          <div
                            key={`${inv.toolCallId}-confirm-${i}`}
                            className="rounded-xl border border-amber-200/90 bg-amber-50/75 p-3 text-xs dark:border-amber-900/60 dark:bg-amber-950/35"
                            role="group"
                            aria-label="Xác nhận thao tác"
                          >
                            <div className="flex items-center gap-1.5 font-semibold text-amber-900 dark:text-amber-200">
                              <AlertTriangle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
                              <span>Cần xác nhận: {confirmInfo.summary}</span>
                            </div>
                            {confirmInfo.rows.length > 0 && (
                              <ul className="mt-1.5 space-y-0.5 text-[11px] text-zinc-600 dark:text-zinc-400">
                                {confirmInfo.rows.map((row, rowIdx) => (
                                  <li key={rowIdx} className="break-all font-mono">
                                    {row}
                                  </li>
                                ))}
                              </ul>
                            )}
                            <div className="mt-2.5 flex gap-1.5">
                              <button
                                type="button"
                                disabled={busy || loadingSession}
                                onClick={() =>
                                  void appendUserMessage(`Xác nhận thực hiện: ${confirmInfo.summary}.`)
                                }
                                className="rounded-lg bg-amber-500 px-3 py-1 text-xs font-medium text-white transition hover:bg-amber-600 disabled:opacity-50"
                              >
                                Xác nhận
                              </button>
                              <button
                                type="button"
                                disabled={busy || loadingSession}
                                onClick={() =>
                                  void appendUserMessage("Hủy bỏ, không thực hiện thao tác đó.")
                                }
                                className="rounded-lg border border-zinc-200 bg-white/80 px-3 py-1 text-xs text-zinc-700 transition hover:bg-white disabled:opacity-50 dark:border-white/[0.1] dark:bg-transparent dark:text-zinc-300"
                              >
                                Hủy
                              </button>
                            </div>
                          </div>
                        );
                      })}

                      {activity.mutationCards.map((part, i) => {
                        const inv = part.toolInvocation;
                        const r = asResult(inv.result);
                        if (!r || typeof r.body !== "string") return null;
                        const isDocSave = inv.toolName === "saveDocumentImageToPage";
                        const meta = asResult(r.meta);
                        const targetId =
                          typeof meta?.id === "string"
                            ? meta.id
                            : typeof r.pageId === "string"
                              ? r.pageId
                              : null;
                        if (!targetId) return null;
                        const title =
                          typeof meta?.title === "string"
                            ? meta.title
                            : pages[targetId]?.title ?? targetId;
                        const undoneKey = inv.toolCallId;
                        const hasPrev = typeof r.prevBody === "string";
                        const diffLines = hasPrev
                          ? computeLineDiff(r.prevBody as string, r.body)
                          : [];
                        const stats = hasPrev ? diffStats(diffLines) : { added: 0, removed: 0 };
                        const showDiff = expandedDiffs.has(undoneKey);
                        const thumbUrl = isDocSave
                          ? getMizeClient().mediaUrl(r.pageId as string, r.fileName as string)
                          : null;
                        const headerLabel = isDocSave
                          ? `Đã chèn ảnh trang ${String(r.sourcePage ?? "?")} vào “${title}”`
                          : `Đã cập nhật “${title}”`;

                        return (
                          <div
                            key={`${inv.toolCallId}-mut-${i}`}
                            className="rounded-xl border border-zinc-200/80 bg-white px-3 py-2 text-xs shadow-soft dark:border-white/[0.08] dark:bg-white/[0.04]"
                            role="group"
                            aria-label={isDocSave ? "Kết quả lưu ảnh tài liệu" : "Kết quả cập nhật"}
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              {thumbUrl && (
                                <img
                                  src={thumbUrl}
                                  alt={String(r.fileName)}
                                  className="h-9 w-9 shrink-0 rounded-md border border-zinc-200/70 object-cover dark:border-white/[0.08]"
                                />
                              )}
                              <div className="min-w-0 flex-1">
                                <p className="truncate font-medium text-zinc-800 dark:text-zinc-100">
                                  {headerLabel}
                                </p>
                                {isDocSave && (
                                  <p className="text-[10.5px] text-zinc-500 dark:text-zinc-400">
                                    {String(r.width ?? "?")}×{String(r.height ?? "?")} px
                                  </p>
                                )}
                              </div>
                              {hasPrev && (
                                <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[10px] dark:bg-white/[0.07]">
                                  <span className="text-emerald-600 dark:text-emerald-400">+{stats.added}</span>{" "}
                                  <span className="text-red-600 dark:text-red-400">-{stats.removed}</span>
                                </span>
                              )}
                              {hasPrev && (stats.added > 0 || stats.removed > 0) && (
                                <button
                                  type="button"
                                  onClick={() => toggleDiff(undoneKey)}
                                  className="font-medium text-indigo-600 hover:underline dark:text-indigo-400"
                                >
                                  {showDiff ? "Ẩn diff" : "Xem diff"}
                                </button>
                              )}
                              {!undone.has(undoneKey) && hasPrev && (
                                <button
                                  type="button"
                                  onClick={() => void undoUpdate(targetId, r.prevBody as string, undoneKey)}
                                  className="text-zinc-500 underline hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                                >
                                  Hoàn tác
                                </button>
                              )}
                            </div>
                            {showDiff && (
                              <div className="mt-2 max-h-48 overflow-auto rounded-lg border border-zinc-200/80 bg-zinc-50 p-1.5 font-mono text-[11px] leading-relaxed dark:border-white/[0.08] dark:bg-[#0c0c0e]">
                                {diffLines
                                  .filter((l) => l.kind !== "same")
                                  .map((l, idx) => (
                                    <div
                                      key={idx}
                                      className={
                                        l.kind === "add"
                                          ? "bg-emerald-500/15 px-1.5 text-emerald-800 dark:text-emerald-300"
                                          : "bg-red-500/15 px-1.5 text-red-700 line-through dark:text-red-300"
                                      }
                                    >
                                      {l.kind === "add" ? "+ " : "- "}
                                      {l.text || " "}
                                    </div>
                                  ))}
                              </div>
                            )}
                          </div>
                        );
                      })}

                      {activity.proposalCards.map((part, i) => {
                        const inv = part.toolInvocation;
                        const r = asResult(inv.result);
                        if (r?.kind === "contentDiff") {
                          return (
                            <ContentDiffProposalCard
                              key={`${inv.toolCallId}-diff-${i}`}
                              invocation={inv}
                              pages={pages}
                              decision={proposalDecisions[inv.toolCallId]}
                              busy={busy || loadingSession}
                              onAccept={(proposal) =>
                                executeContentDiffAccept(inv.toolCallId, proposal)
                              }
                              onReject={() =>
                                useChatRuntime.getState().setProposalDecision(inv.toolCallId, {
                                  status: "rejected",
                                })
                              }
                              onUndo={(proposal) =>
                                executeContentDiffUndo(inv.toolCallId, proposal)
                              }
                              onOpenPage={(pageId) => {
                                useWorkspaceView.getState().openPage();
                                select(pageId);
                                if (typeof window !== "undefined") {
                                  window.dispatchEvent(new Event("mize:open-main-view"));
                                }
                              }}
                            />
                          );
                        }
                        if (r?.kind !== "taskPlan") return null;
                        return (
                          <TaskPlanProposalCard
                            key={`${inv.toolCallId}-plan-${i}`}
                            invocation={inv}
                            pages={pages}
                            decision={proposalDecisions[inv.toolCallId]}
                            busy={busy || loadingSession}
                            onAccept={(ids, planItems) =>
                              executeTaskPlanAccept(inv.toolCallId, ids, planItems)
                            }
                            onReject={() =>
                              useChatRuntime.getState().setProposalDecision(inv.toolCallId, {
                                status: "rejected",
                              })
                            }
                            onUndo={(records) => executeTaskPlanUndo(inv.toolCallId, records)}
                            onOpenTask={(taskId) => {
                              useWorkspaceView.getState().openToday(taskId);
                              if (typeof window !== "undefined") {
                                window.dispatchEvent(new Event("mize:open-main-view"));
                              }
                            }}
                            onOpenPage={(pageId) => {
                              useWorkspaceView.getState().openPage();
                              select(pageId);
                              if (typeof window !== "undefined") {
                                window.dispatchEvent(new Event("mize:open-main-view"));
                              }
                            }}
                          />
                        );
                      })}

                      {activity.taskCards.map((part, i) => (
                        <ChatTaskCard
                          key={`${part.toolInvocation.toolCallId}-task-${i}`}
                          invocation={part.toolInvocation}
                          pages={pages}
                          undone={undone.has(part.toolInvocation.toolCallId)}
                          busy={busy || loadingSession}
                          onOpenTask={(taskId) => {
                            useWorkspaceView.getState().openToday(taskId);
                            if (typeof window !== "undefined") {
                              window.dispatchEvent(new Event("mize:open-main-view"));
                            }
                          }}
                          onOpenPage={(pageId) => {
                            useWorkspaceView.getState().openPage();
                            select(pageId);
                            if (typeof window !== "undefined") {
                              window.dispatchEvent(new Event("mize:open-main-view"));
                            }
                          }}
                          onUndo={(inv) => void undoTaskAction(inv)}
                        />
                      ))}

                      {activity.finalTextParts.map((tp) => {
                        const isCopied = copiedKey === tp.key;
                        return (
                          <div
                            key={tp.key}
                            className="group relative rounded-2xl rounded-tl-sm border border-zinc-200/75 bg-zinc-50/75 px-3.5 py-2.5 pr-8 text-[13px] leading-[1.6] text-zinc-800 dark:border-white/[0.07] dark:bg-white/[0.04] dark:text-zinc-100"
                          >
                            <ChatMarkdown
                              text={tp.text}
                              onOpenPage={(pageId) => {
                                useWorkspaceView.getState().openPage();
                                select(pageId);
                                if (typeof window !== "undefined") {
                                  window.dispatchEvent(new Event("mize:open-main-view"));
                                }
                              }}
                            />
                            <button
                              type="button"
                              onClick={() => copyPartText(tp.key, tp.text)}
                              aria-label="Sao chép"
                              title="Sao chép"
                              className="absolute right-2 top-2 flex h-6 w-6 items-center justify-center rounded-md text-zinc-400 opacity-0 transition hover:bg-zinc-200/70 hover:text-zinc-700 group-hover:opacity-100 dark:hover:bg-white/[0.08] dark:hover:text-zinc-200"
                            >
                              {isCopied ? (
                                <Check className="h-3 w-3 text-emerald-500" strokeWidth={2.25} />
                              ) : (
                                <Copy className="h-3 w-3" strokeWidth={1.85} />
                              )}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })()
            )
          )}

          {(() => {
            if (!busy) return null;
            const lastMsg = messages[messages.length - 1];
            const lastActivitySpinning =
              lastMsg?.role === "assistant" &&
              analyzeAssistantMessage(lastMsg, true).isActivityRunning;
            if (lastActivitySpinning) return null;
            return (
              <div className="flex items-center gap-2.5 text-xs text-zinc-500 dark:text-zinc-400">
                <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-indigo-500/15 to-violet-500/20 text-indigo-600 ring-1 ring-indigo-500/20 dark:text-indigo-400">
                  <Sparkles className="h-3 w-3 animate-pulse" strokeWidth={2} />
                </div>
                <span>AI đang xử lý phản hồi…</span>
              </div>
            );
          })()}
        </div>
      </div>

      {/* Composer Footer */}
      <div className="shrink-0 space-y-2 border-t border-zinc-200/70 bg-zinc-50/50 px-3 pb-3 pt-2.5 dark:border-white/[0.06] dark:bg-white/[0.015]">
        {revertBackup && revertBackup.sessionId === activeSessionId && (
          <div
            role="status"
            className="flex items-center justify-between gap-2 rounded-lg border border-zinc-200/90 bg-white px-2.5 py-1.5 text-xs text-zinc-700 shadow-soft dark:border-white/[0.1] dark:bg-white/[0.05] dark:text-zinc-200"
          >
            <span className="min-w-0 truncate">Đã quay lại trước tin nhắn đó.</span>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={revertingPages}
                onClick={() => void undoChatRevert()}
                className="font-medium text-indigo-600 hover:underline disabled:opacity-50 dark:text-indigo-400"
              >
                Khôi phục
              </button>
              <button
                type="button"
                onClick={() => useChatRuntime.getState().clearRevertBackup(activeSessionId)}
                aria-label="Đóng thông báo khôi phục"
                className="rounded p-0.5 text-zinc-400 hover:bg-zinc-100 dark:hover:bg-white/[0.08]"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          </div>
        )}
        {error && (
          <div
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50/80 px-2.5 py-1.5 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
          >
            Lỗi chat: {error}{" "}
            <button
              type="button"
              onClick={() =>
                void useChatRuntime.getState().reloadSession({
                  sessionId: activeSessionIdRef.current,
                  contextKey: activeSessionContextRef.current || threadKey,
                  body: chatBody(),
                })
              }
              className="ml-1 font-medium underline"
            >
              Thử lại
            </button>
          </div>
        )}

        {(pendingFiles.length > 0 || processingFiles > 0) && (
          <div className="flex flex-wrap gap-1.5" aria-label="Tệp chờ gửi">
            {pendingFiles.map((item) =>
              item.previewUrl ? (
                <div
                  key={item.id}
                  className="group relative flex items-center gap-1.5 rounded-xl border border-zinc-200/90 bg-white p-1 pr-6 shadow-soft dark:border-white/[0.1] dark:bg-white/[0.04]"
                >
                  <button
                    type="button"
                    onClick={() => setCropModalTarget(item)}
                    title="Bấm để xem lớn hoặc cắt vùng gửi AI"
                    aria-label={`Xem và cắt ảnh ${item.name}`}
                    className="relative h-8 w-8 shrink-0 overflow-hidden rounded-lg"
                  >
                    <img
                      src={item.previewUrl}
                      alt={item.name}
                      className="h-full w-full object-cover"
                    />
                    <span className="absolute inset-0 flex items-center justify-center bg-black/40 text-white opacity-0 transition group-hover:opacity-100">
                      <Crop className="h-3 w-3" strokeWidth={2} />
                    </span>
                  </button>
                  <div className="min-w-0 max-w-[130px]">
                    <p className="truncate text-[11px] font-medium text-zinc-800 dark:text-zinc-200">
                      {item.name}
                    </p>
                    <p className="text-[10px] text-zinc-400">
                      {item.label} · {formatFileSize(item.sizeBytes)}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => removePendingFile(item.id)}
                    aria-label={`Gỡ ${item.name}`}
                    className="absolute right-1 top-1 flex h-4 w-4 items-center justify-center rounded-full bg-zinc-100 text-zinc-500 transition hover:bg-zinc-200 hover:text-zinc-800 dark:bg-white/[0.1] dark:text-zinc-300 dark:hover:bg-white/[0.2]"
                  >
                    <X className="h-2.5 w-2.5" strokeWidth={2} />
                  </button>
                </div>
              ) : (
                <div
                  key={item.id}
                  className="flex max-w-full items-center gap-1.5 rounded-xl border border-zinc-200/90 bg-white px-2.5 py-1 text-[11px] shadow-soft dark:border-white/[0.1] dark:bg-white/[0.04]"
                >
                  <AttachmentIcon
                    kind={item.kind}
                    className="h-3.5 w-3.5 shrink-0 text-indigo-500 dark:text-indigo-400"
                  />
                  <span className="max-w-[140px] truncate font-medium text-zinc-800 dark:text-zinc-200">
                    {item.name}
                  </span>
                  <span className="shrink-0 text-[10px] text-zinc-400">
                    {item.label} · {formatFileSize(item.sizeBytes)}
                    {item.truncated ? " · đã cắt bớt" : ""}
                  </span>
                  <button
                    type="button"
                    onClick={() => removePendingFile(item.id)}
                    aria-label={`Gỡ ${item.name}`}
                    className="ml-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-white/[0.1] dark:hover:text-zinc-200"
                  >
                    <X className="h-2.5 w-2.5" strokeWidth={2} />
                  </button>
                </div>
              )
            )}
            {processingFiles > 0 && (
              <div className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-200/80 bg-white px-2.5 py-1 text-[11px] text-zinc-500 dark:border-white/[0.08] dark:bg-white/[0.03] dark:text-zinc-400">
                <Loader2 className="h-3 w-3 animate-spin" />
                <span>Đang xử lý {processingFiles} tệp…</span>
              </div>
            )}
          </div>
        )}

        {pendingQuote && (
          <div
            className="rounded-xl border border-indigo-200/90 bg-indigo-50/70 px-2.5 py-2 dark:border-indigo-500/30 dark:bg-indigo-500/10"
            aria-label="Đoạn văn bản đã chọn"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-indigo-700 dark:text-indigo-300">
                <Sparkles className="h-3 w-3" strokeWidth={2} />
                Đoạn đã chọn
              </span>
              <button
                type="button"
                onClick={() => setPendingQuote(null)}
                aria-label="Bỏ đoạn đã chọn"
                className="flex h-4 w-4 items-center justify-center rounded-full text-indigo-500 transition hover:bg-indigo-200/60 hover:text-indigo-800 dark:text-indigo-300 dark:hover:bg-white/[0.12]"
              >
                <X className="h-2.5 w-2.5" strokeWidth={2} />
              </button>
            </div>
            <p className="mt-1 line-clamp-2 whitespace-pre-wrap text-[11.5px] leading-snug text-zinc-700 dark:text-zinc-200">
              {pendingQuote}
            </p>
            <div className="mt-1.5 flex flex-wrap gap-1">
              {[
                { label: "Giải thích", prompt: "Giải thích ngắn gọn và dễ hiểu đoạn nội dung này." },
                { label: "Tóm tắt", prompt: "Tóm tắt các ý chính của đoạn nội dung này." },
                { label: "Viết lại", prompt: "Viết lại đoạn này cho rõ ràng, mạch lạc hơn." },
                {
                  label: "Tách thành việc",
                  prompt:
                    "Tách đoạn trên thành danh sách công việc gắn với trang hiện tại và đề xuất lịch bằng proposeTaskPlan.",
                },
              ].map((act) => (
                <button
                  key={act.label}
                  type="button"
                  disabled={busy || loadingSession}
                  onClick={() => {
                    const q = pendingQuote;
                    setPendingQuote(null);
                    void appendUserMessage(formatSelectionPrompt(q, act.prompt));
                  }}
                  className="rounded-md border border-indigo-200/80 bg-white/90 px-2 py-0.5 text-[10.5px] font-medium text-indigo-700 transition hover:bg-indigo-100/80 disabled:opacity-50 dark:border-indigo-400/25 dark:bg-white/[0.06] dark:text-indigo-200 dark:hover:bg-indigo-500/20"
                >
                  {act.label}
                </button>
              ))}
            </div>
          </div>
        )}

        <form
          onSubmit={(e) => {
            e.preventDefault();
            submitMessage(e);
          }}
          className="rounded-2xl border border-zinc-200/90 bg-white p-2 shadow-soft transition focus-within:border-indigo-400/80 focus-within:ring-2 focus-within:ring-indigo-500/15 dark:border-white/[0.1] dark:bg-[#1d1d22] dark:focus-within:border-indigo-500/60"
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={ACCEPTED_FILE_INPUT}
            className="hidden"
            onChange={(e) => {
              if (e.target.files?.length) void addFiles(e.target.files);
              e.target.value = "";
            }}
          />
          <textarea
            ref={textareaRef}
            rows={1}
            value={input}
            onChange={(e) => {
              useChatRuntime
                .getState()
                .setSessionInput(
                  activeSessionIdRef.current,
                  activeSessionContextRef.current || threadKey,
                  e.target.value
                );
              const el = e.currentTarget;
              el.style.height = "auto";
              el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submitMessage(e);
              }
            }}
            onPaste={(e) => {
              const files = e.clipboardData?.files;
              if (files && files.length > 0) {
                e.preventDefault();
                void addFiles(files);
              }
            }}
            placeholder={
              pendingQuote ? "Hỏi AI về đoạn vừa chọn…" : "Hỏi AI hoặc kéo thả tài liệu, ảnh…"
            }
            aria-label="Nhắn cho AI"
            className="max-h-[120px] min-h-[34px] w-full resize-none bg-transparent px-1.5 py-1 text-[13px] leading-relaxed text-zinc-900 outline-none placeholder:text-zinc-400 dark:text-zinc-100 dark:placeholder:text-zinc-500"
          />

          <div className="mt-1.5 flex items-center justify-between gap-1.5 border-t border-zinc-100 pt-1.5 dark:border-white/[0.06]">
            <div className="flex min-w-0 flex-wrap items-center gap-1" aria-label="Ngữ cảnh chat">
              <Tooltip
                label="Đính kèm tệp hoặc ảnh"
                description={`Hỗ trợ PDF (kể cả scan), DOCX, PPTX, XLSX, ảnh và mã nguồn (tối đa ${MAX_ATTACHMENTS_PER_MESSAGE} tệp/lượt, 25 MB/tệp).`}
              >
                <button
                  type="button"
                  disabled={busy || pendingFiles.length >= MAX_ATTACHMENTS_PER_MESSAGE}
                  onClick={() => fileInputRef.current?.click()}
                  aria-label="Đính kèm tệp hoặc ảnh"
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-35 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100"
                >
                  <Paperclip className="h-3.5 w-3.5" strokeWidth={1.85} />
                </button>
              </Tooltip>

              <Tooltip
                label="Chụp vùng trên trang"
                shortcut="Ctrl+Shift+X"
                description={
                  workspaceView !== "page"
                    ? "Chuyển về trang ghi chú để chụp vùng gửi AI."
                    : currentId
                      ? "Khoanh vùng hoặc chọn 1 đoạn trên trang hiện tại thành ảnh để hỏi AI ngay."
                      : "Mở một trang ghi chú để dùng tính năng chụp vùng."
                }
              >
                <button
                  type="button"
                  disabled={
                    workspaceView !== "page" ||
                    !currentId ||
                    busy ||
                    pendingFiles.length >= MAX_ATTACHMENTS_PER_MESSAGE
                  }
                  onClick={() => useAiCapture.getState().startCapture("region", true)}
                  title={
                    workspaceView !== "page"
                      ? "Chuyển về trang ghi chú để chụp vùng gửi AI"
                      : undefined
                  }
                  aria-label="Chụp vùng hoặc block trang gửi AI"
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-35 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100"
                >
                  <Crop className="h-3.5 w-3.5" strokeWidth={1.85} />
                </button>
              </Tooltip>

              <Tooltip
                label="Trang ngữ cảnh hiện tại"
                description={
                  currentId
                    ? "AI đọc nội dung trang này để trả lời và chỉnh sửa đúng chỗ. Bấm để đổi trang khác."
                    : "Đang chat ở phạm vi toàn workspace (chưa ghim trang cụ thể)."
                }
              >
                <div className="flex min-w-0 items-center rounded-lg bg-zinc-100/90 px-2 py-1 dark:bg-white/[0.06]">
                  <FileText className="mr-1 h-3 w-3 shrink-0 text-zinc-400" strokeWidth={1.75} />
                  <select
                    value={currentId ?? ""}
                    onChange={(e) => select(e.target.value || null)}
                    aria-label="Trang ngữ cảnh"
                    className="max-w-[130px] truncate bg-transparent text-[11px] font-medium text-zinc-700 outline-none dark:text-zinc-200"
                  >
                    <option value="" className="dark:bg-zinc-900">
                      Toàn workspace
                    </option>
                    {sortedPages.map((p) => (
                      <option key={p.id} value={p.id} className="dark:bg-zinc-900">
                        {p.title}
                      </option>
                    ))}
                  </select>
                </div>
              </Tooltip>

              <Tooltip
                label="Duyệt sửa trước khi lưu"
                description="Khi bật, AI sẽ hiện diff để bạn bấm Chấp nhận hoặc Từ chối trước khi ghi nội dung mới vào trang."
              >
                <button
                  type="button"
                  aria-pressed={reviewEdits}
                  title="Duyệt diff trước khi AI sửa nội dung trang"
                  onClick={() => {
                    setReviewEdits((prev) => {
                      const next = !prev;
                      if (typeof window !== "undefined") {
                        window.localStorage.setItem("mize:reviewEdits", next ? "1" : "0");
                      }
                      return next;
                    });
                  }}
                  className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-[11px] font-medium transition ${
                    reviewEdits
                      ? "bg-indigo-50 text-indigo-700 ring-1 ring-indigo-300/70 dark:bg-indigo-500/20 dark:text-indigo-200 dark:ring-indigo-400/40"
                      : "text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100"
                  }`}
                >
                  <Eye className="h-3 w-3 shrink-0" strokeWidth={1.85} />
                  <span>Duyệt sửa</span>
                </button>
              </Tooltip>
            </div>

            {busy ? (
              <Tooltip label="Dừng trả lời">
                <button
                  type="button"
                  onClick={() => useChatRuntime.getState().stopSession(activeSessionIdRef.current)}
                  aria-label="Dừng"
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-zinc-200 text-zinc-800 transition hover:bg-zinc-300 dark:bg-white/[0.12] dark:text-zinc-100"
                >
                  <Square className="h-3 w-3 fill-current" />
                </button>
              </Tooltip>
            ) : (
              <Tooltip
                label="Gửi câu hỏi"
                shortcut="Enter"
                description="Nhấn Shift+Enter để xuống dòng."
              >
                <button
                  type="submit"
                  disabled={
                    loadingSession ||
                    processingFiles > 0 ||
                    (!input.trim() && !pendingQuote && pendingFiles.length === 0)
                  }
                  aria-label="Gửi"
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-zinc-900 text-white transition hover:bg-zinc-800 active:scale-95 disabled:opacity-30 dark:bg-indigo-500 dark:hover:bg-indigo-400"
                >
                  <ArrowUp className="h-3.5 w-3.5" strokeWidth={2.25} />
                </button>
              </Tooltip>
            )}
          </div>
        </form>
      </div>
        </>
      )}
      {cropModalTarget && (
        <ImageCropModal
          item={cropModalTarget}
          onReplace={(id, next) =>
            setPendingFiles((prev) => prev.map((f) => (f.id === id ? next : f)))
          }
          onAdd={(next) =>
            setPendingFiles((prev) => {
              const combined = [...prev, next];
              if (combined.length > MAX_ATTACHMENTS_PER_MESSAGE) {
                setOpError(`Tối đa ${MAX_ATTACHMENTS_PER_MESSAGE} tệp đính kèm cho mỗi tin nhắn.`);
              }
              return combined.slice(0, MAX_ATTACHMENTS_PER_MESSAGE);
            })
          }
          onClose={() => setCropModalTarget(null)}
        />
      )}
    </div>
  );
}
