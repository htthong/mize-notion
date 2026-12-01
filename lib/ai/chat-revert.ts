import type { ChatUiMessage } from "@/src/client";

export interface RevertPageRestore {
  pageId: string;
  pageTitle?: string;
  prevBody: string;
  toolCallIds: string[];
}

export interface RevertPlan {
  targetIndex: number;
  keptMessages: ChatUiMessage[];
  removedMessages: ChatUiMessage[];
  restoredInput: string;
  pageRestores: RevertPageRestore[];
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

/**
 * Compute a revert plan truncating `messages` before `targetIndex` (must be a user turn)
 * and collecting chronologically earliest `prevBody` snapshots for any notes modified afterwards.
 */
export function computeRevertPlan(
  messages: readonly ChatUiMessage[],
  targetIndex: number,
  alreadyUndoneIds?: ReadonlySet<string>,
  proposalDecisions?: Readonly<Record<string, { status?: string }>>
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

  for (const msg of removedMessages) {
    if (msg.role !== "assistant") continue;
    for (const part of msg.parts ?? []) {
      if (part.type !== "tool-invocation") continue;
      const inv = part.toolInvocation;
      if (inv.state !== "result") continue;
      if (alreadyUndoneIds?.has(inv.toolCallId)) continue;
      if (!inv.result || typeof inv.result !== "object") continue;

      const r = inv.result as Record<string, unknown>;
      if (typeof r.error === "string" || r.needsConfirm === true) continue;
      if (r.proposal === true) {
        const decisionStatus = proposalDecisions?.[inv.toolCallId]?.status;
        if (r.kind !== "contentDiff" || decisionStatus !== "accepted") {
          continue;
        }
      }

      const isEditableTool =
        inv.toolName === "updateContent" ||
        (inv.toolName === "saveDocumentImageToPage" &&
          (r.appended === true || (r.proposal === true && r.kind === "contentDiff")));
      if (!isEditableTool || typeof r.prevBody !== "string") continue;

      const meta = r.meta && typeof r.meta === "object" ? (r.meta as Record<string, unknown>) : null;
      const pageId =
        typeof meta?.id === "string"
          ? meta.id
          : typeof r.pageId === "string"
            ? r.pageId
            : null;
      if (!pageId) continue;

      const existing = byPage.get(pageId);
      if (existing) {
        existing.toolCallIds.push(inv.toolCallId);
      } else {
        byPage.set(pageId, {
          pageId,
          pageTitle:
            typeof meta?.title === "string"
              ? meta.title
              : typeof r.title === "string"
                ? r.title
                : undefined,
          prevBody: r.prevBody,
          toolCallIds: [inv.toolCallId],
        });
      }
    }
  }

  return {
    targetIndex,
    keptMessages,
    removedMessages,
    restoredInput,
    pageRestores: Array.from(byPage.values()),
  };
}
