"use client";

import { createContext, useContext } from "react";
import { AlertTriangle, ArrowUpRight, RotateCcw, Trash2 } from "lucide-react";
import { BlockNoteSchema, defaultBlockSpecs, type BlockNoteEditor } from "@blocknote/core";
import { createReactBlockSpec } from "@blocknote/react";
import { resolveCardDisplay } from "@/lib/pages/pagecard";
import { usePages } from "@/store/usePages";
import { PageIcon } from "../PageIcon";

// ---------------------------------------------------------------------------
// pageCard custom block <-> exactly one `[[page:id|title]]` line (R-T6-codec).
// ---------------------------------------------------------------------------

export interface PageCardActions {
  openCard: (id: string) => void;
  deleteCard: (blockId: string, childId: string, title: string) => void;
  restoreCard: (childId: string) => void;
  removeBrokenCard: (blockId: string, childId: string) => void;
}

export const PageCardActionsCtx = createContext<PageCardActions>({
  openCard: () => {},
  deleteCard: () => {},
  restoreCard: () => {},
  removeBrokenCard: () => {},
});

export function PageCardView({
  block,
}: {
  block: { id: string; props: { pageId: string; title: string } };
}) {
  const { openCard, deleteCard, restoreCard, removeBrokenCard } = useContext(PageCardActionsCtx);
  const { pages, trash } = usePages();
  const { pageId, title } = block.props;
  const info = resolveCardDisplay(pageId, title, pages, trash);

  if (info.status === "trashed") {
    return (
      <div
        data-page-card={pageId}
        className="flex w-full items-center gap-2.5 rounded-lg border border-amber-200/90 bg-amber-50/70 px-3 py-2 transition dark:border-amber-900/60 dark:bg-amber-950/30"
      >
        <Trash2 className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" strokeWidth={1.75} />
        <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-amber-900 dark:text-amber-200">
          {info.title}
        </span>
        <span className="shrink-0 rounded-md bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-900/70 dark:text-amber-200">
          Trong thùng rác
        </span>
        <button
          type="button"
          onClick={() => restoreCard(pageId)}
          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-amber-300 bg-white/70 px-2 py-0.5 text-xs font-medium text-amber-800 transition hover:bg-amber-100 dark:border-amber-800 dark:bg-transparent dark:text-amber-200 dark:hover:bg-amber-900/60"
        >
          <RotateCcw className="h-3 w-3" strokeWidth={1.75} />
          Khôi phục
        </button>
        <button
          type="button"
          onClick={() => removeBrokenCard(block.id, pageId)}
          className="shrink-0 rounded-md px-1.5 py-0.5 text-xs text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800 dark:text-zinc-400 dark:hover:bg-white/[0.08]"
        >
          Gỡ thẻ
        </button>
      </div>
    );
  }

  if (info.status === "missing") {
    return (
      <div
        data-page-card={pageId}
        className="flex w-full items-center gap-2.5 rounded-lg border border-red-200/90 bg-red-50/60 px-3 py-2 transition dark:border-red-900/60 dark:bg-red-950/30"
      >
        <AlertTriangle className="h-4 w-4 shrink-0 text-red-500 dark:text-red-400" strokeWidth={1.75} />
        <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-red-800 dark:text-red-200">
          {info.title}
        </span>
        <span className="shrink-0 rounded-md bg-red-100 px-1.5 py-0.5 text-[10px] font-medium text-red-700 dark:bg-red-900/70 dark:text-red-200">
          Không tồn tại
        </span>
        <button
          type="button"
          onClick={() => removeBrokenCard(block.id, pageId)}
          className="shrink-0 rounded-md border border-red-200 px-2 py-0.5 text-xs text-red-700 transition hover:bg-red-100 dark:border-red-800 dark:text-red-200 dark:hover:bg-red-900/60"
        >
          Gỡ thẻ
        </button>
      </div>
    );
  }

  return (
    <div
      data-page-card={pageId}
      className="group flex w-full items-center gap-2.5 rounded-lg border border-zinc-200/80 bg-zinc-50/70 px-3 py-2 transition hover:border-zinc-300 hover:bg-zinc-100/80 dark:border-white/[0.08] dark:bg-white/[0.03] dark:hover:border-white/[0.14] dark:hover:bg-white/[0.06]"
    >
      <span aria-hidden className="flex w-4 shrink-0 items-center justify-center">
        <PageIcon
          icon={info.icon}
          className="h-4 w-4 text-zinc-400 dark:text-zinc-500"
          emojiClassName="text-sm leading-none"
        />
      </span>
      <button
        type="button"
        onClick={() => openCard(pageId)}
        title={`Mở trang ${info.title}`}
        className="flex min-w-0 flex-1 items-center gap-1.5 truncate text-left text-[13.5px] font-medium text-zinc-800 transition group-hover:text-zinc-950 dark:text-zinc-200 dark:group-hover:text-white"
      >
        <span className="truncate">{info.title || "Trang không tên"}</span>
        <ArrowUpRight
          className="h-3.5 w-3.5 shrink-0 text-zinc-400 opacity-0 transition group-hover:opacity-100"
          strokeWidth={1.75}
        />
      </button>
      <span className="hidden shrink-0 font-mono text-[10.5px] text-zinc-400 sm:inline">{pageId}</span>
      <button
        type="button"
        onClick={() => deleteCard(block.id, pageId, info.title)}
        title="Xóa trang con vào thùng rác"
        aria-label={`Xóa trang ${info.title}`}
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-400 opacity-0 transition hover:bg-red-50 hover:text-red-600 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 dark:hover:bg-red-950/60 dark:hover:text-red-400"
      >
        <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
      </button>
    </div>
  );
}

export const PageCardBlock = createReactBlockSpec(
  {
    type: "pageCard",
    propSchema: {
      pageId: { default: "" },
      title: { default: "Trang" },
    },
    content: "none",
  },
  {
    render: (props) => (
      <PageCardView
        block={props.block as unknown as { id: string; props: { pageId: string; title: string } }}
      />
    ),
  }
);

export const editorSchema = BlockNoteSchema.create({
  blockSpecs: { ...defaultBlockSpecs, pageCard: PageCardBlock() },
});

export type EditorInstance = BlockNoteEditor<
  typeof editorSchema.blockSchema,
  typeof editorSchema.inlineContentSchema,
  typeof editorSchema.styleSchema
>;
