"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import {
  BlockNoteSchema,
  defaultBlockSpecs,
  filterSuggestionItems,
  insertOrUpdateBlockForSlashMenu,
  type BlockNoteEditor,
} from "@blocknote/core";
import {
  createReactBlockSpec,
  getDefaultReactSlashMenuItems,
  SuggestionMenuController,
  useCreateBlockNote,
  type DefaultReactSuggestionItem,
} from "@blocknote/react";
import { BlockNoteView } from "@blocknote/mantine";
import { usePages } from "@/store/usePages";
import { decideBodyApply, decideTitleApply } from "@/lib/pages/editor-sync";
import { diffRemovedCards, formatPageLinkLine, sanitizeCardTitle, splitBody, stripFirstLinkLine } from "@/lib/pages/pagecard";
import {
  MEDIA_MAX_BYTES,
  isMediaExtAllowed,
  mediaServeUrl,
  toDisplayBody,
  toStoredBody,
} from "@/lib/media/shared";

// ---------------------------------------------------------------------------
// pageCard custom block <-> exactly one `[[page:id|title]]` line (R-T6-codec).
// ---------------------------------------------------------------------------

interface PageCardActions {
  openCard: (id: string) => void;
  deleteCard: (blockId: string, childId: string, title: string) => void;
}

const PageCardActionsCtx = createContext<PageCardActions>({
  openCard: () => {},
  deleteCard: () => {},
});

function PageCardView({ block }: { block: { id: string; props: { pageId: string; title: string } } }) {
  const { openCard, deleteCard } = useContext(PageCardActionsCtx);
  const { pageId, title } = block.props;
  return (
    <div
      data-page-card={pageId}
      className="flex w-full items-center gap-2 rounded-xl border border-indigo-100 bg-indigo-50/60 px-3 py-2 shadow-soft transition-all hover:-translate-y-px hover:shadow-lift dark:border-indigo-900 dark:bg-indigo-950/40"
    >
      <span aria-hidden className="shrink-0">
        📄
      </span>
      <button
        type="button"
        onClick={() => openCard(pageId)}
        title={`Mở trang ${title}`}
        className="min-w-0 flex-1 truncate text-left text-sm font-medium text-blue-700 hover:underline dark:text-blue-400"
      >
        {title || "Trang không tên"}
      </button>
      <span className="hidden shrink-0 font-mono text-[11px] text-neutral-400 sm:inline">{pageId}</span>
      <button
        type="button"
        onClick={() => deleteCard(block.id, pageId, title)}
        title="Xóa trang con vào thùng rác"
        aria-label={`Xóa trang ${title}`}
        className="shrink-0 rounded-lg border border-red-200 px-1.5 py-0.5 text-xs text-red-600 transition hover:bg-red-50 active:scale-95 dark:border-red-900 dark:hover:bg-red-950/60"
      >
        Xóa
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
export const editorRemote: {
  setBody: null | ((body: string) => void);
  setTitle: null | ((title: string) => void);
} = { setBody: null, setTitle: null };

type SaveStatus = "loading" | "saved" | "saving" | "error";

interface Toast {
  kind: "unlink" | "info" | "error";
  message: string;
  childId?: string;
  childTitle?: string;
}

const AUTOSAVE_MS = 800;

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(data?.error ?? `${init?.method ?? "GET"} ${url} failed: ${res.status}`);
  }
  return (await res.json()) as T;
}

