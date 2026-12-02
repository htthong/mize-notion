"use client";

import { useState } from "react";
import { ArrowUpRight, Check, FileText, RotateCcw, X } from "lucide-react";
import { editorRemote } from "@/lib/editor/editorRemote";
import { computeLineDiff, diffStats } from "@/lib/pages/diff";
import type { PageMeta } from "@/lib/pages/types";
import {
  getMizeClient,
  type ChatToolInvocation,
  type PageDetail,
} from "@/src/client";
import { useChatRuntime, type ProposalDecision } from "@/store/useChatRuntime";
import { usePages } from "@/store/usePages";

const PREVIEW_CHANGED_LINE_LIMIT = 24;

export interface ContentDiffProposal {
  pageId: string;
  title: string;
  baseUpdated: string;
  prevBody: string;
  newBody: string;
  allowDropCards?: boolean;
}

export interface PageDiffApplyApi {
  getPage: (id: string) => Promise<PageDetail>;
  updatePage: (id: string, patch: { body: string }) => Promise<{ updated?: string } | void | unknown>;
  syncEditor?: (pageId: string, body: string) => Promise<void> | void;
  isEditorDirty?: (pageId: string) => boolean;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
}

export function parseContentDiffProposal(result: unknown): ContentDiffProposal | null {
  const r = asRecord(result);
  if (
    !r ||
    r.proposal !== true ||
    r.kind !== "contentDiff" ||
    typeof r.pageId !== "string" ||
    typeof r.baseUpdated !== "string" ||
    typeof r.prevBody !== "string" ||
    typeof r.newBody !== "string"
  ) {
    return null;
  }
  return {
    pageId: r.pageId,
    title: typeof r.title === "string" ? r.title : "",
    baseUpdated: r.baseUpdated,
    prevBody: r.prevBody,
    newBody: r.newBody,
    allowDropCards: r.allowDropCards === true,
  };
}

async function defaultSyncEditor(pageId: string, body: string): Promise<void> {
  if (usePages.getState().currentId === pageId) {
    editorRemote.setBody?.(body, { force: true });
  }
  await usePages.getState().refresh();
}

/** Verifies editor clean & page not modified since proposal creation, then writes `newBody`. */
export async function applyContentDiffProposal(
  proposal: ContentDiffProposal,
  api: PageDiffApplyApi
): Promise<{ updated?: string }> {
  if (api.isEditorDirty?.(proposal.pageId)) {
    throw new Error(
      "Trang đang có thay đổi chưa lưu trong trình soạn thảo — hãy đợi lưu xong rồi thử lại."
    );
  }
  const latest = await api.getPage(proposal.pageId);
  if (latest.meta.updated !== proposal.baseUpdated) {
    throw new Error("Trang đã được sửa sau khi AI đề xuất — hãy nhờ AI đọc lại trang.");
  }
  const saved = await api.updatePage(proposal.pageId, { body: proposal.newBody });
  await api.syncEditor?.(proposal.pageId, proposal.newBody);
  const updated = asRecord(saved)?.updated;
  return { updated: typeof updated === "string" ? updated : undefined };
}

/** Verifies page has not diverged after accept, then restores `prevBody` onto disk and editor. */
export async function undoContentDiffProposal(
  proposal: ContentDiffProposal,
  api: Pick<PageDiffApplyApi, "updatePage" | "syncEditor" | "isEditorDirty"> &
    Partial<Pick<PageDiffApplyApi, "getPage">>,
  appliedMeta?: { appliedUpdated?: string }
): Promise<void> {
  if (api.isEditorDirty?.(proposal.pageId)) {
    throw new Error(
      "Trang đang có thay đổi chưa lưu — không thể hoàn tác đè lên nội dung mới."
    );
  }
  if (api.getPage) {
    const latest = await api.getPage(proposal.pageId);
    const divergedByUpdated =
      typeof appliedMeta?.appliedUpdated === "string" &&
      appliedMeta.appliedUpdated.length > 0 &&
      latest.meta.updated !== appliedMeta.appliedUpdated;
    const divergedByBody = !appliedMeta?.appliedUpdated && latest.body !== proposal.newBody;
    if (divergedByUpdated || divergedByBody) {
      throw new Error("Trang đã bị sửa sau khi chấp nhận — không thể hoàn tác tự động.");
    }
  }
  await api.updatePage(proposal.pageId, { body: proposal.prevBody });
  await api.syncEditor?.(proposal.pageId, proposal.prevBody);
}

