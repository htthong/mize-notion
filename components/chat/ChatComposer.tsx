"use client";

import { useEffect, useRef, type MutableRefObject } from "react";
import {
  ArrowUp,
  Crop,
  Eye,
  FileText,
  Loader2,
  Paperclip,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import {
  ACCEPTED_FILE_INPUT,
  formatFileSize,
  MAX_ATTACHMENTS_PER_MESSAGE,
} from "@/lib/ai/attachments";
import { formatSelectionPrompt } from "@/lib/ai/capture";
import type { PreparedAttachment } from "@/lib/ai/client-files";
import type { PageMeta } from "@/lib/pages/types";
import { writeUiStorage } from "@/lib/ui-storage";
import { useAiCapture } from "@/store/useAiCapture";
import type { RevertBackup } from "@/store/useChatRuntime";
import type { WorkspaceViewKind } from "@/store/useWorkspaceView";
import { Tooltip } from "../Tooltip";
import { AttachmentIcon, SELECTION_QUOTE_ACTIONS } from "./chatConstants";

export function ChatComposer({
  textareaRef,
  activeSessionId,
  historyOpen,
  input,
  busy,
  loadingSession,
  error,
  revertBackup,
  revertingPages,
  pendingFiles,
  processingFiles,
  pendingQuote,
  workspaceView,
  currentId,
  sortedPages,
  reviewEdits,
  onUndoChatRevert,
  onClearRevertBackup,
  onReloadSession,
  onCropFile,
  onRemovePendingFile,
  onClearPendingQuote,
  onAppendUserMessage,
  onAddFiles,
  onSetSessionInput,
  onSubmit,
  onSelectPage,
  onToggleReviewEdits,
  onStopSession,
}: {
  textareaRef: MutableRefObject<HTMLTextAreaElement | null>;
  activeSessionId: string;
  historyOpen: boolean;
  input: string;
  busy: boolean;
  loadingSession: boolean;
  error?: string;
  revertBackup: RevertBackup | null;
  revertingPages: boolean;
  pendingFiles: PreparedAttachment[];
  processingFiles: number;
  pendingQuote: string | null;
  workspaceView: WorkspaceViewKind;
  currentId: string | null;
  sortedPages: PageMeta[];
  reviewEdits: boolean;
  onUndoChatRevert: () => void;
  onClearRevertBackup: (sessionId: string) => void;
  onReloadSession: () => void;
  onCropFile: (item: PreparedAttachment) => void;
  onRemovePendingFile: (id: string) => void;
  onClearPendingQuote: () => void;
  onAppendUserMessage: (prompt: string) => void;
  onAddFiles: (fileList: FileList | File[]) => void;
  onSetSessionInput: (value: string) => void;
  onSubmit: (e?: React.SyntheticEvent) => void;
  onSelectPage: (id: string | null) => void;
  onToggleReviewEdits: () => void;
  onStopSession: () => void;
}) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (!input) {
      el.style.height = "";
      return;
    }
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [activeSessionId, input, historyOpen, textareaRef]);

  return (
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
              onClick={onUndoChatRevert}
              className="font-medium text-indigo-600 hover:underline disabled:opacity-50 dark:text-indigo-400"
            >
              Khôi phục
            </button>
            <button
              type="button"
              onClick={() => onClearRevertBackup(activeSessionId)}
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
          <button type="button" onClick={onReloadSession} className="ml-1 font-medium underline">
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
                  onClick={() => onCropFile(item)}
                  title="Bấm để xem lớn hoặc cắt vùng gửi AI"
                  aria-label={`Xem và cắt ảnh ${item.name}`}
                  className="relative h-8 w-8 shrink-0 overflow-hidden rounded-lg"
                >
                  <img src={item.previewUrl} alt={item.name} className="h-full w-full object-cover" />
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
                  onClick={() => onRemovePendingFile(item.id)}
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
                  onClick={() => onRemovePendingFile(item.id)}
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
              onClick={onClearPendingQuote}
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
            {SELECTION_QUOTE_ACTIONS.map((act) => (
              <button
                key={act.label}
                type="button"
                disabled={busy || loadingSession}
                onClick={() => {
                  const q = pendingQuote;
                  onClearPendingQuote();
                  onAppendUserMessage(formatSelectionPrompt(q, act.prompt));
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
          onSubmit(e);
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
            if (e.target.files?.length) onAddFiles(e.target.files);
            e.target.value = "";
          }}
        />
        <textarea
          ref={textareaRef}
          rows={1}
          value={input}
          onChange={(e) => {
            onSetSessionInput(e.target.value);
            const el = e.currentTarget;
            el.style.height = "auto";
            el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              onSubmit(e);
            }
          }}
          onPaste={(e) => {
            const files = e.clipboardData?.files;
            if (files && files.length > 0) {
              e.preventDefault();
              onAddFiles(files);
            }
          }}
          placeholder={pendingQuote ? "Hỏi AI về đoạn vừa chọn…" : "Hỏi AI hoặc kéo thả tài liệu, ảnh…"}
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
                  onChange={(e) => onSelectPage(e.target.value || null)}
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
                  writeUiStorage("mize:reviewEdits", !reviewEdits ? "1" : "0");
                  onToggleReviewEdits();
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
                onClick={onStopSession}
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
  );
}
