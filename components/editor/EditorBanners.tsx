"use client";

import { useEffect, useRef } from "react";
import { AlertTriangle, ArrowRight, ArrowUpRight, ChevronRight, LayoutTemplate, Link2, X } from "lucide-react";
import {
  BACK_PRIORITY,
  ESCAPE_PRIORITY,
  registerBackHandler,
  registerEscapeHandler,
} from "@/lib/mobile/backStack";
import type { PageMeta } from "@/lib/pages/types";
import type { BuiltinTemplate } from "@/src/client";
import { PageIcon } from "../PageIcon";
import type { TemplatePickerRequest } from "../TemplatePickerModal";
export { SoftDeleteConfirm, countAffected } from "../tree/TreeModals";

export interface EditorToastState {
  kind: "unlink" | "info" | "error";
  message: string;
  childId?: string;
  childTitle?: string;
}

export function TemplateEditingBanner({
  pageId,
  onOpenTemplatePicker,
}: {
  pageId: string;
  onOpenTemplatePicker?: (req?: TemplatePickerRequest) => void;
}) {
  return (
    <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-200/80 bg-zinc-50/90 px-4 py-2.5 text-xs dark:border-white/[0.08] dark:bg-white/[0.04]">
      <div className="min-w-0 flex-1 text-zinc-700 dark:text-zinc-200">
        <span className="font-semibold">Đang chỉnh sửa khuôn mẫu</span>
        <span className="ml-2 text-zinc-500 dark:text-zinc-400">
          Chỉ dùng để chỉnh cấu trúc mẫu — bấm “Dùng mẫu này” để tạo ghi chú mới. Hỗ trợ{" "}
          <code className="font-mono">{"{{date}}"}</code>,{" "}
          <code className="font-mono">{"{{week}}"}</code>,{" "}
          <code className="font-mono">{"{{title}}"}</code>
        </span>
      </div>
      {onOpenTemplatePicker && (
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() =>
              onOpenTemplatePicker({
                initialSelectedKey: `custom:${pageId}`,
                targetParentId: "root",
              })
            }
            className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
          >
            <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} />
            Dùng mẫu này
          </button>
        </div>
      )}
    </div>
  );
}

export function QuickTemplateStarter({
  pageId,
  parentId,
  currentTitle,
  builtinTemplates,
  customTemplateCount,
  applyingTemplate,
  onQuickApply,
  onOpenTemplatePicker,
}: {
  pageId: string;
  parentId: string;
  currentTitle: string;
  builtinTemplates: BuiltinTemplate[];
  customTemplateCount: number;
  applyingTemplate: boolean;
  onQuickApply: (tpl: BuiltinTemplate) => void;
  onOpenTemplatePicker?: (req?: TemplatePickerRequest) => void;
}) {
  return (
    <section
      aria-label="Bắt đầu nhanh từ mẫu"
      className="mt-4 rounded-xl border border-zinc-200/80 bg-zinc-50/70 p-3 dark:border-white/[0.08] dark:bg-white/[0.03]"
    >
      <p className="mb-2 text-xs text-zinc-500 dark:text-zinc-400">
        <span className="font-semibold text-zinc-700 dark:text-zinc-200">
          Bắt đầu nhanh từ mẫu
        </span>{" "}
        — hoặc gõ trực tiếp bên dưới để ẩn
      </p>
      <div className="flex flex-wrap gap-1.5">
        {builtinTemplates.map((tpl) => (
          <button
            key={tpl.id}
            type="button"
            disabled={applyingTemplate}
            title={tpl.tagline}
            onClick={() => onQuickApply(tpl)}
            className="group inline-flex items-center gap-1.5 rounded-lg border border-zinc-200/90 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 transition hover:border-zinc-400 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-50 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:border-white/25 dark:hover:bg-white/[0.08]"
          >
            <PageIcon
              icon={tpl.icon}
              className="h-3.5 w-3.5 text-zinc-400 transition group-hover:text-zinc-700 dark:text-zinc-500 dark:group-hover:text-zinc-200"
            />
            <span>{tpl.name}</span>
          </button>
        ))}
        {onOpenTemplatePicker && (
          <button
            type="button"
            disabled={applyingTemplate}
            onClick={() =>
              onOpenTemplatePicker({
                applyToPageId: pageId,
                targetParentId: parentId,
                currentTitle,
              })
            }
            className="inline-flex items-center gap-1.5 rounded-lg border border-dashed border-zinc-300 bg-transparent px-2.5 py-1.5 text-xs font-medium text-zinc-700 transition hover:border-zinc-500 hover:bg-zinc-100/70 disabled:opacity-50 dark:border-white/[0.14] dark:text-zinc-300 dark:hover:border-white/30 dark:hover:bg-white/[0.06]"
          >
            <LayoutTemplate className="h-3.5 w-3.5" strokeWidth={1.75} />
            <span>Tất cả mẫu ({builtinTemplates.length + customTemplateCount})…</span>
          </button>
        )}
      </div>
    </section>
  );
}