export async function executeContentDiffAccept(
  toolCallId: string,
  proposal: ContentDiffProposal
): Promise<{ ok: boolean; error?: string }> {
  const client = getMizeClient();
  const runtime = useChatRuntime.getState();
  try {
    const res = await applyContentDiffProposal(proposal, {
      getPage: client.getPage,
      updatePage: client.updatePage,
      syncEditor: defaultSyncEditor,
      isEditorDirty: (pid) => editorRemote.isDirty?.(pid) ?? false,
    });
    runtime.setProposalDecision(toolCallId, {
      status: "accepted",
      ...(res.updated ? { appliedUpdated: res.updated } : {}),
    });
    return { ok: true };
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : "Không thể áp dụng chỉnh sửa trang.",
    };
  }
}

export async function executeContentDiffUndo(
  toolCallId: string,
  proposal: ContentDiffProposal
): Promise<{ ok: boolean; error?: string }> {
  const client = getMizeClient();
  const runtime = useChatRuntime.getState();
  const prevDecision = runtime.proposalDecisions[toolCallId];
  try {
    await undoContentDiffProposal(
      proposal,
      {
        getPage: client.getPage,
        updatePage: client.updatePage,
        syncEditor: defaultSyncEditor,
        isEditorDirty: (pid) => editorRemote.isDirty?.(pid) ?? false,
      },
      { appliedUpdated: prevDecision?.appliedUpdated }
    );
    runtime.setProposalDecision(toolCallId, {
      status: "undone",
    });
    return { ok: true };
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : "Không thể hoàn tác chỉnh sửa trang.",
    };
  }
}

export interface ContentDiffProposalCardProps {
  invocation: ChatToolInvocation;
  pages: Record<string, PageMeta>;
  decision?: ProposalDecision;
  busy: boolean;
  onAccept: (proposal: ContentDiffProposal) => Promise<{ ok: boolean; error?: string }> | void;
  onReject: () => void;
  onUndo: (proposal: ContentDiffProposal) => Promise<{ ok: boolean; error?: string }> | void;
  onOpenPage: (pageId: string) => void;
}

