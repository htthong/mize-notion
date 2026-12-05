"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, ExternalLink, History, RotateCcw, X } from "lucide-react";
import {
  BACK_PRIORITY,
  ESCAPE_PRIORITY,
  registerBackHandler,
  registerEscapeHandler,
} from "@/lib/mobile/backStack";
import { editorRemote } from "@/lib/editor/editorRemote";
import {
  getMizeClient,
  type PageDetail,
  type PageVersionDiffView,
  type PageVersionEntry,
} from "@/src/client";

export interface PageHistoryModalProps {
  pageId: string;
  pageTitle?: string;
  onClose: () => void;
  onRestored?: (detail: PageDetail) => Promise<void> | void;
}

export interface PageHistoryListPaneProps {
  commits: PageVersionEntry[];
  selectedSha: string | null;
  loadingList: boolean;
  listError: string | null;
  restoring: boolean;
  onSelectSha: (sha: string) => void;
  onRetryList: () => void;
}

export interface PageHistoryDiffBodyProps {
  selectedDiff: PageVersionDiffView | null;
  loadingDiff: boolean;
  diffError: string | null;
  viewMode: "diff" | "preview";
  onRetryDiff: () => void;
}

export interface PageHistoryFooterProps {
  selectedCommit: PageVersionEntry | null;
  loadingList: boolean;
  confirmRestore: boolean;
  restoring: boolean;
  restoreError: string | null;
  hasUnsavedEditorChanges: boolean;
  onStartConfirm: () => void;
  onCancelConfirm: () => void;
  onConfirmRestore: () => void;
  onClose: () => void;
}

export interface PageHistoryInspectorProps extends PageHistoryDiffBodyProps, PageHistoryFooterProps {
  listError: string | null;
  onChangeViewMode: (mode: "diff" | "preview") => void;
}

export function dispatchWindowCustomEvent(name: string, detail: unknown): void {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
  const ev =
    typeof CustomEvent === "function"
      ? new CustomEvent(name, { detail })
      : ({ type: name, detail } as unknown as Event);
  window.dispatchEvent(ev);
}

export async function performPageHistoryRestore(
  pageId: string,
  commitSha: string,
  onRestored?: (detail: PageDetail) => Promise<void> | void
): Promise<PageDetail> {
  const fn = getMizeClient().restorePageVersion;
  if (!fn) throw new Error("Tính năng khôi phục phiên bản chưa sẵn sàng");

  dispatchWindowCustomEvent("mize:page-history-restoring", { pageId });
  let detail: PageDetail;
  try {
    detail = await fn(pageId, commitSha);
  } catch (err) {
    dispatchWindowCustomEvent("mize:page-history-restore-failed", { pageId });
    throw err;
  }

  dispatchWindowCustomEvent("mize:page-history-restored", detail);
  await onRestored?.(detail);
  return detail;
}

function formatHistoryDate(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat("vi-VN", { dateStyle: "short", timeStyle: "short" }).format(parsed);
  } catch (err) {
    console.warn("[PageHistoryModal] Date formatting failed:", err);
    return iso;
  }
}

function openExternalCommitUrl(url: string): void {
  const openFn = getMizeClient().openExternalUrl;
  if (!openFn) return;
  void Promise.resolve(openFn(url)).catch((err) => {
    console.warn("[PageHistoryModal] openExternalUrl failed:", err);
  });
}

function formatErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message;
  if (typeof err === "string" && err.trim()) return err;
  return fallback;
}

function RetryErrorAlert({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div
      role="alert"
      className="space-y-2 rounded-xl border border-rose-200/90 bg-rose-50/80 p-3 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/35 dark:text-rose-300"
    >
      <div className="flex items-start gap-2">
        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
        <span>{message}</span>
      </div>
      <button
        type="button"
        onClick={onRetry}
        className="min-h-[36px] rounded-md border border-rose-300/90 bg-white px-2.5 py-1 text-[11.5px] font-medium text-rose-800 transition hover:bg-rose-100/70 dark:border-rose-800/70 dark:bg-white/[0.06] dark:text-rose-200 dark:hover:bg-white/[0.12] sm:min-h-0"
      >
        Thử lại
      </button>
    </div>
  );
}

