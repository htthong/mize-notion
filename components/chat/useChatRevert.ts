"use client";

import { useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import {
  computeRevertPlan,
  detectManuallyEditedPages,
  executeRedoRevert,
  executeRevertPlan,
  patchMessagesAfterRedo,
  revertPlanSignature,
  type RedoExecutionOutcome,
  type RevertExecutionDeps,
  type RevertPlan,
} from "@/lib/ai/chat-revert";
import { editorRemote } from "@/lib/editor/editorRemote";
import { getMizeClient, type ChatSessionSummary, type ChatUiMessage } from "@/src/client";
import {
  isSessionBusy,
  useChatRuntime,
  type ProposalDecision,
  type RevertBackup,
} from "@/store/useChatRuntime";
import { useNotifications } from "@/store/useNotifications";
import { usePages } from "@/store/usePages";
import { useTasks } from "@/store/useTasks";

export interface PendingRevertState {
  messageId: string;
  plan: RevertPlan;
  manuallyEditedPages: string[];
}

interface UseChatRevertParams {
  activeSessionIdRef: MutableRefObject<string>;
  activeSessionContextRef: MutableRefObject<string>;
  effectivePageIdRef: MutableRefObject<string | null>;
  messagesRef: MutableRefObject<ChatUiMessage[]>;
  messages: ChatUiMessage[];
  undone: Set<string>;
  proposalDecisions: Record<string, ProposalDecision>;
  revertBackup: RevertBackup | null;
  refresh: (q?: string) => Promise<void>;
  select: (id: string | null) => void;
  textareaRef: MutableRefObject<HTMLTextAreaElement | null>;
  setOpError: (msg: string | null) => void;
  setPendingQuote: (quote: string | null) => void;
  setSessions: Dispatch<SetStateAction<ChatSessionSummary[]>>;
}

/** Coordinates multi-step message + mutation revert and redo for an active chat session. */
export function useChatRevert({
  activeSessionIdRef,
  activeSessionContextRef,
  effectivePageIdRef,
  messagesRef,
  messages,
  undone,
  proposalDecisions,
  revertBackup,
  refresh,
  select,
  textareaRef,
  setOpError,
  setPendingQuote,
  setSessions,
}: UseChatRevertParams) {
  const [pendingRevert, setPendingRevert] = useState<PendingRevertState | null>(null);
  const [revertingPages, setRevertingPages] = useState(false);

  const buildRevertDeps = (): RevertExecutionDeps => {
    const client = getMizeClient();
    const taskStore = useTasks.getState();
    return {
      pagesClient: client,
      mediaClient: client,
      taskApi: {
        createTask: taskStore.createTask,
        updateTask: taskStore.updateTask,
        toggleTask: taskStore.toggleTask,
        deleteTask: taskStore.deleteTask,
        getTasks: () => useTasks.getState().tasks,
        getLastError: () => useTasks.getState().error,
      },
      getCurrentPageId: () => usePages.getState().currentId,
      selectPage: (id) => select(id),
      getPagesMap: () => usePages.getState().pages,
      syncEditorBody: (pageId, body) => {
        if (pageId === usePages.getState().currentId) {
          editorRemote.setBody?.(body, { force: true });
        }
      },
      syncEditorTitle: (pageId, title) => {
        if (pageId === usePages.getState().currentId) {
          editorRemote.setTitle?.(title);
        }
      },
      flushEditorSave: () => editorRemote.flushSave?.() ?? Promise.resolve(),
    };
  };

  function detectAndAttachManualEdits(messageId: string, plan: RevertPlan) {
    void detectManuallyEditedPages(plan, getMizeClient().getPage)
      .then((edited) => {
        if (edited.length === 0) return;
        setPendingRevert((cur) =>
          cur && cur.messageId === messageId
            ? { ...cur, manuallyEditedPages: edited }
            : cur
        );
      })
      .catch((err) => {
        // Best-effort advisory check for manual edits after AI changes
        console.warn("[chat-revert] Failed to detect manually edited pages:", err);
      });
  }

  async function executeRevert(
    targetMessageId: string,
    restoreChanges: boolean,
    confirmedSignature?: string
  ) {
    const sid = activeSessionIdRef.current;
    const ctx = activeSessionContextRef.current || effectivePageIdRef.current || "__none__";
    const runtime = useChatRuntime.getState();
    if (isSessionBusy(runtime.sessions[sid])) {
      runtime.stopSession(sid);
    }
    await runtime.waitForSessionEffects(sid);

    const latestMsgs = useChatRuntime.getState().sessions[sid]?.messages ?? messagesRef.current;
    const targetIdx = latestMsgs.findIndex((m) => m.id === targetMessageId);
    if (targetIdx < 0) {
      setPendingRevert(null);
      return;
    }
    const latestUndone = new Set(Object.keys(useChatRuntime.getState().undoneToolCallIds));
    const latestDecisions = useChatRuntime.getState().proposalDecisions;
    const freshPlan = computeRevertPlan(
      latestMsgs,
      targetIdx,
      latestUndone,
      latestDecisions
    );
    if (!freshPlan) {
      setPendingRevert(null);
      return;
    }
    const freshSignature = revertPlanSignature(freshPlan);
    if (
      (!restoreChanges && confirmedSignature === undefined && freshPlan.hasMutations) ||
      (restoreChanges && confirmedSignature !== undefined && freshSignature !== confirmedSignature)
    ) {
      setPendingRevert({ messageId: targetMessageId, plan: freshPlan, manuallyEditedPages: [] });
      detectAndAttachManualEdits(targetMessageId, freshPlan);
      return;
    }

    const previousMessages = [...latestMsgs];
    const prevProposalDecisions: Record<string, ProposalDecision> = {};
    for (const act of freshPlan.actions) {
      if (
        (act.kind === "task_plan" || (act.kind === "page_body" && act.isProposal)) &&
        latestDecisions[act.toolCallId]
      ) {
        prevProposalDecisions[act.toolCallId] = latestDecisions[act.toolCallId];
      }
    }

    let redoSteps: Awaited<ReturnType<typeof executeRevertPlan>>["redoSteps"] = [];
    let revertedToolCallIds: string[] = [];
    let warnings: string[] = [];
    let cleanedAssetsCount = 0;

    if (restoreChanges && freshPlan.hasMutations) {
      setRevertingPages(true);
      try {
        const outcome = await executeRevertPlan(freshPlan, buildRevertDeps());
        const rt = useChatRuntime.getState();
        rt.markToolsUndone(outcome.appliedToolCallIds);
        for (const [tcId, dec] of Object.entries(outcome.proposalUndoUpdates)) {
          rt.setProposalDecision(tcId, dec);
        }
        redoSteps = outcome.redoSteps;
        revertedToolCallIds = outcome.appliedToolCallIds;
        warnings = outcome.warnings;
        cleanedAssetsCount = outcome.cleanedAssetsCount;

        if (outcome.touchedPages) {
          await refresh();
        }
        if (outcome.touchedTasks) {
          await useTasks.getState().refresh();
          void useNotifications.getState().refresh();
        }
      } catch (e) {
        setOpError(e instanceof Error ? e.message : "Không thể hoàn tác thay đổi của AI.");
        setRevertingPages(false);
        return;
      }
      setRevertingPages(false);
    }

    setPendingRevert(null);
    if (!useChatRuntime.getState().sessions[sid]) {
      return;
    }
    if (activeSessionIdRef.current === sid) {
      setPendingQuote(null);
    }
    const summary = await useChatRuntime
      .getState()
      .revertSession(sid, ctx, freshPlan.keptMessages, freshPlan.restoredInput);

    if (!summary && freshPlan.keptMessages.length === 0) {
      setSessions((prev) => prev.filter((s) => s.id !== sid));
    }
    useChatRuntime.getState().setRevertBackup({
      sessionId: sid,
      contextKey: ctx,
      previousMessages,
      ...(redoSteps.length > 0 ? { redoSteps } : {}),
      ...(revertedToolCallIds.length > 0 ? { revertedToolCallIds } : {}),
      ...(Object.keys(prevProposalDecisions).length > 0 ? { prevProposalDecisions } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(cleanedAssetsCount > 0 ? { cleanedAssetsCount } : {}),
    });

    if (activeSessionIdRef.current === sid) {
      window.setTimeout(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.style.height = "auto";
          el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
        }
      }, 20);
    }
  }

  function handleRequestRevert(targetIndex: number) {
    const target = messages[targetIndex];
    if (!target) return;
    const plan = computeRevertPlan(messages, targetIndex, undone, proposalDecisions);
    if (!plan) return;
    if (plan.hasMutations) {
      setPendingRevert({ messageId: target.id, plan, manuallyEditedPages: [] });
      detectAndAttachManualEdits(target.id, plan);
      return;
    }
    void executeRevert(target.id, false);
  }

  async function undoChatRevert() {
    const backup = revertBackup;
    if (!backup) return;
    let redoOut: RedoExecutionOutcome | null = null;
    if (backup.redoSteps && backup.redoSteps.length > 0) {
      setRevertingPages(true);
      try {
        redoOut = await executeRedoRevert(backup.redoSteps, buildRevertDeps());
        const rt = useChatRuntime.getState();
        rt.unmarkToolsUndone(redoOut.unmarkToolCallIds);
        for (const [tcId, prevDec] of Object.entries(backup.prevProposalDecisions ?? {})) {
          rt.setProposalDecision(
            tcId,
            redoOut.restoredProposalDecisions[tcId] ?? prevDec
          );
        }
        for (const [tcId, nextDec] of Object.entries(redoOut.restoredProposalDecisions)) {
          if (!backup.prevProposalDecisions?.[tcId]) {
            rt.setProposalDecision(tcId, nextDec);
          }
        }
        if (redoOut.touchedPages) {
          await refresh();
        }
        if (redoOut.touchedTasks) {
          await useTasks.getState().refresh();
          void useNotifications.getState().refresh();
        }
        if (redoOut.warnings.length > 0) {
          setOpError(redoOut.warnings[0]);
        } else if ((backup.cleanedAssetsCount ?? 0) > 0) {
          setOpError(
            `Đã khôi phục nội dung, nhưng ${backup.cleanedAssetsCount} ảnh tài liệu đã bị dọn trước đó cần chèn lại nếu cần.`
          );
        }
      } catch (e) {
        setOpError(e instanceof Error ? e.message : "Không thể khôi phục thay đổi.");
        setRevertingPages(false);
        return;
      }
      setRevertingPages(false);
    }
    const nextMessages = redoOut
      ? patchMessagesAfterRedo(backup.previousMessages, redoOut)
      : backup.previousMessages;
    await useChatRuntime
      .getState()
      .revertSession(backup.sessionId, backup.contextKey, nextMessages, "");
    useChatRuntime.getState().clearRevertBackup(backup.sessionId);
    if (textareaRef.current) textareaRef.current.style.height = "";
  }

  return {
    pendingRevert,
    setPendingRevert,
    revertingPages,
    executeRevert,
    handleRequestRevert,
    undoChatRevert,
  };
}
