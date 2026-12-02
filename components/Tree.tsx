"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRight,
  Bookmark,
  CalendarDays,
  ChevronRight,
  Cloud,
  CloudOff,
  Copy,
  FolderInput,
  FolderPen,
  LayoutTemplate,
  MoreHorizontal,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import { usePages } from "@/store/usePages";
import { useSync } from "@/store/useSync";
import { useTasks } from "@/store/useTasks";
import { useWorkspaceView } from "@/store/useWorkspaceView";
import { getMizeClient } from "@/src/client";
import {
  canReparent,
  orphanRegularPages,
  recentPageContextLabel,
  recentPages,
  regularTreeChildren,
  templatePages,
  validParentCandidates,
} from "@/lib/pages/selectors";
import { countTodayBadge, todayYmd } from "@/lib/tasks/selectors";
import {
  MIZE_PAGE_DND_MIME,
  canDropPageOnRoot,
  canDropPageOnRow,
  extractDraggedPageId,
} from "@/lib/drag-drop";
import type { IndexShape, PageMeta, TrashEntry } from "@/lib/pages/types";
import { readUiStorage, writeUiStorage } from "@/lib/ui-storage";
import { PageIcon } from "./PageIcon";
import type { TemplatePickerRequest } from "./TemplatePickerModal";

const TREE_RECENT_OPEN_KEY = "mize:treeRecentOpen";
const TREE_RECENT_LIMIT = 5;

export interface TreeProps {
  onSelect?: (id: string) => void;
  onNavigateView?: () => void;
  onOpenTemplatePicker?: (req?: TemplatePickerRequest) => void;
}

