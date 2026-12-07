"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  Bell,
  Calendar,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Clock,
  FileText,
  KeyRound,
  Loader2,
  MessageSquare,
  Square,
  X,
} from "lucide-react";
import { analyzeAssistantMessage, formatConfirmCard } from "@/lib/ai/chat-activity";
import { loadSessionMessages } from "@/lib/ai/chat-history";
import {
  formatReminderLocalDateTime,
  formatReminderLocalTooltip,
  resolveReminderTargetLabel,
} from "@/lib/notifications/format";
import { computeSnoozeIso, formatReminderRelative } from "@/lib/notifications/sound";
import {
  getMizeClient,
  getPlatformCapabilities,
  type ActiveReminderContext,
  type ChatSessionSummary,
  type ChatToolInvocation,
  type ChatUiMessage,
} from "@/src/client";
import type { ReminderItem } from "@/src/client/MizeClient";
import { isSessionBusy, useChatRuntime } from "@/store/useChatRuntime";
import { useNotifications } from "@/store/useNotifications";
import { usePages } from "@/store/usePages";
import { useTasks } from "@/store/useTasks";
import { useWorkspaceView } from "@/store/useWorkspaceView";
import { ChatTaskCard, undoTaskToolResult } from "./tasks/ChatTaskCard";
import { ChatMarkdown } from "./ChatMarkdown";
import {
  TaskPlanProposalCard,
  executeTaskPlanAccept,
  executeTaskPlanUndo,
} from "./tasks/TaskPlanProposalCard";

export const AI_NOTIFICATION_SESSION_ID = "__ai_notifications__";
export const AI_NOTIFICATION_CONTEXT_KEY = "__notifications__";

const MAX_ACTIVE_REMINDER_CONTEXTS = 10;
const EMPTY_MESSAGES: ChatUiMessage[] = [];

const NOTIFICATION_SUGGESTIONS = [
  "Dời các việc vừa nhắc sang 15:00",
  "Lên lịch lại hôm nay",
  "Dọn việc cuối ngày",
  "Tóm tắt việc cần xử lý ngay",
];

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
}

function messageText(m: ChatUiMessage): string {
  if (m.content) return m.content;
  return (m.parts ?? [])
    .filter((p) => p.type === "text")
    .map((p) => (p.type === "text" ? p.text : ""))
    .join("");
}

/** Converts unread reminders into compact prompt context items (capped at 10). */
export function toActiveReminderContexts(items: ReminderItem[]): ActiveReminderContext[] {
  return items.slice(0, MAX_ACTIVE_REMINDER_CONTEXTS).map((item) => ({
    id: item.id,
    title: item.title,
    fireAt: item.fireAt,
    ...(item.targetKind ? { targetKind: item.targetKind } : {}),
    ...(item.targetId ? { targetId: item.targetId } : {}),
  }));
}

/** Excludes the dedicated internal AI notification session from regular chat history lists. */
export function filterRegularChatSessions(list: ChatSessionSummary[]): ChatSessionSummary[] {
  return list.filter(
    (s) => s.contextKey !== AI_NOTIFICATION_CONTEXT_KEY && s.id !== AI_NOTIFICATION_SESSION_ID
  );
}

/** Marks a task reminder's linked task as done and dismisses the reminder locally (no AI key needed). */
export async function completeReminderTask(item: ReminderItem): Promise<boolean> {
  if (item.targetKind !== "task" || !item.targetId) {
    return false;
  }
  const updated = await useTasks.getState().toggleTask(item.targetId, true);
  if (!updated) {
    return false;
  }
  if (item.status !== "dismissed") {
    await useNotifications.getState().dismiss(item.id);
  } else {
    await useNotifications.getState().refresh();
  }
  return true;
}

export interface AiNotificationThreadProps {
  onBackToChat: () => void;
  onClose?: () => void;
  initialHasKey?: boolean | null;
}

