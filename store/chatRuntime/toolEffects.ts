import { getMizeClient, type ChatUiMessage } from "@/src/client";
import { editorRemote } from "@/lib/editor/editorRemote";
import { formatPageLinkLine } from "@/lib/pages/pagecard";
import { useNotifications } from "@/store/useNotifications";
import { usePages } from "@/store/usePages";
import { useTasks } from "@/store/useTasks";
import { asRecord } from "./persistence";

async function insertSubPageCardLine(parentId: string, childId: string, childTitle: string) {
  const detail = await getMizeClient().getPage(parentId);
  if (detail.body.includes(`[[page:${childId}|`)) return;
  const linkLine = formatPageLinkLine(childId, childTitle);
  const base = detail.body.replace(/\s+$/, "");
  const newBody = base ? `${base}\n\n${linkLine}\n` : `${linkLine}\n`;
  await getMizeClient().updatePage(parentId, { body: newBody });
  if (parentId === usePages.getState().currentId) {
    editorRemote.setBody?.(newBody);
  }
}

export const TASK_MUTATION_TOOLS = new Set([
  "createTask",
  "updateTask",
  "completeTask",
  "rescheduleTasks",
  "deleteTask",
]);

export function applySingleImmediateToolEffect(
  toolName: string,
  result: unknown
): "page" | "task" | null {
  if (toolName === "compactContext") return null;
  const r = asRecord(result);
  if (!r || typeof r.error === "string" || r.needsConfirm === true || r.proposal === true) {
    return null;
  }

  if (TASK_MUTATION_TOOLS.has(toolName)) {
    if (toolName === "rescheduleTasks" && typeof r.count === "number" && r.count === 0) {
      return null;
    }
    return "task";
  }

  if (
    (toolName === "updateContent" ||
      (toolName === "saveDocumentImageToPage" && r.appended === true)) &&
    typeof r.body === "string"
  ) {
    const meta = asRecord(r.meta);
    const targetId =
      typeof meta?.id === "string"
        ? meta.id
        : typeof r.pageId === "string"
          ? r.pageId
          : null;
    if (targetId && targetId === usePages.getState().currentId) {
      editorRemote.setBody?.(r.body);
    }
    return "page";
  }

  if (toolName === "moveToTrash" && typeof r.id === "string" && "deletedFrom" in r) {
    const pagesState = usePages.getState();
    if (r.id === pagesState.currentId) {
      const df = typeof r.deletedFrom === "string" ? r.deletedFrom : "root";
      pagesState.select(df !== "root" && pagesState.pages[df] ? df : null);
    }
    return "page";
  }

  if (
    toolName === "renamePage" &&
    typeof r.id === "string" &&
    typeof r.title === "string"
  ) {
    if (r.id === usePages.getState().currentId) {
      editorRemote.setTitle?.(r.title);
    }
    return "page";
  }

  return null;
}

export function isImmediateToolName(toolName: string): boolean {
  return (
    toolName === "updateContent" ||
    toolName === "saveDocumentImageToPage" ||
    toolName === "moveToTrash" ||
    toolName === "renamePage" ||
    TASK_MUTATION_TOOLS.has(toolName)
  );
}

export async function refreshToolEffectDomain(kind: "page" | "task"): Promise<void> {
  if (kind === "page") {
    await usePages.getState().refresh();
    return;
  }
  await useTasks.getState().refresh();
  void useNotifications.getState().refresh();
}

export async function applyAssistantToolEffects(
  msg: ChatUiMessage,
  reportError: (msg: string) => void,
  alreadyAppliedIds?: ReadonlySet<string>
): Promise<void> {
  let hasUnappliedPageResults = false;
  let hasUnappliedTaskResults = false;
  const subPageCreations: { parentId: string; id: string; title: string }[] = [];
  const trashedIds = new Set<string>();
  try {
    for (const part of msg.parts ?? []) {
      if (part.type !== "tool-invocation") continue;
      const inv = part.toolInvocation;
      if (inv.state !== "result") continue;
      if (inv.toolName === "compactContext") continue;
      const r = asRecord(inv.result);
      if (!r || typeof r.error === "string" || r.needsConfirm === true || r.proposal === true) {
        continue;
      }

      if (inv.toolName === "moveToTrash" && typeof r.id === "string" && "deletedFrom" in r) {
        trashedIds.add(r.id);
      }
      if (alreadyAppliedIds?.has(inv.toolCallId)) continue;

      if (TASK_MUTATION_TOOLS.has(inv.toolName)) {
        if (!(inv.toolName === "rescheduleTasks" && typeof r.count === "number" && r.count === 0)) {
          hasUnappliedTaskResults = true;
        }
        continue;
      }

      hasUnappliedPageResults = true;

      if (
        (inv.toolName === "createSubPage" || inv.toolName === "createPageFromTemplate") &&
        typeof r.id === "string" &&
        typeof r.parentId === "string" &&
        r.parentId !== "root" &&
        typeof r.title === "string"
      ) {
        subPageCreations.push({ parentId: r.parentId, id: r.id, title: r.title });
      } else {
        applySingleImmediateToolEffect(inv.toolName, inv.result);
      }
    }

    // Apply subpage card insertions after all body replacements so an earlier
    // createSubPage followed by updateContent does not overwrite the card UI.
    for (const sub of subPageCreations) {
      if (trashedIds.has(sub.parentId)) continue;
      await insertSubPageCardLine(sub.parentId, sub.id, sub.title);
    }
  } catch (e) {
    reportError(e instanceof Error ? e.message : "Lỗi cập nhật trang từ phản hồi AI.");
  }

  if (hasUnappliedPageResults) {
    try {
      await refreshToolEffectDomain("page");
    } catch (e) {
      reportError(e instanceof Error ? e.message : "Không thể làm mới danh sách trang.");
    }
  }
  if (hasUnappliedTaskResults) {
    try {
      await refreshToolEffectDomain("task");
    } catch (e) {
      reportError(e instanceof Error ? e.message : "Không thể làm mới danh sách công việc.");
    }
  }
}
