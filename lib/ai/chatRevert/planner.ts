import type { ChatUiMessage, PageDetail } from "@/src/client/MizeClient";
import type { ProposalDecision } from "@/store/useChatRuntime";
import {
  asRecord,
  describeTaskMutationAction,
  extractUserMessageText,
  stripCardLineCleanly,
} from "./helpers";
import type {
  RevertAction,
  RevertPageRestore,
  RevertPlan,
  RevertSummaryGroup,
} from "./types";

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