export function PageHistoryModal({ pageId, pageTitle, onClose, onRestored }: PageHistoryModalProps) {
  const [commits, setCommits] = useState<PageVersionEntry[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [listReloadNonce, setListReloadNonce] = useState(0);

  const [selectedSha, setSelectedSha] = useState<string | null>(null);
  const [diffBySha, setDiffBySha] = useState<Record<string, PageVersionDiffView>>({});
  const diffByShaRef = useRef<Record<string, PageVersionDiffView>>({});
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffReloadNonce, setDiffReloadNonce] = useState(0);

  const [viewMode, setViewMode] = useState<"diff" | "preview">("diff");
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);

  const listSeqRef = useRef(0);
  const diffSeqRef = useRef(0);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const restoringRef = useRef(restoring);
  restoringRef.current = restoring;
  const confirmRestoreRef = useRef(confirmRestore);
  confirmRestoreRef.current = confirmRestore;

  useEffect(() => {
    const handleDismiss = () => {
      if (restoringRef.current) return true;
      if (confirmRestoreRef.current) {
        setConfirmRestore(false);
        setRestoreError(null);
        return true;
      }
      onCloseRef.current();
      return true;
    };
    const unregEsc = registerEscapeHandler(ESCAPE_PRIORITY.HIGH_MODAL, handleDismiss);
    const unregBack = registerBackHandler(BACK_PRIORITY.HIGH_MODAL, handleDismiss);
    return () => {
      unregEsc();
      unregBack();
    };
  }, []);

  useEffect(() => {
    const seq = ++listSeqRef.current;
    diffSeqRef.current += 1;
    let cancelled = false;

    setLoadingList(true);
    setListError(null);
    setCommits([]);
    setSelectedSha(null);
    diffByShaRef.current = {};
    setDiffBySha({});
    setDiffError(null);
    setConfirmRestore(false);
    setRestoreError(null);
    setViewMode("diff");

    const listFn = getMizeClient().listPageVersions;
    if (!listFn) {
      setListError("Tính năng lịch sử phiên bản chưa sẵn sàng");
      setLoadingList(false);
      return;
    }

    void listFn(pageId, 30)
      .then((entries) => {
        if (cancelled || seq !== listSeqRef.current) return;
        setCommits(entries);
        setSelectedSha(entries.length > 0 ? entries[0].commitSha : null);
        setLoadingList(false);
      })
      .catch((err) => {
        if (cancelled || seq !== listSeqRef.current) return;
        setListError(formatErrorMessage(err, "Không tải được lịch sử phiên bản"));
        setLoadingList(false);
      });

    return () => {
      cancelled = true;
    };
  }, [pageId, listReloadNonce]);

  useEffect(() => {
    setConfirmRestore(false);
    setRestoreError(null);
    setDiffError(null);

    if (!selectedSha || diffByShaRef.current[selectedSha]) {
      setLoadingDiff(false);
      return;
    }

    const diffFn = getMizeClient().getPageVersionDiff;
    if (!diffFn) {
      setDiffError("Tính năng xem diff phiên bản chưa sẵn sàng");
      setLoadingDiff(false);
      return;
    }

    const seq = ++diffSeqRef.current;
    let cancelled = false;
    setLoadingDiff(true);

    void diffFn(pageId, selectedSha)
      .then((view) => {
        if (cancelled || seq !== diffSeqRef.current) return;
        diffByShaRef.current = { ...diffByShaRef.current, [selectedSha]: view };
        setDiffBySha((prev) => ({ ...prev, [selectedSha]: view }));
        setLoadingDiff(false);
      })
      .catch((err) => {
        if (cancelled || seq !== diffSeqRef.current) return;
        setDiffError(formatErrorMessage(err, "Không tải được nội dung phiên bản"));
        setLoadingDiff(false);
      });

    return () => {
      cancelled = true;
    };
  }, [pageId, selectedSha, diffReloadNonce]);

  const selectedCommit = useMemo(
    () => commits.find((entry) => entry.commitSha === selectedSha) ?? null,
    [commits, selectedSha]
  );
  const selectedDiff = selectedSha ? diffBySha[selectedSha] ?? null : null;
  const hasUnsavedEditorChanges = Boolean(editorRemote.isDirty?.(pageId));

  async function handleConfirmRestore() {
    if (!selectedCommit || restoring) return;
    setRestoring(true);
    setRestoreError(null);
    try {
      await performPageHistoryRestore(pageId, selectedCommit.commitSha, onRestored);
      onClose();
    } catch (err) {
      setRestoreError(formatErrorMessage(err, "Không thể khôi phục phiên bản này"));
    } finally {
      setRestoring(false);
    }
  }

  return (
    <div
      className="safe-pt safe-pb safe-px fixed inset-0 z-40 bg-black/45 backdrop-blur-[2px]"
      onClick={() => {
        if (!restoring) onClose();
      }}
    >
      <div className="flex h-full w-full items-center justify-center p-0 sm:p-4">
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Lịch sử phiên bản"
          onClick={(e) => e.stopPropagation()}
          className="flex h-full w-full max-w-4xl animate-pop-in flex-col overflow-hidden rounded-none border-0 bg-white shadow-popover dark:bg-[#18181b] sm:h-[min(100%,82dvh)] sm:max-h-[min(100%,680px)] sm:rounded-2xl sm:border sm:border-zinc-200/90 sm:dark:border-white/[0.1]"
        >
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-zinc-200/70 px-4 py-3.5 dark:border-white/[0.08] sm:px-5">
            <div className="flex min-w-0 items-center gap-2.5">
              <History className="h-4 w-4 shrink-0 text-zinc-500 dark:text-zinc-400" strokeWidth={1.75} />
              <div className="min-w-0">
                <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Lịch sử phiên bản</h2>
                <p className="truncate text-xs text-zinc-500 dark:text-zinc-400">
                  {pageTitle ? pageTitle : `Trang ${pageId}`}
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={restoring}
              onClick={onClose}
              aria-label="Đóng lịch sử phiên bản"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-50 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100 sm:h-8 sm:w-8"
            >
              <X className="h-4 w-4" strokeWidth={1.75} />
            </button>
          </div>

          <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
            <PageHistoryListPane
              commits={commits}
              selectedSha={selectedSha}
              loadingList={loadingList}
              listError={listError}
              restoring={restoring}
              onSelectSha={setSelectedSha}
              onRetryList={() => setListReloadNonce((n) => n + 1)}
            />
            <PageHistoryInspector
              selectedCommit={selectedCommit}
              selectedDiff={selectedDiff}
              loadingList={loadingList}
              listError={listError}
              loadingDiff={loadingDiff}
              diffError={diffError}
              viewMode={viewMode}
              confirmRestore={confirmRestore}
              restoring={restoring}
              restoreError={restoreError}
              hasUnsavedEditorChanges={hasUnsavedEditorChanges}
              onChangeViewMode={setViewMode}
              onRetryDiff={() => setDiffReloadNonce((n) => n + 1)}
              onStartConfirm={() => { setRestoreError(null); setConfirmRestore(true); }}
              onCancelConfirm={() => { setConfirmRestore(false); setRestoreError(null); }}
              onConfirmRestore={() => void handleConfirmRestore()}
              onClose={onClose}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

export function PageHistoryListPane(props: PageHistoryListPaneProps) {
  const { commits, selectedSha, loadingList, listError, restoring, onSelectSha, onRetryList } = props;
  return (
    <div className="flex max-h-[34%] min-h-0 w-full flex-col overflow-hidden border-b border-zinc-200/70 bg-[#f7f7f5] dark:border-white/[0.08] dark:bg-[#121215] md:max-h-none md:w-72 md:shrink-0 md:border-b-0 md:border-r">
      <div className="border-b border-zinc-200/60 px-3.5 py-2.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400 dark:border-white/[0.06] dark:text-zinc-500">
        Các mốc đã đồng bộ ({commits.length})
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {loadingList ? (
          <div aria-label="Đang tải lịch sử phiên bản" className="space-y-2 p-1">
            {[0, 1, 2, 3].map((idx) => (
              <div key={idx} className="h-14 animate-pulse rounded-lg bg-zinc-200/75 dark:bg-white/[0.06]" />
            ))}
          </div>
        ) : listError ? (
          <RetryErrorAlert message={listError} onRetry={onRetryList} />
        ) : commits.length === 0 ? (
          <p className="px-2.5 py-4 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
            Chưa có lịch sử trên GitHub cho đường dẫn hiện tại (hoặc trang vừa được đổi tên thư mục).
          </p>
        ) : (
          <div className="space-y-1">
            {commits.map((entry) => {
              const active = entry.commitSha === selectedSha;
              const commitUrl = entry.htmlUrl;
              return (
                <div
                  key={entry.commitSha}
                  className={`flex items-start gap-1 rounded-lg transition ${
                    active ? "bg-white shadow-soft ring-1 ring-indigo-500/40 dark:bg-white/[0.09]" : "hover:bg-black/[0.04] dark:hover:bg-white/[0.05]"
                  }`}
                >
                  <button
                    type="button"
                    disabled={restoring}
                    aria-current={active ? "true" : undefined}
                    onClick={() => onSelectSha(entry.commitSha)}
                    className="min-w-0 flex-1 px-2.5 py-2 text-left disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <div className="flex items-center gap-1.5">
                      <span className="shrink-0 rounded bg-zinc-200/80 px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-zinc-700 dark:bg-white/[0.1] dark:text-zinc-200">
                        {entry.shortSha}
                      </span>
                      <span className="truncate text-[11px] text-zinc-500 dark:text-zinc-400">
                        {formatHistoryDate(entry.committedAt)}
                      </span>
                    </div>
                    <div className={`mt-1 truncate text-xs font-medium ${active ? "text-zinc-900 dark:text-zinc-50" : "text-zinc-700 dark:text-zinc-200"}`}>
                      {entry.message}
                    </div>
                    <div className="mt-0.5 truncate text-[11px] text-zinc-500 dark:text-zinc-400">{entry.authorName}</div>
                  </button>
                  {commitUrl && (
                    <button
                      type="button"
                      onClick={() => openExternalCommitUrl(commitUrl)}
                      title="Mở commit trên GitHub"
                      aria-label={`Mở commit ${entry.shortSha} trên GitHub`}
                      className="mr-1.5 mt-1.5 flex h-9 w-9 shrink-0 items-center justify-center rounded text-zinc-400 transition hover:bg-black/[0.06] hover:text-zinc-700 dark:hover:bg-white/[0.1] dark:hover:text-zinc-200 md:mt-2 md:h-6 md:w-6"
                    >
                      <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

export function PageHistoryDiffBody(props: PageHistoryDiffBodyProps) {
  const { selectedDiff, loadingDiff, diffError, viewMode, onRetryDiff } = props;
  return (
    <div className="grow px-4 py-4 sm:px-5 [@media(min-width:768px)_and_(min-height:600px)]:min-h-0 [@media(min-width:768px)_and_(min-height:600px)]:flex-1 [@media(min-width:768px)_and_(min-height:600px)]:overflow-y-auto">
      {loadingDiff && !selectedDiff ? (
        <div className="space-y-2">
          {[0, 1, 2, 3, 4].map((idx) => (
            <div key={idx} className="h-4 animate-pulse rounded bg-zinc-200/70 dark:bg-white/[0.06]" />
          ))}
        </div>
      ) : diffError && !selectedDiff ? (
        <RetryErrorAlert message={diffError} onRetry={onRetryDiff} />
      ) : selectedDiff ? (
        <div className="space-y-3">
          {selectedDiff.versionTitle && selectedDiff.versionTitle !== selectedDiff.currentTitle && (
            <div className="rounded-xl border border-amber-200/90 bg-amber-50/70 px-3 py-2 text-xs text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200">
              Tiêu đề ở phiên bản này: <span className="font-semibold">“{selectedDiff.versionTitle}”</span> (hiện tại: “{selectedDiff.currentTitle}”)
            </div>
          )}

          {viewMode === "diff" ? (
            selectedDiff.diff.length === 0 ? (
              <p className="rounded-xl border border-zinc-200/80 bg-zinc-50 px-3.5 py-3 text-xs text-zinc-600 dark:border-white/[0.08] dark:bg-white/[0.03] dark:text-zinc-300">
                Nội dung trang trùng khớp với bản hiện tại.
              </p>
            ) : (
              <div className="overflow-x-auto rounded-xl border border-zinc-200 bg-white p-2 font-mono text-[11.5px] leading-relaxed dark:border-white/[0.08] dark:bg-zinc-950">
                {selectedDiff.diff.map((line, idx) => (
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
            )
          ) : (
            <div className="space-y-2">
              {selectedDiff.versionTitle && (
                <h4 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">{selectedDiff.versionTitle}</h4>
              )}
              <pre className="whitespace-pre-wrap break-words rounded-xl border border-zinc-200/80 bg-zinc-50 p-3.5 font-mono text-xs leading-relaxed text-zinc-800 dark:border-white/[0.08] dark:bg-white/[0.03] dark:text-zinc-200">
                {selectedDiff.versionBody || "(Trang trống)"}
              </pre>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

export function PageHistoryFooter(props: PageHistoryFooterProps) {
  const { selectedCommit, loadingList, confirmRestore, restoring, restoreError, hasUnsavedEditorChanges } = props;
  if (!selectedCommit && !hasUnsavedEditorChanges) return null;
  return (
    <div className="shrink-0 space-y-2.5 border-t border-zinc-200/70 bg-zinc-50/80 px-4 py-3 dark:border-white/[0.07] dark:bg-white/[0.02] sm:px-5">
      {hasUnsavedEditorChanges && (
        <div
          role="status"
          className="rounded-xl border border-amber-200/90 bg-amber-50/85 px-3 py-2 text-xs text-amber-950 dark:border-amber-800/60 dark:bg-amber-950/35 dark:text-amber-200"
        >
          Trang đang có nội dung chưa lưu sẽ bị thay thế khi khôi phục (diff hiện tại so với bản đã lưu trên máy).
        </div>
      )}

      {selectedCommit && (
        <>
          {restoreError && <p role="alert" className="text-xs text-rose-600 dark:text-rose-400">{restoreError}</p>}

          {confirmRestore ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200/90 bg-amber-50/80 px-3 py-2 text-xs text-amber-950 dark:border-amber-800/60 dark:bg-amber-950/35 dark:text-amber-200">
              <span>
                Khôi phục phiên bản <code className="font-mono font-semibold">{selectedCommit.shortSha}</code>? Nội dung hiện tại trên máy sẽ được thay thế (có thể đồng bộ tiếp lên GitHub).
                {hasUnsavedEditorChanges ? " Trang đang có nội dung chưa lưu sẽ bị thay thế." : null}
              </span>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  disabled={restoring}
                  onClick={props.onCancelConfirm}
                  className="min-h-[36px] rounded-lg border border-zinc-200/90 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.06] dark:text-zinc-200 dark:hover:bg-white/[0.12] sm:min-h-0"
                >
                  Hủy
                </button>
                <button
                  type="button"
                  disabled={restoring}
                  onClick={props.onConfirmRestore}
                  className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-zinc-900 px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white sm:min-h-0"
                >
                  <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.75} />
                  {restoring ? "Đang khôi phục…" : "Xác nhận khôi phục"}
                </button>
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={restoring}
                onClick={props.onClose}
                className="min-h-[36px] rounded-lg border border-zinc-200/90 bg-white px-3.5 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08] sm:min-h-0"
              >
                Đóng
              </button>
              <button
                type="button"
                disabled={!selectedCommit || restoring || loadingList}
                onClick={props.onStartConfirm}
                className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-zinc-900 px-4 py-1.5 text-xs font-semibold text-white transition hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white sm:min-h-0"
              >
                <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.75} />
                Khôi phục phiên bản này
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function PageHistoryInspector(props: PageHistoryInspectorProps) {
  const { selectedCommit, selectedDiff, loadingList, listError, viewMode, onChangeViewMode } = props;
  const commitUrl = selectedCommit?.htmlUrl;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto bg-white dark:bg-[#141416] [@media(min-width:768px)_and_(min-height:600px)]:overflow-hidden">
      {selectedCommit ? (
        <>
          <div className="shrink-0 space-y-2.5 border-b border-zinc-200/70 px-4 py-3.5 dark:border-white/[0.07] sm:px-5">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[11px] font-medium text-zinc-700 dark:bg-white/[0.08] dark:text-zinc-200">
                    {selectedCommit.shortSha}
                  </span>
                  <h3 className="truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                    {selectedCommit.message}
                  </h3>
                </div>
                <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
                  {selectedCommit.authorName} · {formatHistoryDate(selectedCommit.committedAt)}
                </p>
              </div>
              {commitUrl && (
                <button
                  type="button"
                  onClick={() => openExternalCommitUrl(commitUrl)}
                  className="inline-flex min-h-[36px] shrink-0 items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-[11.5px] font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-white/[0.1] dark:bg-white/[0.05] dark:text-zinc-200 dark:hover:bg-white/[0.09] sm:min-h-0"
                >
                  <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
                  GitHub
                </button>
              )}
            </div>

            {selectedDiff && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-[11.5px] text-zinc-500 dark:text-zinc-400">
                  <span>So sánh với bản hiện tại</span>
                  <span className="font-mono">
                    +{selectedDiff.stats.added} / −{selectedDiff.stats.removed}
                  </span>
                </div>
                <div className="inline-flex rounded-lg border border-zinc-200/80 bg-zinc-50 p-0.5 dark:border-white/[0.08] dark:bg-white/[0.04]">
                  {(["diff", "preview"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => onChangeViewMode(mode)}
                      className={`min-h-[36px] rounded-md px-2.5 py-1 text-xs font-medium transition sm:min-h-0 ${
                        viewMode === mode
                          ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                          : "text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
                      }`}
                    >
                      {mode === "diff" ? "Diff" : "Xem trước"}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          <PageHistoryDiffBody
            selectedDiff={selectedDiff}
            loadingDiff={props.loadingDiff}
            diffError={props.diffError}
            viewMode={viewMode}
            onRetryDiff={props.onRetryDiff}
          />
        </>
      ) : (
        <div className="flex flex-1 items-center justify-center p-6 text-xs text-zinc-400">
          {loadingList
            ? "Đang tải danh sách phiên bản…"
            : listError
              ? "Không tải được danh sách phiên bản."
              : "Chọn một phiên bản để xem chi tiết."}
        </div>
      )}

      <PageHistoryFooter
        selectedCommit={selectedCommit}
        loadingList={loadingList}
        confirmRestore={props.confirmRestore}
        restoring={props.restoring}
        restoreError={props.restoreError}
        hasUnsavedEditorChanges={props.hasUnsavedEditorChanges}
        onStartConfirm={props.onStartConfirm}
        onCancelConfirm={props.onCancelConfirm}
        onConfirmRestore={props.onConfirmRestore}
        onClose={props.onClose}
      />
    </div>
  );
}
