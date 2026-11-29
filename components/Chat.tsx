"use client";

import { useEffect, useRef, useState } from "react";
import { useMizeChat } from "@/src/hooks/useMizeChat";
import {
  AlertTriangle,
  ArrowUp,
  ArrowUpRight,
  Check,
  CheckSquare,
  Copy,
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
  Search,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Wand2,
  X,
} from "lucide-react";
import { usePages } from "@/store/usePages";
import { getMizeClient, type ChatSessionSummary, type ChatUiMessage } from "@/src/client";
import { computeLineDiff, diffStats } from "@/lib/pages/diff";
import { formatPageLinkLine } from "@/lib/pages/pagecard";
import {
  ACCEPTED_FILE_INPUT,
  formatFileSize,
  MAX_ATTACHMENTS_PER_MESSAGE,
  type AttachmentKind,
} from "@/lib/ai/attachments";
import { prepareChatFile, type PreparedAttachment } from "@/lib/ai/client-files";
import {
  createSessionId,
  deleteSession,
  formatRelativeTimeVi,
  listSessions,
  loadSessionMessages,
  saveSessionMessages,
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

function AttachmentIcon({ kind, className }: { kind: AttachmentKind; className?: string }) {
  if (kind === "image") return <ImageIcon className={className} strokeWidth={1.75} />;
  if (kind === "xlsx") return <FileSpreadsheet className={className} strokeWidth={1.75} />;
  if (kind === "text") return <FileCode className={className} strokeWidth={1.75} />;
  return <FileText className={className} strokeWidth={1.75} />;
}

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

export interface ChatProps {
  onClose?: () => void;
  expanded?: boolean;
  onToggleExpand?: () => void;
}

export function Chat({ onClose, expanded = false, onToggleExpand }: ChatProps) {
  const { pages, currentId, refresh, select } = usePages();
  const [includeTree, setIncludeTree] = useState(true);
  const [hasKey, setHasKey] = useState<boolean | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  function refreshHasKey() {
    getMizeClient()
      .hasAiKey()
      .then((ok) => setHasKey(ok))
      .catch(() => setHasKey(null));
  }
  const [opError, setOpError] = useState<string | null>(null);
  const [undone, setUndone] = useState<Set<string>>(new Set());
  const [expandedDiffs, setExpandedDiffs] = useState<Set<string>>(new Set());
  const [pendingFiles, setPendingFiles] = useState<PreparedAttachment[]>([]);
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
  const includeTreeRef = useRef(includeTree);
  includeTreeRef.current = includeTree;

  const threadKey = currentId ?? "__none__";
  const [activeSessionId, setActiveSessionId] = useState<string>(() => createSessionId(threadKey));
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;

  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyScope, setHistoryScope] = useState<"page" | "all">("page");
  const [historyQuery, setHistoryQuery] = useState("");
  const [sessions, setSessions] = useState<ChatSessionSummary[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(false);

  const chatBody = () => ({
    pageId: currentIdRef.current,
    includeTree: includeTreeRef.current,
    sessionId: activeSessionIdRef.current,
  });

  const {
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
  } = useMizeChat({
    onFinish: (msg) => {
      void (async () => {
        try {
          for (const part of msg.parts ?? []) {
            if (part.type !== "tool-invocation") continue;
            const inv = part.toolInvocation;
            if (inv.state !== "result") continue;
            const r = asResult(inv.result);
            if (!r || typeof r.error === "string" || r.needsConfirm === true) continue;
            if (inv.toolName === "updateContent" && typeof r.body === "string") {
              const meta = asResult(r.meta);
              if (meta && meta.id === currentIdRef.current) {
                const { editorRemote } = await import("./Editor");
                editorRemote.setBody?.(r.body);
              }
            } else if (
              inv.toolName === "createSubPage" &&
              typeof r.id === "string" &&
              typeof r.parentId === "string" &&
              typeof r.title === "string"
            ) {
              await insertCardLine(r.parentId, r.id, r.title);
            } else if (inv.toolName === "moveToTrash" && typeof r.id === "string" && "deletedFrom" in r) {
              if (r.id === currentIdRef.current) {
                const df = typeof r.deletedFrom === "string" ? r.deletedFrom : "root";
                select(df !== "root" && pagesRef.current[df] ? df : null);
              }
            } else if (
              inv.toolName === "renamePage" &&
              typeof r.id === "string" &&
              typeof r.title === "string" &&
              r.id === currentIdRef.current
            ) {
              const { editorRemote } = await import("./Editor");
              editorRemote.setTitle?.(r.title);
            }
          }
        } catch (e) {
          setOpError((e as Error).message);
        }
        try {
          await refresh();
        } catch (e) {
          setOpError((e as Error).message);
        }
      })();
    },
  });

  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const inputRef = useRef(input);
  inputRef.current = input;
  const statusRef = useRef(status);
  statusRef.current = status;
  const stopRef = useRef(stop);
  stopRef.current = stop;

  const sessionCacheRef = useRef(new Map<string, { messages: ChatUiMessage[]; input: string }>());
  const curKeyRef = useRef<string | null>(null);
  const pendingSelectSessionRef = useRef<{ sessionId: string; contextKey: string } | null>(null);

  const refreshSessions = async (scope: "page" | "all" = historyScope) => {
    setLoadingSessions(true);
    try {
      const ctx = scope === "page" ? (curKeyRef.current ?? "__none__") : null;
      const list = await listSessions(ctx);
      setSessions(list);
    } catch {
      setSessions([]);
    } finally {
      setLoadingSessions(false);
    }
  };

  useEffect(() => {
    const prev = curKeyRef.current;
    if (prev === threadKey) return;
    if (prev !== null) {
      if (statusRef.current === "streaming" || statusRef.current === "submitted") stopRef.current();
      const prevSid = activeSessionIdRef.current;
      sessionCacheRef.current.set(prevSid, { messages: messagesRef.current, input: inputRef.current });
      if (messagesRef.current.length > 0) {
        void saveSessionMessages(prevSid, prev, messagesRef.current);
      }
    }
    curKeyRef.current = threadKey;
    setPendingFiles([]);
    if (textareaRef.current) textareaRef.current.style.height = "";

    const pending = pendingSelectSessionRef.current;
    if (pending && pending.contextKey === threadKey) {
      pendingSelectSessionRef.current = null;
      const targetSid = pending.sessionId;
      setActiveSessionId(targetSid);
      activeSessionIdRef.current = targetSid;
      const cached = sessionCacheRef.current.get(targetSid);
      if (cached) {
        setMessages(cached.messages);
        setInput(cached.input);
        return;
      }
      setMessages([]);
      setInput("");
      let cancelled = false;
      void loadSessionMessages(targetSid).then((saved) => {
        if (cancelled || curKeyRef.current !== threadKey || activeSessionIdRef.current !== targetSid) {
          return;
        }
        sessionCacheRef.current.set(targetSid, { messages: saved, input: "" });
        setMessages(saved);
      });
      return () => {
        cancelled = true;
      };
    }

    setMessages([]);
    setInput("");
    let cancelled = false;
    void listSessions(threadKey).then(async (list) => {
      if (cancelled || curKeyRef.current !== threadKey) return;
      if (historyScope === "page") setSessions(list);
      const latest = list[0];
      if (!latest) {
        const freshId = createSessionId(threadKey);
        setActiveSessionId(freshId);
        activeSessionIdRef.current = freshId;
        return;
      }
      setActiveSessionId(latest.id);
      activeSessionIdRef.current = latest.id;
      const cached = sessionCacheRef.current.get(latest.id);
      if (cached) {
        setMessages(cached.messages);
        setInput(cached.input);
        return;
      }
      const saved = await loadSessionMessages(latest.id);
      if (cancelled || curKeyRef.current !== threadKey || activeSessionIdRef.current !== latest.id) {
        return;
      }
      sessionCacheRef.current.set(latest.id, { messages: saved, input: "" });
      setMessages(saved);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadKey]);

  useEffect(() => {
    const sid = activeSessionIdRef.current;
    const ctx = curKeyRef.current;
    if (status === "ready" && ctx && sid) {
      sessionCacheRef.current.set(sid, { messages, input });
      if (messages.length > 0) {
        void saveSessionMessages(sid, ctx, messages).then((summary) => {
          if (!summary) return;
          setSessions((prev) => {
            if (historyScope === "page" && summary.contextKey !== curKeyRef.current) {
              return prev;
            }
            return [summary, ...prev.filter((s) => s.id !== summary.id)];
          });
        });
      }
    }
  }, [messages, input, status, historyScope]);

  const startNewChat = () => {
    if (status === "streaming" || status === "submitted") stop();
    const prevSid = activeSessionIdRef.current;
    if (messagesRef.current.length > 0) {
      sessionCacheRef.current.set(prevSid, { messages: messagesRef.current, input: inputRef.current });
      void saveSessionMessages(prevSid, threadKey, messagesRef.current).then((summary) => {
        if (!summary) return;
        setSessions((prev) => [summary, ...prev.filter((s) => s.id !== summary.id)]);
      });
    }
    const freshId = createSessionId(threadKey);
    setActiveSessionId(freshId);
    activeSessionIdRef.current = freshId;
    setMessages([]);
    setInput("");
    setPendingFiles([]);
    setHistoryOpen(false);
    if (textareaRef.current) textareaRef.current.style.height = "";
  };

  const selectHistorySession = async (summary: ChatSessionSummary) => {
    if (status === "streaming" || status === "submitted") stop();
    if (messagesRef.current.length > 0) {
      const prevSid = activeSessionIdRef.current;
      sessionCacheRef.current.set(prevSid, { messages: messagesRef.current, input: inputRef.current });
      await saveSessionMessages(prevSid, threadKey, messagesRef.current);
    }

    setHistoryOpen(false);
    if (summary.contextKey !== threadKey) {
      pendingSelectSessionRef.current = {
        sessionId: summary.id,
        contextKey: summary.contextKey,
      };
      select(summary.contextKey === "__none__" ? null : summary.contextKey);
      return;
    }

    if (summary.id === activeSessionIdRef.current) return;
    setActiveSessionId(summary.id);
    activeSessionIdRef.current = summary.id;
    setPendingFiles([]);
    if (textareaRef.current) textareaRef.current.style.height = "";

    const cached = sessionCacheRef.current.get(summary.id);
    if (cached) {
      setMessages(cached.messages);
      setInput(cached.input);
      return;
    }
    const saved = await loadSessionMessages(summary.id);
    if (activeSessionIdRef.current !== summary.id) return;
    sessionCacheRef.current.set(summary.id, { messages: saved, input: "" });
    setMessages(saved);
    setInput("");
  };

  const removeHistorySession = async (sessionId: string) => {
    await deleteSession(sessionId);
    sessionCacheRef.current.delete(sessionId);
    setSessions((prev) => prev.filter((s) => s.id !== sessionId));
    if (sessionId === activeSessionIdRef.current) {
      if (status === "streaming" || status === "submitted") stop();
      const freshId = createSessionId(threadKey);
      setActiveSessionId(freshId);
      activeSessionIdRef.current = freshId;
      setMessages([]);
      setInput("");
      setPendingFiles([]);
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
      const results = await Promise.allSettled(batch.map((f) => prepareChatFile(f)));
      const ok: PreparedAttachment[] = [];
      const errors: string[] = [];
      for (const res of results) {
        if (res.status === "fulfilled") ok.push(res.value);
        else errors.push(res.reason instanceof Error ? res.reason.message : "Không thể xử lý tệp.");
      }
      if (ok.length > 0) {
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

  function submitMessage(e?: React.SyntheticEvent) {
    if (busy || processingFiles > 0) return;
    const trimmed = input.trim();
    const atts = pendingFiles.map((f) => f.attachment);
    if (!trimmed && atts.length === 0) return;

    setPendingFiles([]);
    if (textareaRef.current) textareaRef.current.style.height = "";

    const body = chatBody();
    const experimental_attachments = atts.length > 0 ? atts : undefined;

    if (trimmed) {
      handleSubmit(e, { body, experimental_attachments });
    } else if (experimental_attachments) {
      void append(
        { role: "user", content: "Hãy xem và phân tích tệp đính kèm." },
        { body, experimental_attachments }
      );
    }
  }

  const toggleDiff = (id: string) => {
    setExpandedDiffs((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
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

  async function insertCardLine(parentId: string, childId: string, childTitle: string) {
    const detail = await getMizeClient().getPage(parentId);
    if (detail.body.includes(`[[page:${childId}|`)) return;
    const linkLine = formatPageLinkLine(childId, childTitle);
    const base = detail.body.replace(/\s+$/, "");
    const newBody = base ? `${base}\n\n${linkLine}\n` : `${linkLine}\n`;
    await getMizeClient().updatePage(parentId, { body: newBody });
    if (parentId === currentIdRef.current) {
      const { editorRemote } = await import("./Editor");
      editorRemote.setBody?.(newBody);
    }
  }

  async function undoUpdate(pageId: string, prevBody: string, toolCallId: string) {
    try {
      await getMizeClient().updatePage(pageId, { body: prevBody });
      if (pageId === currentIdRef.current) {
        const { editorRemote } = await import("./Editor");
        editorRemote.setBody?.(prevBody);
      }
      setUndone((prev) => new Set(prev).add(toolCallId));
      await refresh();
    } catch (e) {
      setOpError((e as Error).message);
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
                {filteredSessions.map((s) => {
                  const isActive = s.id === activeSessionId;
                  return (
                    <li key={s.id} className="group relative">
                      <button
                        type="button"
                        onClick={() => void selectHistorySession(s)}
                        className={`flex w-full flex-col gap-1 rounded-xl border px-3 py-2 pr-8 text-left transition ${
                          isActive
                            ? "border-indigo-300/90 bg-indigo-50/70 dark:border-indigo-500/40 dark:bg-indigo-500/12"
                            : "border-transparent hover:border-zinc-200/80 hover:bg-zinc-50 dark:hover:border-white/[0.07] dark:hover:bg-white/[0.04]"
                        }`}
                      >
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`truncate text-[12.5px] font-medium ${
                              isActive
                                ? "text-indigo-900 dark:text-indigo-200"
                                : "text-zinc-800 dark:text-zinc-200"
                            }`}
                          >
                            {s.title}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-zinc-500 dark:text-zinc-400">
                          <span>{formatRelativeTimeVi(s.updatedAt)}</span>
                          <span>·</span>
                          <span>{s.messageCount} tin nhắn</span>
                          {historyScope === "all" && (
                            <>
                              <span>·</span>
                              <span className="max-w-[130px] truncate rounded bg-zinc-200/70 px-1.5 py-0.5 text-[10px] font-medium text-zinc-600 dark:bg-white/[0.08] dark:text-zinc-300">
                                {contextLabel(s.contextKey)}
                              </span>
                            </>
                          )}
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void removeHistorySession(s.id);
                        }}
                        aria-label={`Xóa hội thoại ${s.title}`}
                        title="Xóa hội thoại này"
                        className="absolute right-2 top-2.5 flex h-6 w-6 items-center justify-center rounded-md text-zinc-400 opacity-0 transition hover:bg-red-50 hover:text-red-600 group-hover:opacity-100 focus:opacity-100 dark:hover:bg-red-950/50 dark:hover:text-red-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                      </button>
                    </li>
                  );
                })}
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
        {messages.length === 0 && (
          <div className="flex flex-col items-center px-1 pb-2 pt-5 text-center">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-gradient-to-br from-indigo-500/15 via-violet-500/10 to-purple-500/15 text-indigo-600 ring-1 ring-indigo-500/20 dark:text-indigo-400">
              <Sparkles className="h-5 w-5" strokeWidth={1.75} />
            </div>
            <h3 className="mt-3 text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              Mình có thể giúp gì?
            </h3>
            <p className="mt-1 max-w-[290px] text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
              {current
                ? `Đang đọc ngữ cảnh “${current.title}”. Hỏi hoặc chọn nhanh gợi ý bên dưới.`
                : "Chọn một trang ở cột bên trái hoặc hỏi về toàn bộ workspace."}
            </p>
            {current && (
              <div className="mt-4 grid w-full grid-cols-2 gap-2 text-left">
                {QUICK_PROMPTS.map(({ label, hint, prompt, Icon, tint }) => (
                  <button
                    key={label}
                    type="button"
                    disabled={busy}
                    onClick={() => void append({ role: "user", content: prompt }, { body: chatBody() })}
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
            )}
          </div>
        )}

        <div className="space-y-4">
          {messages.map((m) =>
            m.role === "user" ? (
              <div key={m.id} className="flex animate-fade-in justify-end">
                <div className="flex max-w-[86%] flex-col gap-1.5 rounded-2xl rounded-br-sm bg-zinc-900 px-3.5 py-2.5 text-[13px] leading-relaxed text-white shadow-sm dark:bg-indigo-600">
                  {Array.isArray(m.experimental_attachments) && m.experimental_attachments.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {m.experimental_attachments.map((att, idx) => {
                        const isImg =
                          typeof att.contentType === "string" &&
                          att.contentType.startsWith("image/") &&
                          typeof att.url === "string" &&
                          att.url.startsWith("data:image/");
                        if (isImg) {
                          return (
                            <div
                              key={`${att.name ?? "img"}-${idx}`}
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
                            key={`${att.name ?? "file"}-${idx}`}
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
            ) : (
              <div key={m.id} className="flex animate-fade-in items-start gap-2.5">
                <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-indigo-500/15 to-violet-500/20 text-indigo-600 ring-1 ring-indigo-500/20 dark:text-indigo-400">
                  <Sparkles className="h-3 w-3" strokeWidth={2} />
                </div>
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  {(m.parts ?? []).map((part, i) => {
                    if (part.type === "text") {
                      const copyKey = `${m.id}-${i}`;
                      const isCopied = copiedKey === copyKey;
                      return (
                        <div
                          key={i}
                          className="group relative rounded-2xl rounded-tl-sm border border-zinc-200/75 bg-zinc-50/75 px-3.5 py-2.5 pr-8 text-[13px] leading-[1.6] text-zinc-800 dark:border-white/[0.07] dark:bg-white/[0.04] dark:text-zinc-100"
                        >
                          <p className="whitespace-pre-wrap">{part.text}</p>
                          {part.text && (
                            <button
                              type="button"
                              onClick={() => copyPartText(copyKey, part.text)}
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
                          )}
                        </div>
                      );
                    }
                    if (part.type !== "tool-invocation") return null;
                    const inv = part.toolInvocation;
                    if (inv.state === "partial-call" || inv.state === "call") {
                      return (
                        <div
                          key={i}
                          className="inline-flex w-fit items-center gap-1.5 rounded-full border border-indigo-200/80 bg-indigo-50/70 px-2.5 py-1 text-[11.5px] font-medium text-indigo-700 dark:border-indigo-500/30 dark:bg-indigo-500/10 dark:text-indigo-300"
                        >
                          <Loader2 className="h-3 w-3 animate-spin" />
                          <span>Đang thực thi {inv.toolName}…</span>
                        </div>
                      );
                    }
                    const r = asResult(inv.result);
                    if (!r) return null;
                    if (typeof r.error === "string") {
                      return (
                        <p
                          key={i}
                          className="rounded-xl border border-red-200 bg-red-50/80 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
                        >
                          Lỗi {inv.toolName}: {String(r.error)}
                          {typeof r.currentBody === "string" ? " (đã rebase — model sẽ thử lại)" : ""}
                        </p>
                      );
                    }
                    if (r.needsConfirm === true) {
                      const preview = asResult(r.preview) ?? {};
                      const summary =
                        inv.toolName === "moveToTrash"
                          ? `xóa trang “${String(preview.title ?? preview.id)}”`
                          : inv.toolName === "movePage"
                            ? `di chuyển trang “${String(preview.title ?? preview.id)}” sang “${String(preview.toParentTitle ?? preview.toParentId)}”`
                            : `đổi tên “${String(preview.id)}” kèm folder`;
                      return (
                        <div
                          key={i}
                          className="rounded-xl border border-amber-200/90 bg-amber-50/75 p-3 text-xs dark:border-amber-900/60 dark:bg-amber-950/35"
                          role="group"
                          aria-label="Xác nhận thao tác"
                        >
                          <div className="flex items-center gap-1.5 font-semibold text-amber-900 dark:text-amber-200">
                            <AlertTriangle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
                            <span>Cần xác nhận: {summary}</span>
                          </div>
                          <ul className="mt-1.5 space-y-0.5 text-[11px] text-zinc-600 dark:text-zinc-400">
                            {Object.entries(preview).map(([k, v]) => (
                              <li key={k} className="font-mono">
                                {k}: {String(v)}
                              </li>
                            ))}
                          </ul>
                          <div className="mt-2.5 flex gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                void append(
                                  { role: "user", content: `Xác nhận thực hiện: ${summary}.` },
                                  { body: chatBody() }
                                )
                              }
                              className="rounded-lg bg-amber-500 px-3 py-1 text-xs font-medium text-white transition hover:bg-amber-600"
                            >
                              Xác nhận
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                void append(
                                  { role: "user", content: "Hủy bỏ, không thực hiện thao tác đó." },
                                  { body: chatBody() }
                                )
                              }
                              className="rounded-lg border border-zinc-200 bg-white/80 px-3 py-1 text-xs text-zinc-700 transition hover:bg-white dark:border-white/[0.1] dark:bg-transparent dark:text-zinc-300"
                            >
                              Hủy
                            </button>
                          </div>
                        </div>
                      );
                    }
                    if (inv.toolName === "updateContent" && typeof r.body === "string") {
                      const meta = asResult(r.meta);
                      const metaId = meta?.id;
                      if (typeof metaId !== "string") return null;
                      const title = typeof meta?.title === "string" ? meta.title : metaId;
                      const undoneKey = inv.toolCallId;
                      const hasPrev = typeof r.prevBody === "string";
                      const diffLines = hasPrev ? computeLineDiff(r.prevBody as string, r.body) : [];
                      const stats = hasPrev ? diffStats(diffLines) : { added: 0, removed: 0 };
                      const showDiff = expandedDiffs.has(undoneKey);
                      return (
                        <div
                          key={i}
                          className="rounded-xl border border-zinc-200/80 bg-white px-3 py-2 text-xs shadow-soft dark:border-white/[0.08] dark:bg-white/[0.04]"
                          role="group"
                          aria-label="Kết quả cập nhật"
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="min-w-0 flex-1 font-medium text-zinc-800 dark:text-zinc-100">
                              Đã cập nhật “{title}”
                            </span>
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
                                onClick={() => void undoUpdate(metaId, r.prevBody as string, undoneKey)}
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
                    }
                    if (inv.toolName === "movePage" && typeof r.title === "string") {
                      return (
                        <p key={i} className="text-xs text-zinc-500 dark:text-zinc-400">
                          Đã di chuyển trang “{r.title}”.
                        </p>
                      );
                    }
                    if (inv.toolName === "createSubPage" && typeof r.title === "string") {
                      return (
                        <p key={i} className="text-xs text-zinc-500 dark:text-zinc-400">
                          Đã tạo trang con “{r.title}” (đã chèn thẻ vào trang cha).
                        </p>
                      );
                    }
                    if (inv.toolName === "moveToTrash" && typeof r.id === "string") {
                      return (
                        <p key={i} className="text-xs text-zinc-500 dark:text-zinc-400">
                          Đã xóa trang {r.id} vào thùng rác.
                        </p>
                      );
                    }
                    return (
                      <p key={i} className="text-xs text-zinc-500 dark:text-zinc-400">
                        {inv.toolName}: xong.
                      </p>
                    );
                  })}
                </div>
              </div>
            )
          )}

          {busy && (
            <div className="flex items-center gap-2.5 text-xs text-zinc-500 dark:text-zinc-400">
              <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-indigo-500/15 to-violet-500/20 text-indigo-600 ring-1 ring-indigo-500/20 dark:text-indigo-400">
                <Sparkles className="h-3 w-3 animate-pulse" strokeWidth={2} />
              </div>
              <span>AI đang soạn phản hồi…</span>
            </div>
          )}
        </div>
      </div>

      {/* Composer Footer */}
      <div className="shrink-0 space-y-2 border-t border-zinc-200/70 bg-zinc-50/50 px-3 pb-3 pt-2.5 dark:border-white/[0.06] dark:bg-white/[0.015]">
        {opError && (
          <div
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50/80 px-2.5 py-1.5 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
          >
            {opError}
          </div>
        )}
        {error && (
          <div
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50/80 px-2.5 py-1.5 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
          >
            Lỗi chat: {error.message}{" "}
            <button
              type="button"
              onClick={() => void reload({ body: chatBody() })}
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
                  <img
                    src={item.previewUrl}
                    alt={item.name}
                    className="h-8 w-8 shrink-0 rounded-lg object-cover"
                  />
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
              handleInputChange(e);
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
            placeholder="Hỏi AI hoặc kéo thả tài liệu, ảnh…"
            aria-label="Nhắn cho AI"
            className="max-h-[120px] min-h-[34px] w-full resize-none bg-transparent px-1.5 py-1 text-[13px] leading-relaxed text-zinc-900 outline-none placeholder:text-zinc-400 dark:text-zinc-100 dark:placeholder:text-zinc-500"
          />

          <div className="mt-1.5 flex items-center justify-between gap-2 border-t border-zinc-100 pt-1.5 dark:border-white/[0.06]">
            <div className="flex min-w-0 items-center gap-1" aria-label="Ngữ cảnh chat">
              <button
                type="button"
                disabled={busy || pendingFiles.length >= MAX_ATTACHMENTS_PER_MESSAGE}
                onClick={() => fileInputRef.current?.click()}
                aria-label="Đính kèm tệp hoặc ảnh"
                title={`Đính kèm tệp hoặc ảnh (tối đa ${MAX_ATTACHMENTS_PER_MESSAGE} tệp)`}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-35 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100"
              >
                <Paperclip className="h-3.5 w-3.5" strokeWidth={1.85} />
              </button>

              <div className="flex min-w-0 items-center rounded-lg bg-zinc-100/90 px-2 py-1 dark:bg-white/[0.06]">
                <FileText className="mr-1 h-3 w-3 shrink-0 text-zinc-400" strokeWidth={1.75} />
                <select
                  value={currentId ?? ""}
                  onChange={(e) => select(e.target.value || null)}
                  aria-label="Trang ngữ cảnh"
                  title="Trang ngữ cảnh"
                  className="max-w-[140px] truncate bg-transparent text-[11px] font-medium text-zinc-700 outline-none dark:text-zinc-200"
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

              <button
                type="button"
                onClick={() => setIncludeTree((v) => !v)}
                aria-pressed={includeTree}
                title="Kèm cây trang thu gọn trong prompt"
                className={`inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition ${
                  includeTree
                    ? "bg-indigo-50 text-indigo-700 ring-1 ring-indigo-500/25 dark:bg-indigo-500/15 dark:text-indigo-300"
                    : "text-zinc-500 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-white/[0.06]"
                }`}
              >
                <GitBranch className="h-3 w-3" strokeWidth={1.75} />
                <span>Cây</span>
              </button>
            </div>

            {busy ? (
              <button
                type="button"
                onClick={() => stop()}
                aria-label="Dừng"
                title="Dừng"
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-zinc-200 text-zinc-800 transition hover:bg-zinc-300 dark:bg-white/[0.12] dark:text-zinc-100"
              >
                <Square className="h-3 w-3 fill-current" />
              </button>
            ) : (
              <button
                type="submit"
                disabled={processingFiles > 0 || (!input.trim() && pendingFiles.length === 0)}
                aria-label="Gửi"
                title="Gửi"
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-zinc-900 text-white transition hover:bg-zinc-800 active:scale-95 disabled:opacity-30 dark:bg-indigo-500 dark:hover:bg-indigo-400"
              >
                <ArrowUp className="h-3.5 w-3.5" strokeWidth={2.25} />
              </button>
            )}
          </div>
        </form>
      </div>
        </>
      )}
    </div>
  );
}
