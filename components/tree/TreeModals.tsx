"use client";

import { useEffect, useRef } from "react";
import { FolderInput } from "lucide-react";
import { editorRemote } from "@/lib/editor/editorRemote";
import {
  BACK_PRIORITY,
  ESCAPE_PRIORITY,
  registerBackHandler,
  registerEscapeHandler,
} from "@/lib/mobile/backStack";
import type { PageMeta, TrashEntry } from "@/lib/pages/types";
import { getPlatformCapabilities } from "@/src/client";
import { PageIcon } from "../PageIcon";

export async function cancelEditorSaveForDelete(pageId: string): Promise<void> {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("mize:page-deleting", { detail: { pageId } }));
  }
  await editorRemote.cancelSaveForDelete?.(pageId);
}

export function notifyEditorDeleteFailed(pageId: string): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("mize:page-delete-failed", { detail: { pageId } }));
  }
}

// Number of live pages transitively parented under a trashed id (they stay
// as orphans at root when the entry is emptied).
export function countAffected(pages: Record<string, PageMeta>, id: string): number {
  let n = 0;
  const stack = Object.values(pages).filter((p) => p.parentId === id);
  while (stack.length > 0) {
    const p = stack.pop()!;
    n++;
    for (const c of Object.values(pages)) if (c.parentId === p.id) stack.push(c);
  }
  return n;
}

function useTreeModalDismiss(onCancel: () => void) {
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  useEffect(() => {
    const unregEsc = registerEscapeHandler(ESCAPE_PRIORITY.MODAL, () => {
      onCancelRef.current();
      return true;
    });
    const unregBack = registerBackHandler(BACK_PRIORITY.MODAL, () => {
      onCancelRef.current();
      return true;
    });
    return () => {
      unregEsc();
      unregBack();
    };
  }, []);
}

