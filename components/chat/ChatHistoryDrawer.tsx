"use client";

import { useState } from "react";
import { Loader2, MessageSquare, Plus, Search, Trash2 } from "lucide-react";
import { formatRelativeTimeVi } from "@/lib/ai/chat-history";
import type { ChatSessionSummary } from "@/src/client";
import { isSessionBusy, useChatRuntime } from "@/store/useChatRuntime";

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

export function ChatHistoryDrawer({
  historyScope,
  sessions,
  loadingSessions,
  activeSessionId,
  contextLabel,
  onChangeScope,
  onStartNewChat,
  onSelectSession,
  onRemoveSession,
}: {
  historyScope: "page" | "all";
  sessions: ChatSessionSummary[];
  loadingSessions: boolean;
  activeSessionId: string;
  contextLabel: (contextKey: string) => string;
  onChangeScope: (scope: "page" | "all") => void;
  onStartNewChat: () => void;
  onSelectSession: (summary: ChatSessionSummary) => void;
  onRemoveSession: (sessionId: string) => void;
}) {
  const [historyQuery, setHistoryQuery] = useState("");
  const normalizedHistoryQuery = historyQuery.trim().toLowerCase();
  const filteredSessions = normalizedHistoryQuery
    ? sessions.filter(
        (s) =>
          s.title.toLowerCase().includes(normalizedHistoryQuery) ||
          contextLabel(s.contextKey).toLowerCase().includes(normalizedHistoryQuery)
      )
    : sessions;

  return (
    <div className="flex min-h-0 flex-1 flex-col" aria-label="Lịch sử trò chuyện">
      <div className="shrink-0 space-y-2 border-b border-[#eae9e5] bg-[#fafaf8] px-3 py-2.5 dark:border-white/[0.08] dark:bg-[#19191d]">
        <div className="flex items-center justify-between gap-2">
          <div className="inline-flex rounded-md bg-zinc-200/70 p-0.5 dark:bg-white/[0.06]">
            <button
              type="button"
              onClick={() => onChangeScope("page")}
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
              onClick={() => onChangeScope("all")}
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
            onClick={onStartNewChat}
            className="inline-flex items-center gap-1 rounded-md bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
          >
            <Plus className="h-3 w-3" strokeWidth={2} />
            Chat mới
          </button>
        </div>

        <div className="relative">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400"
            strokeWidth={1.75}
          />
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
                onClick={onStartNewChat}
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
                onSelect={onSelectSession}
                onRemove={onRemoveSession}
              />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
