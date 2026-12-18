"use client";

import { AlertTriangle, LogOut, RefreshCw } from "lucide-react";
import type { WebLogoutSummary } from "@/src/client";

export function WebLogoutConfirmModal({
  isGuest = false,
  summary,
  busy,
  error,
  keepLocalCache,
  onToggleKeepLocalCache,
  onSyncAndLogout,
  onConfirmLogout,
  onCancel,
}: {
  isGuest?: boolean;
  summary: WebLogoutSummary;
  busy: boolean;
  error: string | null;
  keepLocalCache: boolean;
  onToggleKeepLocalCache: (next: boolean) => void;
  onSyncAndLogout: () => void;
  onConfirmLogout: () => void;
  onCancel: () => void;
}) {
  const hasDirty = !isGuest && summary.dirtyCount > 0;
  const hasNoSync = !isGuest && summary.noSyncCount > 0;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={isGuest ? "Xác nhận thoát chế độ Guest" : "Xác nhận đăng xuất GitHub"}
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/35 p-4 backdrop-blur-[1px]"
      onClick={() => {
        if (!busy) onCancel();
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-2xl border border-zinc-200/90 bg-white p-5 shadow-popover dark:border-white/[0.1] dark:bg-[#141416]"
      >
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-zinc-200 bg-[#f7f7f5] text-zinc-700 dark:border-white/[0.08] dark:bg-[#101012] dark:text-zinc-200">
            <LogOut className="h-4 w-4" strokeWidth={1.75} />
          </div>
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              {isGuest ? "Thoát chế độ Guest?" : "Đăng xuất khỏi Mize-Notion Web?"}
            </h3>
            <p className="mt-1 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
              {isGuest
                ? "Mặc định khi thoát, toàn bộ ghi chú, ảnh và lịch sử chat của phiên Guest trên trình duyệt này sẽ được xóa sạch."
                : "Mặc định khi đăng xuất, toàn bộ cache ghi chú (IndexedDB) và API key AI trên trình duyệt này sẽ được xóa sạch để an toàn trên máy dùng chung."}
            </p>
          </div>
        </div>

        {(hasDirty || hasNoSync) && !keepLocalCache && (
          <div className="mt-3.5 space-y-1.5 rounded-xl border border-amber-200/80 bg-amber-50/70 p-3 text-xs text-amber-900 dark:border-amber-500/20 dark:bg-amber-500/10 dark:text-amber-200">
            <div className="flex items-center gap-1.5 font-medium">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
              <span>Cảnh báo dữ liệu cục bộ</span>
            </div>
            {hasDirty && (
              <p>
                • Hiện có <strong>{summary.dirtyCount} thay đổi chưa đồng bộ</strong> lên GitHub.
              </p>
            )}
            {hasNoSync && (
              <p>
                • Hiện có <strong>{summary.noSyncCount} trang</strong> đánh dấu <code>noSync</code> chỉ tồn tại trên trình duyệt này và sẽ bị xóa nếu không giữ cache.
              </p>
            )}
          </div>
        )}

        <label className="mt-3.5 flex cursor-pointer items-center gap-2 rounded-lg border border-zinc-200/80 bg-[#f7f7f5]/70 px-3 py-2 text-xs text-zinc-700 dark:border-white/[0.08] dark:bg-white/[0.03] dark:text-zinc-300">
          <input
            type="checkbox"
            checked={keepLocalCache}
            disabled={busy}
            onChange={(e) => onToggleKeepLocalCache(e.target.checked)}
            className="rounded border-zinc-300 text-zinc-900 dark:text-zinc-100"
          />
          <span>
            {isGuest
              ? "Giữ lại ghi chú Guest trên trình duyệt này"
              : "Giữ lại cache & AI key trên máy cá nhân này"}
          </span>
        </label>

        {error && (
          <p className="mt-3 text-xs text-rose-600 dark:text-rose-400">{error}</p>
        )}

        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200"
          >
            Hủy
          </button>
          {hasDirty && (
            <button
              type="button"
              disabled={busy}
              onClick={onSyncAndLogout}
              className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} strokeWidth={1.75} />
              Đồng bộ rồi đăng xuất
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={onConfirmLogout}
            className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-medium text-rose-700 transition hover:bg-rose-100 disabled:opacity-50 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300"
          >
            {isGuest
              ? keepLocalCache
                ? "Thoát chế độ Guest"
                : "Thoát & xóa dữ liệu Guest"
              : keepLocalCache
                ? "Đăng xuất"
                : "Đăng xuất & xóa dữ liệu cục bộ"}
          </button>
        </div>
      </div>
    </div>
  );
}
