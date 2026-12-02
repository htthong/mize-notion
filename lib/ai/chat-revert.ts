import {
  buildTaskRestorePatch,
  undoTaskToolResultDetailed,
  type TaskUndoApi,
} from "@/components/tasks/ChatTaskCard";
import { undoAppliedTaskPlanDetailed } from "@/components/tasks/TaskPlanProposalCard";
import {
  formatPageLinkLine,
  parsePageLinkLine,
} from "@/lib/pages/pagecard";
import type {
  ChatUiMessage,
  MediaClient,
  PageDetail,
  PagesClient,
  TaskItem,
  TaskRepeat,
} from "@/src/client/MizeClient";
import type { AppliedPlanRecord, ProposalDecision } from "@/store/useChatRuntime";

export interface RevertPageRestore {
  pageId: string;
  pageTitle?: string;
  prevBody: string;
  toolCallIds: string[];
}

export type TaskMutationToolName =
  | "createTask"
  | "updateTask"
  | "completeTask"
  | "rescheduleTasks"
  | "deleteTask";

export type RevertAction =
  | {
      kind: "page_body";
      toolCallId: string;
      pageId: string;
      pageTitle?: string;
      prevBody: string;
      expectedBody?: string;
      isProposal?: boolean;
    }
  | {
      kind: "page_asset";
      toolCallId: string;
      pageId: string;
      fileName: string;
    }
  | {
      kind: "page_created";
      toolCallId: string;
      toolName: "createSubPage" | "createPageFromTemplate" | "savePageAsTemplate";
      pageId: string;
      pageTitle: string;
      parentId: string;
      isTemplate?: boolean;
    }
  | {
      kind: "page_renamed";
      toolCallId: string;
      pageId: string;
      prevTitle: string;
      nextTitle: string;
      prevFolder?: string;
      renameFolder: boolean;
    }
  | {
      kind: "page_moved";
      toolCallId: string;
      pageId: string;
      pageTitle?: string;
      prevParentId: string;
      nextParentId: string;
    }
  | {
      kind: "page_trashed";
      toolCallId: string;
      pageId: string;
      pageTitle?: string;
      deletedFrom: string;
    }
  | {
      kind: "page_restored";
      toolCallId: string;
      pageId: string;
      pageTitle?: string;
    }
  | {
      kind: "task_mutation";
      toolCallId: string;
      toolName: TaskMutationToolName;
      result: Record<string, unknown>;
      label: string;
      count: number;
    }
  | {
      kind: "task_plan";
      toolCallId: string;
      summary: string;
      appliedRecords: AppliedPlanRecord[];
      prevDecision: ProposalDecision;
    };

export interface RevertPlan {
  targetIndex: number;
  keptMessages: ChatUiMessage[];
  removedMessages: ChatUiMessage[];
  restoredInput: string;
  pageRestores: RevertPageRestore[];
  actions: RevertAction[];
  hasMutations: boolean;
}

export interface RevertSummaryGroup {
  key: "page_body" | "page_structure" | "page_asset" | "tasks";
  label: string;
  items: string[];
  count: number;
}

export type RedoRevertStep =
  | {
      kind: "page_body";
      pageId: string;
      afterBody: string;
      toolCallId: string;
      isProposal?: boolean;
    }
  | {
      kind: "page_created";
      toolCallId: string;
      pageId: string;
      pageTitle: string;
      parentId: string;
      hadParentCard: boolean;
    }
  | {
      kind: "page_renamed";
      toolCallId: string;
      pageId: string;
      nextTitle: string;
      renameFolder: boolean;
    }
  | {
      kind: "page_moved";
      toolCallId: string;
      pageId: string;
      nextParentId: string;
    }
  | {
      kind: "page_trashed";
      toolCallId: string;
      pageId: string;
    }
  | {
      kind: "page_restored";
      toolCallId: string;
      pageId: string;
    }
  | {
      kind: "task_mutation";
      toolCallId: string;
      toolName: TaskMutationToolName;
      result: Record<string, unknown>;
      afterTasks: TaskItem[];
      recreatedTaskId?: string;
    }
  | {
      kind: "task_plan";
      toolCallId: string;
      appliedRecords: AppliedPlanRecord[];
      prevDecision: ProposalDecision;
      recreatedByRecordIndex: Record<number, string>;
      afterTasks: Record<string, TaskItem>;
    };