export function OrphanParentBanner({
  orphanParentId,
  orphanIsTemplate,
  parentCandidates,
  onReparent,
}: {
  orphanParentId: string;
  orphanIsTemplate: boolean;
  parentCandidates: PageMeta[];
  onReparent: (newParentId: string) => void;
}) {
  return (
    <div
      role="alert"
      className="mt-4 flex flex-wrap items-center gap-2 rounded-lg border border-amber-200/90 bg-amber-50/70 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200"
    >
      <AlertTriangle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
      <span>
        {orphanIsTemplate
          ? "Trang cha hiện là trang mẫu — hãy chuyển trang này về thư mục khác."
          : `Trang cha đã bị xóa (cha: ${orphanParentId}).`}
      </span>
      <button
        type="button"
        onClick={() => onReparent("root")}
        className="shrink-0 rounded-md border border-amber-300 bg-white/60 px-2 py-0.5 font-medium transition hover:bg-amber-100 dark:border-amber-800 dark:bg-transparent dark:hover:bg-amber-900/60"
      >
        Về root
      </button>
      <label className="flex shrink-0 items-center gap-1">
        Gán vào…
        <select
          aria-label="Gán vào trang cha mới"
          defaultValue=""
          onChange={(e) => {
            if (e.target.value) onReparent(e.target.value);
            e.target.value = "";
          }}
          className="rounded-md border border-amber-300 bg-transparent px-1.5 py-0.5 dark:border-amber-800"
        >
          <option value="">Chọn trang cha…</option>
          {parentCandidates.map((p) => (
            <option key={p.id} value={p.id}>
              {p.title}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

export function TitleNoticeBanner({ onApply }: { onApply: () => void }) {
  return (
    <div
      role="status"
      className="mt-3 flex items-center gap-2 rounded-lg border border-zinc-200/90 bg-zinc-50 px-3 py-1.5 text-xs text-zinc-700 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200"
    >
      <span>Tiêu đề đã đổi — </span>
      <button
        type="button"
        onClick={onApply}
        className="shrink-0 rounded-md border border-zinc-300 px-2 py-0.5 font-medium transition hover:bg-zinc-200/70 dark:border-white/20 dark:hover:bg-white/[0.08]"
      >
        Tải lại
      </button>
    </div>
  );
}

export function DiskChangeBanner({
  onReload,
  onDismiss,
}: {
  onReload: () => void;
  onDismiss: () => void;
}) {
  return (
    <div
      role="status"
      className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-1.5 text-xs text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200"
    >
      <span className="flex-1">File đã thay đổi trên đĩa (bên ngoài app).</span>
      <button
        type="button"
        onClick={onReload}
        className="shrink-0 rounded-md border border-emerald-300 px-2 py-0.5 font-medium transition hover:bg-emerald-100 dark:border-emerald-800 dark:hover:bg-emerald-900/60"
      >
        Tải lại
      </button>
      <button
        type="button"
        onClick={onDismiss}
        className="shrink-0 rounded-md px-2 py-0.5 text-zinc-500 transition hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
      >
        Bỏ qua
      </button>
    </div>
  );
}

export function BacklinksSection({
  backlinks,
  open,
  onToggleOpen,
  onSelectBacklink,
}: {
  backlinks: PageMeta[];
  open: boolean;
  onToggleOpen: () => void;
  onSelectBacklink: (id: string) => void;
}) {
  if (backlinks.length === 0) return null;

  return (
    <section
      aria-label="Liên kết ngược"
      className="mt-12 border-t border-zinc-200/70 pt-5 dark:border-white/[0.07]"
    >
      <button
        type="button"
        onClick={onToggleOpen}
        aria-expanded={open}
        className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400 transition hover:text-zinc-700 dark:text-zinc-500 dark:hover:text-zinc-200"
      >
        <ChevronRight
          className={`h-3 w-3 transition-transform duration-150 ${open ? "rotate-90" : ""}`}
          strokeWidth={2}
        />
        <Link2 className="h-3 w-3" strokeWidth={1.75} />
        <span>Được liên kết từ ({backlinks.length})</span>
      </button>
      {open && (
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {backlinks.map((b) => (
            <button
              key={b.id}
              type="button"
              onClick={() => onSelectBacklink(b.id)}
              className="group inline-flex items-center gap-1.5 rounded-lg border border-zinc-200/80 bg-zinc-50/70 px-2.5 py-1 text-xs font-medium text-zinc-700 transition hover:border-zinc-300 hover:bg-zinc-100 dark:border-white/[0.08] dark:bg-white/[0.03] dark:text-zinc-300 dark:hover:border-white/[0.14] dark:hover:bg-white/[0.06]"
            >
              <PageIcon
                icon={b.icon}
                className="h-3 w-3 text-zinc-400"
                emojiClassName="text-xs leading-none"
              />
              <span className="max-w-[200px] truncate">{b.title}</span>
              <ArrowUpRight
                className="h-3 w-3 text-zinc-400 opacity-60 group-hover:opacity-100"
                strokeWidth={1.75}
              />
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

export function EditorToast({
  toast,
  onUndoUnlink,
  onClose,
}: {
  toast: EditorToastState;
  onUndoUnlink: () => void;
  onClose: () => void;
}) {
  return (
    <div
      role={toast.kind === "info" ? "status" : "alert"}
      className={
        toast.kind === "error"
          ? "fixed bottom-20 left-1/2 z-50 flex -translate-x-1/2 animate-fade-up items-center gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-2 text-xs text-red-700 shadow-popover dark:border-red-900 dark:bg-red-950 dark:text-red-200 sm:bottom-6"
          : "fixed bottom-20 left-1/2 z-50 flex -translate-x-1/2 animate-fade-up items-center gap-3 rounded-xl border border-zinc-200/90 bg-white px-4 py-2 text-xs text-zinc-800 shadow-popover dark:border-white/[0.1] dark:bg-[#1b1b1f] dark:text-zinc-100 sm:bottom-6"
      }
    >
      <span>{toast.message}</span>
      {toast.kind === "unlink" && (
        <button
          type="button"
          onClick={onUndoUnlink}
          className="shrink-0 rounded-md border border-zinc-200 px-2 py-0.5 font-medium transition hover:bg-zinc-100 dark:border-white/[0.1] dark:hover:bg-white/[0.07]"
        >
          Hoàn tác
        </button>
      )}
      <button
        type="button"
        onClick={onClose}
        aria-label="Đóng thông báo"
        className="shrink-0 rounded-md p-0.5 text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-white/[0.07] dark:hover:text-zinc-200"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

function useBannerModalDismiss(
  onDismiss: () => void,
  escapePriority: number = ESCAPE_PRIORITY.MODAL,
  backPriority: number = BACK_PRIORITY.MODAL
) {
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  useEffect(() => {
    const unregEsc = registerEscapeHandler(escapePriority, () => {
      onDismissRef.current();
      return true;
    });
    const unregBack = registerBackHandler(backPriority, () => {
      onDismissRef.current();
      return true;
    });
    return () => {
      unregEsc();
      unregBack();
    };
  }, [escapePriority, backPriority]);
}

export function PendingAiModal({
  onKeepMine,
  onApplyAi,
}: {
  onKeepMine: () => void;
  onApplyAi: () => void;
}) {
  useBannerModalDismiss(onKeepMine, ESCAPE_PRIORITY.CARD, BACK_PRIORITY.CARD);

  return (
    <div
      role="alertdialog"
      aria-modal="true"
      aria-label="Xác nhận áp dụng nội dung AI"
      className="fixed bottom-20 left-1/2 z-20 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 animate-fade-up rounded-2xl border border-amber-200 bg-white p-4 shadow-popover dark:border-amber-900/60 dark:bg-[#1a1a1e]"
    >
      <p className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">AI đã cập nhật nội dung</p>
      <p className="mt-1 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
        Bạn có thay đổi chưa lưu. Áp dụng bản AI (thay đổi chưa lưu sẽ mất) hay giữ bản của bạn?
      </p>
      <div className="mt-3 flex justify-end gap-2">
        <button
          type="button"
          autoFocus
          onClick={onKeepMine}
          className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-white/[0.1] dark:text-zinc-200 dark:hover:bg-white/[0.06]"
        >
          Giữ bản của tôi
        </button>
        <button
          type="button"
          onClick={onApplyAi}
          className="rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-amber-600"
        >
          Áp dụng
        </button>
      </div>
    </div>
  );
}

export function CardDeleteModal({
  targetTitle,
  onCancel,
  onConfirm,
}: {
  targetTitle: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  useBannerModalDismiss(onCancel);

  return (
    <div
      className="safe-pt safe-pb safe-px fixed inset-0 z-30 flex items-center justify-center bg-black/40 backdrop-blur-[2px]"
      onClick={onCancel}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={`Xóa trang ${targetTitle}`}
        onClick={(e) => e.stopPropagation()}
        className="mx-4 w-full max-w-sm animate-pop-in rounded-2xl border border-zinc-200/80 bg-white p-5 shadow-popover dark:border-white/[0.1] dark:bg-[#1a1a1e]"
      >
        <p className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
          Xóa “{targetTitle}” vào thùng rác?
        </p>
        <p className="mt-1.5 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
          Liên kết trong trang này sẽ bị gỡ và trang con được chuyển vào Thùng rác.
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
            className="rounded-lg bg-red-600 px-3 py-1.5 text-[13px] font-medium text-white transition hover:bg-red-700"
          >
            Vào thùng rác
          </button>
        </div>
      </div>
    </div>
  );
}
