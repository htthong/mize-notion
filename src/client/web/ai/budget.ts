export const MAX_STEPS = 24;
export const MAX_RAW_ROUNDS = 48;
export const MAX_SAME_GROUP_MERGE = 6;
export const MAX_STEP_INJECTED_IMAGES = 8;
export const MAX_AUTO_COMPACTS = 2;
export const MAX_RECENT_TOOL_IMAGE_TURNS = 2;
export const MAX_AUTO_PAGE_IMAGES = 4;
export const DEFAULT_MODEL = "gpt-4o-mini";
export const MAX_STALL_STREAK = 3;

export function toolActionGroup(toolName: string): string {
  switch (toolName) {
    case "renderDocumentPage":
      return "render_document";
    case "searchDocument":
    case "readDocumentPages":
      return "read_document";
    case "saveDocumentImageToPage":
      return "save_document_image";
    case "listPageImages":
    case "readPageImage":
      return "inspect_page_image";
    case "getPage":
    case "searchPages":
    case "searchContent":
    case "listTemplates":
      return "read_notes";
    case "updateContent":
    case "createSubPage":
    case "createPageFromTemplate":
    case "savePageAsTemplate":
    case "renamePage":
    case "movePage":
    case "moveToTrash":
    case "restorePage":
      return "edit_notes";
    case "listTasks":
      return "read_tasks";
    case "createTask":
    case "updateTask":
    case "completeTask":
    case "rescheduleTasks":
    case "deleteTask":
    case "proposeTaskPlan":
      return "edit_tasks";
    default:
      return "other";
  }
}

export class StepBudget {
  logicalSteps = 0;
  rawRounds = 0;
  lastGroup: string | null = null;
  sameGroupStreak = 0;

  recordToolRound(toolNames: string[]): number {
    this.rawRounds += 1;
    let uniformGroup: string | null = null;
    if (toolNames.length > 0) {
      const firstGroup = toolActionGroup(toolNames[0]);
      if (toolNames.every((t) => toolActionGroup(t) === firstGroup)) {
        uniformGroup = firstGroup;
      }
    }

    if (
      uniformGroup !== null &&
      this.lastGroup === uniformGroup &&
      this.sameGroupStreak < MAX_SAME_GROUP_MERGE
    ) {
      this.sameGroupStreak += 1;
    } else {
      this.logicalSteps += 1;
      this.lastGroup = uniformGroup;
      this.sameGroupStreak = 0;
    }
    return this.logicalSteps;
  }

  shouldWarnNearLimit(): boolean {
    return this.logicalSteps + 2 >= MAX_STEPS || this.rawRounds + 2 >= MAX_RAW_ROUNDS;
  }

  isExhausted(): boolean {
    return this.logicalSteps >= MAX_STEPS || this.rawRounds >= MAX_RAW_ROUNDS;
  }

  resetAfterCompact(): void {
    this.logicalSteps = 0;
    this.rawRounds = 0;
    this.lastGroup = null;
    this.sameGroupStreak = 0;
  }
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(rec[k])}`).join(",")}}`;
}

export class StallDetector {
  private lastSignature = "";
  private streak = 0;

  recordRound(calls: Array<{ name: string; args: unknown }>): boolean {
    const sig = calls.map((c) => `${c.name}:${stableJson(c.args)}`).join("|");
    if (sig && sig === this.lastSignature) {
      this.streak += 1;
    } else {
      this.lastSignature = sig;
      this.streak = 1;
    }
    return this.streak >= MAX_STALL_STREAK;
  }

  reset(): void {
    this.lastSignature = "";
    this.streak = 0;
  }
}