export interface RevertExecutionDeps {
  pagesClient: Pick<PagesClient, "getPage" | "updatePage" | "deletePage" | "restorePage">;
  mediaClient: Pick<MediaClient, "deleteUnusedMedia">;
  taskApi: TaskUndoApi;
  getCurrentPageId: () => string | null;
  selectPage: (id: string | null) => void;
  getPagesMap: () => Record<string, { title: string; parentId?: string }>;
  syncEditorBody: (pageId: string, body: string) => void;
  syncEditorTitle: (pageId: string, title: string) => void;
  flushEditorSave?: () => Promise<void>;
}

export interface RevertExecutionOutcome {
  appliedToolCallIds: string[];
  proposalUndoUpdates: Record<string, ProposalDecision>;
  redoSteps: RedoRevertStep[];
  warnings: string[];
  touchedPages: boolean;
  touchedTasks: boolean;
  cleanedAssetsCount: number;
}

export interface RedoExecutionOutcome {
  unmarkToolCallIds: string[];
  restoredProposalDecisions: Record<string, ProposalDecision>;
  warnings: string[];
  touchedPages: boolean;
  touchedTasks: boolean;
  taskIdMap: Record<string, string>;
  spawnedTaskByToolCallId: Record<string, TaskItem>;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
}

function asTaskItem(v: unknown): TaskItem | null {
  const rec = asRecord(v);
  if (!rec || typeof rec.id !== "string" || typeof rec.title !== "string") {
    return null;
  }
  return rec as unknown as TaskItem;
}

function isMissingResourceError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /not found|missing|không tìm thấy|không tồn tại/i.test(msg);
}

function extractUserMessageText(msg: ChatUiMessage): string {
  if (typeof msg.content === "string" && msg.content.length > 0) {
    return msg.content;
  }
  return (msg.parts ?? [])
    .filter((p) => p.type === "text")
    .map((p) => (p.type === "text" ? p.text : ""))
    .join("");
}

function stripCardLineCleanly(body: string, childId: string): { nextBody: string; removed: boolean } {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  let idx = lines.findIndex((l) => parsePageLinkLine(l)?.id === childId);
  let fullCard = idx >= 0;
  if (idx < 0) {
    const needle = `[[page:${childId}|`;
    idx = lines.findIndex((l) => l.includes(needle));
  }
  if (idx < 0) {
    return { nextBody: body, removed: false };
  }
  lines.splice(idx, 1);
  if (fullCard) {
    if (
      idx > 0 &&
      lines[idx - 1] === "" &&
      (idx >= lines.length || lines[idx] === "")
    ) {
      lines.splice(idx - 1, 1);
    }
  }
  const nextBody =
    lines.length === 1 && lines[0] === "" ? "" : lines.join("\n");
  return { nextBody, removed: true };
}

function describeTaskMutationAction(
  toolName: TaskMutationToolName,
  r: Record<string, unknown>
): { valid: boolean; label: string; count: number } {
  if (toolName === "createTask") {
    const task = asTaskItem(r.task);
    return {
      valid: task !== null,
      label: task ? `Xóa việc vừa tạo “${task.title}”` : "",
      count: task ? 1 : 0,
    };
  }
  if (toolName === "updateTask") {
    const prev = asTaskItem(r.prevTask);
    return {
      valid: prev !== null,
      label: prev ? `Khôi phục việc “${prev.title}”` : "",
      count: prev ? 1 : 0,
    };
  }
  if (toolName === "completeTask") {
    const prev = asTaskItem(r.prevTask);
    return {
      valid: prev !== null,
      label: prev
        ? prev.status === "todo"
          ? `Mở lại việc “${prev.title}”`
          : `Đánh dấu xong lại “${prev.title}”`
        : "",
      count: prev ? 1 : 0,
    };
  }
  if (toolName === "rescheduleTasks") {
    const prevList = Array.isArray(r.prevTasks)
      ? r.prevTasks.map(asTaskItem).filter((t): t is TaskItem => t !== null)
      : [];
    return {
      valid: prevList.length > 0,
      label: `Khôi phục lịch ${prevList.length} việc`,
      count: prevList.length,
    };
  }
  if (toolName === "deleteTask") {
    const prev = asTaskItem(r.prevTask);
    const valid = r.deleted === true && prev !== null;
    return {
      valid,
      label: prev ? `Tạo lại việc đã xóa “${prev.title}”` : "",
      count: valid ? 1 : 0,
    };
  }
  return { valid: false, label: "", count: 0 };
}

/**
 * Compute a revert plan truncating `messages` before `targetIndex` (must be a user turn)
 * and collecting all reversible AI mutations executed afterwards.
 */