export function AiNotificationThread({
  onBackToChat,
  onClose,
  initialHasKey,
}: AiNotificationThreadProps) {
  const unread = useNotifications((s) => s.unread);
  const scheduled = useNotifications((s) => s.scheduled);
  const history = useNotifications((s) => s.history);
  const notifError = useNotifications((s) => s.error);
  const snooze = useNotifications((s) => s.snooze);
  const dismiss = useNotifications((s) => s.dismiss);
  const dismissAll = useNotifications((s) => s.dismissAll);
  const remove = useNotifications((s) => s.remove);
  const openTarget = useNotifications((s) => s.openTarget);

  const tasks = useTasks((s) => s.tasks);
  const pages = usePages((s) => s.pages);
  const selectPage = usePages((s) => s.select);

  const runtimeSession = useChatRuntime((s) => s.sessions[AI_NOTIFICATION_SESSION_ID]);
  const undoneToolCallIds = useChatRuntime((s) => s.undoneToolCallIds);
  const proposalDecisions = useChatRuntime((s) => s.proposalDecisions);
  const undone = useMemo(() => new Set(Object.keys(undoneToolCallIds)), [undoneToolCallIds]);

  const messages = runtimeSession?.messages ?? EMPTY_MESSAGES;
  const input = runtimeSession?.input ?? "";
  const status = runtimeSession?.status ?? "ready";
  const runtimeError = runtimeSession?.error;
  const busy = status === "submitted" || status === "streaming";

  const [hasKey, setHasKey] = useState<boolean | null>(initialHasKey ?? null);
  const [busyReminderId, setBusyReminderId] = useState<string | null>(null);
  const [busyAll, setBusyAll] = useState(false);
  const [historyExpanded, setHistoryExpanded] = useState<boolean | null>(null);
  const [showAllHistory, setShowAllHistory] = useState(false);
  const [opError, setOpError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const syncKey = () => {
      getMizeClient()
        .hasAiKey()
        .then((ok) => setHasKey(ok))
        .catch(() => setHasKey(null));
    };
    if (initialHasKey === undefined) {
      syncKey();
    }
    window.addEventListener("mize:settings-saved", syncKey);
    return () => window.removeEventListener("mize:settings-saved", syncKey);
  }, [initialHasKey]);

  useEffect(() => {
    const existing = useChatRuntime.getState().sessions[AI_NOTIFICATION_SESSION_ID];
    if (existing && (existing.hydrated || isSessionBusy(existing))) {
      return;
    }
    let cancelled = false;
    void loadSessionMessages(AI_NOTIFICATION_SESSION_ID)
      .then((saved) => {
        if (cancelled) return;
        const current = useChatRuntime.getState().sessions[AI_NOTIFICATION_SESSION_ID];
        if (current && (current.hydrated || isSessionBusy(current))) return;
        useChatRuntime.getState().ensureSession(
          AI_NOTIFICATION_SESSION_ID,
          AI_NOTIFICATION_CONTEXT_KEY,
          {
            hydrated: true,
            messages: saved,
            input: "",
            force: true,
          }
        );
      })
      .catch(() => {
        if (cancelled) return;
        useChatRuntime.getState().ensureSession(
          AI_NOTIFICATION_SESSION_ID,
          AI_NOTIFICATION_CONTEXT_KEY,
          {
            hydrated: true,
            messages: [],
            input: "",
          }
        );
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, status, unread.length]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (!input) {
      el.style.height = "";
      return;
    }
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 100)}px`;
  }, [input]);

  function ensureThreadSession() {
    useChatRuntime.getState().ensureSession(
      AI_NOTIFICATION_SESSION_ID,
      AI_NOTIFICATION_CONTEXT_KEY,
      { hydrated: true, messages: [], input: "" }
    );
  }

  function sendNotificationPrompt(rawText: string) {
    const trimmed = rawText.trim();
    if (!trimmed || busy || hasKey === false) return;
    setOpError(null);
    ensureThreadSession();
    void useChatRuntime.getState().sendMessage({
      sessionId: AI_NOTIFICATION_SESSION_ID,
      contextKey: AI_NOTIFICATION_CONTEXT_KEY,
      content: trimmed,
      body: {
        pageId: usePages.getState().currentId,
        includeTree: true,
        includePageImages: false,
        sessionId: AI_NOTIFICATION_SESSION_ID,
        activeReminders: toActiveReminderContexts(unread),
      },
    });
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    sendNotificationPrompt(input);
  }

  const isMobile = getPlatformCapabilities().isMobile;

  function handleTextareaKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (isMobile) return;
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      sendNotificationPrompt(input);
    }
  }

  async function runReminderAction(remId: string, fn: () => Promise<unknown>) {
    setBusyReminderId(remId);
    setOpError(null);
    try {
      await fn();
    } catch (e) {
      setOpError(e instanceof Error ? e.message : "Không thể xử lý nhắc hẹn.");
    } finally {
      setBusyReminderId(null);
    }
  }

  async function handleDismissAll() {
    setBusyAll(true);
    setOpError(null);
    try {
      await dismissAll();
    } finally {
      setBusyAll(false);
    }
  }

  async function undoTaskAction(inv: ChatToolInvocation) {
    if (inv.state !== "result") return;
    const r = asRecord(inv.result);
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

  const combinedError = opError ?? notifError ?? runtimeError ?? null;
  const showHistory = historyExpanded ?? unread.length === 0;
  const visibleHistory = showAllHistory ? history : history.slice(0, 5);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[#eae9e5] bg-white px-3.5 dark:border-white/[0.08] dark:bg-[#141416]">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={onBackToChat}
            aria-label="Quay lại chat thường"
            className="inline-flex h-9 shrink-0 items-center gap-1 rounded-md border border-zinc-200/90 bg-[#fafaf8] px-2.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-100 dark:border-white/[0.1] dark:bg-white/[0.05] dark:text-zinc-200 dark:hover:bg-white/[0.1] sm:h-7 sm:px-2"
          >
            <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.85} />
            <span>Chat</span>
          </button>
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-red-500/12 text-red-600 dark:bg-red-500/20 dark:text-red-400">
              <Bell className="h-3.5 w-3.5" strokeWidth={1.9} />
            </span>
            <h2 className="truncate text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">
              Thông báo nhắc hẹn
            </h2>
            {unread.length > 0 && (
              <span className="inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-red-500 px-1 text-[10px] font-semibold text-white">
                {unread.length > 9 ? "9+" : unread.length}
              </span>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {unread.length > 0 && (
            <button
              type="button"
              disabled={busyAll}
              onClick={() => void handleDismissAll()}
              className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-100 hover:text-zinc-950 disabled:opacity-50 dark:text-zinc-300 dark:hover:bg-white/[0.08] dark:hover:text-white"
            >
              <CheckCheck className="h-3.5 w-3.5" strokeWidth={1.85} />
              <span>Đã đọc hết</span>
            </button>
          )}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              title="Thu gọn (Esc / Ctrl+J)"
              aria-label="Thu gọn Trợ lý AI"
              className="flex h-9 w-9 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100 sm:h-7 sm:w-7"
            >
              <X className="h-4 w-4" strokeWidth={1.85} />
            </button>
          )}
        </div>
      </header>

      {combinedError && (
        <div
          role="alert"
          className="mx-3 mt-2 flex items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50/80 px-2.5 py-1.5 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
        >
          <span className="min-w-0 flex-1">{combinedError}</span>
          <button
            type="button"
            onClick={() => {
              setOpError(null);
              useNotifications.getState().clearError();
              useChatRuntime.getState().clearSessionError(AI_NOTIFICATION_SESSION_ID);
            }}
            aria-label="Đóng thông báo lỗi"
            className="shrink-0 rounded p-0.5 text-red-500 transition hover:bg-red-100 dark:hover:bg-red-900/50"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      <div ref={listRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3.5 py-3">
        {unread.length === 0 ? (
          <div className="rounded-xl border border-dashed border-zinc-200/90 bg-zinc-50/70 px-3.5 py-4 text-center dark:border-white/[0.08] dark:bg-white/[0.02]">
            <div className="mx-auto flex h-9 w-9 items-center justify-center rounded-xl bg-zinc-100 text-zinc-400 dark:bg-white/[0.06] dark:text-zinc-500">
              <Bell className="h-4 w-4" strokeWidth={1.75} />
            </div>
            <p className="mt-2 text-xs font-medium text-zinc-700 dark:text-zinc-200">
              Không có nhắc hẹn chưa đọc
            </p>
            {scheduled.length > 0 && (
              <div className="mt-2 space-y-1.5 text-left">
                <p className="text-center text-[11px] text-zinc-500 dark:text-zinc-400">
                  Có {scheduled.length} nhắc hẹn sắp tới
                </p>
                <div className="space-y-1 pt-1">
                  {scheduled.slice(0, 3).map((item) => {
                    const localDateTime = formatReminderLocalDateTime(item.fireAt);
                    const tooltip = formatReminderLocalTooltip(item.fireAt);
                    const targetLabel = resolveReminderTargetLabel(item, pages, tasks);
                    return (
                      <div
                        key={item.id}
                        className="flex items-center justify-between gap-2 rounded-lg border border-zinc-200/70 bg-white px-2.5 py-1.5 text-[11.5px] dark:border-white/[0.07] dark:bg-white/[0.04]"
                      >
                        <span
                          title={tooltip || undefined}
                          className="min-w-0 truncate font-medium tabular-nums text-zinc-700 dark:text-zinc-200"
                        >
                          {localDateTime ? `${localDateTime} · ` : ""}
                          {item.title}
                        </span>
                        {targetLabel && (
                          <button
                            type="button"
                            onClick={() => openTarget(item)}
                            className="shrink-0 truncate text-[10.5px] font-medium text-zinc-700 hover:text-zinc-950 hover:underline dark:text-zinc-300 dark:hover:text-white"
                          >
                            {targetLabel}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-2.5" aria-label="Danh sách nhắc hẹn chưa đọc">
            {unread.map((rem) => {
              const localLabel = formatReminderLocalDateTime(rem.fireAt, undefined, {
                alwaysShowDate: false,
              });
              const tooltip = formatReminderLocalTooltip(rem.fireAt);
              const relative = formatReminderRelative(rem.fireAt);
              const targetLabel = resolveReminderTargetLabel(rem, pages, tasks);
              const itemBusy = busyReminderId === rem.id || busyAll;
              const isTaskTarget = rem.targetKind === "task" && Boolean(rem.targetId);

              return (
                <div
                  key={rem.id}
                  className="rounded-lg border border-zinc-200/90 bg-[#fafaf8] p-3 dark:border-white/[0.09] dark:bg-[#19191d]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11px]">
                      {localLabel && (
                        <span
                          title={tooltip || undefined}
                          className="inline-flex items-center gap-1 font-medium tabular-nums text-zinc-700 dark:text-zinc-200"
                        >
                          <Clock className="h-3 w-3 text-red-500" strokeWidth={2} />
                          {localLabel}
                        </span>
                      )}
                      {relative && (
                        <span className="text-zinc-500 dark:text-zinc-400">· {relative}</span>
                      )}
                      {rem.status === "missed" && (
                        <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
                          Quá giờ
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      disabled={itemBusy}
                      onClick={() => void runReminderAction(rem.id, () => dismiss(rem.id))}
                      aria-label="Đã xem"
                      title="Đánh dấu đã xem"
                      className="shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-50 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100"
                    >
                      Đã xem
                    </button>
                  </div>

                  <p className="mt-1.5 text-[13px] font-medium text-zinc-900 dark:text-zinc-100">
                    {rem.title}
                  </p>
                  {rem.body && (
                    <p className="mt-0.5 text-xs text-zinc-600 dark:text-zinc-300">{rem.body}</p>
                  )}

                  {targetLabel && (
                    <button
                      type="button"
                      onClick={() => openTarget(rem)}
                      className="mt-2 inline-flex max-w-full items-center gap-1 rounded border border-zinc-200/80 bg-white px-2 py-0.5 text-[11px] font-medium text-zinc-700 transition hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-950 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
                    >
                      {rem.targetKind === "task" ? (
                        <Calendar className="h-3 w-3 shrink-0" strokeWidth={1.75} />
                      ) : (
                        <FileText className="h-3 w-3 shrink-0" strokeWidth={1.75} />
                      )}
                      <span className="truncate">{targetLabel}</span>
                      <ArrowUpRight className="h-3 w-3 shrink-0 opacity-70" />
                    </button>
                  )}

                  <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                    {isTaskTarget && (
                      <button
                        type="button"
                        disabled={itemBusy}
                        onClick={() =>
                          void runReminderAction(rem.id, () => completeReminderTask(rem))
                        }
                        className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-emerald-700 disabled:opacity-50"
                      >
                        <Check className="h-3 w-3" strokeWidth={2.25} />
                        Hoàn thành
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={itemBusy}
                      onClick={() =>
                        void runReminderAction(rem.id, () =>
                          snooze(rem.id, computeSnoozeIso("15m"))
                        )
                      }
                      className="rounded-lg border border-zinc-200 bg-white px-2 py-1 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
                    >
                      +15p
                    </button>
                    <button
                      type="button"
                      disabled={itemBusy}
                      onClick={() =>
                        void runReminderAction(rem.id, () =>
                          snooze(rem.id, computeSnoozeIso("60m"))
                        )
                      }
                      className="rounded-lg border border-zinc-200 bg-white px-2 py-1 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
                    >
                      +1 giờ
                    </button>
                    <button
                      type="button"
                      disabled={itemBusy}
                      onClick={() =>
                        void runReminderAction(rem.id, () =>
                          snooze(rem.id, computeSnoozeIso("tomorrow9am"))
                        )
                      }
                      className="rounded-lg border border-zinc-200 bg-white px-2 py-1 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
                    >
                      Ngày mai
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {history.length > 0 && (
          <section aria-label="Đã xem gần đây" className="space-y-1.5">
            <button
              type="button"
              aria-expanded={showHistory}
              onClick={() => setHistoryExpanded(!showHistory)}
              className="flex w-full items-center justify-between gap-2 rounded-lg px-1.5 py-1 text-left text-[11px] font-medium text-zinc-500 transition hover:bg-zinc-100/80 hover:text-zinc-800 dark:text-zinc-400 dark:hover:bg-white/[0.05] dark:hover:text-zinc-200"
            >
              <span className="inline-flex items-center gap-1">
                {showHistory ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0" strokeWidth={1.85} />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0" strokeWidth={1.85} />
                )}
                <span>Đã xem gần đây ({history.length})</span>
              </span>
            </button>

            {showHistory && (
              <div className="space-y-1.5">
                {visibleHistory.map((rem) => {
                  const localDateTime = formatReminderLocalDateTime(rem.fireAt);
                  const tooltip = formatReminderLocalTooltip(rem.fireAt);
                  const relative = formatReminderRelative(rem.fireAt);
                  const targetLabel = resolveReminderTargetLabel(rem, pages, tasks);
                  const itemBusy = busyReminderId === rem.id || busyAll;
                  const linkedTask =
                    rem.targetKind === "task" && rem.targetId
                      ? tasks.find((t) => t.id === rem.targetId)
                      : undefined;
                  const canCompleteTask =
                    rem.targetKind === "task" &&
                    Boolean(rem.targetId) &&
                    Boolean(linkedTask && linkedTask.status !== "done");

                  return (
                    <div
                      key={rem.id}
                      className="rounded-xl border border-zinc-200/70 bg-zinc-50/70 px-2.5 py-2 text-xs dark:border-white/[0.06] dark:bg-white/[0.02]"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[10.5px] text-zinc-500 dark:text-zinc-400">
                          <Check className="h-3 w-3 shrink-0 text-emerald-500" strokeWidth={2.2} />
                          {localDateTime && (
                            <span
                              title={tooltip || undefined}
                              className="font-medium tabular-nums"
                            >
                              {localDateTime}
                            </span>
                          )}
                          {relative && <span>· {relative}</span>}
                        </div>
                        <button
                          type="button"
                          disabled={itemBusy}
                          onClick={() => void runReminderAction(rem.id, () => remove(rem.id))}
                          aria-label="Xóa khỏi lịch sử"
                          title="Xóa khỏi lịch sử"
                          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-zinc-400 transition hover:bg-zinc-200/70 hover:text-zinc-700 disabled:opacity-50 dark:hover:bg-white/[0.08] dark:hover:text-zinc-200"
                        >
                          <X className="h-3 w-3" strokeWidth={1.9} />
                        </button>
                      </div>

                      <p className="mt-1 truncate text-[12px] font-medium text-zinc-700 dark:text-zinc-200">
                        {rem.title}
                      </p>
                      {rem.body && (
                        <p className="mt-0.5 truncate text-[11px] text-zinc-500 dark:text-zinc-400">
                          {rem.body}
                        </p>
                      )}

                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        {targetLabel && (
                          <button
                            type="button"
                            onClick={() => openTarget(rem)}
                            className="inline-flex max-w-full items-center gap-1 rounded border border-zinc-200/80 bg-white px-1.5 py-0.5 text-[10.5px] font-medium text-zinc-700 transition hover:border-zinc-300 hover:text-zinc-950 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:text-white"
                          >
                            {rem.targetKind === "task" ? (
                              <Calendar className="h-3 w-3 shrink-0" strokeWidth={1.75} />
                            ) : (
                              <FileText className="h-3 w-3 shrink-0" strokeWidth={1.75} />
                            )}
                            <span className="truncate">{targetLabel}</span>
                            <ArrowUpRight className="h-2.5 w-2.5 shrink-0 opacity-70" />
                          </button>
                        )}
                        {canCompleteTask && (
                          <button
                            type="button"
                            disabled={itemBusy}
                            onClick={() =>
                              void runReminderAction(rem.id, () => completeReminderTask(rem))
                            }
                            className="inline-flex items-center gap-1 rounded-md bg-emerald-600/90 px-2 py-0.5 text-[10.5px] font-medium text-white transition hover:bg-emerald-700 disabled:opacity-50"
                          >
                            <Check className="h-2.5 w-2.5" strokeWidth={2.25} />
                            Hoàn thành
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={itemBusy}
                          onClick={() =>
                            void runReminderAction(rem.id, () =>
                              snooze(rem.id, computeSnoozeIso("15m"))
                            )
                          }
                          className="rounded-md border border-zinc-200 bg-white px-2 py-0.5 text-[10.5px] font-medium text-zinc-600 transition hover:bg-zinc-100 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
                        >
                          Nhắc lại +15p
                        </button>
                      </div>
                    </div>
                  );
                })}

                {!showAllHistory && history.length > 5 && (
                  <button
                    type="button"
                    onClick={() => setShowAllHistory(true)}
                    className="w-full rounded-lg py-1 text-center text-[11px] font-medium text-zinc-600 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-300 dark:hover:bg-white/[0.06] dark:hover:text-white"
                  >
                    Xem thêm ({history.length - 5})
                  </button>
                )}
              </div>
            )}
          </section>
        )}

        <div className="space-y-2.5 border-t border-[#eae9e5] pt-3 dark:border-white/[0.08]">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
            <MessageSquare className="h-3 w-3 text-zinc-500 dark:text-zinc-400" strokeWidth={2} />
            <span>Nhắn AI xử lý nhanh các nhắc hẹn</span>
          </div>

          {hasKey === false && (
            <div
              role="note"
              className="flex items-center justify-between gap-2 rounded-lg border border-zinc-200/90 border-l-2 border-l-amber-500 bg-[#fafaf8] px-2.5 py-2 text-[11.5px] text-amber-900 dark:border-white/[0.08] dark:border-l-amber-500 dark:bg-[#19191d] dark:text-amber-200"
            >
              <div className="flex min-w-0 items-start gap-1.5">
                <KeyRound className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                <span>Cần API key để chat với AI (các nút Hoàn thành / +15p vẫn dùng bình thường).</span>
              </div>
              <button
                type="button"
                onClick={() => window.dispatchEvent(new Event("mize:open-settings"))}
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 py-1 text-[11px] font-medium text-zinc-800 transition hover:bg-zinc-50 dark:border-white/[0.1] dark:bg-white/[0.06] dark:text-zinc-200"
              >
                Cài đặt AI
                <ArrowUpRight className="h-3 w-3" />
              </button>
            </div>
          )}

          {messages.length === 0 && unread.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {NOTIFICATION_SUGGESTIONS.map((suggestion) => (
                <button
                  key={suggestion}
                  type="button"
                  disabled={busy || hasKey === false}
                  onClick={() => sendNotificationPrompt(suggestion)}
                  className="rounded-md border border-[#eae9e5] bg-[#fafaf8] px-2.5 py-1 text-[11px] font-medium text-zinc-700 transition hover:border-zinc-300 hover:bg-white disabled:opacity-50 dark:border-white/[0.08] dark:bg-[#19191d] dark:text-zinc-200 dark:hover:border-white/[0.2]"
                >
                  {suggestion}
                </button>
              ))}
            </div>
          )}

          {messages.map((m, idx) => {
            if (m.role === "user") {
              return (
                <div key={m.id} className="flex justify-end">
                  <div className="max-w-[88%] whitespace-pre-wrap break-words rounded-xl border border-[#e6e5e0] bg-[#f4f3ef] px-3 py-2 text-[12.5px] leading-[1.6] text-zinc-900 dark:border-white/[0.08] dark:bg-white/[0.065] dark:text-zinc-100">
                    {messageText(m)}
                  </div>
                </div>
              );
            }
            const isStreamingThis = busy && idx === messages.length - 1;
            const activity = analyzeAssistantMessage(m, isStreamingThis);
            return (
              <div key={m.id} className="space-y-2">
                {activity.confirmParts.map((part, i) => {
                  const inv = part.toolInvocation;
                  const info = formatConfirmCard(inv);
                  return (
                    <div
                      key={`${inv.toolCallId}-confirm-${i}`}
                      role="group"
                      aria-label="Xác nhận thao tác"
                      className="rounded-lg border border-zinc-200/90 border-l-2 border-l-amber-500 bg-[#fafaf8] p-2.5 text-xs dark:border-white/[0.09] dark:border-l-amber-500 dark:bg-[#19191d]"
                    >
                      <div className="flex items-center gap-1.5 font-semibold text-zinc-900 dark:text-zinc-100">
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                        <span>Cần xác nhận: {info.summary}</span>
                      </div>
                      {info.rows.length > 0 && (
                        <ul className="mt-1 space-y-0.5 text-[11px] text-zinc-600 dark:text-zinc-400">
                          {info.rows.map((row, rowIdx) => (
                            <li key={rowIdx} className="break-all font-mono">
                              {row}
                            </li>
                          ))}
                        </ul>
                      )}
                      <div className="mt-2 flex gap-1.5">
                        <button
                          type="button"
                          disabled={busy || hasKey === false}
                          onClick={() =>
                            sendNotificationPrompt(`Xác nhận thực hiện: ${info.summary}.`)
                          }
                          className="rounded-md bg-zinc-900 px-2.5 py-1 text-xs font-medium text-white transition hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
                        >
                          Xác nhận
                        </button>
                        <button
                          type="button"
                          disabled={busy || hasKey === false}
                          onClick={() =>
                            sendNotificationPrompt("Hủy bỏ, không thực hiện thao tác đó.")
                          }
                          className="rounded-md border border-zinc-200 bg-white px-2.5 py-1 text-xs text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-transparent dark:text-zinc-300"
                        >
                          Hủy
                        </button>
                      </div>
                    </div>
                  );
                })}

                {activity.proposalCards.map((part, i) => {
                  const inv = part.toolInvocation;
                  const r = asRecord(inv.result);
                  if (r?.kind !== "taskPlan") return null;
                  return (
                    <TaskPlanProposalCard
                      key={`${inv.toolCallId}-plan-${i}`}
                      invocation={inv}
                      pages={pages}
                      decision={proposalDecisions[inv.toolCallId]}
                      busy={busy}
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
                        selectPage(pageId);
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
                    busy={busy}
                    onOpenTask={(taskId) => {
                      useWorkspaceView.getState().openToday(taskId);
                      if (typeof window !== "undefined") {
                        window.dispatchEvent(new Event("mize:open-main-view"));
                      }
                    }}
                    onOpenPage={(pageId) => {
                      useWorkspaceView.getState().openPage();
                      selectPage(pageId);
                      if (typeof window !== "undefined") {
                        window.dispatchEvent(new Event("mize:open-main-view"));
                      }
                    }}
                    onUndo={(inv) => void undoTaskAction(inv)}
                  />
                ))}

                {activity.finalTextParts.map((tp) => (
                  <div
                    key={tp.key}
                    className="text-[13px] leading-[1.68] text-zinc-800 dark:text-zinc-200"
                  >
                    <ChatMarkdown
                      text={tp.text}
                      onOpenPage={(pageId) => {
                        useWorkspaceView.getState().openPage();
                        selectPage(pageId);
                        if (typeof window !== "undefined") {
                          window.dispatchEvent(new Event("mize:open-main-view"));
                        }
                      }}
                    />
                  </div>
                ))}
              </div>
            );
          })}

          {busy && (
            <div className="flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-zinc-500 dark:text-zinc-400" />
              <span>Đang trả lời…</span>
            </div>
          )}
        </div>
      </div>

      <form
        onSubmit={handleSubmit}
        className="shrink-0 border-t border-[#eae9e5] bg-white px-3 py-2.5 dark:border-white/[0.08] dark:bg-[#141416]"
      >
        <div className="flex items-end gap-2 rounded-xl border border-zinc-200/90 bg-[#fafaf8] px-2.5 py-1.5 transition focus-within:border-zinc-400 focus-within:bg-white dark:border-white/[0.1] dark:bg-[#19191d] dark:focus-within:border-white/[0.24]">
          <textarea
            ref={textareaRef}
            rows={1}
            value={input}
            enterKeyHint={isMobile ? "enter" : "send"}
            onChange={(e) =>
              useChatRuntime
                .getState()
                .setSessionInput(
                  AI_NOTIFICATION_SESSION_ID,
                  AI_NOTIFICATION_CONTEXT_KEY,
                  e.target.value
                )
            }
            onKeyDown={handleTextareaKeyDown}
            disabled={hasKey === false}
            placeholder={
              unread.length > 0
                ? "Nhắn AI xử lý các nhắc hẹn ở trên…"
                : "Nhắn AI quản lý lịch & nhắc hẹn…"
            }
            aria-label="Nhắn AI trong luồng thông báo"
            className="max-h-[100px] min-h-[24px] flex-1 resize-none bg-transparent py-0.5 text-base text-zinc-800 outline-none placeholder:text-zinc-400 disabled:cursor-not-allowed disabled:opacity-60 dark:text-zinc-100 dark:placeholder:text-zinc-500 sm:text-xs"
          />
          {busy ? (
            <button
              type="button"
              onClick={() => useChatRuntime.getState().stopSession(AI_NOTIFICATION_SESSION_ID)}
              aria-label="Dừng trả lời"
              title="Dừng trả lời"
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-zinc-200 text-zinc-800 transition hover:bg-zinc-300 dark:bg-white/[0.12] dark:text-zinc-100 sm:h-7 sm:w-7"
            >
              <Square className="h-3.5 w-3.5 fill-current sm:h-3 sm:w-3" />
            </button>
          ) : (
            <button
              type="submit"
              disabled={!input.trim() || hasKey === false}
              aria-label="Gửi tin nhắn"
              title="Gửi tin nhắn"
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-zinc-900 text-white transition hover:bg-zinc-800 disabled:bg-zinc-200 disabled:text-zinc-400 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white dark:disabled:bg-white/[0.08] dark:disabled:text-zinc-500 sm:h-7 sm:w-7"
            >
              <ArrowUp className="h-4 w-4 sm:h-3.5 sm:w-3.5" strokeWidth={2.2} />
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