export function Editor({ pageId, onOpenAI }: { pageId: string; onOpenAI: () => void }) {
  const { pages, refresh, select } = usePages();
  const [title, setTitle] = useState("");
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toast, setToast] = useState<Toast | null>(null);
  const [pendingAi, setPendingAi] = useState<string | null>(null);
  const [titleNotice, setTitleNotice] = useState<string | null>(null);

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
        const saved = await api<{ path: string }>("/api/media", {
          method: "POST",
          body: JSON.stringify({
            pageId: id,
            filename: file.name,
            mime: file.type || "application/octet-stream",
            base64,
          }),
        });
        return mediaServeUrl(id, saved.path.replace(/^\.\/assets\//, ""));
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
  const lastSavedRef = useRef<{ title: string; body: string; cardIds: string[] }>({ title: "", body: "", cardIds: [] });
  const dirtyRef = useRef(false);
  const suppressChangeRef = useRef(false);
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
    if (!ed || !id) return;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const { body: docBody, cardIds } = serializeDoc(ed);
    const body = toStoredBody(docBody, id);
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
        await api(`/api/pages/${id}`, { method: "PATCH", body: JSON.stringify(payload) });
        prev.title = titleRef.current;
        prev.body = body;
        if (titleChanged) void refresh();
      }
      // R-T6-unlink-api: Backspace-removed cards -> PATCH unlinkChildId.
      // The body patch above already carries the card-less text; the server
      // strips (no-op) + orphans the child. Never strip client-side here.
      for (const childId of removed) {
        await api(`/api/pages/${id}`, { method: "PATCH", body: JSON.stringify({ unlinkChildId: childId }) });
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
      setSaveStatus("saved");
    } catch (e) {
      setSaveStatus("error");
      showInfo((e as Error).message);
    }
  }, [refresh, showInfo, serializeDoc, pages]);

  const saveRef = useRef(saveNow);
  saveRef.current = saveNow;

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
    setSaveStatus("loading");
    setLoadError(null);
    setToast(null);
    pendingAiRef.current = null;
    setPendingAi(null);
    pendingTitleRef.current = null;
    setTitleNotice(null);
    void (async () => {
      try {
        const detail = await api<{ meta: { title: string }; body: string }>(`/api/pages/${pageId}`);
        if (cancelled || seq !== seqRef.current) return;
        titleRef.current = detail.meta.title;
        setTitle(detail.meta.title);
        const blocks = blocksFromBody(editor, toDisplayBody(detail.body, pageId));
        // The programmatic replace must not count as a user edit — otherwise
        // every page open would rewrite (normalize) the body on the server.
        suppressChangeRef.current = true;
        if (blocks.length > 0) editor.replaceBlocks(editor.document, blocks);
        const cards: string[] = [];
        for (const s of splitBody(detail.body)) if (s.kind === "card") cards.push(s.id);
        lastSavedRef.current = { title: detail.meta.title, body: detail.body, cardIds: cards };
        dirtyRef.current = false;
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
      if (dirtyRef.current && pageIdRef.current === pageId) {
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
      if (suppressChangeRef.current) {
        suppressChangeRef.current = false;
        return;
      }
      if (pageIdRef.current) scheduleSave();
    });
    return () => off();
  }, [editor, scheduleSave]);

  // R-T6-editor-shell: remote-body entry point (T8 AI apply). Keeps the
  // caret across the replace when the position is still valid.
  const applyRemoteBody = useCallback(
    (ed: EditorInstance, body: string, id: string) => {
      let cursorBlockId: string | null = null;
      try {
        cursorBlockId = ed.getTextCursorPosition().block.id;
      } catch {
        cursorBlockId = null;
      }
      const blocks = blocksFromBody(ed, toDisplayBody(body, id));
      if (blocks.length > 0) ed.replaceBlocks(ed.document, blocks);
      if (cursorBlockId) {
        try {
          ed.setTextCursorPosition(cursorBlockId, "end");
        } catch {
          /* stale position after replace — leave caret where it landed */
        }
      }
      scheduleSave();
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
    editorRemote.setBody = (body: string) => {
      if (pageIdRef.current !== pageId) return;
      const ed = editorRef.current;
      if (!ed) return;
      // R-T9-race (confirm-when-dirty): never silently replace the user's
      // unsaved keystrokes — stash the AI body and ask instead.
      if (decideBodyApply(dirtyRef.current) === "confirm") {
        pendingAiRef.current = body;
        setPendingAi(body);
        return;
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
    return () => {
      editorRemote.setBody = null;
      editorRemote.setTitle = null;
    };
  }, [editor, pageId, applyRemoteBody]);

  // ---- pageCard actions ------------------------------------------------------

  const openCard = useCallback(
    (id: string) => {
      select(id);
      void refresh();
    },
    [select, refresh]
  );

  // R-T6-delete-card: card menu Delete = DELETE child (trash) FIRST, then
  // PATCH parent with the body minus exactly one line (client strips only
  // after DELETE 200; no server cascade).
  const deleteCard = useCallback(
    async (blockId: string, childId: string, childTitle: string) => {
      if (!window.confirm(`Xóa “${childTitle}” vào thùng rác? Liên kết trong trang này sẽ bị gỡ.`)) return;
      try {
        await api(`/api/pages/${childId}`, { method: "DELETE" });
        const current = serializeDoc(editor);
        const stripped = stripFirstLinkLine(toStoredBody(current.body, pageIdRef.current), childId);
        await api(`/api/pages/${pageIdRef.current}`, { method: "PATCH", body: JSON.stringify({ body: stripped }) });
        try {
          editor.removeBlocks([blockId]);
        } catch {
          /* block already gone — next save converges from the doc */
        }
        lastSavedRef.current = {
          title: titleRef.current,
          body: stripped,
          cardIds: current.cardIds.filter((c) => c !== childId),
        };
        dirtyRef.current = false;
        setSaveStatus("saved");
        void refresh();
      } catch (e) {
        showInfo((e as Error).message);
      }
    },
    [editor, refresh, serializeDoc, showInfo]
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
        const meta = await api<{ id: string; title: string }>("/api/pages", {
          method: "POST",
          body: JSON.stringify({ title: childTitle, parentId: pageIdRef.current }),
        });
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

  const getSlashItems = useCallback(
    async (query: string): Promise<DefaultReactSuggestionItem[]> => {
      const defaults = getDefaultReactSlashMenuItems(editor);
      const m = query.match(/^page(?:\s+(.*))?$/i);
      if (!m) return filterSuggestionItems(defaults, query);
      const label = (m[1] ?? "").trim() || "Trang mới";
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
    },
    [editor, createChildPage]
  );

  const undoUnlink = useCallback(() => {
    const t = toast;
    if (!t || t.kind !== "unlink" || !t.childId) return;
    setToast(null);
    // Restore the card locally; the pending autosave re-persists the link
    // line. LIMIT: the child's parentId stays "root" (unlink orphaned it and
    // no set-parent API exists) — the link itself is what undo restores.
    const last = editor.document[editor.document.length - 1];
    try {
      if (last) {
        editor.insertBlocks(
          [{ type: "pageCard", props: { pageId: t.childId, title: t.childTitle ?? "Trang" } }],
          last,
          "after"
        );
      }
    } catch (e) {
      showInfo((e as Error).message);
    }
  }, [toast, editor, showInfo]);

  // ---- header data -----------------------------------------------------------

  // R-T9-orphan-ui: dangling parentId (parent trashed, page kept).
  const orphanParentId = (() => {
    const m = pages[pageId];
    if (!m || m.parentId === "root" || pages[m.parentId]) return null;
    return m.parentId;
  })();

  const parentCandidates = (() => {
    const isBelow = (candId: string): boolean => {
      let cur: string | undefined = pages[candId]?.parentId;
      const seen = new Set<string>();
      while (cur && cur !== "root" && !seen.has(cur)) {
        if (cur === pageId) return true;
        seen.add(cur);
        cur = pages[cur]?.parentId;
      }
      return false;
    };
    return Object.values(pages)
      .filter((p) => p.id !== pageId && !isBelow(p.id))
      .sort((a, b) => a.title.localeCompare(b.title, "vi"));
  })();

  const reparentTo = useCallback(
    async (newParentId: string) => {
      try {
        await api(`/api/pages/${pageIdRef.current}`, {
          method: "PATCH",
          body: JSON.stringify({ parentId: newParentId }),
        });
        await refresh();
      } catch (e) {
        showInfo((e as Error).message);
      }
    },
    [refresh, showInfo]
  );

  const crumbs = (() => {
    const chain: { id: string; title: string }[] = [];
    let cur = pages[pageId];
    const guard = new Set<string>();
    while (cur && cur.parentId !== "root" && !guard.has(cur.id)) {
      guard.add(cur.id);
      const parent = pages[cur.parentId];
      if (!parent) break;
      chain.unshift(parent);
      cur = parent;
    }
    return chain;
  })();

  return (
    <PageCardActionsCtx.Provider value={{ openCard, deleteCard }}>
      <div className="mx-auto max-w-2xl px-8 py-10">
        <div className="flex items-center gap-2 text-xs text-neutral-500">
          <nav aria-label="Đường dẫn" className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
            <span className="shrink-0">Mize</span>
            {crumbs.map((c) => (
              <span key={c.id} className="flex min-w-0 items-center gap-1">
                <span aria-hidden>/</span>
                <button type="button" onClick={() => select(c.id)} className="truncate hover:underline" title={c.title}>
                  {c.title}
                </button>
              </span>
            ))}
          </nav>
          <span
            role="status"
            aria-label="Trạng thái lưu"
            className={saveStatus === "error" ? "shrink-0 text-red-600" : "shrink-0"}
          >
            {saveStatus === "loading"
              ? "Đang tải…"
              : saveStatus === "saving"
                ? "Đang lưu…"
                : saveStatus === "error"
                  ? "Lỗi lưu"
                  : "Đã lưu"}
          </span>
          <button
            type="button"
            onClick={onOpenAI}
            title="Mở panel AI (Task 8)"
            aria-label="Mở panel AI"
            className="shrink-0 rounded-lg border px-2 py-0.5 transition hover:bg-stone-100 active:scale-95 dark:hover:bg-neutral-800"
          >
            ✨ AI
          </button>
        </div>

        <input
          value={title}
          onChange={(e) => {
            setTitle(e.target.value);
            scheduleSave();
          }}
          onFocus={() => {
            titleFocusedRef.current = true;
          }}
          onBlur={() => {
            titleFocusedRef.current = false;
          }}
          placeholder="Tiêu đề trang"
          aria-label="Tiêu đề trang"
          className="mt-3 w-full bg-transparent text-[28px] font-bold leading-snug tracking-tight text-neutral-900 outline-none placeholder:text-neutral-400 dark:text-neutral-100"
        />

        {orphanParentId && (
          <div
            role="alert"
            className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-amber-200 bg-amber-50/70 px-3 py-2 text-sm text-amber-800 shadow-soft dark:bg-amber-950/60 dark:text-amber-200"
          >
            <span>⚠ Trang cha đã bị xóa (cha: {orphanParentId}).</span>
            <button
              type="button"
              onClick={() => void reparentTo("root")}
              className="shrink-0 rounded-lg border border-amber-400 px-2 py-0.5 font-medium transition hover:bg-amber-100 active:scale-95 dark:hover:bg-amber-900/60"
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
                className="rounded-lg border border-amber-400 bg-transparent px-1 py-0.5 transition hover:bg-amber-100/60"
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
            className="mt-2 flex items-center gap-2 rounded-xl border border-blue-200 bg-blue-50/70 px-3 py-1.5 text-sm text-blue-800 shadow-soft dark:bg-blue-950/60 dark:text-blue-200"
          >
            <span>Tiêu đề đã đổi — </span>
            <button
              type="button"
              onClick={applyPendingTitle}
              className="shrink-0 rounded-lg border border-blue-400 px-2 py-0.5 font-medium transition hover:bg-blue-100 active:scale-95 dark:hover:bg-blue-900/60"
            >
              Tải lại
            </button>
          </div>
        )}

        {loadError ? (
          <div role="alert" className="mt-6 rounded-xl border border-red-200 bg-red-50/80 px-3 py-2 text-sm text-red-700 shadow-soft">
            Không tải được trang: {loadError}{" "}
            <button type="button" className="underline" onClick={() => window.location.reload()}>
              Tải lại
            </button>
          </div>
        ) : (
          <div className="mt-4" aria-label="Nội dung trang">
            <BlockNoteView editor={editor} slashMenu={false}>
              <SuggestionMenuController triggerCharacter="/" getItems={getSlashItems} />
            </BlockNoteView>
          </div>
        )}

        {toast && (
          <div
            role={toast.kind === "info" ? "status" : "alert"}
            className={
              toast.kind === "error"
                ? "fixed bottom-6 left-1/2 z-50 flex -translate-x-1/2 animate-fade-up items-center gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-2 text-red-700 shadow-lift dark:bg-red-950"
                : "fixed bottom-6 left-1/2 z-50 flex -translate-x-1/2 animate-fade-up items-center gap-3 rounded-xl border border-neutral-200/80 bg-white px-4 py-2 shadow-lift dark:border-neutral-700 dark:bg-neutral-900"
            }
          >
            <span className="text-sm">
              {toast.message}
            </span>
            {toast.kind === "unlink" && (
              <button
                type="button"
                onClick={undoUnlink}
                className="shrink-0 rounded border px-2 py-0.5 text-sm font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800"
              >
                Hoàn tác
              </button>
            )}
            <button
              type="button"
              onClick={() => setToast(null)}
              aria-label="Đóng thông báo"
              className="shrink-0 rounded-lg px-1 text-neutral-500 transition hover:bg-stone-100 active:scale-95 dark:hover:bg-neutral-800"
            >
              ✕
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
            className="fixed bottom-20 left-1/2 z-50 w-full max-w-md -translate-x-1/2 animate-fade-up rounded-2xl border border-amber-200 bg-white px-4 py-3 shadow-lift dark:border-amber-900 dark:bg-neutral-900"
          >
            <p className="text-sm font-semibold">AI đã cập nhật nội dung</p>
            <p className="mt-1 text-xs text-neutral-600 dark:text-neutral-400">
              Bạn có thay đổi chưa lưu. Áp dụng bản AI (thay đổi chưa lưu sẽ mất) hay giữ bản của bạn?
            </p>
            <div className="mt-2 flex justify-end gap-2">
              <button
                type="button"
                autoFocus
                onClick={keepMine}
                className="rounded-lg border px-2 py-0.5 text-sm transition hover:bg-stone-100 active:scale-95 dark:hover:bg-neutral-800"
              >
                Giữ bản của tôi
              </button>
              <button
                type="button"
                onClick={applyPendingAi}
                className="rounded-lg border border-amber-500 bg-amber-500 px-2.5 py-0.5 text-sm font-medium text-white shadow-soft transition hover:bg-amber-600 hover:shadow active:scale-95"
              >
                Áp dụng
              </button>
            </div>
          </div>
        )}
      </div>
    </PageCardActionsCtx.Provider>
  );
}