export function computeRevertPlan(
  messages: readonly ChatUiMessage[],
  targetIndex: number,
  alreadyUndoneIds?: ReadonlySet<string>,
  proposalDecisions?: Readonly<Record<string, ProposalDecision>>
): RevertPlan | null {
  if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= messages.length) {
    return null;
  }
  const target = messages[targetIndex];
  if (!target || target.role !== "user") {
    return null;
  }

  const keptMessages = messages.slice(0, targetIndex);
  const removedMessages = messages.slice(targetIndex);
  const restoredInput = extractUserMessageText(target);

  const byPage = new Map<string, RevertPageRestore>();
  const actions: RevertAction[] = [];

  const pushPageRestore = (
    pageId: string,
    prevBody: string,
    toolCallId: string,
    pageTitle?: string
  ) => {
    const existing = byPage.get(pageId);
    if (existing) {
      existing.toolCallIds.push(toolCallId);
    } else {
      byPage.set(pageId, {
        pageId,
        pageTitle,
        prevBody,
        toolCallIds: [toolCallId],
      });
    }
  };

  for (const msg of removedMessages) {
    if (msg.role !== "assistant") continue;
    for (const part of msg.parts ?? []) {
      if (part.type !== "tool-invocation") continue;
      const inv = part.toolInvocation;
      if (inv.state !== "result") continue;
      if (alreadyUndoneIds?.has(inv.toolCallId)) continue;
      const r = asRecord(inv.result);
      if (!r) continue;
      if (typeof r.error === "string" || r.needsConfirm === true) continue;

      if (r.proposal === true) {
        const decision = proposalDecisions?.[inv.toolCallId];
        if (r.kind === "contentDiff") {
          const meta = asRecord(r.meta);
          const pageId =
            typeof meta?.id === "string"
              ? meta.id
              : typeof r.pageId === "string"
                ? r.pageId
                : null;
          if (
            inv.toolName === "saveDocumentImageToPage" &&
            pageId &&
            typeof r.fileName === "string" &&
            r.fileName.trim()
          ) {
            actions.push({
              kind: "page_asset",
              toolCallId: inv.toolCallId,
              pageId,
              fileName: r.fileName,
            });
          }
          if (decision?.status === "accepted" && pageId && typeof r.prevBody === "string") {
            const pageTitle =
              typeof meta?.title === "string"
                ? meta.title
                : typeof r.title === "string"
                  ? r.title
                  : undefined;
            pushPageRestore(pageId, r.prevBody, inv.toolCallId, pageTitle);
            actions.push({
              kind: "page_body",
              toolCallId: inv.toolCallId,
              pageId,
              pageTitle,
              prevBody: r.prevBody,
              expectedBody: typeof r.newBody === "string" ? r.newBody : undefined,
              isProposal: true,
            });
          }
          continue;
        }

        if (r.kind === "taskPlan") {
          if (
            decision?.status === "accepted" &&
            Array.isArray(decision.appliedRecords) &&
            decision.appliedRecords.length > 0
          ) {
            actions.push({
              kind: "task_plan",
              toolCallId: inv.toolCallId,
              summary:
                typeof r.summary === "string" && r.summary.trim()
                  ? r.summary.trim()
                  : `Kế hoạch ${decision.appliedRecords.length} công việc`,
              appliedRecords: decision.appliedRecords,
              prevDecision: decision,
            });
          }
          continue;
        }
        continue;
      }

      if (inv.toolName === "updateContent") {
        if (typeof r.prevBody !== "string") continue;
        const meta = asRecord(r.meta);
        const pageId =
          typeof meta?.id === "string"
            ? meta.id
            : typeof r.pageId === "string"
              ? r.pageId
              : null;
        if (!pageId) continue;
        const pageTitle =
          typeof meta?.title === "string"
            ? meta.title
            : typeof r.title === "string"
              ? r.title
              : undefined;
        pushPageRestore(pageId, r.prevBody, inv.toolCallId, pageTitle);
        actions.push({
          kind: "page_body",
          toolCallId: inv.toolCallId,
          pageId,
          pageTitle,
          prevBody: r.prevBody,
          expectedBody: typeof r.body === "string" ? r.body : undefined,
        });
        continue;
      }

      if (inv.toolName === "saveDocumentImageToPage") {
        const meta = asRecord(r.meta);
        const pageId =
          typeof meta?.id === "string"
            ? meta.id
            : typeof r.pageId === "string"
              ? r.pageId
              : null;
        if (!pageId) continue;
        if (typeof r.fileName === "string" && r.fileName.trim()) {
          actions.push({
            kind: "page_asset",
            toolCallId: inv.toolCallId,
            pageId,
            fileName: r.fileName,
          });
        }
        if (r.appended === true && typeof r.prevBody === "string") {
          const pageTitle =
            typeof meta?.title === "string"
              ? meta.title
              : typeof r.title === "string"
                ? r.title
                : undefined;
          pushPageRestore(pageId, r.prevBody, inv.toolCallId, pageTitle);
          actions.push({
            kind: "page_body",
            toolCallId: inv.toolCallId,
            pageId,
            pageTitle,
            prevBody: r.prevBody,
            expectedBody: typeof r.body === "string" ? r.body : undefined,
          });
        }
        continue;
      }

      if (
        inv.toolName === "createSubPage" ||
        inv.toolName === "createPageFromTemplate" ||
        inv.toolName === "savePageAsTemplate"
      ) {
        if (typeof r.id !== "string" || !r.id) continue;
        actions.push({
          kind: "page_created",
          toolCallId: inv.toolCallId,
          toolName: inv.toolName,
          pageId: r.id,
          pageTitle: typeof r.title === "string" && r.title ? r.title : r.id,
          parentId: typeof r.parentId === "string" && r.parentId ? r.parentId : "root",
          isTemplate: r.isTemplate === true || inv.toolName === "savePageAsTemplate",
        });
        continue;
      }

      if (inv.toolName === "renamePage") {
        if (
          typeof r.id === "string" &&
          r.id &&
          typeof r.prevTitle === "string" &&
          typeof r.title === "string"
        ) {
          actions.push({
            kind: "page_renamed",
            toolCallId: inv.toolCallId,
            pageId: r.id,
            prevTitle: r.prevTitle,
            nextTitle: r.title,
            prevFolder: typeof r.prevFolder === "string" ? r.prevFolder : undefined,
            renameFolder: r.renameFolder === true,
          });
        }
        continue;
      }

      if (inv.toolName === "movePage") {
        if (
          typeof r.id === "string" &&
          r.id &&
          typeof r.prevParentId === "string" &&
          typeof r.parentId === "string"
        ) {
          actions.push({
            kind: "page_moved",
            toolCallId: inv.toolCallId,
            pageId: r.id,
            pageTitle: typeof r.title === "string" ? r.title : undefined,
            prevParentId: r.prevParentId,
            nextParentId: r.parentId,
          });
        }
        continue;
      }

      if (inv.toolName === "moveToTrash") {
        if (typeof r.id === "string" && r.id && typeof r.deletedFrom === "string") {
          actions.push({
            kind: "page_trashed",
            toolCallId: inv.toolCallId,
            pageId: r.id,
            pageTitle: typeof r.title === "string" ? r.title : undefined,
            deletedFrom: r.deletedFrom,
          });
        }
        continue;
      }

      if (inv.toolName === "restorePage") {
        if (typeof r.id === "string" && r.id) {
          actions.push({
            kind: "page_restored",
            toolCallId: inv.toolCallId,
            pageId: r.id,
            pageTitle: typeof r.title === "string" ? r.title : undefined,
          });
        }
        continue;
      }

      if (
        inv.toolName === "createTask" ||
        inv.toolName === "updateTask" ||
        inv.toolName === "completeTask" ||
        inv.toolName === "rescheduleTasks" ||
        inv.toolName === "deleteTask"
      ) {
        const desc = describeTaskMutationAction(inv.toolName, r);
        if (desc.valid) {
          actions.push({
            kind: "task_mutation",
            toolCallId: inv.toolCallId,
            toolName: inv.toolName,
            result: r,
            label: desc.label,
            count: desc.count,
          });
        }
      }
    }
  }

  return {
    targetIndex,
    keptMessages,
    removedMessages,
    restoredInput,
    pageRestores: Array.from(byPage.values()),
    actions,
    hasMutations: actions.length > 0,
  };
}

