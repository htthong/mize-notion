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
  Upload,
  X,
} from "lucide-react";
import { MAX_ATTACHMENTS_PER_MESSAGE } from "@/lib/ai/attachments";
import type { PreparedAttachment } from "@/lib/ai/client-files";
import { formatUnreadBadgeCount } from "@/lib/notifications/format";
import { readUiStorage, writeUiStorage } from "@/lib/ui-storage";
import { getPlatformCapabilities } from "@/src/client";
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
  const showReminderBell = getPlatformCapabilities().supportsReminders || unreadReminders.length > 0;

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

  const sortedPages = Object.values(pages)
    .filter((p) => !p.isTemplate)
    .sort((a, b) => a.title.localeCompare(b.title, "vi"));
  const current = currentId ? pages[currentId] : undefined;
  const effectivePage = session.effectivePageId ? pages[session.effectivePageId] : undefined;
  const unreadBadge = formatUnreadBadgeCount(unreadReminders.length);
  const isMobile = getPlatformCapabilities().isMobile;

  const contextLabel = (contextKey: string) => {
    if (contextKey === "__none__") return "Toàn workspace";
    return pages[contextKey]?.title ?? "Trang đã xóa";
  };

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      onDragEnter={(e) => {
        if (isMobile || !e.dataTransfer?.types?.includes("Files")) return;
        e.preventDefault();
        dragDepthRef.current += 1;
        setDraggingOver(true);
      }}
      onDragOver={(e) => {
        if (isMobile || !e.dataTransfer?.types?.includes("Files")) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(e) => {
        if (isMobile || !e.dataTransfer?.types?.includes("Files")) return;
        e.preventDefault();
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setDraggingOver(false);
      }}
      onDrop={(e) => {
        if (isMobile || !e.dataTransfer?.files?.length) return;
        e.preventDefault();
        dragDepthRef.current = 0;
        setDraggingOver(false);
        void session.addFiles(e.dataTransfer.files);
      }}
    >
      {draggingOver && !isMobile && (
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
          {showReminderBell && (
            <button
              type="button"
              onClick={() => useNotifications.getState().openAiNotifications()}
              title={unreadBadge ? "Mở luồng thông báo AI" : "Luồng thông báo AI"}
              aria-label={
                unreadBadge
                  ? `Thông báo nhắc hẹn (${unreadReminders.length} chưa đọc)`
                  : "Thông báo nhắc hẹn"
              }
              className={`relative flex h-9 items-center justify-center gap-1 rounded-md transition sm:h-7 ${
                unreadBadge
                  ? "bg-red-50 px-2 text-red-600 ring-1 ring-red-500/30 hover:bg-red-100 dark:bg-red-500/15 dark:text-red-300 dark:hover:bg-red-500/25 sm:px-1.5"
                  : "w-9 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100 sm:w-7"
              }`}
            >
              <Bell className="h-3.5 w-3.5 shrink-0" strokeWidth={1.85} />
              {unreadBadge && (
                <span className="inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-red-500 px-1 text-[10px] font-semibold leading-none text-white">
                  {unreadBadge}
                </span>
              )}
            </button>
          )}
          <button
            type="button"
            onClick={() => session.setHistoryOpen((v) => !v)}
            aria-pressed={session.historyOpen}
            title="Lịch sử chat"
            aria-label="Lịch sử chat"
            className={`flex h-9 w-9 items-center justify-center rounded-md transition sm:h-7 sm:w-7 ${
              session.historyOpen
                ? "bg-zinc-100 text-zinc-900 dark:bg-white/[0.1] dark:text-zinc-100"
                : "text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100"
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
              className="flex h-9 w-9 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100 sm:h-7 sm:w-7"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={1.9} />
            </button>
          )}
          {onToggleExpand && !isMobile && (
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
              className="flex h-10 w-10 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100 sm:h-7 sm:w-7"
            >
              <X className="h-4 w-4" strokeWidth={1.85} />
            </button>
          )}
        </div>
      </header>

      {session.hasKey === false && (
        <div
          role="alert"
          className="mx-3 mt-2.5 rounded-lg border border-zinc-200/90 border-l-2 border-l-amber-500 bg-[#fafaf8] p-2.5 text-xs text-zinc-800 dark:border-white/[0.09] dark:border-l-amber-500 dark:bg-[#19191d] dark:text-zinc-200"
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
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 py-1 text-[11px] font-medium text-zinc-800 transition hover:bg-zinc-50 dark:border-white/[0.1] dark:bg-white/[0.06] dark:text-zinc-200 dark:hover:bg-white/[0.1]"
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
            effectivePage={effectivePage}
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
            currentPage={current}
            contextMode={session.contextMode}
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
            onChangeContextMode={session.setContextMode}
            onToggleReviewEdits={() =>
              setReviewEdits((prev) => {
                const next = !prev;
                writeUiStorage("mize:reviewEdits", next ? "1" : "0");
                return next;
              })
            }
            onStopSession={session.stopActiveSession}
            onReportError={(msg) => session.setOpError(msg)}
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