export function MovePageModal({
  page,
  candidates,
  onCancel,
  onSelect,
}: {
  page: PageMeta;
  candidates: PageMeta[];
  onCancel: () => void;
  onSelect: (newParentId: string) => void;
}) {
  useTreeModalDismiss(onCancel);

  return (
    <div
      className="safe-pt safe-pb safe-px fixed inset-0 z-30 flex items-center justify-center bg-black/40 backdrop-blur-[2px]"
      onClick={onCancel}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Di chuyển ${page.title}`}
        onClick={(e) => e.stopPropagation()}
        className="mx-4 flex max-h-[70dvh] w-full max-w-sm animate-pop-in flex-col rounded-2xl border border-zinc-200/80 bg-white p-5 shadow-popover dark:border-white/[0.1] dark:bg-[#1a1a1e]"
      >
        <p className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
          Di chuyển “{page.title}” tới:
        </p>
        <div className="mt-3 min-h-0 flex-1 space-y-1 overflow-y-auto pr-1 text-[13px]">
          <button
            type="button"
            disabled={page.parentId === "root"}
            onClick={() => onSelect("root")}
            className="flex w-full items-center gap-2 rounded-lg border border-zinc-200/80 px-3 py-2 text-left transition hover:bg-zinc-100 disabled:opacity-40 dark:border-white/[0.08] dark:hover:bg-white/[0.06]"
          >
            <FolderInput className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
            <span className="flex-1 truncate font-medium">Gốc (Root)</span>
            {page.parentId === "root" && <span className="text-[11px] text-zinc-400">Hiện tại</span>}
          </button>
          {candidates.map((c) => (
            <button
              key={c.id}
              type="button"
              disabled={page.parentId === c.id}
              onClick={() => onSelect(c.id)}
              className="flex w-full items-center gap-2 rounded-lg px-3 py-1.5 text-left transition hover:bg-zinc-100 disabled:opacity-40 dark:hover:bg-white/[0.06]"
            >
              <PageIcon
                icon={c.icon}
                className="h-3.5 w-3.5 text-zinc-400"
                emojiClassName="text-sm leading-none"
              />
              <span className="min-w-0 flex-1 truncate">{c.title}</span>
              {page.parentId === c.id && <span className="text-[11px] text-zinc-400">Hiện tại</span>}
            </button>
          ))}
        </div>
        <div className="mt-4 flex justify-end">
          <button
            type="button"
            autoFocus
            onClick={onCancel}
            className="rounded-lg border border-zinc-200 px-3 py-1.5 text-[13px] font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-white/[0.1] dark:text-zinc-200 dark:hover:bg-white/[0.06]"
          >
            Đóng
          </button>
        </div>
      </div>
    </div>
  );
}

export function SoftDeleteConfirm({
  page,
  affected,
  onCancel,
  onConfirm,
}: {
  page: PageMeta;
  affected: number;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  useTreeModalDismiss(onCancel);

  return (
    <div
      className="safe-pt safe-pb safe-px fixed inset-0 z-30 flex items-center justify-center bg-black/40 backdrop-blur-[2px]"
      onClick={onCancel}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={`Xóa ${page.title}`}
        onClick={(e) => e.stopPropagation()}
        className="mx-4 w-full max-w-sm animate-pop-in rounded-2xl border border-zinc-200/80 bg-white p-5 shadow-popover dark:border-white/[0.1] dark:bg-[#1a1a1e]"
      >
        <p className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
          Chuyển “{page.title}” vào thùng rác?
        </p>
        <p className="mt-1.5 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
          Bạn có thể khôi phục lại từ Thùng rác.{" "}
          {affected > 0
            ? `${affected} trang con/cháu vẫn giữ nguyên và sẽ hiện ở mục Orphan.`
            : "Không có trang con nào bị ảnh hưởng."}
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            autoFocus
            onClick={onCancel}
            className="rounded-lg border border-zinc-200 px-3 py-1.5 text-[13px] font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-white/[0.1] dark:text-zinc-200 dark:hover:bg-white/[0.06]"
          >
            Hủy
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="rounded-lg bg-red-600 px-3 py-1.5 text-[13px] font-medium text-white transition hover:bg-red-700 active:scale-[0.98]"
          >
            Vào thùng rác
          </button>
        </div>
      </div>
    </div>
  );
}

// R-T9-empty-confirm: custom 2-step dialog (NOT window.confirm) — names the
// page, states affected descendants, requires the "Tôi hiểu" checkbox.
// Closes on Esc (ui-spec §7).
export function EmptyConfirm({
  entry,
  affected,
  understood,
  onToggleUnderstood,
  onCancel,
  onConfirm,
}: {
  entry: TrashEntry;
  affected: number;
  understood: boolean;
  onToggleUnderstood: (v: boolean) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  useTreeModalDismiss(onCancel);
  const isWeb = getPlatformCapabilities().isWeb;
  const confirmLabel = isWeb ? "Tôi hiểu, xóa vĩnh viễn" : "Tôi hiểu, xóa hẳn khỏi đĩa";

  return (
    <div
      className="safe-pt safe-pb safe-px fixed inset-0 z-30 flex items-center justify-center bg-black/40 backdrop-blur-[2px]"
      onClick={onCancel}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={`Xóa hẳn ${entry.title || entry.id}`}
        aria-describedby="empty-trash-desc"
        onClick={(e) => e.stopPropagation()}
        className="mx-4 w-full max-w-sm animate-pop-in rounded-2xl border border-zinc-200/80 bg-white p-5 shadow-popover dark:border-white/[0.1] dark:bg-[#1a1a1e]"
      >
        <p className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
          Xóa hẳn “{entry.title || entry.id}”?
        </p>
        <p id="empty-trash-desc" className="mt-1.5 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
          {isWeb
            ? "Trang này sẽ bị xóa vĩnh viễn, không thể khôi phục."
            : "Trang này sẽ bị xóa khỏi đĩa, không thể khôi phục."}{" "}
          {affected > 0
            ? `${affected} trang con/cháu đang mồ côi dưới nó sẽ ở lại gốc.`
            : "Không có trang con/cháu nào bị ảnh hưởng."}
        </p>
        <label className="mt-3 flex cursor-pointer items-center gap-2 text-xs text-zinc-700 dark:text-zinc-300">
          <input
            type="checkbox"
            checked={understood}
            onChange={(e) => onToggleUnderstood(e.target.checked)}
            aria-label={confirmLabel}
          />
          {confirmLabel}
        </label>
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            autoFocus
            onClick={onCancel}
            className="rounded-lg border border-zinc-200 px-3 py-1.5 text-[13px] font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-white/[0.1] dark:text-zinc-200 dark:hover:bg-white/[0.06]"
          >
            Hủy
          </button>
          <button
            type="button"
            disabled={!understood}
            onClick={onConfirm}
            aria-label={`Xác nhận xóa hẳn ${entry.id}`}
            className="rounded-lg bg-red-600 px-3 py-1.5 text-[13px] font-medium text-white transition hover:bg-red-700 disabled:opacity-40"
          >
            Xóa hẳn
          </button>
        </div>
      </div>
    </div>
  );
}
