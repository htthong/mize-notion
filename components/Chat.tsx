"use client";

import { useRef, useState } from "react";
import {
  ArrowUpRight,
  Bell,
  History,
  KeyRound,
  Maximize2,
  Minimize2,
  Plus,
  Sparkles,
  Upload,
  X,
} from "lucide-react";
import { MAX_ATTACHMENTS_PER_MESSAGE } from "@/lib/ai/attachments";
import type { PreparedAttachment } from "@/lib/ai/client-files";
import { formatUnreadBadgeCount } from "@/lib/notifications/format";
import { readUiStorage, writeUiStorage } from "@/lib/ui-storage";
import { useNotifications } from "@/store/useNotifications";
import { usePages } from "@/store/usePages";
import { useWorkspaceView } from "@/store/useWorkspaceView";
import { AiNotificationThread } from "./AiNotificationThread";
import { ImageCropModal } from "./ImageCropModal";
import { ChatComposer } from "./chat/ChatComposer";
import { ChatHistoryDrawer } from "./chat/ChatHistoryDrawer";
import { ChatMessageList } from "./chat/ChatMessageList";
import { useChatSessions } from "./chat/useChatSessions";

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
  const [reviewEdits, setReviewEdits] = useState<boolean>(
    () => readUiStorage("mize:reviewEdits") === "1"
  );
  const reviewEditsRef = useRef(reviewEdits);
  reviewEditsRef.current = reviewEdits;
  const [draggingOver, setDraggingOver] = useState(false);
  const dragDepthRef = useRef(0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const session = useChatSessions({
    pages,
    currentId,
    refresh,
    select,
    reviewEditsRef,
    textareaRef,
  });

  if (aiThreadOpen) {
    return (
      <AiNotificationThread
        onBackToChat={() => useNotifications.getState().closeAiNotifications()}
        onClose={onClose}
      />
    );
  }

  const sortedPages = Object.values(pages).sort((a, b) => a.title.localeCompare(b.title, "vi"));
  const current = currentId ? pages[currentId] : undefined;
  const unreadBadge = formatUnreadBadgeCount(unreadReminders.length);

  const contextLabel = (contextKey: string) => {
    if (contextKey === "__none__") return "Toàn workspace";
    return pages[contextKey]?.title ?? "Trang đã xóa";
  };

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
        void session.addFiles(e.dataTransfer.files);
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
            onClick={() => session.setHistoryOpen((v) => !v)}
            aria-pressed={session.historyOpen}
            title="Lịch sử chat"
            aria-label="Lịch sử chat"
            className={`flex h-7 w-7 items-center justify-center rounded-lg transition ${
              session.historyOpen
                ? "bg-indigo-50 text-indigo-600 ring-1 ring-indigo-500/25 dark:bg-indigo-500/15 dark:text-indigo-300"
                : "text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100"
            }`}
          >
            <History className="h-3.5 w-3.5" strokeWidth={1.85} />
          </button>
          {(session.messages.length > 0 || session.historyOpen) && (
            <button
              type="button"
              onClick={session.startNewChat}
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

      {session.hasKey === false && (
        <div
          role="alert"
          className="mx-3 mt-2.5 rounded-xl border border-amber-200/90 bg-amber-50/80 p-2.5 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/35 dark:text-amber-200"
        >
          <div className="flex items-start gap-2">
            <KeyRound
              className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400"
              strokeWidth={1.75}
            />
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

      {session.opError && (
        <div
          role="alert"
          className="mx-3 mt-2 flex items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50/80 px-2.5 py-1.5 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
        >
          <span className="min-w-0 flex-1">{session.opError}</span>
          <button
            type="button"
            onClick={() => session.setOpError(null)}
            aria-label="Đóng thông báo lỗi"
            className="shrink-0 rounded p-0.5 text-red-500 transition hover:bg-red-100 dark:hover:bg-red-900/50"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {session.historyOpen ? (
        <ChatHistoryDrawer
          historyScope={session.historyScope}
          sessions={session.sessions}
          loadingSessions={session.loadingSessions}
          activeSessionId={session.activeSessionId}
          contextLabel={contextLabel}
          onChangeScope={session.setHistoryScope}
          onStartNewChat={session.startNewChat}
          onSelectSession={(item) => void session.selectHistorySession(item)}
          onRemoveSession={(id) => void session.removeHistorySession(id)}
        />
      ) : (
        <>
          <ChatMessageList
            messages={session.messages}
            status={session.status}
            busy={session.busy}
            loadingSession={session.loadingSession}
            loadErrorSession={session.loadErrorSession}
            workspaceView={workspaceView}
            current={current}
            pages={pages}
            currentId={currentId}
            undone={session.undone}
            proposalDecisions={session.proposalDecisions}
            pendingRevert={session.pendingRevert}
            revertingPages={session.revertingPages}
            onRetryLoad={(sid, ctx, count) => void session.loadSessionById(sid, ctx, count)}
            onStartNewChat={session.startNewChat}
            onAppendUserMessage={(prompt) => void session.appendUserMessage(prompt)}
            onRequestRevert={session.handleRequestRevert}
            onExecuteRevert={(mid, restore, sig) => void session.executeRevert(mid, restore, sig)}
            onCancelRevert={() => session.setPendingRevert(null)}
            onRefreshPages={refresh}
            onSelectPage={select}
            onOpError={(msg) => session.setOpError(msg)}
          />
          <ChatComposer
            textareaRef={textareaRef}
            activeSessionId={session.activeSessionId}
            historyOpen={session.historyOpen}
            input={session.input}
            busy={session.busy}
            loadingSession={session.loadingSession}
            error={session.error}
            revertBackup={session.revertBackup}
            revertingPages={session.revertingPages}
            pendingFiles={session.pendingFiles}
            processingFiles={session.processingFiles}
            pendingQuote={session.pendingQuote}
            workspaceView={workspaceView}
            currentId={currentId}
            sortedPages={sortedPages}
            reviewEdits={reviewEdits}
            onUndoChatRevert={() => void session.undoChatRevert()}
            onClearRevertBackup={session.clearRevertBackup}
            onReloadSession={() => void session.reloadActiveSession()}
            onCropFile={setCropModalTarget}
            onRemovePendingFile={session.removePendingFile}
            onClearPendingQuote={() => session.setPendingQuote(null)}
            onAppendUserMessage={(prompt) => void session.appendUserMessage(prompt)}
            onAddFiles={(files) => void session.addFiles(files)}
            onSetSessionInput={session.setSessionInput}
            onSubmit={session.submitMessage}
            onSelectPage={select}
            onToggleReviewEdits={() =>
              setReviewEdits((prev) => {
                const next = !prev;
                writeUiStorage("mize:reviewEdits", next ? "1" : "0");
                return next;
              })
            }
            onStopSession={session.stopActiveSession}
          />
        </>
      )}

      {cropModalTarget && (
        <ImageCropModal
          item={cropModalTarget}
          onReplace={(id, next) =>
            session.setPendingFiles((prev) => prev.map((f) => (f.id === id ? next : f)))
          }
          onAdd={(next) =>
            session.setPendingFiles((prev) => {
              const combined = [...prev, next];
              if (combined.length > MAX_ATTACHMENTS_PER_MESSAGE) {
                session.setOpError(
                  `Tối đa ${MAX_ATTACHMENTS_PER_MESSAGE} tệp đính kèm cho mỗi tin nhắn.`
                );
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
