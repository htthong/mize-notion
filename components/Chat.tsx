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
import { isSessionBusy, useChatRuntime, type ProposalDecision } from "@/store/useChatRuntime";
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
import {
  computeRevertPlan,
  detectManuallyEditedPages,
  executeRedoRevert,
  executeRevertPlan,
  patchMessagesAfterRedo,
  revertPlanSignature,
  summarizeRevertPlan,
  type RedoExecutionOutcome,
  type RevertExecutionDeps,
  type RevertPlan,
} from "@/lib/ai/chat-revert";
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
import { ContextPagePicker } from "./ContextPagePicker";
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
  },
  {
    label: "Tạo checklist",
    hint: "Các đầu việc cụ thể",
    prompt: "Dựa trên nội dung trang hiện tại, đề xuất và thêm một checklist các việc cần làm cụ thể.",
    Icon: CheckSquare,
  },
  {
    label: "Chuẩn hóa văn phong",
    hint: "Rõ ràng & mạch lạc hơn",
    prompt: "Biên tập lại nội dung trang hiện tại cho rõ ràng, mạch lạc hơn nhưng giữ nguyên ý và các thẻ trang con.",
    Icon: Wand2,
  },
  {
    label: "Tách trang con",
    hint: "Gợi ý cấu trúc cây",
    prompt: "Đề xuất các phần trong trang hiện tại nên tách thành trang con để dễ quản lý hơn.",
    Icon: GitBranch,
  },
];