export function revertPlanSignature(plan: RevertPlan): string {
  return plan.actions
    .map((a) => {
      switch (a.kind) {
        case "page_body":
        case "page_created":
        case "page_renamed":
        case "page_moved":
        case "page_trashed":
        case "page_restored":
          return `${a.kind}:${a.toolCallId}:${a.pageId}`;
        case "page_asset":
          return `${a.kind}:${a.toolCallId}:${a.pageId}/${a.fileName}`;
        case "task_mutation":
          return `${a.kind}:${a.toolCallId}:${a.toolName}`;
        case "task_plan":
          return `${a.kind}:${a.toolCallId}:${a.appliedRecords.length}`;
      }
    })
    .join("|");
}

export function summarizeRevertPlan(
  plan: RevertPlan,
  pages: Record<string, { title: string }>
): RevertSummaryGroup[] {
  const resolvePageName = (pageId: string, fallback?: string) =>
    pages[pageId]?.title ?? fallback ?? pageId;

  const bodyPages = new Map<string, string>();
  const structureItems: string[] = [];
  const assetItems: string[] = [];
  const taskItems: string[] = [];
  let taskCount = 0;

  for (const a of plan.actions) {
    if (a.kind === "page_body") {
      if (!bodyPages.has(a.pageId)) {
        bodyPages.set(a.pageId, resolvePageName(a.pageId, a.pageTitle));
      }
    } else if (a.kind === "page_created") {
      structureItems.push(
        `${a.isTemplate ? "Xóa mẫu" : "Xóa trang mới"} “${a.pageTitle}”`
      );
    } else if (a.kind === "page_renamed") {
      structureItems.push(`Đổi tên “${a.nextTitle}” → “${a.prevTitle}”`);
    } else if (a.kind === "page_moved") {
      const dest = a.prevParentId === "root" ? "Gốc" : resolvePageName(a.prevParentId);
      structureItems.push(
        `Chuyển “${resolvePageName(a.pageId, a.pageTitle)}” về ${dest}`
      );
    } else if (a.kind === "page_trashed") {
      structureItems.push(`Khôi phục từ thùng rác: “${resolvePageName(a.pageId, a.pageTitle)}”`);
    } else if (a.kind === "page_restored") {
      structureItems.push(`Đưa lại vào thùng rác: “${resolvePageName(a.pageId, a.pageTitle)}”`);
    } else if (a.kind === "page_asset") {
      assetItems.push(a.fileName);
    } else if (a.kind === "task_mutation") {
      taskItems.push(a.label);
      taskCount += a.count;
    } else if (a.kind === "task_plan") {
      taskItems.push(`${a.summary} (${a.appliedRecords.length} việc)`);
      taskCount += a.appliedRecords.length;
    }
  }

  const groups: RevertSummaryGroup[] = [];
  if (bodyPages.size > 0) {
    groups.push({
      key: "page_body",
      label: `Nội dung ${bodyPages.size} trang`,
      items: Array.from(bodyPages.values()),
      count: bodyPages.size,
    });
  }
  if (structureItems.length > 0) {
    groups.push({
      key: "page_structure",
      label: `Cấu trúc & mẫu (${structureItems.length})`,
      items: structureItems,
      count: structureItems.length,
    });
  }
  if (assetItems.length > 0) {
    groups.push({
      key: "page_asset",
      label: `Dọn ${assetItems.length} ảnh tài liệu`,
      items: assetItems,
      count: assetItems.length,
    });
  }
  if (taskItems.length > 0) {
    groups.push({
      key: "tasks",
      label: `Công việc (${taskCount})`,
      items: taskItems,
      count: taskCount,
    });
  }
  return groups;
}