export function ContentDiffProposalCard({
  invocation,
  pages,
  decision,
  busy,
  onAccept,
  onReject,
  onUndo,
  onOpenPage,
}: ContentDiffProposalCardProps) {
  const [expandedDiff, setExpandedDiff] = useState(true);
  const [showFullDiff, setShowFullDiff] = useState(false);
  const [inFlight, setInFlight] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  if (invocation.state !== "result") return null;
  const proposal = parseContentDiffProposal(invocation.result);
  if (!proposal) return null;

  const title = proposal.title.trim() || pages[proposal.pageId]?.title || proposal.pageId;
  const diffLines = computeLineDiff(proposal.prevBody, proposal.newBody);
  const stats = diffStats(diffLines);
  const changedLines = diffLines.filter((l) => l.kind !== "same");
  const hasMoreLines = changedLines.length > PREVIEW_CHANGED_LINE_LIMIT;
  const visibleChangedLines = showFullDiff
    ? changedLines
    : changedLines.slice(0, PREVIEW_CHANGED_LINE_LIMIT);

  const isPending = !decision;
  const isAccepted = decision?.status === "accepted";
  const isRejected = decision?.status === "rejected";
  const isUndone = decision?.status === "undone";
  const displayError = localError ?? decision?.error ?? null;

  const handleAccept = async () => {
    setLocalError(null);
    setInFlight(true);
    try {
      const res = await onAccept(proposal);
      if (res && !res.ok && res.error) {
        setLocalError(res.error);
      }
    } finally {
      setInFlight(false);
    }
  };

  const handleUndo = async () => {
    setLocalError(null);
    setInFlight(true);
    try {
      const res = await onUndo(proposal);
      if (res && !res.ok && res.error) {
        setLocalError(res.error);
      }
    } finally {
      setInFlight(false);
    }
  };

  return (
    <div
      role="group"
      aria-label="Đề xuất chỉnh sửa trang"
      className="rounded-lg border border-zinc-200/90 bg-[#fafaf8] p-3 text-xs dark:border-white/[0.09] dark:bg-[#19191d]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="inline-flex shrink-0 items-center gap-1 rounded border border-zinc-200/80 bg-white px-1.5 py-0.5 text-[10.5px] font-medium text-zinc-700 dark:border-white/[0.08] dark:bg-white/[0.05] dark:text-zinc-200">
            <FileText className="h-3 w-3 text-zinc-500 dark:text-zinc-400" strokeWidth={1.75} />
            <span>Đề xuất sửa trang</span>
          </span>
          {proposal.allowDropCards === true && (
            <span className="shrink-0 rounded border border-amber-300/80 bg-amber-50/90 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:border-amber-700/60 dark:bg-amber-950/40 dark:text-amber-200">
              Có gỡ thẻ trang con
            </span>
          )}
          <button
            type="button"
            onClick={() => onOpenPage(proposal.pageId)}
            className="inline-flex min-w-0 items-center gap-0.5 truncate font-semibold text-zinc-900 hover:text-zinc-950 hover:underline dark:text-zinc-100 dark:hover:text-white"
          >
            <span className="truncate">{title}</span>
            <ArrowUpRight className="h-3 w-3 shrink-0 opacity-60" />
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[10px] dark:bg-white/[0.07]">
            <span className="text-emerald-600 dark:text-emerald-400">+{stats.added}</span>{" "}
            <span className="text-red-600 dark:text-red-400">-{stats.removed}</span>
          </span>
          {changedLines.length > 0 && (
            <button
              type="button"
              onClick={() => setExpandedDiff((v) => !v)}
              className="font-medium text-zinc-600 hover:text-zinc-900 hover:underline dark:text-zinc-300 dark:hover:text-white"
            >
              {expandedDiff ? "Ẩn diff" : "Xem diff"}
            </button>
          )}
        </div>
      </div>

      {expandedDiff && (
        <div className="mt-2">
          {changedLines.length === 0 ? (
            <p className="rounded-md border border-zinc-200/70 bg-white px-2 py-1.5 text-[11px] text-zinc-500 dark:border-white/[0.08] dark:bg-[#101013] dark:text-zinc-400">
              Không có dòng nội dung thay đổi.
            </p>
          ) : (
            <div className="max-h-56 overflow-auto rounded-md border border-zinc-200/80 bg-white p-1.5 font-mono text-[11px] leading-relaxed dark:border-white/[0.08] dark:bg-[#101013]">
              {visibleChangedLines.map((l, idx) => (
                <div
                  key={idx}
                  className={
                    l.kind === "add"
                      ? "bg-emerald-500/15 px-1.5 text-emerald-800 dark:text-emerald-300"
                      : "bg-red-500/15 px-1.5 text-red-700 line-through dark:text-red-300"
                  }
                >
                  {l.kind === "add" ? "+ " : "- "}
                  {l.text || " "}
                </div>
              ))}
            </div>
          )}

          {hasMoreLines && (
            <button
              type="button"
              onClick={() => setShowFullDiff((v) => !v)}
              className="mt-1 text-[11px] font-medium text-zinc-600 hover:text-zinc-900 hover:underline dark:text-zinc-300 dark:hover:text-white"
            >
              {showFullDiff
                ? `Thu gọn (${PREVIEW_CHANGED_LINE_LIMIT} dòng đầu)`
                : `Xem đủ ${changedLines.length} dòng thay đổi`}
            </button>
          )}
        </div>
      )}

      {displayError && (
        <p role="alert" className="mt-2 text-[11px] text-red-600 dark:text-red-400">
          {displayError}
        </p>
      )}

      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-zinc-200/70 pt-2 dark:border-white/[0.07]">
        {isPending && (
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={busy || inFlight}
              onClick={() => void handleAccept()}
              className="inline-flex items-center gap-1 rounded-md bg-zinc-900 px-3 py-1 text-xs font-medium text-white transition hover:bg-zinc-800 disabled:opacity-45 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
            >
              <Check className="h-3 w-3" strokeWidth={2} />
              <span>{inFlight ? "Đang áp dụng…" : "Chấp nhận"}</span>
            </button>
            <button
              type="button"
              disabled={busy || inFlight}
              onClick={onReject}
              className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-white px-2.5 py-1 text-xs text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-45 dark:border-white/[0.1] dark:bg-transparent dark:text-zinc-300 dark:hover:bg-white/[0.06]"
            >
              <X className="h-3 w-3" strokeWidth={2} />
              <span>Từ chối</span>
            </button>
          </div>
        )}

        {isAccepted && (
          <>
            <span className="inline-flex items-center gap-1 rounded-md bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">
              <Check className="h-3 w-3" strokeWidth={2} />
              <span>Đã áp dụng</span>
            </span>
            <button
              type="button"
              disabled={busy || inFlight}
              onClick={() => void handleUndo()}
              className="inline-flex items-center gap-1 text-[11px] text-zinc-500 underline hover:text-zinc-800 disabled:opacity-45 dark:text-zinc-400 dark:hover:text-zinc-200"
            >
              <RotateCcw className="h-3 w-3" strokeWidth={1.75} />
              <span>Hoàn tác</span>
            </button>
          </>
        )}

        {isRejected && (
          <span className="text-[11px] text-zinc-400">Đã từ chối đề xuất</span>
        )}

        {isUndone && (
          <span className="text-[11px] text-zinc-400">Đã hoàn tác chỉnh sửa</span>
        )}
      </div>
    </div>
  );
}
