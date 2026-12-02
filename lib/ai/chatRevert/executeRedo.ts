import { buildTaskRestorePatch } from "@/components/tasks/ChatTaskCard";
import { formatPageLinkLine } from "@/lib/pages/pagecard";
import type { ChatUiMessage, TaskItem, TaskRepeat } from "@/src/client/MizeClient";
import type { AppliedPlanRecord, ProposalDecision } from "@/store/useChatRuntime";
import { asRecord, asTaskItem, isMissingResourceError } from "./helpers";
import type {
  RedoExecutionOutcome,
  RedoRevertStep,
  RevertExecutionDeps,
} from "./types";

function toCreateTaskInput(task: TaskItem) {
  return {
    title: task.title,
    dueDate: task.dueDate,
    dueTime: task.dueTime,
    reminderAt: task.reminderAt,
    ...(task.repeat ? { repeat: task.repeat as TaskRepeat } : {}),
    pageId: task.pageId,
    notes: task.notes,
  };
}

/**
 * Replays previously reverted steps in chronological (FIFO) order when the user clicks "Khôi phục".
 */
export async function executeRedoRevert(
  redoSteps: readonly RedoRevertStep[],
  deps: RevertExecutionDeps
): Promise<RedoExecutionOutcome> {
  await deps.flushEditorSave?.();

  const unmarkToolCallIds: string[] = [];
  const restoredProposalDecisions: Record<string, ProposalDecision> = {};
  const warnings: string[] = [];
  const taskIdMap = new Map<string, string>();
  const spawnedTaskByToolCallId: Record<string, TaskItem> = {};
  let pendingSelectNull = false;
  let touchedPages = false;
  let touchedTasks = false;

  const resolveTaskId = (id: string) => taskIdMap.get(id) ?? id;

  // `redoSteps` were pushed during LIFO execution, so reverse iteration restores FIFO order.
  for (let i = redoSteps.length - 1; i >= 0; i -= 1) {
    const step = redoSteps[i];

    switch (step.kind) {
      case "page_body": {
        try {
          const saved = await deps.pagesClient.updatePage(step.pageId, {
            body: step.afterBody,
          });
          if (step.pageId === deps.getCurrentPageId()) {
            deps.syncEditorBody(step.pageId, step.afterBody);
          }
          touchedPages = true;
          unmarkToolCallIds.push(step.toolCallId);
          if (step.isProposal) {
            restoredProposalDecisions[step.toolCallId] = {
              status: "accepted",
              ...(typeof saved?.updated === "string" && saved.updated
                ? { appliedUpdated: saved.updated }
                : {}),
            };
          }
        } catch (e) {
          if (isMissingResourceError(e)) {
            warnings.push(`Không thể khôi phục nội dung trang ${step.pageId} vì không còn tồn tại.`);
          } else {
            throw e;
          }
        }
        break;
      }

      case "page_created": {
        try {
          const meta = await deps.pagesClient.restorePage(step.pageId);
          touchedPages = true;
          unmarkToolCallIds.push(step.toolCallId);
          if (step.hadParentCard && step.parentId !== "root") {
            try {
              const parentDetail = await deps.pagesClient.getPage(step.parentId);
              if (!parentDetail.body.includes(`[[page:${step.pageId}|`)) {
                const linkLine = formatPageLinkLine(
                  step.pageId,
                  meta?.title || step.pageTitle
                );
                const base = parentDetail.body.replace(/\s+$/, "");
                const nextBody = base ? `${base}\n\n${linkLine}\n` : `${linkLine}\n`;
                await deps.pagesClient.updatePage(step.parentId, { body: nextBody });
                if (step.parentId === deps.getCurrentPageId()) {
                  deps.syncEditorBody(step.parentId, nextBody);
                }
              }
            } catch (e) {
              if (!isMissingResourceError(e)) {
                throw e;
              }
            }
          }
        } catch (e) {
          if (isMissingResourceError(e)) {
            warnings.push(`Không thể khôi phục trang “${step.pageTitle}” vì không còn trong thùng rác.`);
          } else {
            throw e;
          }
        }
        break;
      }

      case "page_renamed": {
        try {
          await deps.pagesClient.updatePage(step.pageId, {
            title: step.nextTitle,
            ...(step.renameFolder ? { renameFolder: true } : {}),
          });
          if (step.pageId === deps.getCurrentPageId()) {
            deps.syncEditorTitle(step.pageId, step.nextTitle);
          }
          touchedPages = true;
          unmarkToolCallIds.push(step.toolCallId);
        } catch (e) {
          if (isMissingResourceError(e)) {
            warnings.push(`Không thể khôi phục tên trang “${step.nextTitle}”.`);
          } else {
            throw e;
          }
        }
        break;
      }

      case "page_moved": {
        try {
          await deps.pagesClient.updatePage(step.pageId, {
            parentId: step.nextParentId,
          });
          touchedPages = true;
          unmarkToolCallIds.push(step.toolCallId);
        } catch (e) {
          if (isMissingResourceError(e)) {
            warnings.push(`Không thể khôi phục vị trí trang ${step.pageId}.`);
          } else {
            throw e;
          }
        }
        break;
      }

      case "page_trashed": {
        try {
          const willSwitchFromCurrent =
            !pendingSelectNull && deps.getCurrentPageId() === step.pageId;
          await deps.pagesClient.deletePage(step.pageId, false);
          if (willSwitchFromCurrent) {
            pendingSelectNull = true;
          }
          touchedPages = true;
          unmarkToolCallIds.push(step.toolCallId);
        } catch (e) {
          if (isMissingResourceError(e)) {
            warnings.push(`Trang ${step.pageId} đã bị xóa trước đó.`);
          } else {
            throw e;
          }
        }
        break;
      }

      case "page_restored": {
        try {
          await deps.pagesClient.restorePage(step.pageId);
          touchedPages = true;
          unmarkToolCallIds.push(step.toolCallId);
        } catch (e) {
          if (isMissingResourceError(e)) {
            warnings.push(`Không thể khôi phục trạng thái trang ${step.pageId}.`);
          } else {
            throw e;
          }
        }
        break;
      }

      case "task_mutation": {
        try {
          if (step.toolName === "createTask") {
            const orig = step.afterTasks[0] ?? asTaskItem(step.result.task);
            if (orig) {
              const recreated = await deps.taskApi.createTask(toCreateTaskInput(orig));
              if (recreated) {
                taskIdMap.set(orig.id, recreated.id);
                if (orig.status === "done") {
                  await deps.taskApi.updateTask(recreated.id, { status: "done" });
                }
                touchedTasks = true;
                unmarkToolCallIds.push(step.toolCallId);
              }
            }
          } else if (step.toolName === "updateTask") {
            const targetState = step.afterTasks[0] ?? asTaskItem(step.result.task);
            const prevTask = asTaskItem(step.result.prevTask);
            if (targetState) {
              const targetId = resolveTaskId(targetState.id);
              const prevSpawned = asTaskItem(step.result.spawnedTask);
              let updated: TaskItem | null = null;
              if (prevSpawned && targetState.status === "done" && prevTask?.status === "todo") {
                const patchNoStatus = buildTaskRestorePatch(targetState);
                delete patchNoStatus.status;
                updated = await deps.taskApi.updateTask(targetId, patchNoStatus);
                if (updated) {
                  const beforeIds = deps.taskApi.getTasks
                    ? new Set(deps.taskApi.getTasks().map((t) => t.id))
                    : null;
                  updated = await deps.taskApi.toggleTask(targetId, true);
                  if (beforeIds && updated && deps.taskApi.getTasks) {
                    const matchTitle = targetState.title || prevTask.title;
                    const matchRepeat = targetState.repeat ?? prevTask.repeat;
                    const newSpawned = deps.taskApi.getTasks().find(
                      (t) =>
                        !beforeIds.has(t.id) &&
                        t.id !== updated!.id &&
                        t.status === "todo" &&
                        t.title === matchTitle &&
                        (!matchRepeat || t.repeat === matchRepeat)
                    );
                    if (newSpawned) {
                      spawnedTaskByToolCallId[step.toolCallId] = newSpawned;
                      taskIdMap.set(prevSpawned.id, newSpawned.id);
                    }
                  }
                }
              } else {
                updated = await deps.taskApi.updateTask(
                  targetId,
                  buildTaskRestorePatch(targetState)
                );
              }
              if (updated) {
                touchedTasks = true;
                unmarkToolCallIds.push(step.toolCallId);
              } else {
                warnings.push(
                  `Không thể khôi phục công việc “${targetState.title}” vì không còn tồn tại.`
                );
              }
            }
          } else if (step.toolName === "completeTask") {
            const orig = step.afterTasks[0] ?? asTaskItem(step.result.task);
            const prevTask = asTaskItem(step.result.prevTask);
            const prevSpawned = asTaskItem(step.result.spawnedTask);
            const id = orig?.id ?? prevTask?.id;
            const done = step.result.done !== false;
            if (id) {
              const trackSpawn =
                done && Boolean(orig?.repeat ?? prevTask?.repeat) && typeof deps.taskApi.getTasks === "function";
              const beforeIds = trackSpawn
                ? new Set(deps.taskApi.getTasks!().map((t) => t.id))
                : null;
              const toggled = await deps.taskApi.toggleTask(resolveTaskId(id), done);
              if (toggled) {
                if (beforeIds && deps.taskApi.getTasks) {
                  const matchTitle = prevTask?.title ?? orig?.title ?? toggled.title;
                  const matchRepeat = prevTask?.repeat ?? orig?.repeat ?? toggled.repeat;
                  const newSpawned = deps.taskApi.getTasks().find(
                    (t) =>
                      !beforeIds.has(t.id) &&
                      t.id !== toggled.id &&
                      t.status === "todo" &&
                      t.title === matchTitle &&
                      (!matchRepeat || t.repeat === matchRepeat)
                  );
                  if (newSpawned) {
                    spawnedTaskByToolCallId[step.toolCallId] = newSpawned;
                    if (prevSpawned) {
                      taskIdMap.set(prevSpawned.id, newSpawned.id);
                    }
                  }
                }
                touchedTasks = true;
                unmarkToolCallIds.push(step.toolCallId);
              } else {
                warnings.push(
                  `Không thể khôi phục trạng thái công việc “${orig?.title ?? prevTask?.title ?? id}” vì không còn tồn tại.`
                );
              }
            }
          } else if (step.toolName === "rescheduleTasks") {
            const targets =
              step.afterTasks.length > 0
                ? step.afterTasks
                : (Array.isArray(step.result.updated) ? step.result.updated : [])
                    .map(asTaskItem)
                    .filter((t): t is TaskItem => t !== null);
            let updatedCount = 0;
            for (const t of targets) {
              const updated = await deps.taskApi.updateTask(
                resolveTaskId(t.id),
                buildTaskRestorePatch(t)
              );
              if (updated) updatedCount += 1;
            }
            if (updatedCount > 0) {
              touchedTasks = true;
              unmarkToolCallIds.push(step.toolCallId);
            }
            if (targets.length > 0 && updatedCount < targets.length) {
              warnings.push(
                `Một số công việc dời lịch (${targets.length - updatedCount}/${targets.length}) không còn tồn tại để khôi phục.`
              );
            }
          } else if (step.toolName === "deleteTask") {
            const targetId =
              step.recreatedTaskId ??
              (typeof step.result.id === "string"
                ? resolveTaskId(step.result.id)
                : asTaskItem(step.result.prevTask)?.id);
            if (targetId) {
              const deleted = await deps.taskApi.deleteTask(targetId);
              if (deleted) {
                touchedTasks = true;
                unmarkToolCallIds.push(step.toolCallId);
              } else {
                warnings.push("Công việc đã xóa trước đó không còn tồn tại để dọn lại.");
              }
            }
          }
        } catch (e) {
          if (isMissingResourceError(e)) {
            warnings.push(`Bỏ qua khôi phục công việc (${step.toolName}) vì không còn tồn tại.`);
          } else {
            throw e;
          }
        }
        break;
      }

      case "task_plan": {
        try {
          const newRecords: AppliedPlanRecord[] = [];
          let missingInPlan = 0;
          for (let idx = 0; idx < step.appliedRecords.length; idx += 1) {
            const rec = step.appliedRecords[idx];
            if (rec.op === "create" && rec.createdTask) {
              const state = step.afterTasks[rec.createdTask.id] ?? rec.createdTask;
              const created = await deps.taskApi.createTask(toCreateTaskInput(state));
              if (created) {
                taskIdMap.set(rec.createdTask.id, created.id);
                if (state.status === "done") {
                  await deps.taskApi.updateTask(created.id, { status: "done" });
                }
                newRecords.push({ op: "create", createdTask: created });
              }
            } else if (rec.op === "update" && rec.taskId) {
              const targetId = resolveTaskId(rec.taskId);
              const state = step.afterTasks[rec.taskId];
              if (state) {
                const updated = await deps.taskApi.updateTask(
                  targetId,
                  buildTaskRestorePatch(state)
                );
                if (!updated) {
                  missingInPlan += 1;
                  continue;
                }
              }
              newRecords.push({ op: "update", taskId: targetId, prevTask: rec.prevTask });
            } else if (rec.op === "complete" && rec.taskId) {
              const targetId = resolveTaskId(rec.taskId);
              const targetDone = rec.prevTask ? rec.prevTask.status !== "done" : true;
              const beforeIds =
                targetDone && rec.prevTask?.repeat && deps.taskApi.getTasks
                  ? new Set(deps.taskApi.getTasks().map((t) => t.id))
                  : null;
              const toggled = await deps.taskApi.toggleTask(targetId, targetDone);
              if (!toggled) {
                missingInPlan += 1;
                continue;
              }
              let spawnedTaskId: string | undefined;
              if (beforeIds && rec.prevTask && deps.taskApi.getTasks) {
                const spawned = deps.taskApi.getTasks().find(
                  (t) =>
                    !beforeIds.has(t.id) &&
                    t.id !== toggled.id &&
                    t.status === "todo" &&
                    t.title === rec.prevTask!.title &&
                    t.repeat === rec.prevTask!.repeat
                );
                spawnedTaskId = spawned?.id;
              }
              newRecords.push({
                op: "complete",
                taskId: targetId,
                prevTask: rec.prevTask,
                ...(spawnedTaskId ? { spawnedTaskId } : {}),
              });
            } else if (rec.op === "delete" && rec.taskId) {
              const deleteId =
                step.recreatedByRecordIndex[idx] ?? resolveTaskId(rec.taskId);
              const deleted = await deps.taskApi.deleteTask(deleteId);
              if (!deleted) {
                missingInPlan += 1;
                continue;
              }
              newRecords.push({ op: "delete", taskId: rec.taskId, prevTask: rec.prevTask });
            }
          }
          if (missingInPlan > 0) {
            warnings.push(
              `Một số công việc (${missingInPlan}) trong kế hoạch không còn tồn tại để khôi phục.`
            );
          }
          if (newRecords.length > 0) {
            touchedTasks = true;
            unmarkToolCallIds.push(step.toolCallId);
            restoredProposalDecisions[step.toolCallId] = {
              ...step.prevDecision,
              status: "accepted",
              appliedCount: newRecords.length,
              appliedRecords: newRecords,
            };
          } else {
            restoredProposalDecisions[step.toolCallId] = {
              status: "undone",
              appliedCount: step.appliedRecords.length,
            };
          }
        } catch (e) {
          if (isMissingResourceError(e)) {
            warnings.push(
              "Không thể khôi phục kế hoạch công việc vì một số mục không còn tồn tại."
            );
          } else {
            throw e;
          }
        }
        break;
      }
    }
  }

  if (pendingSelectNull) {
    deps.selectPage(null);
  }

  return {
    unmarkToolCallIds: Array.from(new Set(unmarkToolCallIds)),
    restoredProposalDecisions,
    warnings,
    touchedPages,
    touchedTasks,
    taskIdMap: Object.fromEntries(Array.from(taskIdMap.entries())),
    spawnedTaskByToolCallId,
  };
}

