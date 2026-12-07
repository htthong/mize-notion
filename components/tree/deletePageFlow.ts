"use client";

import { usePages } from "@/store/usePages";

export async function executeSoftDeleteCurrentPage(opts: {
  pageId: string;
  cancelPendingSave: () => void | Promise<void>;
  restoreSaveOnError?: () => void;
  deletePage: (id: string) => Promise<unknown>;
  refreshPages: () => Promise<void>;
  refreshSync: () => void;
  onOpenTree: () => void;
  onError: (message: string) => void;
}): Promise<boolean> {
  await opts.cancelPendingSave();
  try {
    await opts.deletePage(opts.pageId);
    const pagesStore = usePages.getState();
    pagesStore.removeFromHistory(opts.pageId);
    if (pagesStore.currentId === opts.pageId) {
      const prevId = pagesStore.goBack();
      if (!prevId) {
        pagesStore.select(null, { recordHistory: false });
        opts.onOpenTree();
      }
    }
    await opts.refreshPages();
    opts.refreshSync();
    return true;
  } catch (err) {
    opts.restoreSaveOnError?.();
    const msg = err instanceof Error ? err.message : "Không thể xóa trang.";
    opts.onError(msg);
    return false;
  }
}
