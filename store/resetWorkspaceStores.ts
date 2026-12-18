import { todayYmd } from "@/lib/tasks/selectors";
import { useAiCapture } from "./useAiCapture";
import { useChatRuntime } from "./useChatRuntime";
import { usePages } from "./usePages";
import { useSync } from "./useSync";
import { useTasks } from "./useTasks";
import { useWorkspaceView } from "./useWorkspaceView";

/**
 * Resets all in-memory workspace Zustand stores on session boundaries
 * (logout, GitHub <-> Guest mode switch, or Guest data wipe) so private
 * chat threads, pages, tasks, sync modals, and captures never leak across modes.
 */
export function resetWorkspaceStores(): void {
  useChatRuntime.getState().resetRuntime();
  usePages.getState().reset();
  useTasks.getState().reset();
  useSync.getState().reset();
  useAiCapture.setState({
    active: false,
    mode: "region",
    reopenChatOnFinish: false,
    queuedAttachments: [],
    pendingSelection: null,
  });
  useWorkspaceView.setState({
    view: "page",
    focusedTaskId: null,
    calendarDate: todayYmd(),
  });
}