function remapTaskObj(
  v: unknown,
  taskIdMap: Readonly<Record<string, string>>
): unknown {
  const rec = asRecord(v);
  if (!rec || typeof rec.id !== "string") return v;
  const mappedId = taskIdMap[rec.id];
  if (!mappedId || mappedId === rec.id) return v;
  return { ...rec, id: mappedId };
}

/**
 * Patches restored `ChatUiMessage[]` after `executeRedoRevert` so newly recreated task IDs and
 * newly spawned recurring task occurrences stay accurate on any subsequent revert/undo.
 */
export function patchMessagesAfterRedo(
  messages: readonly ChatUiMessage[],
  redoOut: Pick<RedoExecutionOutcome, "taskIdMap" | "spawnedTaskByToolCallId">
): ChatUiMessage[] {
  const hasIdMap = Object.keys(redoOut.taskIdMap).length > 0;
  const hasSpawns = Object.keys(redoOut.spawnedTaskByToolCallId).length > 0;
  if (!hasIdMap && !hasSpawns) {
    return [...messages];
  }

  return messages.map((msg) => {
    if (msg.role !== "assistant" || !msg.parts?.length) return msg;
    let msgChanged = false;
    const nextParts = msg.parts.map((part) => {
      if (part.type !== "tool-invocation" || part.toolInvocation.state !== "result") {
        return part;
      }
      const inv = part.toolInvocation;
      const r = asRecord(inv.result);
      if (!r) return part;

      let nextResult: Record<string, unknown> | null = null;
      const ensureNext = () => {
        if (!nextResult) nextResult = { ...r };
        return nextResult;
      };

      if (typeof r.id === "string" && redoOut.taskIdMap[r.id]) {
        ensureNext().id = redoOut.taskIdMap[r.id];
      }
      const nextTask = remapTaskObj(r.task, redoOut.taskIdMap);
      if (nextTask !== r.task) {
        ensureNext().task = nextTask;
      }
      const nextPrev = remapTaskObj(r.prevTask, redoOut.taskIdMap);
      if (nextPrev !== r.prevTask) {
        ensureNext().prevTask = nextPrev;
      }
      if (Array.isArray(r.updated)) {
        const src = r.updated;
        const mappedList = src.map((item) => remapTaskObj(item, redoOut.taskIdMap));
        if (mappedList.some((item, idx) => item !== src[idx])) {
          ensureNext().updated = mappedList;
        }
      }
      if (Array.isArray(r.prevTasks)) {
        const src = r.prevTasks;
        const mappedList = src.map((item) => remapTaskObj(item, redoOut.taskIdMap));
        if (mappedList.some((item, idx) => item !== src[idx])) {
          ensureNext().prevTasks = mappedList;
        }
      }
      if (redoOut.spawnedTaskByToolCallId[inv.toolCallId]) {
        ensureNext().spawnedTask = redoOut.spawnedTaskByToolCallId[inv.toolCallId];
      }

      if (!nextResult) return part;
      msgChanged = true;
      return {
        ...part,
        toolInvocation: {
          ...inv,
          result: nextResult,
        },
      };
    });

    return msgChanged ? { ...msg, parts: nextParts } : msg;
  });
}
