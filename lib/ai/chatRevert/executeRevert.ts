import { undoTaskToolResultDetailed, type TaskUndoApi } from "@/components/tasks/ChatTaskCard";
import { undoAppliedTaskPlanDetailed } from "@/components/tasks/TaskPlanProposalCard";
import type { TaskItem } from "@/src/client/MizeClient";
import type { AppliedPlanRecord, ProposalDecision } from "@/store/useChatRuntime";
import { asTaskItem, isMissingResourceError, stripCardLineCleanly } from "./helpers";
import type {
  RedoRevertStep,
  RevertExecutionDeps,
  RevertExecutionOutcome,
  RevertPlan,
  TaskMutationToolName,
} from "./types";

function snapshotLiveTasks(
  ids: readonly string[],
  taskApi: TaskUndoApi,
  fallbackMap: ReadonlyMap<string, TaskItem>
): TaskItem[] {
  const live = taskApi.getTasks?.() ?? [];
  const liveById = new Map(live.map((t) => [t.id, t]));
  const out: TaskItem[] = [];
  for (const id of ids) {
    const item = liveById.get(id) ?? fallbackMap.get(id);
    if (item) out.push(item);
  }
  return out;
}

function captureAfterTasksForMutation(
  toolName: TaskMutationToolName,
  result: Record<string, unknown>,
  taskApi: TaskUndoApi
): TaskItem[] {
  const fallback = new Map<string, TaskItem>();
  const single = asTaskItem(result.task);
  if (single) fallback.set(single.id, single);
  if (Array.isArray(result.updated)) {
    for (const u of result.updated) {
      const item = asTaskItem(u);
      if (item) fallback.set(item.id, item);
    }
  }
  if (toolName === "deleteTask") {
    return [];
  }
  if (toolName === "rescheduleTasks") {
    const prevIds = (Array.isArray(result.prevTasks) ? result.prevTasks : [])
      .map(asTaskItem)
      .filter((t): t is TaskItem => t !== null)
      .map((t) => t.id);
    const ids = fallback.size > 0 ? Array.from(fallback.keys()) : prevIds;
    return snapshotLiveTasks(ids, taskApi, fallback);
  }
  const id =
    single?.id ??
    asTaskItem(result.prevTask)?.id ??
    (typeof result.id === "string" ? result.id : undefined);
  return id ? snapshotLiveTasks([id], taskApi, fallback) : [];
}

function captureAfterTasksForPlan(
  records: AppliedPlanRecord[],
  taskApi: TaskUndoApi
): Record<string, TaskItem> {
  const live = taskApi.getTasks?.() ?? [];
  const liveById = new Map(live.map((t) => [t.id, t]));
  const out: Record<string, TaskItem> = {};
  for (const rec of records) {
    if (rec.op === "create" && rec.createdTask) {
      out[rec.createdTask.id] = liveById.get(rec.createdTask.id) ?? rec.createdTask;
    } else if ((rec.op === "update" || rec.op === "complete") && rec.taskId) {
      const liveItem = liveById.get(rec.taskId) ?? rec.prevTask;
      if (liveItem) out[rec.taskId] = liveItem;
    }
  }
  return out;
}

/**
 * Executes all reversible actions in `plan` in reverse chronological (LIFO) order.
 */