export function Tree({ onSelect, onNavigateView, onOpenTemplatePicker }: TreeProps = {}) {
  const { pages, trash, currentId, loading, error, refresh, select } = usePages();
  const tasks = useTasks((s) => s.tasks);
  const workspaceView = useWorkspaceView((s) => s.view);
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
      await getMizeClient().deletePage(page.id);
      if (currentId === page.id) select(null);
      await refresh(debouncedQ);
    } catch (e) {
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
    setEmptyTarget(null);
    setUnderstood(false);
    setOpError(null);
    try {
      await getMizeClient().deletePage(id, true);
      await refresh(debouncedQ);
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

  const renderRow = (page: PageMeta, depth: number) => {
    // R-T9-t5minors: search-mode rows are leaves — no re-expand of kids.
    const kids = searching || page.isTemplate ? [] : regularTreeChildren(idx, page.id);
    const isCollapsed = collapsed.has(page.id);
    const selected = workspaceView === "page" && currentId === page.id;
    return (
      <div key={page.id} className="relative">
        <div
          data-tree-row
          tabIndex={0}
          role="treeitem"
          aria-selected={selected}
          aria-expanded={kids.length > 0 ? !isCollapsed : undefined}
          draggable={!searching && !page.isTemplate && q.trim().length === 0 && renaming !== page.id}
          onDragStart={(e) => {
            e.stopPropagation();
            draggingIdRef.current = page.id;
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData(MIZE_PAGE_DND_MIME, page.id);
            if (dragRafRef.current !== null) cancelAnimationFrame(dragRafRef.current);
            dragRafRef.current = requestAnimationFrame(() => {
              dragRafRef.current = null;
              setDraggingId(page.id);
            });
          }}
          onDragEnd={clearDragState}
          onDragOver={(e) => {
            const src = draggingIdRef.current || draggingId;
            if (!canDropPageOnRow(pages, src, page.id)) {
              return;
            }
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
            setDragOverId((cur) => (cur === page.id ? cur : page.id));
          }}
          onDragLeave={(e) => {
            if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
            setDragOverId((cur) => (cur === page.id ? null : cur));
          }}
          onDrop={(e) => {
            const src = extractDraggedPageId(draggingIdRef.current || draggingId, e.dataTransfer);
            if (!src) return;
            e.preventDefault();
            e.stopPropagation();
            clearDragState();
            if (canDropPageOnRow(pages, src, page.id)) void movePageTo(src, page.id);
          }}
          onClick={() => pick(page.id)}
          onKeyDown={(e) => rowKey(e.currentTarget, e, page, kids.length > 0)}
          className={`group flex h-[30px] w-full cursor-pointer items-center gap-1 rounded-md pr-1 text-[13px] outline-none transition-colors duration-100 focus-visible:ring-2 focus-visible:ring-indigo-400/50 ${
            draggingId === page.id ? "opacity-50 " : ""
          }${
            dragOverId === page.id
              ? "bg-indigo-500/15 ring-1 ring-indigo-500"
              : selected
                ? "bg-black/[0.06] font-medium text-zinc-900 dark:bg-white/[0.08] dark:text-zinc-50"
                : "text-zinc-600 hover:bg-black/[0.04] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.05] dark:hover:text-zinc-100"
          }`}
          style={{ paddingLeft: `${depth * 14 + 6}px` }}
        >
          <button
            type="button"
            aria-label={isCollapsed ? "Mở rộng" : "Thu gọn"}
            onClick={(e) => {
              e.stopPropagation();
              toggle(page.id);
            }}
            className={`flex h-4 w-4 shrink-0 items-center justify-center rounded text-zinc-400 transition-transform duration-150 hover:text-zinc-700 dark:hover:text-zinc-200 ${
              kids.length === 0 ? "invisible" : ""
            } ${isCollapsed ? "" : "rotate-90"}`}
          >
            <ChevronRight className="h-3 w-3" strokeWidth={2} />
          </button>
          <span aria-hidden className="flex w-4 shrink-0 items-center justify-center">
            <PageIcon
              icon={page.icon}
              className={`h-3.5 w-3.5 ${selected ? "text-zinc-700 dark:text-zinc-200" : "text-zinc-400 dark:text-zinc-500"}`}
            />
          </span>
          {renaming === page.id ? (
            <input
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Enter") void commitRename(page.id);
                else if (e.key === "Escape") {
                  setRenaming(null);
                  setRenameFolder(false);
                }
              }}
              onBlur={() => void commitRename(page.id)}
              className="min-w-0 flex-1 rounded border border-indigo-400 bg-white px-1.5 py-0.5 text-[13px] text-zinc-900 outline-none dark:bg-zinc-900 dark:text-zinc-100"
            />
          ) : (
            <span className="min-w-0 flex-1 truncate" title={page.title}>
              {page.title}
            </span>
          )}
          {searching && page.isTemplate && (
            <span className="shrink-0 rounded bg-black/[0.05] px-1.5 py-0.5 text-[10px] font-medium text-zinc-500 dark:bg-white/[0.07] dark:text-zinc-400">
              Mẫu
            </span>
          )}
          {page.noSync && (
            <span
              title="Trang này không sync lên GitHub (chỉ lưu máy)"
              aria-label="Không sync lên GitHub"
              className="flex shrink-0 items-center text-amber-500/85 dark:text-amber-400/85"
            >
              <CloudOff className="h-3 w-3" strokeWidth={1.85} />
            </span>
          )}
          <div
            className={`flex shrink-0 items-center gap-0.5 transition-opacity duration-100 ${
              menuOpen === page.id
                ? "opacity-100"
                : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100"
            }`}
          >
            {!page.isTemplate && (
              <button
                type="button"
                aria-label={`Tạo trang con của ${page.title}`}
                title="Tạo trang con"
                onClick={(e) => {
                  e.stopPropagation();
                  void createChild(page.id);
                }}
                className="flex h-5 w-5 items-center justify-center rounded text-zinc-400 transition hover:bg-black/[0.06] hover:text-zinc-800 dark:hover:bg-white/[0.1] dark:hover:text-zinc-100"
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
            )}
            <button
              type="button"
              aria-label={`Tùy chọn cho ${page.title}`}
              aria-haspopup="menu"
              aria-expanded={menuOpen === page.id}
              title="Tùy chọn"
              onClick={(e) => {
                e.stopPropagation();
                setMenuOpen((m) => (m === page.id ? null : page.id));
              }}
              className="flex h-5 w-5 items-center justify-center rounded text-zinc-400 transition hover:bg-black/[0.06] hover:text-zinc-800 dark:hover:bg-white/[0.1] dark:hover:text-zinc-100"
            >
              <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.75} />
            </button>
          </div>
        </div>
        {menuOpen === page.id && (
          <>
            <div className="fixed inset-0 z-10" onClick={() => setMenuOpen(null)} />
            <div
              role="menu"
              className="absolute right-2 z-20 mt-1 w-52 animate-pop-in overflow-hidden rounded-xl border border-zinc-200/90 bg-white p-1 shadow-popover dark:border-white/[0.1] dark:bg-[#1b1b1f]"
            >
              {page.isTemplate ? (
                onOpenTemplatePicker && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(null);
                      onOpenTemplatePicker({
                        initialSelectedKey: `custom:${page.id}`,
                        targetParentId: "root",
                      });
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-white/[0.07]"
                  >
                    <ArrowRight className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
                    Dùng mẫu này
                  </button>
                )
              ) : (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void createChild(page.id)}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-white/[0.07]"
                  >
                    <Plus className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
                    Tạo trang con
                  </button>
                  {onOpenTemplatePicker && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(null);
                        onOpenTemplatePicker({ targetParentId: page.id });
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-white/[0.07]"
                    >
                      <LayoutTemplate className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
                      Tạo trang con từ mẫu…
                    </button>
                  )}
                </>
              )}
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(null);
                  setRenameFolder(false);
                  setDraft(page.title);
                  setRenaming(page.id);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-white/[0.07]"
              >
                <Pencil className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
                Đổi tên
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(null);
                  setRenameFolder(true);
                  setDraft(page.title);
                  setRenaming(page.id);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-white/[0.07]"
              >
                <FolderPen className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
                Đổi tên kèm folder
              </button>
              {!page.isTemplate && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(null);
                    setMoveTarget(page);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-white/[0.07]"
                >
                  <FolderInput className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
                  Di chuyển tới…
                </button>
              )}
              {!page.isTemplate && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => void saveAsTemplate(page)}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-white/[0.07]"
                >
                  <Bookmark className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
                  <span>Lưu thành mẫu</span>
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                onClick={() => void toggleNoSync(page)}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-white/[0.07]"
              >
                {page.noSync ? (
                  <>
                    <Cloud className="h-3.5 w-3.5 text-emerald-500" strokeWidth={1.75} />
                    <span>Bật sync GitHub</span>
                  </>
                ) : (
                  <>
                    <CloudOff className="h-3.5 w-3.5 text-amber-500" strokeWidth={1.75} />
                    <span>Không sync GitHub</span>
                  </>
                )}
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => void copyId(page)}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-white/[0.07]"
              >
                <Copy className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
                <span>Copy ID</span>
                <span className="ml-auto font-mono text-[10px] text-zinc-400">{page.id}</span>
              </button>
              <div className="my-1 border-t border-zinc-100 dark:border-white/[0.06]" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(null);
                  setSoftDeleteTarget(page);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-red-600 transition-colors hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/50"
              >
                <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                Xóa
              </button>
            </div>
          </>
        )}
        {!isCollapsed && kids.map((k) => renderRow(k, depth + 1))}
      </div>
    );
  };

  const banner = error ?? opError;

  return (
    <div className="flex h-full flex-col" role="tree" aria-label="Cây trang">
      <div className="relative px-2.5 pb-2">
        <div className="flex items-center gap-1.5">
          <div className="relative flex min-w-0 flex-1 items-center">
            <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Tìm trang…"
              aria-label="Tìm kiếm trang"
              className="h-8 w-full rounded-lg border border-zinc-200/90 bg-white/80 pl-8 pr-7 text-[13px] text-zinc-900 outline-none transition placeholder:text-zinc-400 focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/15 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:border-indigo-500/60 dark:focus:bg-white/[0.06]"
            />
            {q && (
              <button
                type="button"
                onClick={() => setQ("")}
                aria-label="Xóa tìm kiếm"
                className="absolute right-1.5 flex h-5 w-5 items-center justify-center rounded text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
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
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-zinc-200/90 bg-white/80 text-zinc-600 shadow-soft transition hover:border-zinc-300 hover:bg-white hover:text-zinc-900 active:scale-95 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
          >
            <Plus className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>
        {canDropPageOnRoot(pages, draggingId) && (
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
                ? "border-indigo-500 bg-indigo-50/95 text-indigo-700 dark:bg-indigo-950/90 dark:text-indigo-200"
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
        <div role="status" className="mx-2.5 mb-2 rounded-lg border border-indigo-200/80 bg-indigo-50/80 px-2.5 py-1 text-xs text-indigo-800 dark:border-indigo-900/60 dark:bg-indigo-950/50 dark:text-indigo-200">
          {notice}
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-3">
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
            {recent.length > 0 && (
              <div
                data-testid="tree-recent"
                className="mb-2.5 border-b border-zinc-200/70 pb-2 dark:border-white/[0.06]"
              >
                <button
                  type="button"
                  onClick={toggleRecentOpen}
                  aria-expanded={recentOpen}
                  className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-[10px] font-semibold uppercase tracking-wider text-zinc-400 transition hover:text-zinc-700 dark:hover:text-zinc-200"
                >
                  <ChevronRight
                    className={`h-3 w-3 shrink-0 transition-transform duration-150 ${recentOpen ? "rotate-90" : ""}`}
                    strokeWidth={2}
                  />
                  <span>Gần đây</span>
                </button>
                {recentOpen && (
                  <div className="mt-0.5 space-y-0.5">
                    {recent.map((p) => {
                      const selected = workspaceView === "page" && currentId === p.id;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          data-testid="tree-recent-item"
                          aria-current={selected ? "page" : undefined}
                          title={`${p.title} · ${recentPageContextLabel(p, pages)}`}
                          onClick={() => pick(p.id)}
                          className={`flex h-[30px] w-full items-center gap-2 rounded-md px-2 text-left text-[13px] transition-colors ${
                            selected
                              ? "bg-black/[0.06] font-medium text-zinc-900 dark:bg-white/[0.08] dark:text-zinc-50"
                              : "text-zinc-600 hover:bg-black/[0.04] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.05] dark:hover:text-zinc-100"
                          }`}
                        >
                          <span aria-hidden className="flex w-4 shrink-0 items-center justify-center">
                            <PageIcon
                              icon={p.icon}
                              className={`h-3.5 w-3.5 ${
                                selected
                                  ? "text-zinc-700 dark:text-zinc-200"
                                  : "text-zinc-400 dark:text-zinc-500"
                              }`}
                            />
                          </span>
                          <span className="min-w-0 flex-1 truncate">{p.title}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
            <div className="space-y-0.5">
              <div className="flex items-center justify-between px-2 pb-1">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                  Trang
                </span>
                {onOpenTemplatePicker && (
                  <button
                    type="button"
                    onClick={() => onOpenTemplatePicker({ targetParentId: "root" })}
                    className="text-[11px] font-medium text-indigo-600 transition hover:underline dark:text-indigo-400"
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
        {!searching && customTemplates.length > 0 && (
          <div className="mt-3 border-t border-zinc-200/70 pt-2 dark:border-white/[0.06]">
            <button
              type="button"
              onClick={() => setTemplatesOpen((v) => !v)}
              aria-expanded={templatesOpen}
              className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-[10px] font-semibold uppercase tracking-wider text-zinc-400 transition hover:text-zinc-700 dark:hover:text-zinc-200"
            >
              <ChevronRight
                className={`h-3 w-3 shrink-0 transition-transform duration-150 ${templatesOpen ? "rotate-90" : ""}`}
                strokeWidth={2}
              />
              <span>Mẫu của tôi ({customTemplates.length})</span>
            </button>
            {templatesOpen && (
              <div className="mt-0.5 space-y-0.5">
                {customTemplates.map((t) => renderRow(t, 0))}
              </div>
            )}
          </div>
        )}
        {!searching && (
          <div className="mt-3 border-t border-zinc-200/70 pt-2 dark:border-white/[0.06]">
            <button
              type="button"
              onClick={() => setTasksSectionOpen((v) => !v)}
              aria-expanded={tasksSectionOpen}
              className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-[10px] font-semibold uppercase tracking-wider text-zinc-400 transition hover:text-zinc-700 dark:hover:text-zinc-200"
            >
              <ChevronRight
                className={`h-3 w-3 shrink-0 transition-transform duration-150 ${tasksSectionOpen ? "rotate-90" : ""}`}
                strokeWidth={2}
              />
              <span>Lịch &amp; Việc</span>
            </button>
            {tasksSectionOpen && (
              <div className="mt-0.5 space-y-0.5">
                <button
                  type="button"
                  aria-current={workspaceView === "today" ? "page" : undefined}
                  onClick={() => {
                    useWorkspaceView.getState().openToday();
                    setMenuOpen(null);
                    onNavigateView?.();
                  }}
                  className={`flex h-[30px] w-full items-center gap-2 rounded-md px-2 text-left text-[13px] transition-colors ${
                    workspaceView === "today"
                      ? "bg-black/[0.06] font-medium text-zinc-900 dark:bg-white/[0.08] dark:text-zinc-50"
                      : "text-zinc-600 hover:bg-black/[0.04] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.05] dark:hover:text-zinc-100"
                  }`}
                >
                  <Sun className="h-3.5 w-3.5 shrink-0 text-amber-500" strokeWidth={1.75} />
                  <span className="min-w-0 flex-1 truncate">Hôm nay</span>
                  {todayCount > 0 && (
                    <span
                      data-testid="tree-today-badge"
                      className="rounded-full bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-700 dark:bg-amber-500/20 dark:text-amber-300"
                    >
                      {todayCount}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  aria-current={workspaceView === "calendar" ? "page" : undefined}
                  onClick={() => {
                    useWorkspaceView.getState().openCalendar();
                    setMenuOpen(null);
                    onNavigateView?.();
                  }}
                  className={`flex h-[30px] w-full items-center gap-2 rounded-md px-2 text-left text-[13px] transition-colors ${
                    workspaceView === "calendar"
                      ? "bg-black/[0.06] font-medium text-zinc-900 dark:bg-white/[0.08] dark:text-zinc-50"
                      : "text-zinc-600 hover:bg-black/[0.04] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.05] dark:hover:text-zinc-100"
                  }`}
                >
                  <CalendarDays className="h-3.5 w-3.5 shrink-0 text-indigo-500" strokeWidth={1.75} />
                  <span className="min-w-0 flex-1 truncate">Lịch</span>
                </button>
              </div>
            )}
          </div>
        )}
        {!searching && (
          <div className="mt-3 border-t border-zinc-200/70 pt-2 dark:border-white/[0.06]">
            <button
              type="button"
              onClick={() => setTrashOpen((v) => !v)}
              aria-expanded={trashOpen}
              className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-[12.5px] text-zinc-500 transition hover:bg-black/[0.04] hover:text-zinc-800 dark:text-zinc-400 dark:hover:bg-white/[0.05] dark:hover:text-zinc-200"
            >
              <ChevronRight
                className={`h-3 w-3 shrink-0 transition-transform duration-150 ${trashOpen ? "rotate-90" : ""}`}
                strokeWidth={2}
              />
              <Trash2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
              <span className="flex-1">Thùng rác</span>
              <span className="rounded bg-black/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-zinc-500 dark:bg-white/[0.07] dark:text-zinc-400">
                {trash.length}
              </span>
            </button>
            {trashOpen &&
              (trash.length === 0 ? (
                <p className="px-7 py-1.5 text-xs text-zinc-400">Thùng rác trống.</p>
              ) : (
                <div className="mt-1 space-y-0.5">
                  {trash.map((t) => {
                    const title = t.title || t.id;
                    const from =
                      t.deletedFrom === "root" ? "gốc" : pages[t.deletedFrom]?.title ?? t.deletedFrom;
                    return (
                      <div
                        key={t.id}
                        className="group flex items-center gap-1 rounded-md py-1 pl-7 pr-1.5 text-xs text-zinc-500 hover:bg-black/[0.03] dark:text-zinc-400 dark:hover:bg-white/[0.04]"
                      >
                        <span className="min-w-0 flex-1 truncate" title={`${title} (từ ${from})`}>
                          {title} <span className="text-zinc-400 dark:text-zinc-500">· {from}</span>
                        </span>
                        <button
                          type="button"
                          aria-label={`Khôi phục ${title}`}
                          title="Khôi phục"
                          onClick={() => void restoreEntry(t.id)}
                          className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-zinc-500 transition hover:bg-black/[0.06] hover:text-zinc-900 dark:hover:bg-white/[0.1] dark:hover:text-zinc-100"
                        >
                          <RotateCcw className="h-3 w-3" strokeWidth={1.75} />
                        </button>
                        <button
                          type="button"
                          aria-label={`Xóa hẳn ${title}`}
                          title="Xóa hẳn khỏi đĩa"
                          onClick={() => openEmpty(t)}
                          className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-red-500 transition hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/60"
                        >
                          <Trash2 className="h-3 w-3" strokeWidth={1.75} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              ))}
          </div>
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

// Number of live pages transitively parented under a trashed id (they stay
// as orphans at root when the entry is emptied).
function countAffected(pages: Record<string, PageMeta>, id: string): number {
  let n = 0;
  const stack = Object.values(pages).filter((p) => p.parentId === id);
  while (stack.length > 0) {
    const p = stack.pop()!;
    n++;
    for (const c of Object.values(pages)) if (c.parentId === p.id) stack.push(c);
  }
  return n;
}

function MovePageModal({
  page,
  candidates,
  onCancel,
  onSelect,
}: {
  page: PageMeta;
  candidates: PageMeta[];
  onCancel: () => void;
  onSelect: (newParentId: string) => void;
}) {
  return (
    <div className="fixed inset-0 z-30 flex items-center justify-center bg-black/40 backdrop-blur-[2px]" onClick={onCancel}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Di chuyển ${page.title}`}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") onCancel();
        }}
        className="mx-4 flex max-h-[70vh] w-full max-w-sm animate-pop-in flex-col rounded-2xl border border-zinc-200/80 bg-white p-5 shadow-popover dark:border-white/[0.1] dark:bg-[#1a1a1e]"
      >
        <p className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Di chuyển “{page.title}” tới:</p>
        <div className="mt-3 min-h-0 flex-1 space-y-1 overflow-y-auto pr-1 text-[13px]">
          <button
            type="button"
            disabled={page.parentId === "root"}
            onClick={() => onSelect("root")}
            className="flex w-full items-center gap-2 rounded-lg border border-zinc-200/80 px-3 py-2 text-left transition hover:bg-zinc-100 disabled:opacity-40 dark:border-white/[0.08] dark:hover:bg-white/[0.06]"
          >
            <FolderInput className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
            <span className="flex-1 truncate font-medium">Gốc (Root)</span>
            {page.parentId === "root" && <span className="text-[11px] text-zinc-400">Hiện tại</span>}
          </button>
          {candidates.map((c) => (
            <button
              key={c.id}
              type="button"
              disabled={page.parentId === c.id}
              onClick={() => onSelect(c.id)}
              className="flex w-full items-center gap-2 rounded-lg px-3 py-1.5 text-left transition hover:bg-zinc-100 disabled:opacity-40 dark:hover:bg-white/[0.06]"
            >
              <PageIcon
                icon={c.icon}
                className="h-3.5 w-3.5 text-zinc-400"
                emojiClassName="text-sm leading-none"
              />
              <span className="min-w-0 flex-1 truncate">{c.title}</span>
              {page.parentId === c.id && <span className="text-[11px] text-zinc-400">Hiện tại</span>}
            </button>
          ))}
        </div>
        <div className="mt-4 flex justify-end">
          <button
            type="button"
            autoFocus
            onClick={onCancel}
            className="rounded-lg border border-zinc-200 px-3 py-1.5 text-[13px] font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-white/[0.1] dark:text-zinc-200 dark:hover:bg-white/[0.06]"
          >
            Đóng
          </button>
        </div>
      </div>
    </div>
  );
}

function SoftDeleteConfirm({
  page,
  affected,
  onCancel,
  onConfirm,
}: {
  page: PageMeta;
  affected: number;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div className="fixed inset-0 z-30 flex items-center justify-center bg-black/40 backdrop-blur-[2px]" onClick={onCancel}>
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={`Xóa ${page.title}`}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") onCancel();
        }}
        className="mx-4 w-full max-w-sm animate-pop-in rounded-2xl border border-zinc-200/80 bg-white p-5 shadow-popover dark:border-white/[0.1] dark:bg-[#1a1a1e]"
      >
        <p className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Chuyển “{page.title}” vào thùng rác?</p>
        <p className="mt-1.5 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
          Bạn có thể khôi phục lại từ Thùng rác.{" "}
          {affected > 0
            ? `${affected} trang con/cháu vẫn giữ nguyên và sẽ hiện ở mục Orphan.`
            : "Không có trang con nào bị ảnh hưởng."}
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            autoFocus
            onClick={onCancel}
            className="rounded-lg border border-zinc-200 px-3 py-1.5 text-[13px] font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-white/[0.1] dark:text-zinc-200 dark:hover:bg-white/[0.06]"
          >
            Hủy
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="rounded-lg bg-red-600 px-3 py-1.5 text-[13px] font-medium text-white transition hover:bg-red-700 active:scale-[0.98]"
          >
            Vào thùng rác
          </button>
        </div>
      </div>
    </div>
  );
}

// R-T9-empty-confirm: custom 2-step dialog (NOT window.confirm) — names the
// page, states affected descendants, requires the "Tôi hiểu" checkbox.
// Closes on Esc (ui-spec §7).
function EmptyConfirm({
  entry,
  affected,
  understood,
  onToggleUnderstood,
  onCancel,
  onConfirm,
}: {
  entry: TrashEntry;
  affected: number;
  understood: boolean;
  onToggleUnderstood: (v: boolean) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div className="fixed inset-0 z-30 flex items-center justify-center bg-black/40 backdrop-blur-[2px]" onClick={onCancel}>
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={`Xóa hẳn ${entry.title || entry.id}`}
        aria-describedby="empty-trash-desc"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") onCancel();
        }}
        className="mx-4 w-full max-w-sm animate-pop-in rounded-2xl border border-zinc-200/80 bg-white p-5 shadow-popover dark:border-white/[0.1] dark:bg-[#1a1a1e]"
      >
        <p className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Xóa hẳn “{entry.title || entry.id}”?</p>
        <p id="empty-trash-desc" className="mt-1.5 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
          Trang này sẽ bị xóa khỏi đĩa, không thể khôi phục.{" "}
          {affected > 0
            ? `${affected} trang con/cháu đang mồ côi dưới nó sẽ ở lại gốc.`
            : "Không có trang con/cháu nào bị ảnh hưởng."}
        </p>
        <label className="mt-3 flex cursor-pointer items-center gap-2 text-xs text-zinc-700 dark:text-zinc-300">
          <input
            type="checkbox"
            checked={understood}
            onChange={(e) => onToggleUnderstood(e.target.checked)}
            aria-label="Tôi hiểu, xóa hẳn khỏi đĩa"
          />
          Tôi hiểu, xóa hẳn khỏi đĩa
        </label>
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            autoFocus
            onClick={onCancel}
            className="rounded-lg border border-zinc-200 px-3 py-1.5 text-[13px] font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-white/[0.1] dark:text-zinc-200 dark:hover:bg-white/[0.06]"
          >
            Hủy
          </button>
          <button
            type="button"
            disabled={!understood}
            onClick={onConfirm}
            aria-label={`Xác nhận xóa hẳn ${entry.id}`}
            className="rounded-lg bg-red-600 px-3 py-1.5 text-[13px] font-medium text-white transition hover:bg-red-700 disabled:opacity-40"
          >
            Xóa hẳn
          </button>
        </div>
      </div>
    </div>
  );
}
