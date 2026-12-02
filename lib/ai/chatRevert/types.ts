import type { TaskUndoApi } from "@/components/tasks/ChatTaskCard";
import type {
  ChatUiMessage,
  MediaClient,
  PagesClient,
  TaskItem,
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