export async function executeRevertPlan(
  plan: RevertPlan,
  deps: RevertExecutionDeps
): Promise<RevertExecutionOutcome> {
  await deps.flushEditorSave?.();

  const appliedToolCallIds: string[] = [];
  const proposalUndoUpdates: Record<string, ProposalDecision> = {};
  const redoSteps: RedoRevertStep[] = [];
  const warnings: string[] = [];
  const deletedOrTrashedPageIds = new Set<string>();
  let pendingSelectPage: { shouldSelect: boolean; pageId: string | null } = {
    shouldSelect: false,
    pageId: null,
  };
  const effectiveCurrentPageId = () =>
    pendingSelectPage.shouldSelect ? pendingSelectPage.pageId : deps.getCurrentPageId();
  let touchedPages = false;
  let touchedTasks = false;
  let cleanedAssetsCount = 0;

  for (let i = plan.actions.length - 1; i >= 0; i -= 1) {
    const action = plan.actions[i];

    switch (action.kind) {
      case "page_body": {
        try {
          const curPage = await deps.pagesClient.getPage(action.pageId);
          await deps.pagesClient.updatePage(action.pageId, { body: action.prevBody });
          if (action.pageId === deps.getCurrentPageId()) {
            deps.syncEditorBody(action.pageId, action.prevBody);
          }
          touchedPages = true;
          appliedToolCallIds.push(action.toolCallId);
          if (action.isProposal) {
            proposalUndoUpdates[action.toolCallId] = { status: "undone" };
          }
          redoSteps.push({
            kind: "page_body",
            pageId: action.pageId,
            afterBody: curPage.body,
            toolCallId: action.toolCallId,
            isProposal: action.isProposal,
          });
        } catch (e) {
          if (isMissingResourceError(e)) {
            warnings.push(
              `Bỏ qua nội dung trang “${action.pageTitle ?? action.pageId}” vì trang không còn tồn tại.`
            );
          } else {
            throw e;
          }
        }
        break;
      }

      case "page_asset": {
        try {
          const res = await deps.mediaClient.deleteUnusedMedia([
            { pageId: action.pageId, fileName: action.fileName },
          ]);
          if (res?.deletedCount > 0) {
            cleanedAssetsCount += res.deletedCount;
          }
          appliedToolCallIds.push(action.toolCallId);
        } catch {
          // Best-effort asset cleanup; page may already be in trash or deleted.
        }
        break;
      }

      case "page_created": {
        let pageDeleted = false;
        try {
          const fallbackParent =
            action.parentId !== "root" && deps.getPagesMap()[action.parentId]
              ? action.parentId
              : null;
          const willSwitchFromCurrent = effectiveCurrentPageId() === action.pageId;
          await deps.pagesClient.deletePage(action.pageId, false);
          deletedOrTrashedPageIds.add(action.pageId);
          if (willSwitchFromCurrent) {
            pendingSelectPage = { shouldSelect: true, pageId: fallbackParent };
          }
          pageDeleted = true;
          touchedPages = true;
        } catch (e) {
          if (isMissingResourceError(e)) {
            warnings.push(`Bỏ qua trang “${action.pageTitle}” vì đã bị xóa trước đó.`);
          } else {
            throw e;
          }
        }

        let hadParentCard = false;
        if (action.parentId !== "root" && action.toolName !== "savePageAsTemplate") {
          try {
            const parentDetail = await deps.pagesClient.getPage(action.parentId);
            const { nextBody, removed } = stripCardLineCleanly(
              parentDetail.body,
              action.pageId
            );
            if (removed) {
              hadParentCard = true;
              await deps.pagesClient.updatePage(action.parentId, { body: nextBody });
              if (action.parentId === deps.getCurrentPageId()) {
                deps.syncEditorBody(action.parentId, nextBody);
              }
              touchedPages = true;
            }
          } catch (e) {
            if (!isMissingResourceError(e)) {
              throw e;
            }
          }
        }

        appliedToolCallIds.push(action.toolCallId);
        if (pageDeleted || hadParentCard) {
          redoSteps.push({
            kind: "page_created",
            toolCallId: action.toolCallId,
            pageId: action.pageId,
            pageTitle: action.pageTitle,
            parentId: action.parentId,
            hadParentCard,
          });
        }
        break;
      }

      case "page_renamed": {
        try {
          await deps.pagesClient.updatePage(action.pageId, {
            title: action.prevTitle,
            ...(action.renameFolder ? { renameFolder: true } : {}),
          });
          if (action.pageId === deps.getCurrentPageId()) {
            deps.syncEditorTitle(action.pageId, action.prevTitle);
          }
          touchedPages = true;
          appliedToolCallIds.push(action.toolCallId);
          redoSteps.push({
            kind: "page_renamed",
            toolCallId: action.toolCallId,
            pageId: action.pageId,
            nextTitle: action.nextTitle,
            renameFolder: action.renameFolder,
          });
        } catch (e) {
          if (isMissingResourceError(e)) {
            warnings.push(
              `Bỏ qua đổi tên trang “${action.nextTitle}” vì trang không còn tồn tại.`
            );
          } else {
            throw e;
          }
        }
        break;
      }

      case "page_moved": {
        try {
          await deps.pagesClient.updatePage(action.pageId, {
            parentId: action.prevParentId,
          });
          touchedPages = true;
          appliedToolCallIds.push(action.toolCallId);
          redoSteps.push({
            kind: "page_moved",
            toolCallId: action.toolCallId,
            pageId: action.pageId,
            nextParentId: action.nextParentId,
          });
        } catch (e) {
          if (isMissingResourceError(e)) {
            warnings.push(
              `Bỏ qua di chuyển trang “${action.pageTitle ?? action.pageId}” vì trang hoặc trang đích không còn tồn tại.`
            );
          } else {
            throw e;
          }
        }
        break;
      }

      case "page_trashed": {
        try {
          await deps.pagesClient.restorePage(action.pageId);
          deletedOrTrashedPageIds.delete(action.pageId);
          touchedPages = true;
          appliedToolCallIds.push(action.toolCallId);
          redoSteps.push({
            kind: "page_trashed",
            toolCallId: action.toolCallId,
            pageId: action.pageId,
          });
        } catch (e) {
          if (isMissingResourceError(e)) {
            warnings.push(
              `Bỏ qua khôi phục trang “${action.pageTitle ?? action.pageId}” vì không còn trong thùng rác.`
            );
          } else {
            throw e;
          }
        }
        break;
      }

      case "page_restored": {
        try {
          const willSwitchFromCurrent = effectiveCurrentPageId() === action.pageId;
          await deps.pagesClient.deletePage(action.pageId, false);
          deletedOrTrashedPageIds.add(action.pageId);
          if (willSwitchFromCurrent) {
            pendingSelectPage = { shouldSelect: true, pageId: null };
          }
          touchedPages = true;
          appliedToolCallIds.push(action.toolCallId);
          redoSteps.push({
            kind: "page_restored",
            toolCallId: action.toolCallId,
            pageId: action.pageId,
          });
        } catch (e) {
          if (isMissingResourceError(e)) {
            warnings.push(
              `Bỏ qua đưa trang “${action.pageTitle ?? action.pageId}” lại thùng rác vì trang đã bị xóa.`
            );
          } else {
            throw e;
          }
        }
        break;
      }

      case "task_mutation": {
        const afterTasks = captureAfterTasksForMutation(
          action.toolName,
          action.result,
          deps.taskApi
        );
        try {
          const res = await undoTaskToolResultDetailed(
            action.toolName,
            action.result,
            deps.taskApi,
            { continueOnMissing: true }
          );
          const succeededIds = res.succeededTaskIds ?? [];
          const hasPartialOrFullSuccess =
            action.toolName === "rescheduleTasks" ? succeededIds.length > 0 : res.ok;

          if (!hasPartialOrFullSuccess) {
            const lastErr = deps.taskApi.getLastError?.();
            if (lastErr && !isMissingResourceError(lastErr)) {
              throw new Error(lastErr);
            }
            warnings.push(`Bỏ qua thao tác công việc (${action.label}) vì không còn tồn tại.`);
            break;
          }

          const filteredAfterTasks =
            action.toolName === "rescheduleTasks"
              ? (() => {
                  const okSet = new Set(succeededIds);
                  return afterTasks.filter((t) => okSet.has(t.id));
                })()
              : afterTasks;

          if (res.skippedCount && res.skippedCount > 0) {
            warnings.push(
              `Đã hoàn tác một phần (${action.label}); ${res.skippedCount} mục không còn tồn tại đã được bỏ qua.`
            );
          }

          touchedTasks = true;
          appliedToolCallIds.push(action.toolCallId);
          redoSteps.push({
            kind: "task_mutation",
            toolCallId: action.toolCallId,
            toolName: action.toolName,
            result: action.result,
            afterTasks: filteredAfterTasks,
            ...(res.recreatedTaskId ? { recreatedTaskId: res.recreatedTaskId } : {}),
          });
        } catch (e) {
          if (isMissingResourceError(e)) {
            warnings.push(`Bỏ qua công việc (${action.label}) vì không còn tồn tại.`);
          } else {
            throw e;
          }
        }
        break;
      }

      case "task_plan": {
        const afterTasks = captureAfterTasksForPlan(action.appliedRecords, deps.taskApi);
        try {
          const res = await undoAppliedTaskPlanDetailed(
            action.appliedRecords,
            deps.taskApi,
            { continueOnMissing: true }
          );
          if (res.succeededRecordIndices.length === 0) {
            const lastErr = deps.taskApi.getLastError?.();
            if (lastErr && !isMissingResourceError(lastErr)) {
              throw new Error(lastErr);
            }
            warnings.push(
              `Bỏ qua kế hoạch “${action.summary}” vì các công việc không còn tồn tại.`
            );
            break;
          }

          const sortedIndices = [...res.succeededRecordIndices].sort((a, b) => a - b);
          const revertedRecords: AppliedPlanRecord[] = [];
          const remappedRecreated: Record<number, string> = {};
          for (let newIdx = 0; newIdx < sortedIndices.length; newIdx += 1) {
            const oldIdx = sortedIndices[newIdx];
            revertedRecords.push(action.appliedRecords[oldIdx]);
            if (res.recreatedByRecordIndex[oldIdx]) {
              remappedRecreated[newIdx] = res.recreatedByRecordIndex[oldIdx];
            }
          }

          if (res.skippedCount > 0) {
            warnings.push(
              `Đã hoàn tác một phần kế hoạch “${action.summary}” (${res.skippedCount} mục không còn tồn tại đã được bỏ qua).`
            );
          }

          touchedTasks = true;
          appliedToolCallIds.push(action.toolCallId);
          proposalUndoUpdates[action.toolCallId] = {
            status: "undone",
            appliedCount: action.appliedRecords.length,
          };
          redoSteps.push({
            kind: "task_plan",
            toolCallId: action.toolCallId,
            appliedRecords: revertedRecords,
            prevDecision: action.prevDecision,
            recreatedByRecordIndex: remappedRecreated,
            afterTasks,
          });
        } catch (e) {
          if (isMissingResourceError(e)) {
            warnings.push(`Một số công việc trong “${action.summary}” đã bị xóa trước đó.`);
          } else {
            throw e;
          }
        }
        break;
      }
    }
  }

  if (pendingSelectPage.shouldSelect) {
    const target =
      pendingSelectPage.pageId && !deletedOrTrashedPageIds.has(pendingSelectPage.pageId)
        ? pendingSelectPage.pageId
        : null;
    deps.selectPage(target);
  }

  return {
    appliedToolCallIds: Array.from(new Set(appliedToolCallIds)),
    proposalUndoUpdates,
    redoSteps,
    warnings,
    touchedPages,
    touchedTasks,
    cleanedAssetsCount,
  };
}
