"use client";

import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  Loader2,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import { analyzeAssistantMessage, formatConfirmCard } from "@/lib/ai/chat-activity";
import type { RevertPlan } from "@/lib/ai/chat-revert";
import { editorRemote } from "@/lib/editor/editorRemote";
import { computeLineDiff, diffStats } from "@/lib/pages/diff";
import type { PageMeta } from "@/lib/pages/types";
import { getMizeClient, type ChatToolInvocation, type ChatUiMessage } from "@/src/client";
import { useChatRuntime, type ProposalDecision } from "@/store/useChatRuntime";
import { useTasks } from "@/store/useTasks";
import { useWorkspaceView, type WorkspaceViewKind } from "@/store/useWorkspaceView";
import { ChatMarkdown } from "../ChatMarkdown";
import {
  ContentDiffProposalCard,
  executeContentDiffAccept,
  executeContentDiffUndo,
} from "../ContentDiffProposalCard";
import { ChatTaskCard, undoTaskToolResult } from "../tasks/ChatTaskCard";
import {
  TaskPlanProposalCard,
  executeTaskPlanAccept,
  executeTaskPlanUndo,
} from "../tasks/TaskPlanProposalCard";
import { Tooltip } from "../Tooltip";
import {
  asResult,
  messageText,
  QUICK_PROMPTS,
  revertRestoreSignature,
  TASK_QUICK_PROMPTS,
} from "./chatConstants";

export function ChatMessageList({
  messages,
  status,
  busy,
  loadingSession,
  loadErrorSession,
  workspaceView,
  current,
  pages,
  currentId,
  undone,
  proposalDecisions,
  pendingRevert,
  revertingPages,
  onRetryLoad,
  onStartNewChat,
  onAppendUserMessage,
  onRequestRevert,
  onExecuteRevert,
  onCancelRevert,
  onRefreshPages,
  onSelectPage,
  onOpError,
}: {
  messages: ChatUiMessage[];
  status: string;
  busy: boolean;
  loadingSession: boolean;
  loadErrorSession: {
    sessionId: string;
    contextKey: string;
    messageCount: number;
    message: string;
  } | null;
  workspaceView: WorkspaceViewKind;
  current: PageMeta | undefined;
  pages: Record<string, PageMeta>;
  currentId: string | null;
  undone: Set<string>;
  proposalDecisions: Record<string, ProposalDecision>;
  pendingRevert: { messageId: string; plan: RevertPlan } | null;
  revertingPages: boolean;
  onRetryLoad: (sessionId: string, contextKey: string, messageCount: number) => void;
  onStartNewChat: () => void;
  onAppendUserMessage: (prompt: string) => void;
  onRequestRevert: (targetIndex: number) => void;
  onExecuteRevert: (
    targetMessageId: string,
    restorePages: boolean,
    confirmedSignature?: string
  ) => void;
  onCancelRevert: () => void;
  onRefreshPages: (q?: string) => Promise<void>;
  onSelectPage: (id: string | null) => void;
  onOpError: (msg: string) => void;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const currentIdRef = useRef(currentId);
  currentIdRef.current = currentId;
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [expandedDiffs, setExpandedDiffs] = useState<Set<string>>(new Set());
  const [expandedActivities, setExpandedActivities] = useState<Set<string>>(new Set());

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, status]);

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

  async function undoUpdate(pageId: string, prevBody: string, toolCallId: string) {
    try {
      await getMizeClient().updatePage(pageId, { body: prevBody });
      if (pageId === currentIdRef.current) {
        editorRemote.setBody?.(prevBody, { force: true });
      }
      useChatRuntime.getState().markToolsUndone([toolCallId]);
      await onRefreshPages();
    } catch (e) {
      onOpError((e as Error).message);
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
      onOpError(e instanceof Error ? e.message : "Không thể hoàn tác thao tác công việc.");
    }
  }

  const openPageFromChat = (pageId: string) => {
    useWorkspaceView.getState().openPage();
    onSelectPage(pageId);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("mize:open-main-view"));
    }
  };

  const openTaskFromChat = (taskId: string) => {
    useWorkspaceView.getState().openToday(taskId);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("mize:open-main-view"));
    }
  };

  return (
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
                onRetryLoad(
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
              onClick={onStartNewChat}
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
                  onClick={() => onAppendUserMessage(prompt)}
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
                    onClick={() => onAppendUserMessage(prompt)}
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
                    onClick={() => onRequestRevert(idx)}
                    aria-label="Quay lại tin nhắn này"
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-400 opacity-0 transition hover:bg-zinc-200/70 hover:text-zinc-700 group-hover:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100 disabled:opacity-30 dark:hover:bg-white/[0.08] dark:hover:text-zinc-200"
                  >
                    <RotateCcw className="h-3 w-3" strokeWidth={1.85} />
                  </button>
                </Tooltip>
                <div className="flex max-w-[86%] flex-col gap-1.5 rounded-2xl rounded-br-sm bg-zinc-900 px-3.5 py-2.5 text-[13px] leading-relaxed text-white shadow-sm dark:bg-indigo-600">
                  {Array.isArray(m.experimental_attachments) &&
                    m.experimental_attachments.length > 0 && (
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
                        onExecuteRevert(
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
                        onExecuteRevert(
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
                      onClick={onCancelRevert}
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
                            <Check
                              className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                              strokeWidth={2.2}
                            />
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
                                    <Check
                                      className="h-3 w-3 shrink-0 text-emerald-500"
                                      strokeWidth={2.2}
                                    />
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
                                      <li
                                        key={item.key}
                                        className="text-[11px] text-zinc-600 dark:text-zinc-300"
                                      >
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
                                              item.interrupted ? "text-amber-700 dark:text-amber-300" : ""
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
                                onAppendUserMessage(`Xác nhận thực hiện: ${confirmInfo.summary}.`)
                              }
                              className="rounded-lg bg-amber-500 px-3 py-1 text-xs font-medium text-white transition hover:bg-amber-600 disabled:opacity-50"
                            >
                              Xác nhận
                            </button>
                            <button
                              type="button"
                              disabled={busy || loadingSession}
                              onClick={() =>
                                onAppendUserMessage("Hủy bỏ, không thực hiện thao tác đó.")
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
                      const diffLines = hasPrev ? computeLineDiff(r.prevBody as string, r.body) : [];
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
                                <span className="text-emerald-600 dark:text-emerald-400">
                                  +{stats.added}
                                </span>{" "}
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
                                .map((l, diffIdx) => (
                                  <div
                                    key={diffIdx}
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
                            onAccept={(proposal) => executeContentDiffAccept(inv.toolCallId, proposal)}
                            onReject={() =>
                              useChatRuntime.getState().setProposalDecision(inv.toolCallId, {
                                status: "rejected",
                              })
                            }
                            onUndo={(proposal) => executeContentDiffUndo(inv.toolCallId, proposal)}
                            onOpenPage={openPageFromChat}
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
                          onOpenTask={openTaskFromChat}
                          onOpenPage={openPageFromChat}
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
                        onOpenTask={openTaskFromChat}
                        onOpenPage={openPageFromChat}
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
                          <ChatMarkdown text={tp.text} onOpenPage={openPageFromChat} />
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
  );
}
