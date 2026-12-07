"use client";

import { useCallback, useState, type MutableRefObject } from "react";
import {
  filterSuggestionItems,
  insertOrUpdateBlockForSlashMenu,
} from "@blocknote/core";
import {
  getDefaultReactSlashMenuItems,
  type DefaultReactSuggestionItem,
} from "@blocknote/react";
import { isMediaExtAllowed, MEDIA_MAX_BYTES } from "@/lib/media/shared";
import { isImageMimeType, prepareMobileImageFile } from "@/lib/mobile/imageCompress";
import { sanitizeCardTitle, stripFirstLinkLine } from "@/lib/pages/pagecard";
import { searchPages } from "@/lib/pages/selectors";
import type { PageMeta, TrashEntry } from "@/lib/pages/types";
import { todayYmd } from "@/lib/tasks/selectors";
import { getMizeClient } from "@/src/client";
import { usePages } from "@/store/usePages";
import { useSync } from "@/store/useSync";
import { useTasks } from "@/store/useTasks";
import { useWorkspaceView } from "@/store/useWorkspaceView";
import { PageIcon } from "../PageIcon";
import type { EditorToastState } from "./EditorBanners";
import type { SaveStatus } from "./EditorHeader";
import type { EditorInstance } from "./PageCardBlock";

export async function uploadEditorMediaFile(
  pageId: string,
  file: File,
  onErrorToast: (message: string) => void
): Promise<string> {
  if (!pageId) throw new Error("chưa mở trang nào để upload ảnh");
  const uploadTarget =
    isImageMimeType(file.type) && !isMediaExtAllowed(file.name)
      ? await prepareMobileImageFile(file)
      : file;
  if (uploadTarget.size > MEDIA_MAX_BYTES) {
    const m = "Ảnh quá lớn (tối đa 20MB).";
    onErrorToast(m);
    throw new Error(m);
  }
  if (!isMediaExtAllowed(uploadTarget.name)) {
    const m = `Định dạng không hỗ trợ: ${uploadTarget.name}`;
    onErrorToast(m);
    throw new Error(m);
  }
  try {
    const base64: string = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",", 2)[1] ?? "");
      reader.onerror = () => reject(new Error("không đọc được file ảnh"));
      reader.readAsDataURL(uploadTarget);
    });
    const saved = await getMizeClient().saveMedia({
      pageId,
      filename: uploadTarget.name,
      mime: uploadTarget.type || "application/octet-stream",
      base64,
    });
    return getMizeClient().mediaUrl(pageId, saved.path.replace(/^\.\/assets\//, ""));
  } catch (e) {
    const m = (e as Error).message;
    onErrorToast(m);
    throw e instanceof Error ? e : new Error(m);
  }
}