const TASK_QUICK_PROMPTS = [
  {
    label: "Lên lịch hôm nay",
    hint: "Chia khung giờ trống hợp lý",
    prompt:
      "Xem toàn bộ công việc quá hạn, hôm nay và chưa xếp ngày, rồi dùng proposeTaskPlan sắp xếp khung giờ hợp lý cho hôm nay.",
    Icon: Calendar,
  },
  {
    label: "Dọn việc cuối ngày",
    hint: "Dời các việc chưa xong",
    prompt:
      "Kiểm tra các công việc còn tồn hôm nay và quá hạn, dùng proposeTaskPlan đề xuất dời sang ngày mai hoặc tuần này cho gọn.",
    Icon: Clock,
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
        className={`flex w-full flex-col gap-1 rounded-lg border px-3 py-2 pr-8 text-left transition ${
          isActive
            ? "border-zinc-300/90 bg-[#f7f7f5] dark:border-white/[0.14] dark:bg-white/[0.06]"
            : "border-transparent hover:border-zinc-200/80 hover:bg-zinc-50 dark:hover:border-white/[0.07] dark:hover:bg-white/[0.04]"
        }`}
      >
        <div className="flex items-center gap-1.5">
          <span
            className={`min-w-0 truncate text-[12.5px] font-medium ${
              isActive
                ? "font-semibold text-zinc-950 dark:text-white"
                : "text-zinc-800 dark:text-zinc-200"
            }`}
          >
            {summary.title}
          </span>
          {rowStreaming && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-zinc-200/80 px-1.5 py-0.5 text-[10px] font-medium text-zinc-700 dark:bg-white/[0.1] dark:text-zinc-200">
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
  const [pendingRevert, setPendingRevert] = useState<{
    messageId: string;
    plan: RevertPlan;
    manuallyEditedPages: string[];
  } | null>(null);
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

  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const inputRef = useRef(input);
  inputRef.current = input;
  const statusRef = useRef(status);
  statusRef.current = status;

  const curKeyRef = useRef<string>(threadKey);
  curKeyRef.current = threadKey;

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

  const buildRevertDeps = (): RevertExecutionDeps => {
    const client = getMizeClient();
    const taskStore = useTasks.getState();
    return {
      pagesClient: client,
      mediaClient: client,
      taskApi: {
        createTask: taskStore.createTask,
        updateTask: taskStore.updateTask,
        toggleTask: taskStore.toggleTask,
        deleteTask: taskStore.deleteTask,
        getTasks: () => useTasks.getState().tasks,
        getLastError: () => useTasks.getState().error,
      },
      getCurrentPageId: () => usePages.getState().currentId,
      selectPage: (id) => select(id),
      getPagesMap: () => usePages.getState().pages,
      syncEditorBody: (pageId, body) => {
        if (pageId === usePages.getState().currentId) {
          editorRemote.setBody?.(body, { force: true });
        }
      },
      syncEditorTitle: (pageId, title) => {
        if (pageId === usePages.getState().currentId) {
          editorRemote.setTitle?.(title);
        }
      },
      flushEditorSave: () => editorRemote.flushSave?.() ?? Promise.resolve(),
    };
  };

  async function executeRevert(
    targetMessageId: string,
    restoreChanges: boolean,
    confirmedSignature?: string
  ) {
    const sid = activeSessionIdRef.current;
    const ctx = activeSessionContextRef.current || effectivePageIdRef.current || "__none__";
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
    const latestDecisions = useChatRuntime.getState().proposalDecisions;
    const freshPlan = computeRevertPlan(
      latestMsgs,
      targetIdx,
      latestUndone,
      latestDecisions
    );
    if (!freshPlan) {
      setPendingRevert(null);
      return;
    }
    const freshSignature = revertPlanSignature(freshPlan);
    if (
      (!restoreChanges && confirmedSignature === undefined && freshPlan.hasMutations) ||
      (restoreChanges && confirmedSignature !== undefined && freshSignature !== confirmedSignature)
    ) {
      setPendingRevert({ messageId: targetMessageId, plan: freshPlan, manuallyEditedPages: [] });
      void detectManuallyEditedPages(freshPlan, getMizeClient().getPage)
        .then((edited) => {
          if (edited.length === 0) return;
          setPendingRevert((cur) =>
            cur && cur.messageId === targetMessageId
              ? { ...cur, manuallyEditedPages: edited }
              : cur
          );
        })
        .catch(() => {});
      return;
    }

    const previousMessages = [...latestMsgs];
    const prevProposalDecisions: Record<string, ProposalDecision> = {};
    for (const act of freshPlan.actions) {
      if (
        (act.kind === "task_plan" || (act.kind === "page_body" && act.isProposal)) &&
        latestDecisions[act.toolCallId]
      ) {
        prevProposalDecisions[act.toolCallId] = latestDecisions[act.toolCallId];
      }
    }

    let redoSteps: Awaited<ReturnType<typeof executeRevertPlan>>["redoSteps"] = [];
    let revertedToolCallIds: string[] = [];
    let warnings: string[] = [];
    let cleanedAssetsCount = 0;

    if (restoreChanges && freshPlan.hasMutations) {
      setRevertingPages(true);
      try {
        const outcome = await executeRevertPlan(freshPlan, buildRevertDeps());
        const rt = useChatRuntime.getState();
        rt.markToolsUndone(outcome.appliedToolCallIds);
        for (const [tcId, dec] of Object.entries(outcome.proposalUndoUpdates)) {
          rt.setProposalDecision(tcId, dec);
        }
        redoSteps = outcome.redoSteps;
        revertedToolCallIds = outcome.appliedToolCallIds;
        warnings = outcome.warnings;
        cleanedAssetsCount = outcome.cleanedAssetsCount;

        if (outcome.touchedPages) {
          await refresh();
        }
        if (outcome.touchedTasks) {
          await useTasks.getState().refresh();
          void useNotifications.getState().refresh();
        }
      } catch (e) {
        setOpError(e instanceof Error ? e.message : "Không thể hoàn tác thay đổi của AI.");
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
      ...(redoSteps.length > 0 ? { redoSteps } : {}),
      ...(revertedToolCallIds.length > 0 ? { revertedToolCallIds } : {}),
      ...(Object.keys(prevProposalDecisions).length > 0 ? { prevProposalDecisions } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(cleanedAssetsCount > 0 ? { cleanedAssetsCount } : {}),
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
    if (plan.hasMutations) {
      setPendingRevert({ messageId: target.id, plan, manuallyEditedPages: [] });
      void detectManuallyEditedPages(plan, getMizeClient().getPage)
        .then((edited) => {
          if (edited.length === 0) return;
          setPendingRevert((cur) =>
            cur && cur.messageId === target.id
              ? { ...cur, manuallyEditedPages: edited }
              : cur
          );
        })
        .catch(() => {});
      return;
    }
    void executeRevert(target.id, false);
  }

  async function undoChatRevert() {
    const backup = revertBackup;
    if (!backup) return;
    let redoOut: RedoExecutionOutcome | null = null;
    if (backup.redoSteps && backup.redoSteps.length > 0) {
      setRevertingPages(true);
      try {
        redoOut = await executeRedoRevert(backup.redoSteps, buildRevertDeps());
        const rt = useChatRuntime.getState();
        rt.unmarkToolsUndone(redoOut.unmarkToolCallIds);
        for (const [tcId, prevDec] of Object.entries(backup.prevProposalDecisions ?? {})) {
          rt.setProposalDecision(
            tcId,
            redoOut.restoredProposalDecisions[tcId] ?? prevDec
          );
        }
        for (const [tcId, nextDec] of Object.entries(redoOut.restoredProposalDecisions)) {
          if (!backup.prevProposalDecisions?.[tcId]) {
            rt.setProposalDecision(tcId, nextDec);
          }
        }
        if (redoOut.touchedPages) {
          await refresh();
        }
        if (redoOut.touchedTasks) {
          await useTasks.getState().refresh();
          void useNotifications.getState().refresh();
        }
        if (redoOut.warnings.length > 0) {
          setOpError(redoOut.warnings[0]);
        } else if ((backup.cleanedAssetsCount ?? 0) > 0) {
          setOpError(
            `Đã khôi phục nội dung, nhưng ${backup.cleanedAssetsCount} ảnh tài liệu đã bị dọn trước đó cần chèn lại nếu cần.`
          );
        }
      } catch (e) {
        setOpError(e instanceof Error ? e.message : "Không thể khôi phục thay đổi.");
        setRevertingPages(false);
        return;
      }
      setRevertingPages(false);
    }
    const nextMessages = redoOut
      ? patchMessagesAfterRedo(backup.previousMessages, redoOut)
      : backup.previousMessages;
    await useChatRuntime
      .getState()
      .revertSession(backup.sessionId, backup.contextKey, nextMessages, "");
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
  const sortedPages = Object.values(pages)
    .filter((p) => !p.isTemplate)
    .sort((a, b) => a.title.localeCompare(b.title, "vi"));
  const current = currentId ? pages[currentId] : undefined;
  const effectivePage = effectivePageId ? pages[effectivePageId] : undefined;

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
        <div className="pointer-events-none absolute inset-2 z-20 flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-zinc-400 bg-white/95 text-xs font-medium text-zinc-700 dark:border-white/30 dark:bg-[#141416]/95 dark:text-zinc-200">
          <Upload className="h-5 w-5" strokeWidth={1.75} />
          <span>Thả tệp hoặc ảnh để đính kèm</span>
        </div>
      )}

      {/* Integrated Assistant Header */}
      <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[#eae9e5] bg-white px-3.5 dark:border-white/[0.08] dark:bg-[#141416]">
        <div className="flex min-w-0 items-center gap-2">
          <div className="min-w-0">
            <div className="text-[13px] font-semibold leading-tight text-zinc-900 dark:text-zinc-100">
              Mize AI
            </div>
            <div className="truncate text-[11px] leading-tight text-zinc-500 dark:text-zinc-400">
              {effectivePage ? effectivePage.title : "Toàn workspace"}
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
            className={`relative flex h-7 items-center justify-center gap-1 rounded-md transition ${
              unreadBadge
                ? "bg-red-50 px-1.5 text-red-600 ring-1 ring-red-500/30 hover:bg-red-100 dark:bg-red-500/15 dark:text-red-300 dark:hover:bg-red-500/25"
                : "w-7 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100"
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
            className={`flex h-7 w-7 items-center justify-center rounded-md transition ${
              historyOpen
                ? "bg-zinc-100 text-zinc-900 dark:bg-white/[0.1] dark:text-zinc-100"
                : "text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100"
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
              className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100"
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
              className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100"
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
              className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100"
            >
              <X className="h-4 w-4" strokeWidth={1.85} />
            </button>
          )}
        </div>
      </header>

      {hasKey === false && (
        <div
          role="alert"
          className="mx-3 mt-2.5 rounded-lg border border-zinc-200/90 border-l-2 border-l-amber-500 bg-[#fafaf8] p-2.5 text-xs text-zinc-800 dark:border-white/[0.09] dark:border-l-amber-500 dark:bg-[#19191d] dark:text-zinc-200"
        >
          <div className="flex items-start gap-2">
            <KeyRound className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" strokeWidth={1.75} />
            <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
              <p className="leading-snug">Chưa cấu hình API key AI.</p>
              <button
                type="button"
                onClick={() => window.dispatchEvent(new Event("mize:open-settings"))}
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 py-1 text-[11px] font-medium text-zinc-800 transition hover:bg-zinc-50 dark:border-white/[0.1] dark:bg-white/[0.06] dark:text-zinc-200 dark:hover:bg-white/[0.1]"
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
          <div className="shrink-0 space-y-2 border-b border-[#eae9e5] bg-[#fafaf8] px-3 py-2.5 dark:border-white/[0.08] dark:bg-[#19191d]">
            <div className="flex items-center justify-between gap-2">
              <div className="inline-flex rounded-md bg-zinc-200/70 p-0.5 dark:bg-white/[0.06]">
                <button
                  type="button"
                  onClick={() => setHistoryScope("page")}
                  className={`rounded px-2.5 py-1 text-[11px] font-medium transition ${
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
                  className={`rounded px-2.5 py-1 text-[11px] font-medium transition ${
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
                className="inline-flex items-center gap-1 rounded-md bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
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
                className="w-full rounded-md border border-zinc-200/90 bg-white py-1.5 pl-8 pr-2.5 text-xs text-zinc-800 outline-none transition placeholder:text-zinc-400 focus:border-zinc-400 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:border-white/[0.24]"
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
                className="rounded-md bg-zinc-900 px-3 py-1 text-[11px] font-medium text-white transition hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
              >
                Thử tải lại
              </button>
              <button
                type="button"
                onClick={startNewChat}
                className="rounded-md border border-zinc-200 bg-white px-3 py-1 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200"
              >
                Chat mới
              </button>
            </div>
          </div>
        ) : messages.length === 0 ? (
          <div className="flex flex-col px-1 pb-2 pt-6">
            <h3 className="text-[14px] font-semibold text-zinc-900 dark:text-zinc-100">
              Mình có thể giúp gì?
            </h3>
            <p className="mt-1 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
              {workspaceView === "today" || workspaceView === "calendar"
                ? "Nhắn AI để sắp xếp lịch, dời việc tồn hoặc thêm nhắc hẹn mới."
                : effectivePage
                  ? `Đang đọc ngữ cảnh “${effectivePage.title}”. Hỏi hoặc chọn nhanh gợi ý bên dưới.`
                  : "Chọn một trang ở cột bên trái hoặc hỏi về toàn bộ workspace."}
            </p>
            {(workspaceView === "today" || workspaceView === "calendar" || effectivePage) && (
              <div className="mt-4 w-full space-y-1 text-left">
                {(workspaceView === "today" || workspaceView === "calendar"
                  ? TASK_QUICK_PROMPTS
                  : QUICK_PROMPTS
                ).map(({ label, hint, prompt, Icon }) => (
                  <button
                    key={label}
                    type="button"
                    disabled={busy || loadingSession}
                    onClick={() => void appendUserMessage(prompt)}
                    className="group flex w-full items-center gap-2.5 rounded-lg border border-[#eae9e5] bg-[#fafaf8] px-3 py-2 text-left transition hover:border-zinc-300 hover:bg-white active:scale-[0.995] disabled:opacity-50 dark:border-white/[0.08] dark:bg-[#19191d] dark:hover:border-white/[0.2] dark:hover:bg-white/[0.06]"
                  >
                    <Icon
                      className="h-3.5 w-3.5 shrink-0 text-zinc-500 transition-colors group-hover:text-zinc-800 dark:text-zinc-400 dark:group-hover:text-zinc-100"
                      strokeWidth={1.75}
                    />
                    <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-zinc-800 group-hover:text-zinc-950 dark:text-zinc-200 dark:group-hover:text-white">
                      {label}
                    </span>
                    <span className="shrink-0 text-[10.5px] text-zinc-400 dark:text-zinc-500">
                      {hint}
                    </span>
                  </button>
                ))}
              </div>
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
                  <div className="flex max-w-[86%] flex-col gap-1.5 rounded-xl border border-[#e6e5e0] bg-[#f4f3ef] px-3.5 py-2 text-[13px] leading-[1.6] text-zinc-900 dark:border-white/[0.08] dark:bg-white/[0.065] dark:text-zinc-100">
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
                                className="overflow-hidden rounded-lg border border-zinc-200/90 bg-white dark:border-white/[0.1] dark:bg-black/30"
                              >
                                <img
                                  src={att.url}
                                  alt={att.name ?? "Ảnh đính kèm"}
                                  className="max-h-40 max-w-full object-contain"
                                />
                                {att.name && (
                                  <p className="truncate px-1.5 py-0.5 text-[10px] text-zinc-600 dark:text-zinc-300">
                                    {att.name}
                                  </p>
                                )}
                              </div>
                            );
                          }
                          return (
                            <span
                              key={`${att.name ?? "file"}-${attIdx}`}
                              className="inline-flex max-w-full items-center gap-1 rounded border border-zinc-200/80 bg-white px-2 py-0.5 text-[11px] text-zinc-700 dark:border-white/[0.1] dark:bg-white/[0.08] dark:text-zinc-200"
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
                {pendingRevert?.messageId === m.id && (() => {
                  const summaryGroups = summarizeRevertPlan(pendingRevert.plan, pages);
                  const sig = revertPlanSignature(pendingRevert.plan);
                  return (
                    <div
                      role="group"
                      aria-label="Xác nhận quay lại tin nhắn"
                      className="w-full max-w-[94%] rounded-lg border border-zinc-200/90 border-l-2 border-l-amber-500 bg-[#fafaf8] p-2.5 text-xs text-zinc-900 dark:border-white/[0.09] dark:border-l-amber-500 dark:bg-[#19191d] dark:text-zinc-100"
                    >
                      <p className="font-medium leading-snug">
                        Sau tin nhắn này AI đã thực hiện các thay đổi sau:
                      </p>
                      <ul className="mt-1.5 space-y-0.5 text-[11px] text-zinc-600 dark:text-zinc-300">
                        {summaryGroups.map((group) => (
                          <li key={group.key}>
                            <span className="font-semibold text-zinc-800 dark:text-zinc-100">
                              {group.label}:
                            </span>{" "}
                            <span>{group.items.slice(0, 3).join(", ")}</span>
                            {group.items.length > 3 ? ` (+${group.items.length - 3})` : ""}
                          </li>
                        ))}
                      </ul>
                      {pendingRevert.manuallyEditedPages.length > 0 && (
                        <p className="mt-1.5 rounded border border-amber-300/70 bg-amber-50/80 px-2 py-1 text-[11px] font-medium text-amber-900 dark:border-amber-700/50 dark:bg-amber-950/40 dark:text-amber-200">
                          Lưu ý: {pendingRevert.manuallyEditedPages.join(", ")} có chỉnh sửa thủ công sau phản hồi AI (bấm Khôi phục nếu cần).
                        </p>
                      )}
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        <button
                          type="button"
                          disabled={revertingPages}
                          onClick={() =>
                            void executeRevert(pendingRevert.messageId, true, sig)
                          }
                          className="rounded-md bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
                        >
                          {revertingPages ? "Đang hoàn tác…" : "Hoàn tác tất cả thay đổi & chat"}
                        </button>
                        <button
                          type="button"
                          disabled={revertingPages}
                          onClick={() =>
                            void executeRevert(pendingRevert.messageId, false, sig)
                          }
                          className="rounded-md border border-zinc-200 bg-white px-2.5 py-1 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-transparent dark:text-zinc-300 dark:hover:bg-white/[0.06]"
                        >
                          Chỉ quay lại chat
                        </button>
                        <button
                          type="button"
                          disabled={revertingPages}
                          onClick={() => setPendingRevert(null)}
                          className="rounded-md px-2 py-1 text-[11px] text-zinc-600 transition hover:bg-black/5 dark:text-zinc-300 dark:hover:bg-white/[0.06]"
                        >
                          Hủy
                        </button>
                      </div>
                    </div>
                  );
                })()}
              </div>
            ) : (
              (() => {
                const isLastStreamingMsg = busy && idx === messages.length - 1;
                const activity = analyzeAssistantMessage(m, isLastStreamingMsg);
                const isActivityExpanded = expandedActivities.has(m.id);

                return (
                  <div key={m.id} className="flex animate-fade-in flex-col gap-2">
                      {activity.hasActivity && (
                        <div>
                          <button
                            type="button"
                            onClick={() => toggleActivity(m.id)}
                            aria-expanded={isActivityExpanded}
                            aria-label="Chi tiết các bước thực hiện của AI"
                            className={`flex w-full items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs transition ${
                              activity.isActivityRunning
                                ? "border-zinc-300/90 bg-[#f7f7f5] text-zinc-800 hover:bg-zinc-100 dark:border-white/[0.14] dark:bg-white/[0.06] dark:text-zinc-100 dark:hover:bg-white/[0.09]"
                                : activity.errorCount > 0 || activity.hasInterrupted
                                  ? "border-zinc-200/90 border-l-2 border-l-amber-500 bg-[#fafaf8] text-amber-900 hover:bg-zinc-100/70 dark:border-white/[0.08] dark:border-l-amber-500 dark:bg-[#19191d] dark:text-amber-200"
                                  : "border-zinc-200/80 bg-[#fafaf8] text-zinc-600 hover:bg-zinc-100/80 dark:border-white/[0.08] dark:bg-[#19191d] dark:text-zinc-300 dark:hover:bg-white/[0.06]"
                            }`}
                          >
                            {activity.isActivityRunning ? (
                              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-zinc-600 dark:text-zinc-300" />
                            ) : activity.errorCount > 0 || activity.hasInterrupted ? (
                              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                            ) : (
                              <Check className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" strokeWidth={2.2} />
                            )}
                            <span className="min-w-0 flex-1 truncate font-medium">
                              {activity.latestActionLabel}
                            </span>
                            <span className="shrink-0 rounded bg-black/[0.05] px-1.5 py-0.5 text-[10px] font-medium dark:bg-white/[0.08]">
                              {activity.groups.length} bước
                            </span>
                            {isActivityExpanded ? (
                              <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-65" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-65" />
                            )}
                          </button>

                          {isActivityExpanded && (
                            <div className="mt-1.5 max-h-72 space-y-2.5 overflow-y-auto rounded-lg border border-zinc-200/90 bg-[#fafaf8] p-2.5 text-xs dark:border-white/[0.08] dark:bg-[#19191d]">
                              {activity.groups.map((group) => (
                                <div key={group.key} className="space-y-1">
                                  <div className="flex items-center gap-1.5 font-medium text-zinc-800 dark:text-zinc-200">
                                    {group.hasRunning ? (
                                      <Loader2 className="h-3 w-3 shrink-0 animate-spin text-zinc-500 dark:text-zinc-400" />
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
                            className="rounded-lg border border-zinc-200/90 border-l-2 border-l-amber-500 bg-[#fafaf8] p-3 text-xs dark:border-white/[0.09] dark:border-l-amber-500 dark:bg-[#19191d]"
                            role="group"
                            aria-label="Xác nhận thao tác"
                          >
                            <div className="flex items-center gap-1.5 font-semibold text-zinc-900 dark:text-zinc-100">
                              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" strokeWidth={1.75} />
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
                                className="rounded-md bg-zinc-900 px-3 py-1 text-xs font-medium text-white transition hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
                              >
                                Xác nhận
                              </button>
                              <button
                                type="button"
                                disabled={busy || loadingSession}
                                onClick={() =>
                                  void appendUserMessage("Hủy bỏ, không thực hiện thao tác đó.")
                                }
                                className="rounded-md border border-zinc-200 bg-white px-3 py-1 text-xs text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-transparent dark:text-zinc-300"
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
                            className="rounded-lg border border-zinc-200/90 bg-[#fafaf8] px-3 py-2 text-xs dark:border-white/[0.09] dark:bg-[#19191d]"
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
                                  className="font-medium text-zinc-600 hover:text-zinc-900 hover:underline dark:text-zinc-300 dark:hover:text-white"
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
                              <div className="mt-2 max-h-48 overflow-auto rounded-md border border-zinc-200/80 bg-white p-1.5 font-mono text-[11px] leading-relaxed dark:border-white/[0.08] dark:bg-[#101013]">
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
                          <div key={tp.key} className="group space-y-1">
                            <div className="text-[13.5px] leading-[1.68] text-zinc-800 dark:text-zinc-200">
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
                            </div>
                            <div className="flex items-center gap-1 pt-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
                              <button
                                type="button"
                                onClick={() => copyPartText(tp.key, tp.text)}
                                aria-label="Sao chép"
                                title="Sao chép"
                                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 dark:text-zinc-500 dark:hover:bg-white/[0.08] dark:hover:text-zinc-200"
                              >
                                {isCopied ? (
                                  <>
                                    <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" strokeWidth={2.25} />
                                    <span>Đã chép</span>
                                  </>
                                ) : (
                                  <>
                                    <Copy className="h-3 w-3" strokeWidth={1.85} />
                                    <span>Sao chép</span>
                                  </>
                                )}
                              </button>
                            </div>
                          </div>
                        );
                      })}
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
              <div className="flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-zinc-500 dark:text-zinc-400" />
                <span>Đang trả lời…</span>
              </div>
            );
          })()}
        </div>
      </div>

      {/* Composer Footer */}
      <div className="shrink-0 space-y-2 border-t border-[#eae9e5] bg-white px-3 pb-3 pt-2.5 dark:border-white/[0.08] dark:bg-[#141416]">
        {revertBackup && revertBackup.sessionId === activeSessionId && (
          <div
            role="status"
            className="flex items-center justify-between gap-2 rounded-lg border border-zinc-200/90 bg-[#fafaf8] px-2.5 py-1.5 text-xs text-zinc-700 dark:border-white/[0.1] dark:bg-[#19191d] dark:text-zinc-200"
          >
            <div className="min-w-0 flex-1">
              <p className="truncate">Đã quay lại trước tin nhắn đó.</p>
              {(revertBackup.warnings?.[0] || (revertBackup.cleanedAssetsCount ?? 0) > 0) && (
                <p className="truncate text-[10.5px] text-zinc-500 dark:text-zinc-400">
                  {revertBackup.warnings?.[0] ??
                    `Đã dọn ${revertBackup.cleanedAssetsCount} ảnh tài liệu thừa.`}
                </p>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={revertingPages}
                onClick={() => void undoChatRevert()}
                className="font-medium text-zinc-900 hover:underline disabled:opacity-50 dark:text-zinc-100"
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
                  className="group relative flex items-center gap-1.5 rounded-lg border border-zinc-200/90 bg-[#fafaf8] p-1 pr-6 dark:border-white/[0.1] dark:bg-[#19191d]"
                >
                  <button
                    type="button"
                    onClick={() => setCropModalTarget(item)}
                    title="Bấm để xem lớn hoặc cắt vùng gửi AI"
                    aria-label={`Xem và cắt ảnh ${item.name}`}
                    className="relative h-8 w-8 shrink-0 overflow-hidden rounded-md"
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
                  className="flex max-w-full items-center gap-1.5 rounded-lg border border-zinc-200/90 bg-[#fafaf8] px-2.5 py-1 text-[11px] dark:border-white/[0.1] dark:bg-[#19191d]"
                >
                  <AttachmentIcon
                    kind={item.kind}
                    className="h-3.5 w-3.5 shrink-0 text-zinc-600 dark:text-zinc-300"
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
              <div className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200/80 bg-[#fafaf8] px-2.5 py-1 text-[11px] text-zinc-500 dark:border-white/[0.08] dark:bg-[#19191d] dark:text-zinc-400">
                <Loader2 className="h-3 w-3 animate-spin" />
                <span>Đang xử lý {processingFiles} tệp…</span>
              </div>
            )}
          </div>
        )}

        {pendingQuote && (
          <div
            className="rounded-lg border border-zinc-200/90 border-l-2 border-l-zinc-400 bg-[#fafaf8] px-2.5 py-2 dark:border-white/[0.1] dark:border-l-zinc-500 dark:bg-[#19191d]"
            aria-label="Đoạn văn bản đã chọn"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-zinc-700 dark:text-zinc-200">
                <FileText className="h-3 w-3" strokeWidth={1.85} />
                Đoạn đã chọn
              </span>
              <button
                type="button"
                onClick={() => setPendingQuote(null)}
                aria-label="Bỏ đoạn đã chọn"
                className="flex h-4 w-4 items-center justify-center rounded-full text-zinc-400 transition hover:bg-zinc-200/70 hover:text-zinc-700 dark:text-zinc-400 dark:hover:bg-white/[0.12] dark:hover:text-zinc-200"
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
                  className="rounded border border-zinc-200/90 bg-white px-2 py-0.5 text-[10.5px] font-medium text-zinc-700 transition hover:bg-zinc-100 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.05] dark:text-zinc-200 dark:hover:bg-white/[0.1]"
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
          className="rounded-xl border border-zinc-200/90 bg-[#fafaf8] p-2 transition focus-within:border-zinc-400 focus-within:bg-white dark:border-white/[0.1] dark:bg-[#19191d] dark:focus-within:border-white/[0.24]"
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

              <ContextPagePicker
                value={contextMode}
                currentPage={current}
                pages={sortedPages}
                onChange={setContextMode}
                disabled={busy}
              />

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
                  className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-[11px] font-medium transition ${
                    reviewEdits
                      ? "border border-zinc-300/90 bg-zinc-200/80 text-zinc-900 dark:border-white/[0.18] dark:bg-white/[0.12] dark:text-zinc-100"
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
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-zinc-200 text-zinc-800 transition hover:bg-zinc-300 dark:bg-white/[0.12] dark:text-zinc-100"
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
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-zinc-900 text-white transition hover:bg-zinc-800 active:scale-95 disabled:opacity-30 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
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
