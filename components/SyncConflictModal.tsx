"use client";

import { useState } from "react";
import { AlertTriangle, Copy, Download, FileDiff, Upload, X } from "lucide-react";
import { getMizeClient } from "@/src/client";
import type { ConflictDiffView } from "@/src/client/MizeClient";
import { useSync } from "@/store/useSync";

export function SyncConflictModal() {
  const {
    state,
    busy,
    conflictModalOpen,
    closeBlocked,
    error,
    closeConflicts,
    resolveConflict,
    forceClose,
  } = useSync();
  const [diffByPath, setDiffByPath] = useState<Record<string, ConflictDiffView | null>>({});
  const [loadingDiffPath, setLoadingDiffPath] = useState<string | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);

  if (!conflictModalOpen || !state || state.conflicts.length === 0) {
    return null;
  }

  async function toggleDiff(path: string) {
    if (diffByPath[path]) {
      setDiffByPath((prev) => ({ ...prev, [path]: null }));
      return;
    }
    const fn = getMizeClient().getConflictDiff;
    if (!fn) return;
    setLoadingDiffPath(path);
    setDiffError(null);
    try {
      const view = await fn(path);
      setDiffByPath((prev) => ({ ...prev, [path]: view }));
    } catch (e) {
      setDiffError(e instanceof Error ? e.message : "Không tải được diff");
    } finally {
      setLoadingDiffPath(null);
    }
  }

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
      onClick={closeConflicts}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Xung đột đồng bộ GitHub"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-2xl border border-zinc-200/90 bg-white p-5 shadow-popover dark:border-white/[0.1] dark:bg-[#18181b]"
      >
        <div className="flex items-center justify-between border-b border-zinc-100 pb-3 dark:border-white/[0.08]">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-amber-500" strokeWidth={1.75} />
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              Xung đột đồng bộ ({state.conflicts.length} tệp)
            </h2>
          </div>
          <button
            type="button"
            onClick={closeConflicts}
            aria-label="Đóng"
            className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-white/[0.08] dark:hover:text-zinc-200"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        <p className="mt-2.5 text-xs text-zinc-500 dark:text-zinc-400">
          Cả máy của bạn và GitHub đều sửa các tệp sau kể từ lần đồng bộ trước. Hãy chọn cách xử lý cho từng trang:
        </p>

        {closeBlocked && (
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200/90 bg-amber-50/70 px-3 py-2 text-xs text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/35 dark:text-amber-200">
            <span>Đã giữ cửa sổ mở vì còn xung đột trước khi thoát.</span>
            <button
              type="button"
              disabled={busy}
              onClick={() => void forceClose()}
              className="shrink-0 rounded-lg border border-amber-300/90 bg-white px-2.5 py-1 text-[11.5px] font-medium text-amber-900 transition hover:bg-amber-100/70 disabled:opacity-50 dark:border-amber-700/70 dark:bg-white/[0.06] dark:text-amber-200 dark:hover:bg-white/[0.12]"
            >
              Thoát luôn, xử lý sau
            </button>
          </div>
        )}

        <div className="mt-3 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1">
          {state.conflicts.map((c) => {
            const diff = diffByPath[c.path];
            return (
              <div
                key={c.path}
                className="space-y-2.5 rounded-xl border border-amber-200/80 bg-amber-50/40 p-3 dark:border-amber-900/50 dark:bg-amber-950/20"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">
                      {c.title}
                    </div>
                    <div className="truncate font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
                      {c.path}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={busy || loadingDiffPath === c.path}
                    onClick={() => void toggleDiff(c.path)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2 py-1 text-[11.5px] font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.05] dark:text-zinc-200 dark:hover:bg-white/[0.09]"
                  >
                    <FileDiff className="h-3.5 w-3.5" strokeWidth={1.75} />
                    {loadingDiffPath === c.path ? "Đang tải…" : diff ? "Ẩn diff" : "Xem diff"}
                  </button>
                </div>

                {c.remotePreview && !diff && (
                  <p className="line-clamp-2 rounded-lg bg-white/80 px-2.5 py-1.5 font-mono text-[11px] text-zinc-600 dark:bg-black/20 dark:text-zinc-300">
                    GitHub: {c.remotePreview}
                  </p>
                )}

                {diff && (
                  <div className="space-y-1.5 rounded-lg border border-zinc-200 bg-white p-2 dark:border-white/[0.08] dark:bg-zinc-950">
                    <div className="flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400">
                      <span>So sánh GitHub (−) vs Local (+)</span>
                      <span className="font-mono">
                        +{diff.stats.added} / −{diff.stats.removed}
                      </span>
                    </div>
                    <div className="max-h-52 overflow-auto font-mono text-[11px] leading-relaxed">
                      {diff.diff.map((line, idx) => (
                        <div
                          key={idx}
                          className={
                            line.kind === "add"
                              ? "bg-emerald-500/15 px-1.5 text-emerald-800 dark:text-emerald-300"
                              : line.kind === "del"
                                ? "bg-rose-500/15 px-1.5 text-rose-800 dark:text-rose-300"
                                : "px-1.5 text-zinc-500 dark:text-zinc-400"
                          }
                        >
                          <span className="mr-2 select-none opacity-70">
                            {line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}
                          </span>
                          <span className="whitespace-pre-wrap break-all">{line.text}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void resolveConflict(c.path, "reload")}
                    className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.05] dark:text-zinc-200 dark:hover:bg-white/[0.09]"
                  >
                    <Download className="h-3.5 w-3.5" strokeWidth={1.75} />
                    Tải bản GitHub
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void resolveConflict(c.path, "overwrite")}
                    className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-xs font-medium text-indigo-700 transition hover:bg-indigo-100 disabled:opacity-50 dark:border-indigo-800/60 dark:bg-indigo-950/40 dark:text-indigo-300 dark:hover:bg-indigo-900/50"
                  >
                    <Upload className="h-3.5 w-3.5" strokeWidth={1.75} />
                    Ghi đè lên GitHub
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void resolveConflict(c.path, "duplicate")}
                    className="inline-flex items-center gap-1 rounded-lg bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-white transition hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
                  >
                    <Copy className="h-3.5 w-3.5" strokeWidth={1.75} />
                    Lưu bản sao & tải bản GitHub
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        {(error || diffError) && (
          <p className="mt-2.5 text-xs text-rose-600 dark:text-rose-400">{error ?? diffError}</p>
        )}
      </div>
    </div>
  );
}
