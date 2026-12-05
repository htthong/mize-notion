"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { CloudOff, ExternalLink, KeyRound, ShieldAlert, Upload, X } from "lucide-react";
import {
  BACK_PRIORITY,
  ESCAPE_PRIORITY,
  registerBackHandler,
  registerEscapeHandler,
} from "@/lib/mobile/backStack";
import { getMizeClient } from "@/src/client";
import type { SecretFinding } from "@/src/client/MizeClient";
import { usePages } from "@/store/usePages";
import { useSync } from "@/store/useSync";
import { useWorkspaceView } from "@/store/useWorkspaceView";

interface GroupedFindings {
  path: string;
  pageId?: string;
  title: string;
  findings: SecretFinding[];
}

export function openSecretWarningPage(
  pageId: string,
  select: (id: string | null) => void,
  close: () => void
): void {
  select(pageId);
  useWorkspaceView.getState().openPage();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("mize:open-main-view"));
  }
  close();
}

function formatSecretActionError(e: unknown, fallback: string): string {
  if (e instanceof Error && e.message.trim()) return e.message;
  if (typeof e === "string" && e.trim()) return e;
  return fallback;
}

export function SyncSecretWarningModal() {
  const {
    state,
    busy,
    secretModalOpen,
    closeBlocked,
    error,
    openSecretWarnings,
    closeSecretWarnings,
    syncNow,
    refresh,
    forceClose,
  } = useSync();
  const { select, refresh: refreshPages } = usePages();
  const [markingId, setMarkingId] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [excludedPaths, setExcludedPaths] = useState<Set<string>>(new Set());
  const [allExcludedReady, setAllExcludedReady] = useState(false);
  const sessionRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const groups = useMemo<GroupedFindings[]>(() => {
    const raw = state?.secretWarnings ?? [];
    const byPath = new Map<string, GroupedFindings>();
    for (const f of raw) {
      if (excludedPaths.has(f.path)) continue;
      let g = byPath.get(f.path);
      if (!g) {
        g = {
          path: f.path,
          pageId: f.pageId,
          title: f.title,
          findings: [],
        };
        byPath.set(f.path, g);
      }
      g.findings.push(f);
    }
    return Array.from(byPath.values());
  }, [state?.secretWarnings, excludedPaths]);

  const warningsCount = state?.secretWarnings?.length ?? 0;
  useEffect(() => {
    if (warningsCount > 0) {
      setAllExcludedReady(false);
    }
  }, [warningsCount]);

  const isTransientOrFailed =
    state?.status === "syncing" || state?.status === "error" || state?.status === "offline";
  const allExcluded =
    groups.length === 0 && (allExcludedReady || excludedPaths.size > 0) && !isTransientOrFailed;
  const visible = Boolean(
    (secretModalOpen || markingAll || markingId !== null) &&
      state &&
      (warningsCount > 0 ||
        allExcludedReady ||
        busy ||
        markingAll ||
        markingId !== null ||
        closeBlocked ||
        isTransientOrFailed ||
        Boolean(error || localError))
  );
  const handleCloseRef = useRef<() => void>(() => {});
  handleCloseRef.current = () => {
    if (busy || markingAll || markingId !== null) return;
    setExcludedPaths(new Set());
    setAllExcludedReady(false);
    setLocalError(null);
    closeSecretWarnings();
  };

  useEffect(() => {
    if (!visible) {
      sessionRef.current += 1;
      setExcludedPaths(new Set());
      setAllExcludedReady(false);
      setLocalError(null);
      return;
    }
    const unregEsc = registerEscapeHandler(ESCAPE_PRIORITY.HIGH_MODAL, () => {
      handleCloseRef.current();
      return true;
    });
    const unregBack = registerBackHandler(BACK_PRIORITY.HIGH_MODAL, () => {
      handleCloseRef.current();
      return true;
    });
    return () => {
      unregEsc();
      unregBack();
    };
  }, [visible]);

  if (!visible) {
    return null;
  }

  const pageIdsToExclude = Array.from(
    new Set(groups.map((g) => g.pageId).filter((id): id is string => Boolean(id)))
  );

  async function markOneNoSync(g: GroupedFindings) {
    if (!g.pageId) return;
    const targetId = g.pageId;
    const session = sessionRef.current;
    setMarkingId(targetId);
    setLocalError(null);
    try {
      await getMizeClient().updatePage(targetId, { noSync: true });
      await refreshPages();
      await refresh();
      if (!mountedRef.current || session !== sessionRef.current) return;
      const latest = useSync.getState().state;
      if ((latest?.secretWarnings?.length ?? 0) === 0) {
        if ((latest?.dirtyCount ?? 0) > 0) {
          setAllExcludedReady(true);
          openSecretWarnings();
        } else {
          setAllExcludedReady(false);
        }
      } else {
        setExcludedPaths((prev) => new Set(prev).add(g.path));
      }
    } catch (e) {
      if (!mountedRef.current || session !== sessionRef.current) return;
      setLocalError(formatSecretActionError(e, "Không thể cập nhật cờ không sync"));
    } finally {
      if (mountedRef.current) {
        setMarkingId((cur) => (cur === targetId ? null : cur));
      }
    }
  }

  async function markAllNoSyncAndContinue() {
    if (pageIdsToExclude.length === 0) return;
    setMarkingAll(true);
    setLocalError(null);
    try {
      const client = getMizeClient();
      for (const id of pageIdsToExclude) {
        await client.updatePage(id, { noSync: true });
      }
      await refreshPages();
      if (mountedRef.current) {
        setAllExcludedReady(false);
        setExcludedPaths(new Set());
      }
      if (!client.syncNow) {
        closeSecretWarnings();
        return;
      }
      openSecretWarnings();
      await syncNow(false);
    } catch (e) {
      if (mountedRef.current) {
        openSecretWarnings();
        setLocalError(formatSecretActionError(e, "Không thể đánh dấu không sync và tiếp tục"));
      }
    } finally {
      if (mountedRef.current) {
        setMarkingAll(false);
      }
    }
  }

  async function forceSyncAnyway() {
    setLocalError(null);
    setAllExcludedReady(false);
    setExcludedPaths(new Set());
    await syncNow(true);
  }

  async function retrySafeSync() {
    setLocalError(null);
    await syncNow(false);
  }

  const working = busy || markingAll || markingId !== null;

  function handleClose() {
    if (working) return;
    setExcludedPaths(new Set());
    setAllExcludedReady(false);
    setLocalError(null);
    closeSecretWarnings();
  }

  return (
    <div
      className="safe-pt safe-pb safe-px fixed inset-0 z-40 bg-black/45 backdrop-blur-[2px]"
      onClick={handleClose}
    >
      <div className="flex h-full w-full items-center justify-center p-3 sm:p-4">
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Cảnh báo phát hiện API key trước khi sync GitHub"
          onClick={(e) => e.stopPropagation()}
          className="flex max-h-full w-full max-w-2xl flex-col rounded-2xl border border-zinc-200/90 bg-white p-4 shadow-popover dark:border-white/[0.1] dark:bg-[#18181b] sm:max-h-[min(100%,86dvh)] sm:p-5"
        >
        <div className="flex items-center justify-between border-b border-zinc-100 pb-3 dark:border-white/[0.08]">
          <div className="flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 text-rose-500" strokeWidth={1.85} />
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              Phát hiện API key / Secret trong trang sắp đồng bộ
            </h2>
          </div>
          <button
            type="button"
            disabled={working}
            onClick={handleClose}
            aria-label="Đóng"
            className="flex h-9 w-9 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 disabled:opacity-50 dark:hover:bg-white/[0.08] dark:hover:text-zinc-200 sm:h-7 sm:w-7"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        <p className="mt-2.5 text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
          Quá trình đẩy lên GitHub đã được tạm dừng để tránh lộ khóa bí mật. Bạn có thể đánh dấu các trang này thành{" "}
          <span className="font-semibold text-zinc-800 dark:text-zinc-200">Không sync (chỉ lưu máy)</span>, mở trang để
          xóa key, hoặc tiếp tục đồng bộ nếu đây chỉ là dữ liệu mẫu.
        </p>

        {closeBlocked && (
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-200/90 bg-rose-50/70 px-3 py-2 text-xs text-rose-900 dark:border-rose-800/60 dark:bg-rose-950/35 dark:text-rose-200">
            <span>Đã giữ cửa sổ mở vì còn cảnh báo trước khi thoát.</span>
            <button
              type="button"
              disabled={working}
              onClick={() => void forceClose()}
              className="shrink-0 rounded-lg border border-rose-300/90 bg-white px-2.5 py-1 text-[11.5px] font-medium text-rose-900 transition hover:bg-rose-100/70 disabled:opacity-50 dark:border-rose-700/70 dark:bg-white/[0.06] dark:text-rose-200 dark:hover:bg-white/[0.12]"
            >
              Thoát luôn, xử lý sau
            </button>
          </div>
        )}

        <div className="mt-3 flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto pr-1">
          {groups.length === 0 ? (
            working || state?.status === "syncing" ? (
              <div className="rounded-xl border border-zinc-200/80 bg-zinc-50 p-3 text-xs text-zinc-700 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-300">
                {busy || state?.status === "syncing"
                  ? "Đang đồng bộ lên GitHub…"
                  : "Đang cập nhật trạng thái đồng bộ…"}
              </div>
            ) : allExcluded ? (
              <div className="rounded-xl border border-emerald-200/80 bg-emerald-50/50 p-3 text-xs text-emerald-800 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-200">
                Tất cả các trang có cảnh báo đã được chuyển sang chế độ chỉ lưu máy. Bấm Đồng bộ lại để tiếp tục với các trang an toàn.
              </div>
            ) : (
              <div className="rounded-xl border border-amber-200/80 bg-amber-50/60 p-3 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
                Đồng bộ chưa hoàn tất. Kiểm tra kết nối rồi bấm “Thử đồng bộ lại” (an toàn) hoặc “Vẫn đồng bộ (bỏ qua cảnh báo)”.
              </div>
            )
          ) : (
            groups.map((g) => (
              <div
                key={g.path}
                className="space-y-2 rounded-xl border border-rose-200/80 bg-rose-50/40 p-3 dark:border-rose-900/50 dark:bg-rose-950/20"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    {g.pageId ? (
                      <button
                        type="button"
                        disabled={working}
                        onClick={() => openSecretWarningPage(g.pageId!, select, handleClose)}
                        title="Mở trang này để chỉnh sửa"
                        className="inline-flex min-h-[36px] max-w-full items-center gap-1 text-left text-[13px] font-semibold text-zinc-900 underline-offset-2 transition hover:underline disabled:opacity-50 dark:text-zinc-100 sm:min-h-0"
                      >
                        <span className="truncate">{g.title}</span>
                        <ExternalLink className="h-3 w-3 shrink-0 opacity-70" strokeWidth={1.75} />
                      </button>
                    ) : (
                      <div className="truncate text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">
                        {g.title}
                      </div>
                    )}
                    <div className="truncate font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
                      {g.path}
                    </div>
                  </div>
                  {g.pageId && (
                    <button
                      type="button"
                      disabled={working}
                      onClick={() => void markOneNoSync(g)}
                      className="inline-flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-lg border border-amber-300/90 bg-amber-50 px-2.5 py-1 text-[11.5px] font-medium text-amber-800 transition hover:bg-amber-100 disabled:opacity-50 dark:border-amber-800/70 dark:bg-amber-950/50 dark:text-amber-200 dark:hover:bg-amber-900/60 sm:min-h-0"
                    >
                      <CloudOff className="h-3.5 w-3.5" strokeWidth={1.75} />
                      {markingId === g.pageId ? "Đang cập nhật…" : "Không sync trang này"}
                    </button>
                  )}
                </div>

                <div className="space-y-1">
                  {g.findings.map((f, idx) => (
                    <div
                      key={`${f.line}-${f.kind}-${idx}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-white/85 px-2.5 py-1.5 text-[11.5px] dark:bg-black/25"
                    >
                      <div className="flex items-center gap-1.5">
                        <KeyRound className="h-3.5 w-3.5 shrink-0 text-rose-500" strokeWidth={1.75} />
                        <span className="font-medium text-zinc-800 dark:text-zinc-200">{f.kind}</span>
                        <span className="text-zinc-400 dark:text-zinc-500">· Dòng {f.line}</span>
                      </div>
                      <code className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[11px] text-rose-700 dark:bg-white/[0.08] dark:text-rose-300">
                        {f.maskedMatch}
                      </code>
                    </div>
                  ))}
                </div>
              </div>
            ))
          )}
        </div>

        {(error || localError) && (
          <p className="mt-2.5 text-xs text-rose-600 dark:text-rose-400">{localError ?? error}</p>
        )}

        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-zinc-100 pt-3 dark:border-white/[0.08]">
          {!allExcluded && (
            <button
              type="button"
              disabled={working}
              onClick={() => void forceSyncAnyway()}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50/70 px-3 py-1.5 text-xs font-medium text-rose-700 transition hover:bg-rose-100 disabled:opacity-50 dark:border-rose-900/60 dark:bg-rose-950/30 dark:text-rose-300 dark:hover:bg-rose-900/50 sm:min-h-0"
            >
              <Upload className="h-3.5 w-3.5" strokeWidth={1.75} />
              Vẫn đồng bộ (bỏ qua cảnh báo)
            </button>
          )}

          <div className="ml-auto flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={working}
              onClick={handleClose}
              className="min-h-[36px] rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:text-zinc-200 dark:hover:bg-white/[0.06] sm:min-h-0"
            >
              Hủy để tự xóa key
            </button>
            {pageIdsToExclude.length > 0 ? (
              <button
                type="button"
                disabled={working}
                onClick={() => void markAllNoSyncAndContinue()}
                className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white sm:min-h-0"
              >
                <CloudOff className="h-3.5 w-3.5" strokeWidth={1.75} />
                {markingAll ? "Đang xử lý…" : "Đánh dấu không sync & tiếp tục sync"}
              </button>
            ) : !working && state?.status !== "syncing" ? (
              <button
                type="button"
                disabled={working}
                onClick={() => void retrySafeSync()}
                className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white sm:min-h-0"
              >
                <Upload className="h-3.5 w-3.5" strokeWidth={1.75} />
                {allExcluded ? "Đồng bộ lại" : "Thử đồng bộ lại"}
              </button>
            ) : null}
          </div>
        </div>
      </div>
      </div>
    </div>
  );
}
