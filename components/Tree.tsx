"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Cloud,
  CloudOff,
  Loader2,
  Moon,
  Plus,
  RefreshCw,
  Search,
  Sun,
  UserRound,
  X,
} from "lucide-react";
import { usePages } from "@/store/usePages";
import { isSyncConfiguredForHistory, useSync } from "@/store/useSync";
import { useTasks } from "@/store/useTasks";
import { useWorkspaceView } from "@/store/useWorkspaceView";
import { getMizeClient, getPlatformCapabilities, getWebRuntimeBridge } from "@/src/client";
import {
  canReparent,
  orphanRegularPages,
  recentPages,
  regularTreeChildren,
  templatePages,
  validParentCandidates,
} from "@/lib/pages/selectors";
import { countTodayBadge, todayYmd } from "@/lib/tasks/selectors";
import { canDropPageOnRoot, extractDraggedPageId } from "@/lib/drag-drop";
import { usePullToRefresh } from "@/lib/mobile/usePullToRefresh";
import { useTheme } from "@/lib/theme";
import type { IndexShape, PageMeta, TrashEntry } from "@/lib/pages/types";
import { readUiStorage, writeUiStorage } from "@/lib/ui-storage";
import type { TemplatePickerRequest } from "./TemplatePickerModal";
import {
  cancelEditorSaveForDelete,
  countAffected,
  EmptyConfirm,
  MovePageModal,
  notifyEditorDeleteFailed,
  SoftDeleteConfirm,
} from "./tree/TreeModals";
import { TreePageRow } from "./tree/TreePageRow";
import {
  TreeRecentSection,
  TreeTasksSection,
  TreeTemplatesSection,
  TreeTrashSection,
} from "./tree/TreeAuxSections";

const TREE_RECENT_OPEN_KEY = "mize:treeRecentOpen";
const TREE_RECENT_LIMIT = 5;

export interface TreeProps {
  onSelect?: (id: string) => void;
  onNavigateView?: () => void;
  onOpenTemplatePicker?: (req?: TemplatePickerRequest) => void;
}

