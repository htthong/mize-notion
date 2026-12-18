"use client";

import { useEffect, useState, type MutableRefObject } from "react";
import {
  ArrowRight,
  Bookmark,
  ChevronRight,
  Cloud,
  CloudOff,
  Copy,
  FolderInput,
  FolderPen,
  History,
  LayoutTemplate,
  MoreHorizontal,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";
import {
  BACK_PRIORITY,
  ESCAPE_PRIORITY,
  registerBackHandler,
  registerEscapeHandler,
} from "@/lib/mobile/backStack";
import {
  MIZE_PAGE_DND_MIME,
  canDropPageOnRow,
  extractDraggedPageId,
} from "@/lib/drag-drop";
import { regularTreeChildren } from "@/lib/pages/selectors";
import type { IndexShape, PageMeta } from "@/lib/pages/types";
import { getPlatformCapabilities, getWebRuntimeBridge } from "@/src/client";
import { PageIcon } from "../PageIcon";
import type { TemplatePickerRequest } from "../TemplatePickerModal";
import { MobileActionSheet, type MobileActionItem } from "../ui/MobileActionSheet";

export interface TreePageRowProps {
  page: PageMeta;
  depth: number;
  idx: IndexShape;
  pages: Record<string, PageMeta>;
  searching: boolean;
  queryText: string;
  collapsed: Set<string>;
  workspaceView: string;
  currentId: string | null;
  menuOpen: string | null;
  renaming: string | null;
  draft: string;
  draggingId: string | null;
  dragOverId: string | null;
  draggingIdRef: MutableRefObject<string | null>;
  dragRafRef: MutableRefObject<number | null>;
  onOpenTemplatePicker?: (req?: TemplatePickerRequest) => void;
  onSetDraggingId: (id: string | null) => void;
  onSetDragOverId: (updater: (cur: string | null) => string | null) => void;
  onClearDragState: () => void;
  onMovePageTo: (id: string, targetParentId: string) => void;
  onPick: (id: string) => void;
  onRowKeyDown: (el: HTMLElement | null, e: React.KeyboardEvent, page: PageMeta, hasKids: boolean) => void;
  onToggleCollapse: (id: string) => void;
  onSetDraft: (draft: string) => void;
  onCommitRename: (id: string) => void;
  onCancelRename: () => void;
  onStartRename: (page: PageMeta, withFolder: boolean) => void;
  onSetMenuOpen: (updater: string | null | ((cur: string | null) => string | null)) => void;
  onCreateChild: (parentId: string) => void;
  onSetMoveTarget: (page: PageMeta) => void;
  onSaveAsTemplate: (page: PageMeta) => void;
  canShowHistory?: boolean;
  onOpenHistory?: (page: PageMeta) => void;
  onToggleNoSync: (page: PageMeta) => void;
  onCopyId: (page: PageMeta) => void;
  onSetSoftDeleteTarget: (page: PageMeta) => void;
}

export function TreePageRow(props: TreePageRowProps) {
  const {
    page,
    depth,
    idx,
    pages,
    searching,
    queryText,
    collapsed,
    workspaceView,
    currentId,
    menuOpen,
    renaming,
    draft,
    draggingId,
    dragOverId,
    draggingIdRef,
    dragRafRef,
    onOpenTemplatePicker,
    onSetDraggingId,
    onSetDragOverId,
    onClearDragState,
    onMovePageTo,
    onPick,
    onRowKeyDown,
    onToggleCollapse,
    onSetDraft,
    onCommitRename,
    onCancelRename,
    onStartRename,
    onSetMenuOpen,
    onCreateChild,
    onSetMoveTarget,
    onSaveAsTemplate,
    canShowHistory,
    onOpenHistory,
    onToggleNoSync,
    onCopyId,
    onSetSoftDeleteTarget,
  } = props;

  const isMobile = getPlatformCapabilities().isMobile;
  const [narrowScreen, setNarrowScreen] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(max-width: 767px)");
    const sync = () => setNarrowScreen(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  const useActionSheet = isMobile || narrowScreen;
  const desktopMenuOpen = menuOpen === page.id && !useActionSheet;

  useEffect(() => {
    if (!desktopMenuOpen) return;
    const unregEsc = registerEscapeHandler(ESCAPE_PRIORITY.POPOVER, () => {
      onSetMenuOpen(null);
      return true;
    });
    const unregBack = registerBackHandler(BACK_PRIORITY.PALETTE, () => {
      onSetMenuOpen(null);
      return true;
    });
    return () => {
      unregEsc();
      unregBack();
    };
  }, [desktopMenuOpen, onSetMenuOpen]);

  // R-T9-t5minors: search-mode rows are leaves — no re-expand of kids.
  const kids = searching || page.isTemplate ? [] : regularTreeChildren(idx, page.id);
  const isCollapsed = collapsed.has(page.id);
  const selected = workspaceView === "page" && currentId === page.id;

  const mobileSheetItems: MobileActionItem[] = [
    ...(page.isTemplate
      ? onOpenTemplatePicker
        ? [
            {
              id: "use-template",
              label: "Dùng mẫu này",
              icon: <ArrowRight className="h-4 w-4 text-zinc-400" strokeWidth={1.75} />,
              onSelect: () =>
                onOpenTemplatePicker({
                  initialSelectedKey: `custom:${page.id}`,
                  targetParentId: "root",
                }),
            },
          ]
        : []
      : [
          {
            id: "create-child",
            label: "Tạo trang con",
            icon: <Plus className="h-4 w-4 text-zinc-400" strokeWidth={1.75} />,
            onSelect: () => onCreateChild(page.id),
          },
          ...(onOpenTemplatePicker
            ? [
                {
                  id: "child-from-template",
                  label: "Tạo trang con từ mẫu…",
                  icon: <LayoutTemplate className="h-4 w-4 text-zinc-400" strokeWidth={1.75} />,
                  onSelect: () => onOpenTemplatePicker({ targetParentId: page.id }),
                },
              ]
            : []),
        ]),
    {
      id: "rename",
      label: "Đổi tên",
      icon: <Pencil className="h-4 w-4 text-zinc-400" strokeWidth={1.75} />,
      onSelect: () => onStartRename(page, false),
    },
    {
      id: "rename-folder",
      label: "Đổi tên kèm folder",
      icon: <FolderPen className="h-4 w-4 text-zinc-400" strokeWidth={1.75} />,
      onSelect: () => onStartRename(page, true),
    },
    ...(!page.isTemplate
      ? [
          {
            id: "move",
            label: "Di chuyển tới…",
            icon: <FolderInput className="h-4 w-4 text-zinc-400" strokeWidth={1.75} />,
            onSelect: () => onSetMoveTarget(page),
          },
          {
            id: "save-template",
            label: "Lưu thành mẫu",
            icon: <Bookmark className="h-4 w-4 text-zinc-400" strokeWidth={1.75} />,
            onSelect: () => onSaveAsTemplate(page),
          },
          ...(canShowHistory && onOpenHistory && !page.noSync
            ? [
                {
                  id: "page-history",
                  label: "Lịch sử phiên bản",
                  icon: <History className="h-4 w-4 text-zinc-400" strokeWidth={1.75} />,
                  onSelect: () => onOpenHistory(page),
                },
              ]
            : []),
        ]
      : []),
    ...(getWebRuntimeBridge()?.getSnapshot().authMode !== "guest"
      ? [
          {
            id: "toggle-nosync",
            label: page.noSync ? "Bật sync GitHub" : "Không sync GitHub",
            icon: page.noSync ? (
              <Cloud className="h-4 w-4 text-emerald-500" strokeWidth={1.75} />
            ) : (
              <CloudOff className="h-4 w-4 text-amber-500" strokeWidth={1.75} />
            ),
            onSelect: () => onToggleNoSync(page),
          },
        ]
      : []),
    {
      id: "copy-id",
      label: "Copy ID",
      description: page.id,
      icon: <Copy className="h-4 w-4 text-zinc-400" strokeWidth={1.75} />,
      onSelect: () => onCopyId(page),
    },
    {
      id: "delete",
      label: "Xóa",
      danger: true,
      icon: <Trash2 className="h-4 w-4" strokeWidth={1.75} />,
      onSelect: () => onSetSoftDeleteTarget(page),
    },
  ];

  return (
    <div className="relative">
      <div
        data-tree-row
        tabIndex={0}
        role="treeitem"
        aria-selected={selected}
        aria-expanded={kids.length > 0 ? !isCollapsed : undefined}
        draggable={!isMobile && !searching && !page.isTemplate && queryText.trim().length === 0 && renaming !== page.id}
        onDragStart={(e) => {
          e.stopPropagation();
          draggingIdRef.current = page.id;
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData(MIZE_PAGE_DND_MIME, page.id);
          if (dragRafRef.current !== null) cancelAnimationFrame(dragRafRef.current);
          dragRafRef.current = requestAnimationFrame(() => {
            dragRafRef.current = null;
            onSetDraggingId(page.id);
          });
        }}
        onDragEnd={onClearDragState}
        onDragOver={(e) => {
          const src = draggingIdRef.current || draggingId;
          if (!canDropPageOnRow(pages, src, page.id)) {
            return;
          }
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          onSetDragOverId((cur) => (cur === page.id ? cur : page.id));
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          onSetDragOverId((cur) => (cur === page.id ? null : cur));
        }}
        onDrop={(e) => {
          const src = extractDraggedPageId(draggingIdRef.current || draggingId, e.dataTransfer);
          if (!src) return;
          e.preventDefault();
          e.stopPropagation();
          onClearDragState();
          if (canDropPageOnRow(pages, src, page.id)) onMovePageTo(src, page.id);
        }}
        onClick={() => onPick(page.id)}
        onKeyDown={(e) => onRowKeyDown(e.currentTarget, e, page, kids.length > 0)}
        className={`group flex min-h-[44px] w-full cursor-pointer items-center gap-1 rounded-md pr-1 text-[13px] outline-none transition-colors duration-100 focus-visible:ring-2 focus-visible:ring-zinc-400/50 ${
          isMobile ? "" : "md:h-[30px] md:min-h-0 "
        }${
          draggingId === page.id ? "opacity-50 " : ""
        }${
          dragOverId === page.id
            ? "bg-zinc-900/10 ring-1 ring-zinc-600 dark:bg-white/15 dark:ring-white/40"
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
            onToggleCollapse(page.id);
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
            onChange={(e) => onSetDraft(e.target.value)}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") {
                e.preventDefault();
                onCommitRename(page.id);
              } else if (e.key === "Escape") {
                e.preventDefault();
                onCancelRename();
              }
            }}
            onBlur={() => onCommitRename(page.id)}
            className="min-w-0 flex-1 rounded border border-zinc-400 bg-white px-1.5 py-0.5 text-base text-zinc-900 outline-none dark:border-white/30 dark:bg-zinc-900 dark:text-zinc-100 sm:text-[13px]"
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
            menuOpen === page.id || isMobile
              ? "opacity-100"
              : "opacity-100 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100 [@media(hover:none)]:opacity-100"
          }`}
        >
          {!page.isTemplate && (
            <button
              type="button"
              aria-label={`Tạo trang con của ${page.title}`}
              title="Tạo trang con"
              onClick={(e) => {
                e.stopPropagation();
                onCreateChild(page.id);
              }}
              className={`flex h-9 w-9 items-center justify-center rounded text-zinc-400 transition hover:bg-black/[0.06] hover:text-zinc-800 dark:hover:bg-white/[0.1] dark:hover:text-zinc-100 ${
                isMobile ? "" : "md:h-5 md:w-5"
              }`}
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
              onSetMenuOpen((m) => (m === page.id ? null : page.id));
            }}
            className={`flex h-9 w-9 items-center justify-center rounded text-zinc-400 transition hover:bg-black/[0.06] hover:text-zinc-800 dark:hover:bg-white/[0.1] dark:hover:text-zinc-100 ${
              isMobile ? "" : "md:h-5 md:w-5"
            }`}
          >
            <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.75} />
          </button>
        </div>
      </div>
      {menuOpen === page.id && useActionSheet && (
        <MobileActionSheet
          open
          title={page.title}
          actions={mobileSheetItems}
          onClose={() => onSetMenuOpen(null)}
        />
      )}
      {menuOpen === page.id && !useActionSheet && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => onSetMenuOpen(null)} />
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
                    onSetMenuOpen(null);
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
                  onClick={() => onCreateChild(page.id)}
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
                      onSetMenuOpen(null);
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
              onClick={() => onStartRename(page, false)}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-white/[0.07]"
            >
              <Pencil className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
              Đổi tên
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => onStartRename(page, true)}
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
                  onSetMenuOpen(null);
                  onSetMoveTarget(page);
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
                onClick={() => onSaveAsTemplate(page)}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-white/[0.07]"
              >
                <Bookmark className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
                <span>Lưu thành mẫu</span>
              </button>
            )}
            {canShowHistory && onOpenHistory && !page.noSync && !page.isTemplate && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onSetMenuOpen(null);
                  onOpenHistory(page);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-white/[0.07]"
              >
                <History className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
                <span>Lịch sử phiên bản</span>
              </button>
            )}
            {getWebRuntimeBridge()?.getSnapshot().authMode !== "guest" && (
              <button
                type="button"
                role="menuitem"
                onClick={() => onToggleNoSync(page)}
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
            )}
            <button
              type="button"
              role="menuitem"
              onClick={() => onCopyId(page)}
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
                onSetMenuOpen(null);
                onSetSoftDeleteTarget(page);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-red-600 transition-colors hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/50"
            >
              <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
              Xóa
            </button>
          </div>
        </>
      )}
      {!isCollapsed &&
        kids.map((k) => <TreePageRow key={k.id} {...props} page={k} depth={depth + 1} />)}
    </div>
  );
}
