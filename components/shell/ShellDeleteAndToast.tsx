"use client";

import { getMizeClient, getPlatformCapabilities } from "@/src/client";
import { useMobileIntent } from "@/store/useMobileIntent";
import { usePages } from "@/store/usePages";
import { useSync } from "@/store/useSync";
import { executeSoftDeleteCurrentPage } from "../tree/deletePageFlow";
import {
  SoftDeleteConfirm,
  cancelEditorSaveForDelete,
  countAffected,
  notifyEditorDeleteFailed,
} from "../tree/TreeModals";

export function ShellDeleteAndToast({
  deletePageId,
  onCloseDelete,
  onRefreshPages,
}: {
  deletePageId: string | null;
  onCloseDelete: () => void;
  onRefreshPages: () => Promise<void>;
}) {
  const pages = usePages((s) => s.pages);
  const backExitHintVisible = useMobileIntent((s) => s.backExitHintVisible);
  const isWeb = getPlatformCapabilities().isWeb;
  const targetPage = deletePageId ? pages[deletePageId] : undefined;

  const confirmPaletteDelete = async () => {
    if (!targetPage) return;
    const id = targetPage.id;
    onCloseDelete();
    await executeSoftDeleteCurrentPage({
      pageId: id,
      cancelPendingSave: () => cancelEditorSaveForDelete(id),
      restoreSaveOnError: () => notifyEditorDeleteFailed(id),
      deletePage: (pid) => getMizeClient().deletePage(pid, false),
      refreshPages: onRefreshPages,
      refreshSync: () => {
        void useSync.getState().refresh();
      },
      onOpenTree: () => {
        if (typeof window !== "undefined") {
          window.dispatchEvent(new Event("mize:open-tree"));
        }
      },
      onError: (msg) => {
        usePages.setState({ error: msg });
      },
    });
  };

  return (
    <>
      {targetPage && (
        <SoftDeleteConfirm
          page={targetPage}
          affected={countAffected(pages, targetPage.id)}
          onCancel={onCloseDelete}
          onConfirm={() => void confirmPaletteDelete()}
        />
      )}
      {backExitHintVisible && (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none fixed bottom-20 left-1/2 z-50 -translate-x-1/2 rounded-full bg-zinc-900/95 px-4 py-2 text-xs font-medium text-white shadow-popover dark:bg-zinc-100 dark:text-zinc-900"
        >
          {isWeb ? "Vuốt hoặc nhấn Back lần nữa để thoát" : "Nhấn Back lần nữa để thoát"}
        </div>
      )}
    </>
  );
}
