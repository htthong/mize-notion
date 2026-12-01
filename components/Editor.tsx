"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  Check,
  CheckSquare,
  ChevronRight,
  Cloud,
  CloudOff,
  LayoutTemplate,
  Link2,
  List,
  MoveHorizontal,
  PanelLeft,
  RotateCcw,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  BlockNoteSchema,
  defaultBlockSpecs,
  filterSuggestionItems,
  insertOrUpdateBlockForSlashMenu,
  type BlockNoteEditor,
} from "@blocknote/core";
import {
  createReactBlockSpec,
  FormattingToolbar,
  FormattingToolbarController,
  getDefaultReactSlashMenuItems,
  getFormattingToolbarItems,
  SuggestionMenuController,
  useBlockNoteEditor,
  useComponentsContext,
  useCreateBlockNote,
  type DefaultReactSuggestionItem,
} from "@blocknote/react";
import { BlockNoteView } from "@blocknote/mantine";
import { usePages } from "@/store/usePages";
import { useSync } from "@/store/useSync";
import { useTasks } from "@/store/useTasks";
import { useWorkspaceView } from "@/store/useWorkspaceView";
import { useAiCapture } from "@/store/useAiCapture";
import { editorRemote } from "@/lib/editor/editorRemote";
import { formatLucideIconValue, LUCIDE_ICON_ITEMS } from "@/lib/pages/icons";
import { getLocalTemplateDateContext, loadBuiltinTemplates } from "@/lib/templates/vars";
import { getMizeClient, type BuiltinTemplate, type PageDetail } from "@/src/client";
import { CaptureOverlay } from "./CaptureOverlay";
import { PageIcon } from "./PageIcon";
import type { TemplatePickerRequest } from "./TemplatePickerModal";
import { PageTasksSection } from "./tasks/PageTasksSection";
import { todayYmd } from "@/lib/tasks/selectors";
import {
  nextPageWidthPref,
  pageWidthContainerClass,
  pageWidthLabel,
  usePageWidth,
} from "@/lib/page-width";
import { useTheme } from "@/lib/theme";
import { decideBodyApply, decideTitleApply } from "@/lib/pages/editor-sync";
import { backlinksOf, searchPages, templatePages, validParentCandidates } from "@/lib/pages/selectors";
import { extractToc, type TocItem } from "@/lib/pages/toc";

function AskAiToolbarButton() {
  const editor = useBlockNoteEditor();
  const Components = useComponentsContext();
  if (!Components) return null;

  const handleAsk = () => {
    const selText = (
      editor.getSelectedText() ||
      (typeof window !== "undefined" ? window.getSelection()?.toString() ?? "" : "")
    ).trim();
    if (!selText) return;
    useAiCapture.getState().enqueueSelection({
      text: selText,
      pageId: usePages.getState().currentId,
    });
    window.dispatchEvent(new Event("mize:open-ai"));
  };

  return (
    <Components.FormattingToolbar.Button
      mainTooltip="Hỏi AI về đoạn đã chọn"
      icon={<Sparkles className="h-3.5 w-3.5 text-indigo-500" strokeWidth={2} />}
      onClick={handleAsk}
    >
      Hỏi AI
    </Components.FormattingToolbar.Button>
  );
}

function ExtractTaskToolbarButton() {
  const editor = useBlockNoteEditor();
  const Components = useComponentsContext();
  if (!Components) return null;

  const handleExtract = () => {
    const selText = (
      editor.getSelectedText() ||
      (typeof window !== "undefined" ? window.getSelection()?.toString() ?? "" : "")
    ).trim();
    if (!selText) return;
    useAiCapture.getState().enqueueSelection({
      text: selText,
      pageId: usePages.getState().currentId,
      intent: "extract_tasks",
    });
    window.dispatchEvent(new Event("mize:open-ai"));
  };

  return (
    <Components.FormattingToolbar.Button
      mainTooltip="Tách đoạn đã chọn thành công việc"
      icon={<CheckSquare className="h-3.5 w-3.5 text-emerald-600" strokeWidth={2} />}
      onClick={handleExtract}
    >
      Tạo việc
    </Components.FormattingToolbar.Button>
  );
}

function EditorFormattingToolbar() {
  return (
    <FormattingToolbar>
      <AskAiToolbarButton key="ask-ai-button" />
      <ExtractTaskToolbarButton key="extract-task-button" />
      <span
        key="ask-ai-sep"
        aria-hidden="true"
        className="mx-0.5 h-4 w-px self-center bg-zinc-200 dark:bg-white/[0.12]"
      />
      {getFormattingToolbarItems()}
    </FormattingToolbar>
  );
}
import type { PageMeta } from "@/lib/pages/types";
import {
  diffRemovedCards,
  formatPageLinkLine,
  resolveCardDisplay,
  sanitizeCardTitle,
  splitBody,
  stripFirstLinkLine,
} from "@/lib/pages/pagecard";
import {
  MEDIA_MAX_BYTES,
  isMediaExtAllowed,
} from "@/lib/media/shared";

// ---------------------------------------------------------------------------
// pageCard custom block <-> exactly one `[[page:id|title]]` line (R-T6-codec).
// ---------------------------------------------------------------------------

interface PageCardActions {
  openCard: (id: string) => void;
  deleteCard: (blockId: string, childId: string, title: string) => void;
  restoreCard: (childId: string) => void;
  removeBrokenCard: (blockId: string, childId: string) => void;
}

const PageCardActionsCtx = createContext<PageCardActions>({
  openCard: () => {},
  deleteCard: () => {},
  restoreCard: () => {},
  removeBrokenCard: () => {},
});

function PageCardView({ block }: { block: { id: string; props: { pageId: string; title: string } } }) {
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

const PageCardBlock = createReactBlockSpec(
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
      <PageCardView block={props.block as unknown as { id: string; props: { pageId: string; title: string } }} />
    ),
  }
);

const schema = BlockNoteSchema.create({
  blockSpecs: { ...defaultBlockSpecs, pageCard: PageCardBlock() },
});

type EditorInstance = BlockNoteEditor<
  typeof schema.blockSchema,
  typeof schema.inlineContentSchema,
  typeof schema.styleSchema
>;

// R-T6-editor-shell: remote-body hook for the AI task (T8). The editor
// assigns `setBody` on mount; callers replace the whole body while the caret
// is preserved on a best-effort basis. Wired but unused in T6.
// R-T9-race: setBody never silently replaces unsaved keystrokes — when the
// editor is dirty it stashes the body and shows a confirm dialog instead.
// R-T9-title: setTitle mirrors setBody for AI renames (1-line input: set
// directly unless focused, else a banner with a reload action).
export { editorRemote };

type SaveStatus = "loading" | "saved" | "saving" | "error";

interface Toast {
  kind: "unlink" | "info" | "error";
  message: string;
  childId?: string;
  childTitle?: string;
}

const AUTOSAVE_MS = 800;

function isBlockNoteDocEmpty(
  blocks: ReadonlyArray<{ type?: string; content?: unknown; children?: unknown[] }>
): boolean {
  if (blocks.length === 0) return true;
  if (blocks.length > 1) return false;
  const first = blocks[0];
  if (first.type !== "paragraph") return false;
  if (Array.isArray(first.children) && first.children.length > 0) return false;
  if (!first.content) return true;
  if (Array.isArray(first.content)) {
    return first.content.every(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        "text" in item &&
        typeof (item as { text?: unknown }).text === "string" &&
        (item as { text: string }).text.length === 0
    );
  }
  return false;
}