/**
 * Checks whether any page in `plan` was modified by the user after AI's last edit.
 */
export async function detectManuallyEditedPages(
  plan: RevertPlan,
  getPage: (id: string) => Promise<PageDetail>
): Promise<string[]> {
  const lastExpectedByPage = new Map<
    string,
    { expectedBody: string; pageTitle?: string }
  >();
  const createdChildrenByParent = new Map<string, string[]>();

  for (const action of plan.actions) {
    if (action.kind === "page_body" && typeof action.expectedBody === "string") {
      lastExpectedByPage.set(action.pageId, {
        expectedBody: action.expectedBody,
        pageTitle: action.pageTitle,
      });
    } else if (
      action.kind === "page_created" &&
      action.parentId !== "root" &&
      action.toolName !== "savePageAsTemplate"
    ) {
      const list = createdChildrenByParent.get(action.parentId) ?? [];
      list.push(action.pageId);
      createdChildrenByParent.set(action.parentId, list);
    }
  }

  const editedTitles: string[] = [];
  for (const [pageId, info] of Array.from(lastExpectedByPage.entries())) {
    try {
      const cur = await getPage(pageId);
      let normalizedCurrent = cur.body.replace(/\r\n/g, "\n");
      const expectedNorm = info.expectedBody.replace(/\r\n/g, "\n");
      const createdChildren = createdChildrenByParent.get(pageId) ?? [];
      if (createdChildren.length > 0) {
        for (const childId of createdChildren) {
          normalizedCurrent = stripCardLineCleanly(normalizedCurrent, childId).nextBody;
        }
      }
      if (normalizedCurrent.replace(/\s+$/, "") !== expectedNorm.replace(/\s+$/, "")) {
        editedTitles.push(cur.meta.title || info.pageTitle || pageId);
      }
    } catch {
      // Ignore pages that were already deleted or moved to trash
    }
  }
  return editedTitles;
}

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