export function Tree({ onSelect, onNavigateView, onOpenTemplatePicker }: TreeProps = {}) {
  const { pages, trash, currentId, loading, error, refresh, select } = usePages();
  const syncState = useSync((s) => s.state);
  const openPageHistory = useSync((s) => s.openPageHistory);
  const canShowHistory = isSyncConfiguredForHistory(syncState);
  const tasks = useTasks((s) => s.tasks);
  const workspaceView = useWorkspaceView((s) => s.view);
  const syncBusy = useSync((s) => s.busy);
  const { effective: resolvedTheme, setPref: setThemePref } = useTheme();
  const caps = getPlatformCapabilities();
  const [recentOpen, setRecentOpen] = useState(true);
  const [templatesOpen, setTemplatesOpen] = useState(true);
  const [tasksSectionOpen, setTasksSectionOpen] = useState(true);
  const [q, setQ] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [menuOpen, setMenuOpen] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameFolder, setRenameFolder] = useState(false);
  const [draft, setDraft] = useState("");
  const [trashOpen, setTrashOpen] = useState(false);
  const [opError, setOpError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [softDeleteTarget, setSoftDeleteTarget] = useState<PageMeta | null>(null);
  const [moveTarget, setMoveTarget] = useState<PageMeta | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const draggingIdRef = useRef<string | null>(null);
  const dragRafRef = useRef<number | null>(null);
  const [emptyTarget, setEmptyTarget] = useState<TrashEntry | null>(null);
  const [understood, setUnderstood] = useState(false);
  const firstQ = useRef(true);

  const clearDragState = useCallback(() => {
    if (dragRafRef.current !== null) {
      cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = null;
    }
    draggingIdRef.current = null;
    setDraggingId(null);
    setDragOverId(null);
  }, []);

  useEffect(() => {
    return () => {
      if (dragRafRef.current !== null) {
        cancelAnimationFrame(dragRafRef.current);
      }
    };
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const raw = readUiStorage(TREE_RECENT_OPEN_KEY);
    if (raw === "0") setRecentOpen(false);
  }, []);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q), 300);
    return () => clearTimeout(t);
  }, [q]);

  // R-T9-t5minors: single fetch on mount — the mount effect above covers the
  // initial load; the debounced search effect skips its first run.
  useEffect(() => {
    if (firstQ.current) {
      firstQ.current = false;
      return;
    }
    void refresh(debouncedQ);
  }, [debouncedQ, refresh]);

  const idx: IndexShape = useMemo(
    () => ({ version: 1, updatedAt: "", pages, trash }),
    [pages, trash]
  );
  const searching = debouncedQ.trim().length > 0;

  useEffect(() => {
    if (searching || q.trim().length > 0 || renaming !== null) {
      clearDragState();
    }
  }, [searching, q, renaming, clearDragState]);

  useEffect(() => {
    const activeId = draggingIdRef.current || draggingId;
    if (activeId && !pages[activeId]) {
      clearDragState();
    }
  }, [draggingId, pages, clearDragState]);

  const recent = useMemo(() => recentPages(pages, TREE_RECENT_LIMIT), [pages]);
  const roots = useMemo(() => regularTreeChildren(idx, "root"), [idx]);
  const orphans = useMemo(() => orphanRegularPages(pages), [pages]);
  const customTemplates = useMemo(() => templatePages(pages), [pages]);
  const flatResults = useMemo(
    () =>
      [...Object.values(pages)].sort((a, b) => a.title.localeCompare(b.title, "vi")),
    [pages]
  );
  const todayCount = useMemo(() => countTodayBadge(tasks, todayYmd()), [tasks]);

  const toggleRecentOpen = () => {
    setRecentOpen((prev) => {
      const next = !prev;
      writeUiStorage(TREE_RECENT_OPEN_KEY, next ? "1" : "0");
      return next;
    });
  };

  const toggle = (id: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const pick = (id: string) => {
    useWorkspaceView.getState().openPage();
    select(id);
    setMenuOpen(null);
    onSelect?.(id);
  };

  const createChild = async (parentId: string) => {
    setOpError(null);
    setMenuOpen(null);
    try {
      const meta = await getMizeClient().createPage("Trang mới", parentId);
      await refresh(debouncedQ);
      pick(meta.id);
      setRenameFolder(false);
      setDraft(meta.title);
      setRenaming(meta.id);
    } catch (e) {
      setOpError((e as Error).message);
    }
  };

  const commitRename = async (id: string) => {
    const title = draft.trim();
    const withFolder = renameFolder;
    setRenaming(null);
    setRenameFolder(false);
    if (!title || (!withFolder && title === pages[id]?.title)) return;
    setOpError(null);
    try {
      await getMizeClient().updatePage(id, {
        title,
        ...(withFolder ? { renameFolder: true } : {}),
      });
      await refresh(debouncedQ);
    } catch (e) {
      setOpError((e as Error).message);
    }
  };

  const confirmSoftDelete = async () => {
    if (!softDeleteTarget) return;
    const page = softDeleteTarget;
    setSoftDeleteTarget(null);
    setOpError(null);
    try {
      await cancelEditorSaveForDelete(page.id);
      await getMizeClient().deletePage(page.id);
      const pagesStore = usePages.getState();
      pagesStore.removeFromHistory(page.id);
      if (pagesStore.currentId === page.id) select(null, { recordHistory: false });
      await refresh(debouncedQ);
      void useSync.getState().refresh();
      setNotice(`Đã chuyển “${page.title}” vào Thùng rác`);
    } catch (e) {
      notifyEditorDeleteFailed(page.id);
      setOpError((e as Error).message);
    }
  };

  const copyId = async (page: PageMeta) => {
    setMenuOpen(null);
    try {
      await navigator.clipboard?.writeText(page.id);
      setNotice(`Đã sao chép ID: ${page.id}`);
    } catch {
      setNotice(`ID trang: ${page.id}`);
    }
  };

  const toggleNoSync = async (page: PageMeta) => {
    setMenuOpen(null);
    setOpError(null);
    const nextNoSync = !page.noSync;
    try {
      await getMizeClient().updatePage(page.id, { noSync: nextNoSync });
      await refresh(debouncedQ);
      void useSync.getState().refresh();
      setNotice(
        nextNoSync
          ? `Đã đánh dấu “${page.title}” chỉ lưu trên máy (không sync GitHub)`
          : `Đã bật lại đồng bộ GitHub cho “${page.title}”`
      );
    } catch (e) {
      setOpError((e as Error).message);
    }
  };

  const saveAsTemplate = async (page: PageMeta) => {
    setMenuOpen(null);
    setOpError(null);
    const saveFn = getMizeClient().savePageAsTemplate;
    if (!saveFn) {
      setOpError("Client hiện tại chưa hỗ trợ lưu trang thành mẫu.");
      return;
    }
    try {
      const created = await saveFn(page.id);
      setTemplatesOpen(true);
      await refresh(debouncedQ);
      pick(created.id);
      setNotice(`Đã lưu bản sao “${page.title}” vào Mẫu của tôi — trang gốc giữ nguyên`);
    } catch (e) {
      setOpError((e as Error).message);
    }
  };

  const movePageTo = async (id: string, targetParentId: string) => {
    if (!canReparent(pages, id, targetParentId)) return;
    if (pages[id]?.parentId === targetParentId) return;
    setOpError(null);
    try {
      await getMizeClient().updatePage(id, { parentId: targetParentId });
      await refresh(debouncedQ);
      setNotice(
        targetParentId === "root"
          ? `Đã chuyển “${pages[id]?.title ?? id}” về gốc`
          : `Đã chuyển “${pages[id]?.title ?? id}” vào “${pages[targetParentId]?.title ?? targetParentId}”`
      );
    } catch (e) {
      setOpError((e as Error).message);
    }
  };

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 2500);
    return () => clearTimeout(t);
  }, [notice]);

  // R-T9-apis: restore one trash entry (missing parent -> root + Orphan).
  const restoreEntry = async (id: string) => {
    setOpError(null);
    try {
      const meta = await getMizeClient().restorePage(id);
      await refresh(debouncedQ);
      pick(meta.id);
    } catch (e) {
      setOpError((e as Error).message);
    }
  };

  const openEmpty = (t: TrashEntry) => {
    setUnderstood(false);
    setEmptyTarget(t);
  };

  // R-T9-empty-confirm: per-entry permanent delete, only after the 2-step
  // dialog (name + affected descendants + "Tôi hiểu" checkbox).
  const confirmEmpty = async () => {
    if (!emptyTarget || !understood) return;
    const id = emptyTarget.id;
    const title = emptyTarget.title || id;
    setEmptyTarget(null);
    setUnderstood(false);
    setOpError(null);
    try {
      await getMizeClient().deletePage(id, true);
      await refresh(debouncedQ);
      void useSync.getState().refresh();
      setNotice(`Đã xóa vĩnh viễn “${title}”`);
    } catch (e) {
      setOpError((e as Error).message);
    }
  };

  const focusRow = (el: HTMLElement | null, dir: 1 | -1) => {
    if (!el) return;
    const rows = Array.from(document.querySelectorAll<HTMLElement>("[data-tree-row]"));
    const i = rows.indexOf(el);
    rows[i + dir]?.focus();
  };

  const rowKey = (el: HTMLElement | null, e: React.KeyboardEvent, page: PageMeta, hasKids: boolean) => {
    if (renaming === page.id) return;
    if (e.key === "Enter") pick(page.id);
    else if (e.key === "ArrowDown") {
      e.preventDefault();
      focusRow(el, 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      focusRow(el, -1);
    } else if (e.key === "ArrowRight" && hasKids && collapsed.has(page.id)) toggle(page.id);
    else if (e.key === "ArrowLeft" && hasKids && !collapsed.has(page.id)) toggle(page.id);
    else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "a" && !page.isTemplate) {
      e.preventDefault();
      void createChild(page.id);
    } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "r") {
      e.preventDefault();
      setRenameFolder(false);
      setDraft(page.title);
      setRenaming(page.id);
    } else if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      setSoftDeleteTarget(page);
    }
  };

  const renderRow = (page: PageMeta, depth: number) => (
    <TreePageRow
      key={page.id}
      page={page}
      depth={depth}
      idx={idx}
      pages={pages}
      searching={searching}
      queryText={q}
      collapsed={collapsed}
      workspaceView={workspaceView}
      currentId={currentId}
      menuOpen={menuOpen}
      renaming={renaming}
      draft={draft}
      draggingId={draggingId}
      dragOverId={dragOverId}
      draggingIdRef={draggingIdRef}
      dragRafRef={dragRafRef}
      onOpenTemplatePicker={onOpenTemplatePicker}
      onSetDraggingId={setDraggingId}
      onSetDragOverId={setDragOverId}
      onClearDragState={clearDragState}
      onMovePageTo={(id, targetParentId) => void movePageTo(id, targetParentId)}
      onPick={pick}
      onRowKeyDown={rowKey}
      onToggleCollapse={toggle}
      onSetDraft={setDraft}
      onCommitRename={(id) => void commitRename(id)}
      onCancelRename={() => {
        setRenaming(null);
        setRenameFolder(false);
      }}
      onStartRename={(target, withFolder) => {
        setMenuOpen(null);
        setRenameFolder(withFolder);
        setDraft(target.title);
        setRenaming(target.id);
      }}
      onSetMenuOpen={setMenuOpen}
      onCreateChild={(parentId) => void createChild(parentId)}
      onSetMoveTarget={setMoveTarget}
      onSaveAsTemplate={(target) => void saveAsTemplate(target)}
      canShowHistory={canShowHistory}
      onOpenHistory={(target) => openPageHistory(target.id)}
      onToggleNoSync={(target) => void toggleNoSync(target)}
      onCopyId={(target) => void copyId(target)}
      onSetSoftDeleteTarget={setSoftDeleteTarget}
    />
  );

  const banner = error ?? opError;
  const syncConfigured = Boolean(syncState && syncState.status !== "unconfigured");
  const pullToRefresh = usePullToRefresh(true, async () => {
    if (syncConfigured) {
      await useSync.getState().syncNow();
    }
    await refresh(debouncedQ);
  });

  const conflictsCount = syncState?.conflicts?.length ?? 0;
  const secretWarningsCount = syncState?.secretWarnings?.length ?? 0;
  const blockedBySecrets = syncState?.status === "blockedSecrets" || secretWarningsCount > 0;
  const syncOffline = syncState?.status === "offline";
  const syncErrored = syncState?.status === "error";
  const isGuestWeb = getWebRuntimeBridge()?.getSnapshot().authMode === "guest";
  const dirtyCount = syncState?.dirtyCount ?? 0;
  const handleMobileSyncClick = () => {
    if (isGuestWeb) {
      window.dispatchEvent(new CustomEvent("mize:open-settings", { detail: { tab: "general" } }));
      return;
    }
    if (!syncConfigured) {
      window.dispatchEvent(new CustomEvent("mize:open-settings", { detail: { tab: "github" } }));
      return;
    }
    if (conflictsCount > 0) {
      useSync.getState().openConflicts();
      return;
    }
    if (blockedBySecrets) {
      useSync.getState().openSecretWarnings();
      return;
    }
    if (syncState?.status === "error") {
      window.dispatchEvent(new CustomEvent("mize:open-settings", { detail: { tab: "github" } }));
      return;
    }
    void useSync.getState().syncNow();
  };

  return (
    <div className="flex h-full flex-col" role="tree" aria-label="Cây trang">
      <div className="mb-2 flex items-center justify-between gap-1.5 px-2.5 md:hidden">
        <button
          type="button"
          onClick={handleMobileSyncClick}
          disabled={syncBusy}
          className={`flex min-h-[36px] min-w-0 flex-1 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition ${
            conflictsCount > 0 || blockedBySecrets
              ? "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-700/60 dark:bg-amber-950/40 dark:text-amber-200"
              : syncErrored
                ? "border-red-200 bg-red-50 text-red-700 dark:border-red-800/60 dark:bg-red-950/40 dark:text-red-300"
                : "border-zinc-200/80 bg-white text-zinc-700 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-200"
          }`}
        >
          {isGuestWeb ? (
            <UserRound className="h-3.5 w-3.5 shrink-0 text-zinc-500 dark:text-zinc-400" />
          ) : syncBusy ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-zinc-500" />
          ) : conflictsCount > 0 || blockedBySecrets ? (
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
          ) : syncErrored ? (
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-red-500" />
          ) : !syncConfigured || syncOffline ? (
            <CloudOff className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
          ) : (
            <Cloud className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
          )}
          <span className="truncate">
            {isGuestWeb
              ? "Chế độ Guest · Lưu trên trình duyệt"
              : syncBusy
                ? "Đang đồng bộ…"
                : conflictsCount > 0
                  ? `Xung đột (${conflictsCount})`
                  : blockedBySecrets
                    ? `Cảnh báo bí mật (${secretWarningsCount || 1})`
                    : syncErrored
                      ? "Lỗi sync"
                      : syncOffline
                        ? "Ngoại tuyến"
                        : !syncConfigured
                          ? "Chưa bật GitHub Sync"
                          : dirtyCount > 0
                            ? `Chờ đồng bộ (${dirtyCount})`
                            : "Đã đồng bộ GitHub"}
          </span>
        </button>
        <button
          type="button"
          onClick={() => setThemePref(resolvedTheme === "dark" ? "light" : "dark")}
          aria-label={resolvedTheme === "dark" ? "Chuyển sang giao diện sáng" : "Chuyển sang giao diện tối"}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-zinc-200/80 bg-white text-zinc-600 transition hover:bg-zinc-50 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-300"
        >
          {resolvedTheme === "dark" ? (
            <Sun className="h-4 w-4" strokeWidth={1.75} />
          ) : (
            <Moon className="h-4 w-4" strokeWidth={1.75} />
          )}
        </button>
      </div>
      <div className="relative px-2.5 pb-2">
        <div className="flex items-center gap-1.5">
          <div className="relative flex min-w-0 flex-1 items-center">
            <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Tìm trang…"
              aria-label="Tìm kiếm trang"
              className="h-9 w-full rounded-lg border border-zinc-200/90 bg-white/80 pl-8 pr-7 text-base text-zinc-900 outline-none transition placeholder:text-zinc-400 focus:border-zinc-400 focus:bg-white focus:ring-2 focus:ring-zinc-900/10 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:border-white/30 dark:focus:bg-white/[0.06] sm:h-8 sm:text-[13px]"
            />
            {q && (
              <button
                type="button"
                onClick={() => setQ("")}
                aria-label="Xóa tìm kiếm"
                className="absolute right-1.5 flex h-6 w-6 items-center justify-center rounded text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 sm:h-5 sm:w-5"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
          <button
            type="button"
            aria-label="Tạo trang gốc"
            title="Tạo trang gốc"
            onClick={() => void createChild("root")}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-zinc-200/90 bg-white/80 text-zinc-600 transition hover:border-zinc-300 hover:bg-white hover:text-zinc-900 active:scale-95 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.08] sm:h-8 sm:w-8"
          >
            <Plus className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>
        {!caps.isMobile && canDropPageOnRoot(pages, draggingId) && (
          <div
            onDragOver={(e) => {
              const src = draggingIdRef.current || draggingId;
              if (!canDropPageOnRoot(pages, src)) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              setDragOverId((cur) => (cur === "__root__" ? cur : "__root__"));
            }}
            onDragLeave={(e) => {
              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
              setDragOverId((cur) => (cur === "__root__" ? null : cur));
            }}
            onDrop={(e) => {
              const src = extractDraggedPageId(draggingIdRef.current || draggingId, e.dataTransfer);
              if (!src) return;
              e.preventDefault();
              e.stopPropagation();
              clearDragState();
              if (canDropPageOnRoot(pages, src)) void movePageTo(src, "root");
            }}
            className={`absolute inset-x-2.5 top-0 bottom-2 z-10 flex items-center justify-center rounded-lg border border-dashed px-2 text-xs font-medium backdrop-blur-sm transition ${
              dragOverId === "__root__"
                ? "border-zinc-600 bg-zinc-100/95 text-zinc-900 dark:border-white/40 dark:bg-white/[0.12] dark:text-zinc-100"
                : "border-zinc-300 bg-white/95 text-zinc-600 dark:border-zinc-700 dark:bg-zinc-900/95 dark:text-zinc-300"
            }`}
          >
            Thả vào đây để chuyển về Gốc (Root)
          </div>
        )}
      </div>
      {banner && (
        <div role="alert" className="mx-2.5 mb-2 rounded-lg border border-red-200 bg-red-50/80 px-2.5 py-1.5 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
          {banner}{" "}
          <button type="button" className="underline" onClick={() => void refresh(debouncedQ)}>
            Thử lại
          </button>
          {" · "}
          <button
            type="button"
            className="underline"
            onClick={() => {
              void getMizeClient()
                .rebuildIndex()
                .then(() => {
                  setOpError(null);
                  return refresh(debouncedQ);
                })
                .catch((e) => setOpError((e as Error).message));
            }}
          >
            Rebuild index
          </button>
        </div>
      )}
      {notice && (
        <div role="status" className="mx-2.5 mb-2 rounded-lg border border-zinc-200/90 bg-zinc-50/90 px-2.5 py-1 text-xs text-zinc-700 dark:border-white/[0.1] dark:bg-white/[0.05] dark:text-zinc-200">
          {notice}
        </div>
      )}
      <div
        {...pullToRefresh.bind}
        className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-3"
      >
        {(pullToRefresh.pullDistance > 8 || pullToRefresh.isRefreshing) && (
          <div className="flex items-center justify-center gap-1.5 py-1.5 text-[11px] text-zinc-500 dark:text-zinc-400">
            <RefreshCw
              className={`h-3 w-3 ${pullToRefresh.isRefreshing ? "animate-spin" : ""}`}
              strokeWidth={1.85}
            />
            <span>
              {pullToRefresh.isRefreshing
                ? "Đang làm mới…"
                : pullToRefresh.readyToRefresh
                  ? "Thả để làm mới"
                  : "Kéo xuống để làm mới"}
            </span>
          </div>
        )}
        {loading && Object.keys(pages).length === 0 ? (
          <div aria-label="Đang tải" className="space-y-1.5 px-2 pt-1">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="h-6 animate-pulse rounded-md bg-zinc-200/70 dark:bg-white/[0.06]" />
            ))}
          </div>
        ) : searching ? (
          flatResults.length === 0 ? (
            <p className="px-2.5 pt-2 text-xs text-zinc-500">Không tìm thấy trang nào.</p>
          ) : (
            <div className="space-y-0.5">
              <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                Kết quả ({flatResults.length})
              </div>
              {flatResults.map((p) => renderRow(p, 0))}
            </div>
          )
        ) : (
          <>
            <TreeRecentSection
              recent={recent}
              pages={pages}
              recentOpen={recentOpen}
              workspaceView={workspaceView}
              currentId={currentId}
              onToggleOpen={toggleRecentOpen}
              onPick={pick}
            />
            <div className="space-y-0.5">
              <div className="flex items-center justify-between px-2 pb-1">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                  Trang
                </span>
                {onOpenTemplatePicker && (
                  <button
                    type="button"
                    onClick={() => onOpenTemplatePicker({ targetParentId: "root" })}
                    className="text-[11px] font-medium text-zinc-600 transition hover:text-zinc-900 hover:underline dark:text-zinc-400 dark:hover:text-zinc-100"
                  >
                    + Từ mẫu
                  </button>
                )}
              </div>
              {roots.length === 0 && orphans.length === 0 ? (
                <p className="px-2.5 pt-1 text-xs leading-relaxed text-zinc-500">
                  Chưa có trang nào. Nhấn <span className="font-semibold">+</span> để tạo trang đầu tiên.
                </p>
              ) : (
                <>
                  {roots.map((p) => renderRow(p, 0))}
                  {orphans.length > 0 && (
                    <div className="mt-3 pt-2">
                      <div className="flex items-center gap-1.5 px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-amber-600 dark:text-amber-400">
                        Orphan
                        <span
                          className="rounded-full bg-amber-100 px-1.5 text-[10px] font-semibold text-amber-800 dark:bg-amber-950 dark:text-amber-300"
                          aria-label={`${orphans.length} trang mồ côi`}
                        >
                          {orphans.length}
                        </span>
                      </div>
                      {orphans.map((p) => renderRow(p, 1))}
                    </div>
                  )}
                </>
              )}
            </div>
          </>
        )}
        {!searching && (
          <>
            <TreeTemplatesSection
              customTemplates={customTemplates}
              templatesOpen={templatesOpen}
              onToggleOpen={() => setTemplatesOpen((v) => !v)}
              renderTemplateRow={(t) => renderRow(t, 0)}
            />
            <TreeTasksSection
              tasksSectionOpen={tasksSectionOpen}
              workspaceView={workspaceView}
              todayCount={todayCount}
              onToggleOpen={() => setTasksSectionOpen((v) => !v)}
              onOpenToday={() => {
                useWorkspaceView.getState().openToday();
                setMenuOpen(null);
                onNavigateView?.();
              }}
              onOpenCalendar={() => {
                useWorkspaceView.getState().openCalendar();
                setMenuOpen(null);
                onNavigateView?.();
              }}
            />
            <TreeTrashSection
              trash={trash}
              pages={pages}
              trashOpen={trashOpen}
              onToggleOpen={() => setTrashOpen((v) => !v)}
              onRestore={(id) => void restoreEntry(id)}
              onOpenEmpty={openEmpty}
            />
          </>
        )}
      </div>
      {moveTarget && (
        <MovePageModal
          page={moveTarget}
          candidates={validParentCandidates(pages, moveTarget.id)}
          onCancel={() => setMoveTarget(null)}
          onSelect={(newParentId) => {
            const id = moveTarget.id;
            setMoveTarget(null);
            void movePageTo(id, newParentId);
          }}
        />
      )}
      {softDeleteTarget && (
        <SoftDeleteConfirm
          page={softDeleteTarget}
          affected={countAffected(pages, softDeleteTarget.id)}
          onCancel={() => setSoftDeleteTarget(null)}
          onConfirm={() => void confirmSoftDelete()}
        />
      )}
      {emptyTarget && (
        <EmptyConfirm
          entry={emptyTarget}
          affected={countAffected(pages, emptyTarget.id)}
          understood={understood}
          onToggleUnderstood={setUnderstood}
          onCancel={() => setEmptyTarget(null)}
          onConfirm={() => void confirmEmpty()}
        />
      )}
    </div>
  );
}