const ICON_PRESETS = [
  "📄", "📝", "📌", "💡", "🚀", "🎯", "✅", "📅",
  "📋", "🔍", "📚", "💼", "🎨", "🛠", "🧪", "📊",
  "🧠", "💬", "⭐", "🔥", "📁", "🗂", "🧭", "🧩",
];

export function Editor({
  pageId,
  leftCollapsed = false,
  onOpenLeft,
  windowControls,
  onOpenTemplatePicker,
}: {
  pageId: string;
  leftCollapsed?: boolean;
  onOpenLeft?: () => void;
  windowControls?: ReactNode;
  onOpenTemplatePicker?: (req?: TemplatePickerRequest) => void;
}) {
  const { pages, trash, refresh, select } = usePages();
  const { effective: effectiveTheme } = useTheme();
  const { pref: pageWidthPref, setPref: setPageWidthPref } = usePageWidth();
  const [title, setTitle] = useState("");
  const [icon, setIcon] = useState<string | undefined>(undefined);
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const [iconTab, setIconTab] = useState<"lucide" | "emoji">("lucide");
  const [customIcon, setCustomIcon] = useState("");
  const [backlinksOpen, setBacklinksOpen] = useState(true);
  const [tocItems, setTocItems] = useState<TocItem[]>([]);
  const [tocOpen, setTocOpen] = useState(false);
  const [diskChange, setDiskChange] = useState<{ title: string; body: string; updated: string; icon?: string } | null>(
    null
  );
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("loading");
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toast, setToast] = useState<Toast | null>(null);
  const [pendingAi, setPendingAi] = useState<string | null>(null);
  const [titleNotice, setTitleNotice] = useState<string | null>(null);
  const [cardDeleteTarget, setCardDeleteTarget] = useState<{ blockId: string; childId: string; title: string } | null>(null);
  const [togglingNoSync, setTogglingNoSync] = useState(false);
  const [bodyEmpty, setBodyEmpty] = useState(false);
  const [builtinTemplates, setBuiltinTemplates] = useState<BuiltinTemplate[]>([]);
  const [applyingTemplate, setApplyingTemplate] = useState(false);

  const editor = useCreateBlockNote({
    schema,
    // R-T7-editor: real uploader — paste/drop/slash-menu images POST to
    // /api/media and return the serve URL. BlockNote inserts the image block
    // itself; serializeDoc rewrites the URL back to `./assets/` on save.
    uploadFile: async (file: File) => {
      const id = pageIdRef.current;
      if (!id) throw new Error("chưa mở trang nào để upload ảnh");
      if (file.size > MEDIA_MAX_BYTES) {
        const m = "Ảnh quá lớn (tối đa 20MB).";
        setToast({ kind: "error", message: m });
        throw new Error(m);
      }
      if (!isMediaExtAllowed(file.name)) {
        const m = `Định dạng không hỗ trợ: ${file.name}`;
        setToast({ kind: "error", message: m });
        throw new Error(m);
      }
      try {
        const base64: string = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(",", 2)[1] ?? "");
          reader.onerror = () => reject(new Error("không đọc được file ảnh"));
          reader.readAsDataURL(file);
        });
        const saved = await getMizeClient().saveMedia({
          pageId: id,
          filename: file.name,
          mime: file.type || "application/octet-stream",
          base64,
        });
        return getMizeClient().mediaUrl(id, saved.path.replace(/^\.\/assets\//, ""));
      } catch (e) {
        const m = (e as Error).message;
        setToast({ kind: "error", message: m });
        throw e instanceof Error ? e : new Error(m);
      }
    },
  }) as EditorInstance;

  const pageIdRef = useRef(pageId);
  pageIdRef.current = pageId;
  const titleRef = useRef(title);
  titleRef.current = title;
  const editorRef = useRef<EditorInstance | null>(null);
  editorRef.current = editor;
  const editorCaptureRef = useRef<HTMLDivElement | null>(null);
  const lastSavedRef = useRef<{ title: string; body: string; cardIds: string[]; updated: string }>({
    title: "",
    body: "",
    cardIds: [],
    updated: "",
  });
  const dirtyRef = useRef(false);
  const suppressChangeRef = useRef(false);
  const suppressSaveForApplyRef = useRef(false);
  const wasDirtyBeforeApplyRef = useRef(false);
  const pendingAiRef = useRef<string | null>(null);
  const pendingTitleRef = useRef<string | null>(null);
  const titleFocusedRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seqRef = useRef(0);

  const showInfo = useCallback((message: string) => {
    setToast({ kind: "info", message });
  }, []);

  useEffect(() => {
    if (toast?.kind !== "info" && toast?.kind !== "error") return;
    const t = setTimeout(() => setToast((cur) => (cur?.kind === "info" || cur?.kind === "error" ? null : cur)), 3500);
    return () => clearTimeout(t);
  }, [toast]);

  // ---- document <-> body ---------------------------------------------------

  const blocksFromBody = useCallback((ed: EditorInstance, body: string) => {
    const blocks: Parameters<EditorInstance["replaceBlocks"]>[1] = [];
    for (const section of splitBody(body)) {
      if (section.kind === "card") {
        blocks.push({ type: "pageCard", props: { pageId: section.id, title: section.title } });
      } else if (section.markdown.trim() !== "") {
        blocks.push(...ed.tryParseMarkdownToBlocks(section.markdown));
      }
    }
    return blocks;
  }, []);

  const serializeDoc = useCallback((ed: EditorInstance): { body: string; cardIds: string[] } => {
    const chunks: string[] = [];
    const cardIds: string[] = [];
    let mdRun: typeof ed.document = [];
    const flush = () => {
      if (mdRun.length === 0) return;
      const md = ed.blocksToMarkdownLossy(mdRun).trim();
      if (md) chunks.push(md);
      mdRun = [];
    };
    for (const b of ed.document) {
      if (b.type === "pageCard") {
        flush();
        const props = b.props as unknown as { pageId: string; title: string };
        if (props.pageId) {
          chunks.push(formatPageLinkLine(props.pageId, props.title));
          cardIds.push(props.pageId);
        }
      } else {
        mdRun.push(b);
      }
    }
    flush();
    return { body: chunks.join("\n\n"), cardIds };
  }, []);

  // ---- save (debounced, title+body in ONE patch) ---------------------------
  // Bodies in the doc use serve URLs (/api/media/<id>/assets/...); they are
  // rewritten back to relative `./assets/` refs before compare/send so the
  // stored main.md stays portable (inverse of the load rewrite).

  const saveNow = useCallback(async () => {
    const id = pageIdRef.current;
    const ed = editorRef.current;
    if (!ed || !id || suppressSaveForApplyRef.current) return;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const { body: docBody, cardIds } = serializeDoc(ed);
    const body = getMizeClient().toStoredBody(docBody, id);
    const prev = lastSavedRef.current;
    const titleChanged = titleRef.current !== prev.title;
    const bodyChanged = body !== prev.body;
    const removed = diffRemovedCards(prev.cardIds, cardIds);
    if (!titleChanged && !bodyChanged && removed.length === 0) {
      dirtyRef.current = false;
      setSaveStatus("saved");
      return;
    }
    setSaveStatus("saving");
    try {
      const payload: { title?: string; body?: string } = {};
      if (titleChanged) payload.title = titleRef.current;
      if (bodyChanged) payload.body = body;
      if (payload.title !== undefined || payload.body !== undefined) {
        const savedMeta = await getMizeClient().updatePage(id, payload);
        if (suppressSaveForApplyRef.current || pageIdRef.current !== id) return;
        prev.title = titleRef.current;
        prev.body = body;
        if (savedMeta?.updated) prev.updated = savedMeta.updated;
        if (titleChanged) void refresh();
      }
      // R-T6-unlink-api: Backspace-removed cards -> PATCH unlinkChildId.
      // The body patch above already carries the card-less text; the server
      // strips (no-op) + orphans the child. Never strip client-side here.
      for (const childId of removed) {
        await getMizeClient().updatePage(id, { unlinkChildId: childId });
        setToast({
          kind: "unlink",
          message: `Đã gỡ liên kết trang “${pages[childId]?.title ?? childId}”.`,
          childId,
          childTitle: pages[childId]?.title ?? childId,
        });
        void refresh();
      }
      prev.cardIds = cardIds;
      dirtyRef.current = false;
      setSavedAt(new Date());
      setSaveStatus("saved");
    } catch (e) {
      setSaveStatus("error");
      showInfo((e as Error).message);
    }
  }, [refresh, showInfo, serializeDoc, pages]);

  const saveRef = useRef(saveNow);
  saveRef.current = saveNow;

  useEffect(() => {
    const onSaveNow = () => void saveRef.current();
    const onUnloadFlush = () => {
      if (dirtyRef.current && pageIdRef.current) {
        void saveRef.current();
      }
    };
    window.addEventListener("mize:save-now", onSaveNow);
    window.addEventListener("pagehide", onUnloadFlush);
    window.addEventListener("beforeunload", onUnloadFlush);
    return () => {
      window.removeEventListener("mize:save-now", onSaveNow);
      window.removeEventListener("pagehide", onUnloadFlush);
      window.removeEventListener("beforeunload", onUnloadFlush);
    };
  }, []);

  const scheduleSave = useCallback(() => {
    dirtyRef.current = true;
    setSaveStatus("saving");
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => void saveRef.current(), AUTOSAVE_MS);
  }, []);

  // ---- load ----------------------------------------------------------------

  useEffect(() => {
    const seq = ++seqRef.current;
    let cancelled = false;
    suppressSaveForApplyRef.current = false;
    wasDirtyBeforeApplyRef.current = false;
    setSaveStatus("loading");
    setLoadError(null);
    setToast(null);
    pendingAiRef.current = null;
    setPendingAi(null);
    pendingTitleRef.current = null;
    setTitleNotice(null);
    void (async () => {
      try {
        const detail = await getMizeClient().getPage(pageId);
        if (cancelled || seq !== seqRef.current) return;
        titleRef.current = detail.meta.title;
        setTitle(detail.meta.title);
        setIcon(detail.meta.icon);
        const blocks = blocksFromBody(editor, getMizeClient().toDisplayBody(detail.body, pageId));
        // The programmatic replace must not count as a user edit — otherwise
        // every page open would rewrite (normalize) the body on the server.
        if (blocks.length > 0) {
          suppressChangeRef.current = true;
          editor.replaceBlocks(editor.document, blocks);
        } else {
          suppressChangeRef.current = false;
        }
        const cards: string[] = [];
        for (const s of splitBody(detail.body)) if (s.kind === "card") cards.push(s.id);
        lastSavedRef.current = {
          title: detail.meta.title,
          body: detail.body,
          cardIds: cards,
          updated: detail.meta.updated ?? "",
        };
        setDiskChange(null);
        dirtyRef.current = false;
        setBodyEmpty(detail.body.trim().length === 0);
        setTocItems(extractToc(editor.document as unknown as Parameters<typeof extractToc>[0]));
        setSaveStatus("saved");
      } catch (e) {
        if (!cancelled) {
          setLoadError((e as Error).message);
          setSaveStatus("error");
        }
      }
    })();
    // Flush a pending autosave of this page on unmount (best effort).
    return () => {
      cancelled = true;
      if (dirtyRef.current && !suppressSaveForApplyRef.current && pageIdRef.current === pageId) {
        if (timerRef.current) {
          clearTimeout(timerRef.current);
          timerRef.current = null;
        }
        void saveRef.current();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageId, editor]);

  // ---- editor change subscription ------------------------------------------

  useEffect(() => {
    const off = editor.onChange(() => {
      setTocItems(extractToc(editor.document as unknown as Parameters<typeof extractToc>[0]));
      setBodyEmpty(
        isBlockNoteDocEmpty(
          editor.document as unknown as ReadonlyArray<{
            type?: string;
            content?: unknown;
            children?: unknown[];
          }>
        )
      );
      if (suppressChangeRef.current) {
        suppressChangeRef.current = false;
        return;
      }
      if (pageIdRef.current) scheduleSave();
    });
    return () => off();
  }, [editor, scheduleSave]);

  useEffect(() => {
    const checkDisk = () => {
      if (document.visibilityState !== "visible") return;
      const id = pageIdRef.current;
      if (!id || !lastSavedRef.current.updated) return;
      void getMizeClient()
        .getPage(id)
        .then((detail) => {
          if (pageIdRef.current !== id) return;
          if (
            detail.meta.updated &&
            detail.meta.updated !== lastSavedRef.current.updated &&
            (detail.body !== lastSavedRef.current.body || detail.meta.title !== lastSavedRef.current.title)
          ) {
            setDiskChange({
              title: detail.meta.title,
              body: detail.body,
              updated: detail.meta.updated,
              icon: detail.meta.icon,
            });
          }
        })
        .catch(() => {
          /* ignore transient disk check failures */
        });
    };
    document.addEventListener("visibilitychange", checkDisk);
    return () => document.removeEventListener("visibilitychange", checkDisk);
  }, []);

  const reloadFromDisk = useCallback(() => {
    if (!diskChange) return;
    const d = diskChange;
    setDiskChange(null);
    titleRef.current = d.title;
    setTitle(d.title);
    setIcon(d.icon);
    const blocks = blocksFromBody(editor, getMizeClient().toDisplayBody(d.body, pageIdRef.current));
    suppressChangeRef.current = true;
    if (blocks.length > 0) editor.replaceBlocks(editor.document, blocks);
    const cards: string[] = [];
    for (const s of splitBody(d.body)) if (s.kind === "card") cards.push(s.id);
    lastSavedRef.current = { title: d.title, body: d.body, cardIds: cards, updated: d.updated };
    dirtyRef.current = false;
    setBodyEmpty(d.body.trim().length === 0);
    setTocItems(extractToc(editor.document as unknown as Parameters<typeof extractToc>[0]));
    setSaveStatus("saved");
    void refresh();
  }, [diskChange, editor, blocksFromBody, refresh]);

  // R-T6-editor-shell: sync an already-persisted remote body (AI tools, revert,
  // undo) without scheduling a duplicate autosave that would leave the editor
  // dirty for AUTOSAVE_MS. Keeps the caret when the block ID still exists.
  const applyRemoteBody = useCallback(
    (ed: EditorInstance, body: string, id: string) => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      let cursorBlockId: string | null = null;
      try {
        cursorBlockId = ed.getTextCursorPosition().block.id;
      } catch {
        cursorBlockId = null;
      }
      const blocks = blocksFromBody(ed, getMizeClient().toDisplayBody(body, id));
      suppressChangeRef.current = true;
      ed.replaceBlocks(ed.document, blocks.length > 0 ? blocks : [{ type: "paragraph" }]);
      if (cursorBlockId) {
        try {
          ed.setTextCursorPosition(cursorBlockId, "end");
        } catch {
          /* stale position after replace — leave caret where it landed */
        }
      }
      const cards: string[] = [];
      for (const s of splitBody(body)) if (s.kind === "card") cards.push(s.id);
      lastSavedRef.current = {
        ...lastSavedRef.current,
        body,
        cardIds: cards,
      };
      const titlePending = titleRef.current !== lastSavedRef.current.title;
      dirtyRef.current = titlePending;
      setDiskChange(null);
      setBodyEmpty(body.trim().length === 0);
      setTocItems(extractToc(ed.document as unknown as Parameters<typeof extractToc>[0]));
      if (titlePending) {
        scheduleSave();
      } else {
        setSaveStatus("saved");
      }
    },
    [blocksFromBody, scheduleSave]
  );

  const applyPendingAi = useCallback(() => {
    const ed = editorRef.current;
    const body = pendingAiRef.current;
    pendingAiRef.current = null;
    setPendingAi(null);
    if (ed && body !== null && pageIdRef.current) applyRemoteBody(ed, body, pageIdRef.current);
  }, [applyRemoteBody]);

  const keepMine = useCallback(() => {
    pendingAiRef.current = null;
    setPendingAi(null);
  }, []);

  const applyPendingTitle = useCallback(() => {
    const t = pendingTitleRef.current;
    pendingTitleRef.current = null;
    setTitleNotice(null);
    if (t !== null) {
      titleRef.current = t;
      setTitle(t);
      lastSavedRef.current.title = t;
    }
  }, []);

  useEffect(() => {
    editorRemote.setBody = (body: string, opts) => {
      if (pageIdRef.current !== pageId) return;
      const ed = editorRef.current;
      if (!ed) return;
      // R-T9-race (confirm-when-dirty): never silently replace the user's
      // unsaved keystrokes — stash the AI body and ask instead unless forced.
      if (!opts?.force && decideBodyApply(dirtyRef.current) === "confirm") {
        pendingAiRef.current = body;
        setPendingAi(body);
        return;
      }
      if (opts?.force) {
        pendingAiRef.current = null;
        setPendingAi(null);
      }
      applyRemoteBody(ed, body, pageId);
    };
    editorRemote.setTitle = (t: string) => {
      if (pageIdRef.current !== pageId) return;
      // R-T9-title: 1-line input — set directly unless focused (caret),
      // else banner with a reload action.
      if (decideTitleApply(titleFocusedRef.current) === "banner") {
        pendingTitleRef.current = t;
        setTitleNotice(t);
        return;
      }
      titleRef.current = t;
      setTitle(t);
      lastSavedRef.current.title = t;
    };
    editorRemote.isDirty = (id: string) => dirtyRef.current && pageIdRef.current === id;
    editorRemote.flushSave = () =>
      dirtyRef.current && pageIdRef.current ? saveRef.current() : Promise.resolve();
    return () => {
      editorRemote.setBody = null;
      editorRemote.setTitle = null;
      editorRemote.isDirty = null;
      editorRemote.flushSave = null;
    };
  }, [editor, pageId, applyRemoteBody]);

  // ---- pageCard actions ------------------------------------------------------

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
      const stripped = stripFirstLinkLine(getMizeClient().toStoredBody(current.body, pageIdRef.current), childId);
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
  }, [cardDeleteTarget, editor, refresh, serializeDoc, showInfo]);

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
    [editor, scheduleSave, showInfo]
  );

  // R-T6-create-card: slash "/page Name" -> POST child, insert card at the
  // caret, then normal autosave persists the new link line. Never hand-write
  // [[page:]] text.
  const createChildPage = useCallback(
    async (name: string) => {
      // One-line invariant: the slash query is single-line in practice, but
      // sanitize anyway (pasted text) so the card title can never corrupt
      // the `[[page:]]` line format.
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
    [editor, refresh, showInfo]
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
    [pages, trash, insertExistingPageCard]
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
    [editor, createChildPage, linkCandidates, showInfo, pages]
  );

  const getWikiLinkItems = useCallback(
    async (query: string): Promise<DefaultReactSuggestionItem[]> => {
      return linkCandidates(query);
    },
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
  }, [toast, editor, refresh, showInfo]);

  // ---- header data -----------------------------------------------------------

  // R-T9-orphan-ui: dangling parentId (parent trashed or turned into template).
  const orphanParentId = (() => {
    const m = pages[pageId];
    if (!m || m.parentId === "root" || m.isTemplate) return null;
    const parent = pages[m.parentId];
    if (parent && !parent.isTemplate) return null;
    return m.parentId;
  })();

  const parentCandidates = useMemo(() => validParentCandidates(pages, pageId), [pages, pageId]);

  const backlinks = useMemo(
    () => backlinksOf({ version: 1, updatedAt: "", pages, trash }, pageId),
    [pages, trash, pageId]
  );

  const applyIcon = useCallback(
    async (nextIcon: string | null) => {
      setIconPickerOpen(false);
      setCustomIcon("");
      try {
        const updatedMeta = await getMizeClient().updatePage(pageIdRef.current, { icon: nextIcon });
        setIcon(updatedMeta.icon);
        await refresh();
      } catch (e) {
        showInfo((e as Error).message);
      }
    },
    [refresh, showInfo]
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
    [refresh, showInfo]
  );

  const noSync = Boolean(pages[pageId]?.noSync);
  const isTemplate = Boolean(pages[pageId]?.isTemplate);
  const customTemplateCount = useMemo(() => templatePages(pages).length, [pages]);

  useEffect(() => {
    if (isTemplate || !bodyEmpty || builtinTemplates.length > 0) return;
    let cancelled = false;
    void loadBuiltinTemplates(getMizeClient())
      .then((list) => {
        if (!cancelled) setBuiltinTemplates(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isTemplate, bodyEmpty, builtinTemplates.length]);

  const applyTemplateDetail = useCallback(
    (detail: PageDetail) => {
      const ed = editorRef.current;
      if (!ed || pageIdRef.current !== detail.meta.id) return;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      suppressSaveForApplyRef.current = false;
      wasDirtyBeforeApplyRef.current = false;
      pendingAiRef.current = null;
      setPendingAi(null);
      pendingTitleRef.current = null;
      setTitleNotice(null);
      setDiskChange(null);

      titleRef.current = detail.meta.title;
      setTitle(detail.meta.title);
      setIcon(detail.meta.icon);

      const blocks = blocksFromBody(ed, getMizeClient().toDisplayBody(detail.body, detail.meta.id));
      suppressChangeRef.current = true;
      ed.replaceBlocks(ed.document, blocks.length > 0 ? blocks : [{ type: "paragraph" }]);

      const cards: string[] = [];
      for (const s of splitBody(detail.body)) if (s.kind === "card") cards.push(s.id);
      lastSavedRef.current = {
        title: detail.meta.title,
        body: detail.body,
        cardIds: cards,
        updated: detail.meta.updated ?? "",
      };
      dirtyRef.current = false;
      setBodyEmpty(detail.body.trim().length === 0);
      setTocItems(extractToc(ed.document as unknown as Parameters<typeof extractToc>[0]));
      setSavedAt(new Date());
      setSaveStatus("saved");
    },
    [blocksFromBody]
  );

  useEffect(() => {
    const onTemplateApplying = (ev: Event) => {
      const targetId = (ev as CustomEvent<{ pageId?: string }>).detail?.pageId;
      if (!targetId || targetId !== pageIdRef.current) return;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      wasDirtyBeforeApplyRef.current = dirtyRef.current;
      dirtyRef.current = false;
      suppressSaveForApplyRef.current = true;
    };
    const onTemplateApplyFailed = (ev: Event) => {
      const targetId = (ev as CustomEvent<{ pageId?: string }>).detail?.pageId;
      if (!targetId || targetId !== pageIdRef.current) return;
      suppressSaveForApplyRef.current = false;
      if (wasDirtyBeforeApplyRef.current) {
        wasDirtyBeforeApplyRef.current = false;
        dirtyRef.current = true;
        scheduleSave();
      }
    };
    const onTemplateApplied = (ev: Event) => {
      const detail = (ev as CustomEvent<PageDetail>).detail;
      if (detail?.meta?.id === pageIdRef.current) {
        applyTemplateDetail(detail);
      }
    };
    window.addEventListener("mize:page-template-applying", onTemplateApplying);
    window.addEventListener("mize:page-template-apply-failed", onTemplateApplyFailed);
    window.addEventListener("mize:page-template-applied", onTemplateApplied);
    return () => {
      window.removeEventListener("mize:page-template-applying", onTemplateApplying);
      window.removeEventListener("mize:page-template-apply-failed", onTemplateApplyFailed);
      window.removeEventListener("mize:page-template-applied", onTemplateApplied);
    };
  }, [applyTemplateDetail, scheduleSave]);

  const handleQuickApplyBuiltin = useCallback(
    async (tpl: BuiltinTemplate) => {
      const id = pageIdRef.current;
      const applyFn = getMizeClient().applyTemplateToPage;
      if (!id || !applyFn || applyingTemplate) return;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      const wasDirty = dirtyRef.current;
      dirtyRef.current = false;
      suppressSaveForApplyRef.current = true;
      setApplyingTemplate(true);
      try {
        const ctx = getLocalTemplateDateContext();
        const typedTitle = titleRef.current.trim();
        const customTitle = typedTitle && typedTitle !== "Trang mới" ? typedTitle : undefined;
        const detail = await applyFn({
          pageId: id,
          kind: "builtin",
          templateId: tpl.id,
          ...(customTitle ? { title: customTitle } : {}),
          localDate: ctx.localDate,
          weekLabel: ctx.weekLabel,
        });
        applyTemplateDetail(detail);
        await refresh();
      } catch (e) {
        suppressSaveForApplyRef.current = false;
        if (wasDirty) {
          dirtyRef.current = true;
          scheduleSave();
        }
        showInfo((e as Error).message);
      } finally {
        setApplyingTemplate(false);
      }
    },
    [applyingTemplate, applyTemplateDetail, refresh, scheduleSave, showInfo]
  );

  useEffect(() => {
    if (!iconPickerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setIconPickerOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [iconPickerOpen]);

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
  }, [pages, refresh, showInfo, togglingNoSync]);

  const crumbs = (() => {
    const chain: { id: string; title: string }[] = [];
    let cur = pages[pageId];
    const guard = new Set<string>();
    while (cur && cur.parentId !== "root" && !guard.has(cur.id)) {
      guard.add(cur.id);
      const parent = pages[cur.parentId];
      if (!parent || parent.isTemplate) break;
      chain.unshift(parent);
      cur = parent;
    }
    return chain;
  })();

  const savedTimeText = savedAt
    ? savedAt.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" })
    : null;

  return (
    <PageCardActionsCtx.Provider value={{ openCard, deleteCard, restoreCard, removeBrokenCard }}>
      <div className="min-h-full">
        <header
          data-tauri-drag-region
          className={`sticky top-0 z-10 flex h-11 select-none items-center gap-2 border-b border-zinc-200/60 bg-white/95 ${windowControls ? "pl-4 pr-0" : "px-4"} text-xs text-zinc-500 backdrop-blur-md dark:border-white/[0.06] dark:bg-[#141416]/95 dark:text-zinc-400`}
        >
          {leftCollapsed && onOpenLeft && (
            <button
              type="button"
              onClick={onOpenLeft}
              aria-label="Mở cây trang"
              title="Mở cây trang (Ctrl/Cmd+B)"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-zinc-100"
            >
              <PanelLeft className="h-4 w-4" strokeWidth={1.75} />
            </button>
          )}
          <nav
            data-tauri-drag-region
            aria-label="Đường dẫn"
            className="flex min-w-0 flex-1 items-center gap-1 self-stretch overflow-hidden"
          >
            <span className="pointer-events-none shrink-0 font-medium text-zinc-400 dark:text-zinc-500">Mize</span>
            {crumbs.map((c) => (
              <span key={c.id} data-tauri-drag-region className="flex min-w-0 items-center gap-1">
                <ChevronRight className="pointer-events-none h-3 w-3 shrink-0 text-zinc-300 dark:text-zinc-600" strokeWidth={2} />
                <button
                  type="button"
                  onClick={() => {
                    useWorkspaceView.getState().openPage();
                    select(c.id);
                  }}
                  className="truncate rounded px-1 py-0.5 text-zinc-600 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-300 dark:hover:bg-white/[0.06] dark:hover:text-zinc-100"
                  title={c.title}
                >
                  {c.title}
                </button>
              </span>
            ))}
            <ChevronRight className="pointer-events-none h-3 w-3 shrink-0 text-zinc-300 dark:text-zinc-600" strokeWidth={2} />
            <span className="pointer-events-none truncate font-medium text-zinc-800 dark:text-zinc-200">{title || "Không tên"}</span>
          </nav>
          <span
            data-tauri-drag-region
            role="status"
            aria-label="Trạng thái lưu"
            className={`inline-flex shrink-0 items-center gap-1 text-[11.5px] ${
              saveStatus === "error" ? "text-red-600 dark:text-red-400" : "text-zinc-400 dark:text-zinc-500"
            }`}
          >
            {saveStatus === "loading" ? (
              "Đang tải…"
            ) : saveStatus === "saving" ? (
              "Đang lưu…"
            ) : saveStatus === "error" ? (
              "Lỗi lưu"
            ) : (
              <>
                <Check className="pointer-events-none h-3 w-3 text-emerald-500" strokeWidth={2.25} />
                <span className="pointer-events-none">{savedTimeText ? `Đã lưu ${savedTimeText}` : "Đã lưu"}</span>
              </>
            )}
          </span>
          <button
            type="button"
            disabled={togglingNoSync}
            onClick={() => void toggleNoSync()}
            aria-pressed={noSync}
            aria-label={noSync ? "Không sync GitHub — bấm để bật sync" : "Đang bật sync GitHub — bấm để tắt sync"}
            title={
              noSync
                ? "Chỉ lưu trên máy (không đồng bộ lên GitHub) — bấm để bật lại sync"
                : "Đang bật đồng bộ GitHub (mặc định) — bấm để chuyển sang chỉ lưu máy"
            }
            className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-2 text-[11.5px] font-medium transition disabled:opacity-50 ${
              noSync
                ? "border-amber-300/90 bg-amber-50 text-amber-800 hover:bg-amber-100 dark:border-amber-800/70 dark:bg-amber-950/50 dark:text-amber-300 dark:hover:bg-amber-900/60"
                : "border-zinc-200/80 bg-white text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
            }`}
          >
            {noSync ? (
              <>
                <CloudOff className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
                <span className="hidden sm:inline">Không sync</span>
              </>
            ) : (
              <>
                <Cloud className="h-3.5 w-3.5 shrink-0 text-zinc-400" strokeWidth={1.75} />
                <span className="hidden sm:inline">Sync</span>
              </>
            )}
          </button>
          <button
            type="button"
            onClick={() => setPageWidthPref(nextPageWidthPref(pageWidthPref))}
            aria-label={`Độ rộng trang: ${pageWidthLabel(pageWidthPref)}`}
            title={`Độ rộng trang: ${pageWidthLabel(pageWidthPref)} (bấm để đổi)`}
            className={`hidden h-7 shrink-0 items-center gap-1 rounded-md border px-2 text-[11.5px] font-medium transition sm:inline-flex ${
              pageWidthPref !== "standard"
                ? "border-indigo-300/80 bg-indigo-50/70 text-indigo-700 hover:bg-indigo-100/70 dark:border-indigo-500/40 dark:bg-indigo-500/15 dark:text-indigo-300 dark:hover:bg-indigo-500/25"
                : "border-zinc-200/80 bg-white text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
            }`}
          >
            <MoveHorizontal className="h-3.5 w-3.5 shrink-0 text-zinc-400" strokeWidth={1.75} />
            <span className="hidden md:inline">{pageWidthLabel(pageWidthPref)}</span>
          </button>
          {tocItems.length >= 2 && (
            <div className="relative shrink-0">
              <button
                type="button"
                onClick={() => setTocOpen((v) => !v)}
                aria-expanded={tocOpen}
                aria-label="Mục lục trang"
                title="Mục lục trang"
                className="inline-flex h-7 items-center gap-1 rounded-md border border-zinc-200/80 bg-white px-2 text-xs font-medium text-zinc-600 transition hover:bg-zinc-50 hover:text-zinc-900 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
              >
                <List className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
                <span>Mục lục</span>
                <span className="font-mono text-[10px] text-zinc-400">{tocItems.length}</span>
              </button>
              {tocOpen && (
                <>
                  <div className="fixed inset-0 z-10" onClick={() => setTocOpen(false)} />
                  <div
                    role="menu"
                    aria-label="Mục lục"
                    className="absolute right-0 top-8 z-20 max-h-72 w-64 animate-pop-in overflow-y-auto rounded-xl border border-zinc-200/90 bg-white p-1.5 shadow-popover dark:border-white/[0.1] dark:bg-[#1b1b1f]"
                  >
                    <p className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                      Mục lục
                    </p>
                    {tocItems.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => {
                          setTocOpen(false);
                          const el = document.querySelector(`[data-id="${item.id}"]`);
                          el?.scrollIntoView({ behavior: "smooth", block: "center" });
                        }}
                        style={{ paddingLeft: `${(item.level - 1) * 12 + 8}px` }}
                        className="block w-full truncate rounded-md py-1.5 pr-2 text-left text-xs text-zinc-700 transition hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-white/[0.07]"
                      >
                        {item.text}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}
          {windowControls}
        </header>

        <div
          ref={editorCaptureRef}
          className={`mx-auto w-full ${pageWidthContainerClass(pageWidthPref)} px-4 pb-28 pt-6 transition-[max-width] duration-200 sm:px-10 sm:pt-10 md:px-14`}
        >
          {isTemplate && (
            <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-200/80 bg-zinc-50/90 px-4 py-2.5 text-xs dark:border-white/[0.08] dark:bg-white/[0.04]">
              <div className="min-w-0 flex-1 text-zinc-700 dark:text-zinc-200">
                <span className="font-semibold">Đang chỉnh sửa khuôn mẫu</span>
                <span className="ml-2 text-zinc-500 dark:text-zinc-400">
                  Chỉ dùng để chỉnh cấu trúc mẫu — bấm “Dùng mẫu này” để tạo ghi chú mới. Hỗ trợ{" "}
                  <code className="font-mono">{"{{date}}"}</code>,{" "}
                  <code className="font-mono">{"{{week}}"}</code>,{" "}
                  <code className="font-mono">{"{{title}}"}</code>
                </span>
              </div>
              {onOpenTemplatePicker && (
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      onOpenTemplatePicker({
                        initialSelectedKey: `custom:${pageId}`,
                        targetParentId: "root",
                      })
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
                  >
                    <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} />
                    Dùng mẫu này
                  </button>
                </div>
              )}
            </div>
          )}

          <div data-mize-capture-block="title" className="relative flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => setIconPickerOpen((v) => !v)}
              aria-label="Đổi biểu tượng trang"
              title="Đổi biểu tượng trang"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 active:scale-95 dark:text-zinc-500 dark:hover:bg-white/[0.06] dark:hover:text-zinc-200"
            >
              <PageIcon
                icon={icon || pages[pageId]?.icon}
                className="h-6 w-6 text-zinc-500 dark:text-zinc-400"
                emojiClassName="text-[26px] leading-none"
                strokeWidth={1.5}
              />
            </button>
            <input
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                scheduleSave();
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  editor.focus();
                }
              }}
              onFocus={() => {
                titleFocusedRef.current = true;
              }}
              onBlur={() => {
                titleFocusedRef.current = false;
              }}
              placeholder="Tiêu đề trang"
              aria-label="Tiêu đề trang"
              className="min-w-0 flex-1 bg-transparent text-2xl font-bold leading-tight tracking-[-0.025em] text-zinc-900 outline-none placeholder:text-zinc-300 dark:text-zinc-50 dark:placeholder:text-zinc-600 sm:text-[32px]"
            />
            {iconPickerOpen && (
              <>
                <div className="fixed inset-0 z-10" onClick={() => setIconPickerOpen(false)} />
                <div
                  role="dialog"
                  aria-label="Chọn biểu tượng"
                  className="absolute left-0 top-11 z-20 w-64 animate-pop-in rounded-xl border border-zinc-200/90 bg-white p-3 shadow-popover dark:border-white/[0.1] dark:bg-[#1b1b1f]"
                >
                  <div className="mb-2.5 flex items-center justify-between gap-2">
                    <div className="inline-flex rounded-lg border border-zinc-200/80 bg-zinc-50 p-0.5 dark:border-white/[0.08] dark:bg-white/[0.04]">
                      <button
                        type="button"
                        onClick={() => setIconTab("lucide")}
                        className={`rounded-md px-2 py-0.5 text-xs font-medium transition ${
                          iconTab === "lucide"
                            ? "bg-white text-zinc-900 shadow-soft dark:bg-white/[0.1] dark:text-zinc-100"
                            : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400"
                        }`}
                      >
                        Biểu tượng
                      </button>
                      <button
                        type="button"
                        onClick={() => setIconTab("emoji")}
                        className={`rounded-md px-2 py-0.5 text-xs font-medium transition ${
                          iconTab === "emoji"
                            ? "bg-white text-zinc-900 shadow-soft dark:bg-white/[0.1] dark:text-zinc-100"
                            : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400"
                        }`}
                      >
                        Emoji
                      </button>
                    </div>
                    {(icon || pages[pageId]?.icon) && (
                      <button
                        type="button"
                        onClick={() => void applyIcon(null)}
                        className="rounded-md px-2 py-0.5 text-xs text-red-600 transition hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/50"
                      >
                        Xóa
                      </button>
                    )}
                  </div>
                  {iconTab === "lucide" ? (
                    <div className="grid grid-cols-5 gap-1">
                      {LUCIDE_ICON_ITEMS.map((item) => {
                        const Comp = item.component;
                        const active = (icon || pages[pageId]?.icon) === formatLucideIconValue(item.key);
                        return (
                          <button
                            key={item.key}
                            type="button"
                            title={item.label}
                            aria-label={item.label}
                            aria-pressed={active}
                            onClick={() => void applyIcon(formatLucideIconValue(item.key))}
                            className={`flex h-9 w-full items-center justify-center rounded-md transition ${
                              active
                                ? "bg-zinc-100 text-zinc-900 ring-1 ring-zinc-300 dark:bg-white/[0.12] dark:text-zinc-100 dark:ring-white/[0.2]"
                                : "text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100"
                            }`}
                          >
                            <Comp className="h-4 w-4" strokeWidth={1.75} />
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <>
                      <div className="grid grid-cols-8 gap-1">
                        {ICON_PRESETS.map((em) => (
                          <button
                            key={em}
                            type="button"
                            onClick={() => void applyIcon(em)}
                            className="rounded-md p-1 text-lg transition hover:bg-zinc-100 dark:hover:bg-white/[0.08]"
                          >
                            {em}
                          </button>
                        ))}
                      </div>
                      <div className="mt-2.5 flex gap-1">
                        <input
                          value={customIcon}
                          onChange={(e) => setCustomIcon(e.target.value)}
                          placeholder="Emoji khác…"
                          aria-label="Emoji tùy chọn"
                          className="min-w-0 flex-1 rounded-md border border-zinc-200 bg-transparent px-2 py-1 text-xs outline-none focus:border-indigo-400 dark:border-white/[0.1]"
                        />
                        <button
                          type="button"
                          disabled={!customIcon.trim()}
                          onClick={() => void applyIcon(customIcon.trim())}
                          className="rounded-md border border-zinc-200 px-2 py-1 text-xs transition hover:bg-zinc-100 disabled:opacity-40 dark:border-white/[0.1] dark:hover:bg-white/[0.07]"
                        >
                          Đặt
                        </button>
                      </div>
                    </>
                  )}
                </div>
              </>
            )}
          </div>

          {!loadError &&
            saveStatus !== "loading" &&
            !isTemplate &&
            bodyEmpty &&
            builtinTemplates.length > 0 && (
              <section
                aria-label="Bắt đầu nhanh từ mẫu"
                className="mt-4 rounded-xl border border-zinc-200/80 bg-zinc-50/70 p-3 dark:border-white/[0.08] dark:bg-white/[0.03]"
              >
                <p className="mb-2 text-xs text-zinc-500 dark:text-zinc-400">
                  <span className="font-semibold text-zinc-700 dark:text-zinc-200">
                    Bắt đầu nhanh từ mẫu
                  </span>{" "}
                  — hoặc gõ trực tiếp bên dưới để ẩn
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {builtinTemplates.map((tpl) => (
                    <button
                      key={tpl.id}
                      type="button"
                      disabled={applyingTemplate}
                      title={tpl.tagline}
                      onClick={() => void handleQuickApplyBuiltin(tpl)}
                      className="group inline-flex items-center gap-1.5 rounded-lg border border-zinc-200/90 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 transition hover:border-indigo-400/60 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-50 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:border-indigo-400/50 dark:hover:bg-white/[0.08]"
                    >
                      <PageIcon
                        icon={tpl.icon}
                        className="h-3.5 w-3.5 text-zinc-400 transition group-hover:text-zinc-700 dark:text-zinc-500 dark:group-hover:text-zinc-200"
                      />
                      <span>{tpl.name}</span>
                    </button>
                  ))}
                  {onOpenTemplatePicker && (
                    <button
                      type="button"
                      disabled={applyingTemplate}
                      onClick={() =>
                        onOpenTemplatePicker({
                          applyToPageId: pageId,
                          targetParentId: pages[pageId]?.parentId ?? "root",
                          currentTitle: titleRef.current,
                        })
                      }
                      className="inline-flex items-center gap-1.5 rounded-lg border border-dashed border-zinc-300 bg-transparent px-2.5 py-1.5 text-xs font-medium text-indigo-600 transition hover:border-indigo-400 hover:bg-indigo-50/50 disabled:opacity-50 dark:border-white/[0.14] dark:text-indigo-400 dark:hover:bg-indigo-950/30"
                    >
                      <LayoutTemplate className="h-3.5 w-3.5" strokeWidth={1.75} />
                      <span>
                        Tất cả mẫu ({builtinTemplates.length + customTemplateCount})…
                      </span>
                    </button>
                  )}
                </div>
              </section>
            )}

          {orphanParentId && (
            <div
              role="alert"
              className="mt-4 flex flex-wrap items-center gap-2 rounded-lg border border-amber-200/90 bg-amber-50/70 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
              <span>
                {pages[orphanParentId]?.isTemplate
                  ? "Trang cha hiện là trang mẫu — hãy chuyển trang này về thư mục khác."
                  : `Trang cha đã bị xóa (cha: ${orphanParentId}).`}
              </span>
              <button
                type="button"
                onClick={() => void reparentTo("root")}
                className="shrink-0 rounded-md border border-amber-300 bg-white/60 px-2 py-0.5 font-medium transition hover:bg-amber-100 dark:border-amber-800 dark:bg-transparent dark:hover:bg-amber-900/60"
              >
                Về root
              </button>
              <label className="flex shrink-0 items-center gap-1">
                Gán vào…
                <select
                  aria-label="Gán vào trang cha mới"
                  defaultValue=""
                  onChange={(e) => {
                    if (e.target.value) void reparentTo(e.target.value);
                    e.target.value = "";
                  }}
                  className="rounded-md border border-amber-300 bg-transparent px-1.5 py-0.5 dark:border-amber-800"
                >
                  <option value="">Chọn trang cha…</option>
                  {parentCandidates.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}

          {titleNotice !== null && (
            <div
              role="status"
              className="mt-3 flex items-center gap-2 rounded-lg border border-indigo-200 bg-indigo-50/70 px-3 py-1.5 text-xs text-indigo-800 dark:border-indigo-900/60 dark:bg-indigo-950/40 dark:text-indigo-200"
            >
              <span>Tiêu đề đã đổi — </span>
              <button
                type="button"
                onClick={applyPendingTitle}
                className="shrink-0 rounded-md border border-indigo-300 px-2 py-0.5 font-medium transition hover:bg-indigo-100 dark:border-indigo-800 dark:hover:bg-indigo-900/60"
              >
                Tải lại
              </button>
            </div>
          )}

          {diskChange && (
            <div
              role="status"
              className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-1.5 text-xs text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200"
            >
              <span className="flex-1">File đã thay đổi trên đĩa (bên ngoài app).</span>
              <button
                type="button"
                onClick={reloadFromDisk}
                className="shrink-0 rounded-md border border-emerald-300 px-2 py-0.5 font-medium transition hover:bg-emerald-100 dark:border-emerald-800 dark:hover:bg-emerald-900/60"
              >
                Tải lại
              </button>
              <button
                type="button"
                onClick={() => setDiskChange(null)}
                className="shrink-0 rounded-md px-2 py-0.5 text-zinc-500 transition hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
              >
                Bỏ qua
              </button>
            </div>
          )}

          {loadError ? (
            <div role="alert" className="mt-6 rounded-lg border border-red-200 bg-red-50/80 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
              Không tải được trang: {loadError}{" "}
              <button type="button" className="underline" onClick={() => window.location.reload()}>
                Tải lại
              </button>
            </div>
          ) : (
            <div className="mize-editor mt-4" aria-label="Nội dung trang">
              <BlockNoteView editor={editor} theme={effectiveTheme} slashMenu={false} formattingToolbar={false}>
                <FormattingToolbarController formattingToolbar={EditorFormattingToolbar} />
                <SuggestionMenuController triggerCharacter="/" getItems={getSlashItems} />
                <SuggestionMenuController triggerCharacter="[[" getItems={getWikiLinkItems} />
              </BlockNoteView>
            </div>
          )}

          <PageTasksSection pageId={pageId} />

          {backlinks.length > 0 && (
            <section
              aria-label="Liên kết ngược"
              className="mt-12 border-t border-zinc-200/70 pt-5 dark:border-white/[0.07]"
            >
              <button
                type="button"
                onClick={() => setBacklinksOpen((v) => !v)}
                aria-expanded={backlinksOpen}
                className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400 transition hover:text-zinc-700 dark:text-zinc-500 dark:hover:text-zinc-200"
              >
                <ChevronRight
                  className={`h-3 w-3 transition-transform duration-150 ${backlinksOpen ? "rotate-90" : ""}`}
                  strokeWidth={2}
                />
                <Link2 className="h-3 w-3" strokeWidth={1.75} />
                <span>Được liên kết từ ({backlinks.length})</span>
              </button>
              {backlinksOpen && (
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {backlinks.map((b) => (
                    <button
                      key={b.id}
                      type="button"
                      onClick={() => {
                        useWorkspaceView.getState().openPage();
                        select(b.id);
                      }}
                      className="group inline-flex items-center gap-1.5 rounded-lg border border-zinc-200/80 bg-zinc-50/70 px-2.5 py-1 text-xs font-medium text-zinc-700 transition hover:border-zinc-300 hover:bg-zinc-100 dark:border-white/[0.08] dark:bg-white/[0.03] dark:text-zinc-300 dark:hover:border-white/[0.14] dark:hover:bg-white/[0.06]"
                    >
                      <PageIcon
                        icon={b.icon}
                        className="h-3 w-3 text-zinc-400"
                        emojiClassName="text-xs leading-none"
                      />
                      <span className="max-w-[200px] truncate">{b.title}</span>
                      <ArrowUpRight className="h-3 w-3 text-zinc-400 opacity-60 group-hover:opacity-100" strokeWidth={1.75} />
                    </button>
                  ))}
                </div>
              )}
            </section>
          )}
        </div>

        {toast && (
          <div
            role={toast.kind === "info" ? "status" : "alert"}
            className={
              toast.kind === "error"
                ? "fixed bottom-6 left-1/2 z-50 flex -translate-x-1/2 animate-fade-up items-center gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-2 text-xs text-red-700 shadow-popover dark:border-red-900 dark:bg-red-950 dark:text-red-200"
                : "fixed bottom-6 left-1/2 z-50 flex -translate-x-1/2 animate-fade-up items-center gap-3 rounded-xl border border-zinc-200/90 bg-white px-4 py-2 text-xs text-zinc-800 shadow-popover dark:border-white/[0.1] dark:bg-[#1b1b1f] dark:text-zinc-100"
            }
          >
            <span>{toast.message}</span>
            {toast.kind === "unlink" && (
              <button
                type="button"
                onClick={undoUnlink}
                className="shrink-0 rounded-md border border-zinc-200 px-2 py-0.5 font-medium transition hover:bg-zinc-100 dark:border-white/[0.1] dark:hover:bg-white/[0.07]"
              >
                Hoàn tác
              </button>
            )}
            <button
              type="button"
              onClick={() => setToast(null)}
              aria-label="Đóng thông báo"
              className="shrink-0 rounded-md p-0.5 text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-white/[0.07] dark:hover:text-zinc-200"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {pendingAi !== null && (
          <div
            role="alertdialog"
            aria-modal="true"
            aria-label="Xác nhận áp dụng nội dung AI"
            onKeyDown={(e) => {
              if (e.key === "Escape") keepMine();
            }}
            className="fixed bottom-20 left-1/2 z-50 w-full max-w-md -translate-x-1/2 animate-fade-up rounded-2xl border border-amber-200 bg-white p-4 shadow-popover dark:border-amber-900/60 dark:bg-[#1a1a1e]"
          >
            <p className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">AI đã cập nhật nội dung</p>
            <p className="mt-1 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
              Bạn có thay đổi chưa lưu. Áp dụng bản AI (thay đổi chưa lưu sẽ mất) hay giữ bản của bạn?
            </p>
            <div className="mt-3 flex justify-end gap-2">
              <button
                type="button"
                autoFocus
                onClick={keepMine}
                className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-white/[0.1] dark:text-zinc-200 dark:hover:bg-white/[0.06]"
              >
                Giữ bản của tôi
              </button>
              <button
                type="button"
                onClick={applyPendingAi}
                className="rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-amber-600"
              >
                Áp dụng
              </button>
            </div>
          </div>
        )}

        {cardDeleteTarget && (
          <div
            className="fixed inset-0 z-30 flex items-center justify-center bg-black/40 backdrop-blur-[2px]"
            onClick={() => setCardDeleteTarget(null)}
          >
            <div
              role="alertdialog"
              aria-modal="true"
              aria-label={`Xóa trang ${cardDeleteTarget.title}`}
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                if (e.key === "Escape") setCardDeleteTarget(null);
              }}
              className="mx-4 w-full max-w-sm animate-pop-in rounded-2xl border border-zinc-200/80 bg-white p-5 shadow-popover dark:border-white/[0.1] dark:bg-[#1a1a1e]"
            >
              <p className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                Xóa “{cardDeleteTarget.title}” vào thùng rác?
              </p>
              <p className="mt-1.5 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
                Liên kết trong trang này sẽ bị gỡ và trang con được chuyển vào Thùng rác.
              </p>
              <div className="mt-4 flex justify-end gap-2">
                <button
                  type="button"
                  autoFocus
                  onClick={() => setCardDeleteTarget(null)}
                  className="rounded-lg border border-zinc-200 px-3 py-1.5 text-[13px] font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-white/[0.1] dark:text-zinc-200 dark:hover:bg-white/[0.06]"
                >
                  Hủy
                </button>
                <button
                  type="button"
                  onClick={() => void confirmDeleteCard()}
                  className="rounded-lg bg-red-600 px-3 py-1.5 text-[13px] font-medium text-white transition hover:bg-red-700"
                >
                  Vào thùng rác
                </button>
              </div>
            </div>
          </div>
        )}
        <CaptureOverlay containerRef={editorCaptureRef} pageTitle={title} />
      </div>
    </PageCardActionsCtx.Provider>
  );
}