export async function executeSoftDeleteCurrentPage(opts: {
  pageId: string;
  cancelPendingSave: () => void;
  restoreSaveOnError?: () => void;
  deletePage: (id: string) => Promise<unknown>;
  refreshPages: () => Promise<void>;
  refreshSync: () => void;
  onOpenTree: () => void;
  onError: (message: string) => void;
}): Promise<boolean> {
  opts.cancelPendingSave();
  try {
    await opts.deletePage(opts.pageId);
    const pagesStore = usePages.getState();
    pagesStore.removeFromHistory(opts.pageId);
    const prevId = pagesStore.goBack();
    if (!prevId) {
      pagesStore.select(null, { recordHistory: false });
      opts.onOpenTree();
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

export function useEditorActions({
  editor,
  pages,
  trash,
  select,
  refresh,
  pageIdRef,
  titleRef,
  lastSavedRef,
  dirtyRef,
  toast,
  setToast,
  setSavedAt,
  setSaveStatus,
  setIcon,
  showInfo,
  serializeDoc,
  scheduleSave,
  cancelPendingSave,
  resumeSave,
}: {
  editor: EditorInstance;
  pages: Record<string, PageMeta>;
  trash: TrashEntry[];
  select: (id: string | null) => void;
  refresh: (q?: string) => Promise<void>;
  pageIdRef: MutableRefObject<string>;
  titleRef: MutableRefObject<string>;
  lastSavedRef: MutableRefObject<{
    title: string;
    body: string;
    cardIds: string[];
    updated: string;
  }>;
  dirtyRef: MutableRefObject<boolean>;
  toast: EditorToastState | null;
  setToast: (t: EditorToastState | null) => void;
  setSavedAt: (d: Date) => void;
  setSaveStatus: (s: SaveStatus) => void;
  setIcon: (icon: string | undefined) => void;
  showInfo: (message: string) => void;
  serializeDoc: (ed: EditorInstance) => { body: string; cardIds: string[] };
  scheduleSave: () => void;
  cancelPendingSave: () => void;
  resumeSave: () => void;
}) {
  const [cardDeleteTarget, setCardDeleteTarget] = useState<{
    blockId: string;
    childId: string;
    title: string;
  } | null>(null);
  const [togglingNoSync, setTogglingNoSync] = useState(false);

  const openCard = useCallback(
    (id: string) => {
      useWorkspaceView.getState().openPage();
      select(id);
      void refresh();
    },
    [select, refresh]
  );

  // R-T6-delete-card: card menu Delete = DELETE child (trash) FIRST, then
  // PATCH parent with the body minus exactly one line (client strips only
  // after DELETE 200; no server cascade).
  const deleteCard = useCallback((blockId: string, childId: string, childTitle: string) => {
    setCardDeleteTarget({ blockId, childId, title: childTitle });
  }, []);

  const confirmDeleteCard = useCallback(async () => {
    if (!cardDeleteTarget) return;
    const { blockId, childId } = cardDeleteTarget;
    setCardDeleteTarget(null);
    try {
      await getMizeClient().deletePage(childId);
      const current = serializeDoc(editor);
      const stripped = stripFirstLinkLine(
        getMizeClient().toStoredBody(current.body, pageIdRef.current),
        childId
      );
      const savedMeta = await getMizeClient().updatePage(pageIdRef.current, { body: stripped });
      try {
        editor.removeBlocks([blockId]);
      } catch {
        /* block already gone — next save converges from the doc */
      }
      lastSavedRef.current = {
        title: titleRef.current,
        body: stripped,
        cardIds: current.cardIds.filter((c) => c !== childId),
        updated: savedMeta?.updated ?? lastSavedRef.current.updated,
      };
      dirtyRef.current = false;
      setSavedAt(new Date());
      setSaveStatus("saved");
      void refresh();
    } catch (e) {
      showInfo((e as Error).message);
    }
  }, [
    cardDeleteTarget,
    dirtyRef,
    editor,
    lastSavedRef,
    pageIdRef,
    refresh,
    serializeDoc,
    setSaveStatus,
    setSavedAt,
    showInfo,
    titleRef,
  ]);

  const restoreCard = useCallback(
    async (childId: string) => {
      try {
        await getMizeClient().restorePage(childId);
        await refresh();
        showInfo("Đã khôi phục trang con từ thùng rác.");
      } catch (e) {
        showInfo((e as Error).message);
      }
    },
    [refresh, showInfo]
  );

  const removeBrokenCard = useCallback(
    (blockId: string, childId: string) => {
      try {
        editor.removeBlocks([blockId]);
        lastSavedRef.current.cardIds = lastSavedRef.current.cardIds.filter((c) => c !== childId);
        scheduleSave();
      } catch (e) {
        showInfo((e as Error).message);
      }
    },
    [editor, lastSavedRef, scheduleSave, showInfo]
  );

  const createChildPage = useCallback(
    async (name: string) => {
      const childTitle = sanitizeCardTitle(name) || "Trang mới";
      try {
        const meta = await getMizeClient().createPage(childTitle, pageIdRef.current);
        insertOrUpdateBlockForSlashMenu(editor, {
          type: "pageCard",
          props: { pageId: meta.id, title: meta.title },
        });
        void refresh();
      } catch (e) {
        showInfo((e as Error).message);
      }
    },
    [editor, pageIdRef, refresh, showInfo]
  );

  const insertExistingPageCard = useCallback(
    (target: PageMeta) => {
      insertOrUpdateBlockForSlashMenu(editor, {
        type: "pageCard",
        props: { pageId: target.id, title: target.title },
      });
    },
    [editor]
  );

  const linkCandidates = useCallback(
    (q: string): DefaultReactSuggestionItem[] => {
      const idx = { version: 1 as const, updatedAt: "", pages, trash };
      const trimmed = q.trim();
      const matched = trimmed
        ? searchPages(idx, trimmed)
        : Object.values(pages).sort((a, b) => a.title.localeCompare(b.title, "vi"));
      return matched
        .filter((p) => p.id !== pageIdRef.current)
        .slice(0, 8)
        .map((p) => ({
          title: p.title,
          icon: (
            <PageIcon
              icon={p.icon}
              className="h-4 w-4 text-zinc-500 dark:text-zinc-400"
              emojiClassName="text-sm leading-none"
            />
          ),
          subtext: `Liên kết tới trang (${p.id})`,
          aliases: ["link", "wiki"],
          group: "Liên kết trang",
          onItemClick: () => insertExistingPageCard(p),
        }));
    },
    [pages, trash, pageIdRef, insertExistingPageCard]
  );

  const getSlashItems = useCallback(
    async (query: string): Promise<DefaultReactSuggestionItem[]> => {
      const defaults = getDefaultReactSlashMenuItems(editor);
      const currentIsTemplate = Boolean(pages[pageIdRef.current]?.isTemplate);
      const pageMatch = !currentIsTemplate ? query.match(/^page(?:\s+(.*))?$/i) : null;
      if (pageMatch) {
        const label = (pageMatch[1] ?? "").trim() || "Trang mới";
        return [
          {
            title: `Tạo trang con “${label}”`,
            subtext: "Tạo folder con + thẻ page tại đây",
            aliases: ["page", "trang con", "subpage"],
            group: "Trang",
            onItemClick: () => {
              void createChildPage(label);
            },
          },
        ];
      }
      const linkMatch = query.match(/^link(?:\s+(.*))?$/i);
      if (linkMatch) {
        const list = linkCandidates(linkMatch[1] ?? "");
        return list.length > 0
          ? list
          : [
              {
                title: "Không tìm thấy trang phù hợp",
                subtext: "Thử từ khóa khác hoặc dùng /page để tạo trang mới",
                group: "Liên kết trang",
                onItemClick: () => {},
              },
            ];
      }
      const taskMatch = query.match(/^task(?:\s+(.*))?$/i);
      if (taskMatch) {
        const label = (taskMatch[1] ?? "").trim();
        if (label) {
          return [
            {
              title: `Tạo việc hôm nay “${label}”`,
              subtext: "Tạo công việc gắn với trang này",
              aliases: ["task", "viec", "todo"],
              group: "Công việc",
              onItemClick: () => {
                void useTasks
                  .getState()
                  .createTask({
                    title: label,
                    dueDate: todayYmd(),
                    pageId: pageIdRef.current,
                  })
                  .then((created) => {
                    if (created) showInfo(`Đã thêm việc “${created.title}”`);
                  });
              },
            },
          ];
        }
        return [
          {
            title: "Thêm việc cho trang này",
            subtext: "Mở ô thêm công việc ở cuối trang",
            aliases: ["task", "viec", "todo"],
            group: "Công việc",
            onItemClick: () => {
              window.dispatchEvent(
                new CustomEvent("mize:focus-page-tasks", {
                  detail: { pageId: pageIdRef.current },
                })
              );
            },
          },
        ];
      }
      const customItems: DefaultReactSuggestionItem[] = [
        {
          title: "Thêm việc cho trang (/task)",
          subtext: "Tạo công việc gắn với trang hiện tại",
          aliases: ["task", "viec", "todo"],
          group: "Công việc",
          onItemClick: () => {
            window.dispatchEvent(
              new CustomEvent("mize:focus-page-tasks", {
                detail: { pageId: pageIdRef.current },
              })
            );
          },
        },
        ...(currentIsTemplate
          ? []
          : [
              {
                title: "Tạo trang con mới (/page)",
                subtext: "Tạo folder con + thẻ page tại đây",
                aliases: ["page", "trang con", "subpage"],
                group: "Trang",
                onItemClick: () => {
                  void createChildPage("Trang mới");
                },
              },
            ]),
        ...linkCandidates("").slice(0, 3).map((item) => ({ ...item, group: "Trang" })),
      ];
      return filterSuggestionItems([...customItems, ...defaults], query);
    },
    [editor, createChildPage, linkCandidates, showInfo, pages, pageIdRef]
  );

  const getWikiLinkItems = useCallback(
    async (query: string): Promise<DefaultReactSuggestionItem[]> => linkCandidates(query),
    [linkCandidates]
  );

  const undoUnlink = useCallback(() => {
    const t = toast;
    if (!t || t.kind !== "unlink" || !t.childId) return;
    const childId = t.childId;
    const parentId = pageIdRef.current;
    setToast(null);
    const last = editor.document[editor.document.length - 1];
    try {
      if (last) {
        editor.insertBlocks(
          [{ type: "pageCard", props: { pageId: childId, title: t.childTitle ?? "Trang" } }],
          last,
          "after"
        );
      }
      if (parentId) {
        void getMizeClient()
          .updatePage(childId, { parentId })
          .then(() => refresh())
          .catch(() => {
            /* child may have been trashed separately; card restore still succeeded */
          });
      }
    } catch (e) {
      showInfo((e as Error).message);
    }
  }, [toast, pageIdRef, setToast, editor, refresh, showInfo]);

  const applyIcon = useCallback(
    async (nextIcon: string | null) => {
      try {
        const updatedMeta = await getMizeClient().updatePage(pageIdRef.current, { icon: nextIcon });
        setIcon(updatedMeta.icon);
        await refresh();
      } catch (e) {
        showInfo((e as Error).message);
      }
    },
    [pageIdRef, refresh, setIcon, showInfo]
  );

  const reparentTo = useCallback(
    async (newParentId: string) => {
      try {
        await getMizeClient().updatePage(pageIdRef.current, { parentId: newParentId });
        await refresh();
      } catch (e) {
        showInfo((e as Error).message);
      }
    },
    [pageIdRef, refresh, showInfo]
  );

  const toggleNoSync = useCallback(async () => {
    const id = pageIdRef.current;
    if (!id || togglingNoSync) return;
    const nextNoSync = !Boolean(pages[id]?.noSync);
    setTogglingNoSync(true);
    try {
      await getMizeClient().updatePage(id, { noSync: nextNoSync });
      await refresh();
      void useSync.getState().refresh();
      showInfo(
        nextNoSync
          ? "Trang này chỉ lưu trên máy (không đồng bộ lên GitHub)"
          : "Đã bật lại đồng bộ GitHub cho trang này"
      );
    } catch (e) {
      showInfo((e as Error).message);
    } finally {
      setTogglingNoSync(false);
    }
  }, [pageIdRef, pages, refresh, showInfo, togglingNoSync]);

  const deleteCurrentPage = useCallback(async () => {
    const id = pageIdRef.current;
    if (!id) return false;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("mize:page-deleting", { detail: { pageId: id } }));
    }
    return executeSoftDeleteCurrentPage({
      pageId: id,
      cancelPendingSave,
      restoreSaveOnError: resumeSave,
      deletePage: (targetId) => getMizeClient().deletePage(targetId, false),
      refreshPages: () => refresh(),
      refreshSync: () => {
        void useSync.getState().refresh();
      },
      onOpenTree: () => {
        if (typeof window !== "undefined") {
          window.dispatchEvent(new Event("mize:open-tree"));
        }
      },
      onError: showInfo,
    });
  }, [cancelPendingSave, pageIdRef, refresh, resumeSave, showInfo]);

  return {
    cardDeleteTarget,
    setCardDeleteTarget,
    togglingNoSync,
    openCard,
    deleteCard,
    confirmDeleteCard,
    restoreCard,
    removeBrokenCard,
    createChildPage,
    getSlashItems,
    getWikiLinkItems,
    undoUnlink,
    applyIcon,
    reparentTo,
    toggleNoSync,
    deleteCurrentPage,
  };
}
