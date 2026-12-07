"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { editorRemote } from "@/lib/editor/editorRemote";
import { decideBodyApply, decideTitleApply } from "@/lib/pages/editor-sync";
import { diffRemovedCards, formatPageLinkLine, splitBody } from "@/lib/pages/pagecard";
import { extractToc, type TocItem } from "@/lib/pages/toc";
import type { PageMeta } from "@/lib/pages/types";
import { getLocalTemplateDateContext, loadBuiltinTemplates } from "@/lib/templates/vars";
import { getMizeClient, type BuiltinTemplate, type PageDetail } from "@/src/client";
import { useSync } from "@/store/useSync";
import type { EditorToastState } from "./EditorBanners";
import type { SaveStatus } from "./EditorHeader";
import type { EditorInstance } from "./PageCardBlock";

const AUTOSAVE_MS = 800;

function formatEditorError(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message;
  if (typeof err === "string" && err.trim()) return err;
  return fallback;
}

export interface PagesSyncedContext {
  currentPageId: string;
  lastSaved: { title: string; body: string; updated: string };
  dirty: boolean;
  setTitle: (title: string) => void;
  setTitleRef: (title: string) => void;
  setLastSavedTitle: (title: string) => void;
  setLastSavedUpdated: (updated: string) => void;
  setIcon: (icon: string | undefined) => void;
  applyBody: (body: string) => void;
  setDiskChange: (change: {
    title: string;
    body: string;
    updated: string;
    icon?: string;
  }) => void;
}

export function reconcilePagesSyncedDetail(
  expectedPageId: string,
  detail: PageDetail,
  ctx: PagesSyncedContext
): "ignored" | "applied" | "deferred" {
  if (ctx.currentPageId !== expectedPageId) return "ignored";
  if (
    detail.body === ctx.lastSaved.body &&
    detail.meta.title === ctx.lastSaved.title
  ) {
    return "ignored";
  }
  if (!ctx.dirty) {
    if (detail.meta.title !== ctx.lastSaved.title) {
      ctx.setTitleRef(detail.meta.title);
      ctx.setTitle(detail.meta.title);
      ctx.setLastSavedTitle(detail.meta.title);
    }
    ctx.setIcon(detail.meta.icon);
    ctx.setLastSavedUpdated(detail.meta.updated ?? ctx.lastSaved.updated);
    if (detail.body !== ctx.lastSaved.body) {
      ctx.applyBody(detail.body);
    }
    return "applied";
  }
  ctx.setDiskChange({
    title: detail.meta.title,
    body: detail.body,
    updated: detail.meta.updated,
    icon: detail.meta.icon,
  });
  return "deferred";
}

export async function triggerSaveAndSync(
  saveFn: () => Promise<boolean>
): Promise<void> {
  const ok = await saveFn();
  if (!ok) return;
  const syncStore = useSync.getState();
  const status = syncStore.state?.status;
  if (status === "conflict") {
    syncStore.openConflicts();
  } else if (status === "blockedSecrets") {
    syncStore.openSecretWarnings();
  } else if (
    getMizeClient().syncNow &&
    status &&
    status !== "unconfigured" &&
    status !== "syncing" &&
    !syncStore.busy
  ) {
    await syncStore.syncNow();
  }
}

export function isBlockNoteDocEmpty(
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

function collectCardIds(body: string): string[] {
  const cards: string[] = [];
  for (const s of splitBody(body)) {
    if (s.kind === "card") cards.push(s.id);
  }
  return cards;
}

export function blocksFromMarkdownBody(ed: EditorInstance, body: string) {
  const blocks: Parameters<EditorInstance["replaceBlocks"]>[1] = [];
  for (const section of splitBody(body)) {
    if (section.kind === "card") {
      blocks.push({ type: "pageCard", props: { pageId: section.id, title: section.title } });
    } else if (section.markdown.trim() !== "") {
      blocks.push(...ed.tryParseMarkdownToBlocks(section.markdown));
    }
  }
  return blocks;
}

export function serializeEditorDoc(ed: EditorInstance): { body: string; cardIds: string[] } {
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
}

export function useEditorSync({
  editor,
  pageId,
  pages,
  refresh,
}: {
  editor: EditorInstance;
  pageId: string;
  pages: Record<string, PageMeta>;
  refresh: (q?: string) => Promise<void>;
}) {
  const [title, setTitle] = useState("");
  const [icon, setIcon] = useState<string | undefined>(undefined);
  const [tocItems, setTocItems] = useState<TocItem[]>([]);
  const [diskChange, setDiskChange] = useState<{
    title: string;
    body: string;
    updated: string;
    icon?: string;
  } | null>(null);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("loading");
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toast, setToast] = useState<EditorToastState | null>(null);
  const [pendingAi, setPendingAi] = useState<string | null>(null);
  const [titleNotice, setTitleNotice] = useState<string | null>(null);
  const [bodyEmpty, setBodyEmpty] = useState(false);
  const [builtinTemplates, setBuiltinTemplates] = useState<BuiltinTemplate[]>([]);
  const [applyingTemplate, setApplyingTemplate] = useState(false);

  const pageIdRef = useRef(pageId);
  pageIdRef.current = pageId;
  const titleRef = useRef(title);
  titleRef.current = title;
  const editorRef = useRef<EditorInstance | null>(null);
  editorRef.current = editor;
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
  const wasDirtyBeforeDeleteRef = useRef(false);
  const pendingAiRef = useRef<string | null>(null);
  const pendingTitleRef = useRef<string | null>(null);
  const titleFocusedRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seqRef = useRef(0);
  const saveInFlightRef = useRef<Promise<boolean> | null>(null);
  const savePendingRef = useRef(false);

  const showInfo = useCallback((message: string) => {
    setToast({ kind: "info", message });
  }, []);

  useEffect(() => {
    if (toast?.kind !== "info" && toast?.kind !== "error") return;
    const t = setTimeout(
      () => setToast((cur) => (cur?.kind === "info" || cur?.kind === "error" ? null : cur)),
      3500
    );
    return () => clearTimeout(t);
  }, [toast]);

  const serializeDoc = useCallback((ed: EditorInstance) => serializeEditorDoc(ed), []);

  const performSaveOnce = useCallback(async (): Promise<boolean> => {
    const id = pageIdRef.current;
    const ed = editorRef.current;
    if (!ed || !id) return false;
    if (suppressSaveForApplyRef.current) return false;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const { body: docBody, cardIds } = serializeEditorDoc(ed);
    const body = getMizeClient().toStoredBody(docBody, id);
    const prev = lastSavedRef.current;
    const titleChanged = titleRef.current !== prev.title;
    const bodyChanged = body !== prev.body;
    const removed = diffRemovedCards(prev.cardIds, cardIds);
    if (!titleChanged && !bodyChanged && removed.length === 0) {
      dirtyRef.current = false;
      setSaveStatus("saved");
      return true;
    }
    const savingTitle = titleRef.current;
    setSaveStatus("saving");
    try {
      const payload: { title?: string; body?: string } = {};
      if (titleChanged) payload.title = savingTitle;
      if (bodyChanged) payload.body = body;
      if (payload.title !== undefined || payload.body !== undefined) {
        const savedMeta = await getMizeClient().updatePage(id, payload);
        if (pageIdRef.current !== id) return false;
        if (suppressSaveForApplyRef.current) return false;
        prev.title = savingTitle;
        prev.body = body;
        if (savedMeta?.updated) prev.updated = savedMeta.updated;
        if (titleChanged) void refresh();
      }
      // R-T6-unlink-api: Backspace-removed cards -> PATCH unlinkChildId.
      // The body patch above already carries the card-less text; the server
      // strips (no-op) + orphans the child. Never strip client-side here.
      for (const childId of removed) {
        await getMizeClient().updatePage(id, { unlinkChildId: childId });
        if (pageIdRef.current !== id || suppressSaveForApplyRef.current) return false;
        setToast({
          kind: "unlink",
          message: `Đã gỡ liên kết trang “${pages[childId]?.title ?? childId}”.`,
          childId,
          childTitle: pages[childId]?.title ?? childId,
        });
        void refresh();
      }
      prev.cardIds = cardIds;
      dirtyRef.current = savePendingRef.current;
      if (!savePendingRef.current) {
        setSavedAt(new Date());
        setSaveStatus("saved");
      }
      return true;
    } catch (e) {
      if (pageIdRef.current !== id || suppressSaveForApplyRef.current) return false;
      setSaveStatus("error");
      showInfo(formatEditorError(e, "Không thể lưu trang"));
      return false;
    }
  }, [refresh, showInfo, pages]);

  const saveNow = useCallback(async (): Promise<boolean> => {
    if (saveInFlightRef.current) {
      savePendingRef.current = true;
      return saveInFlightRef.current;
    }
    const activeId = pageIdRef.current;
    const run = (async (): Promise<boolean> => {
      let lastOk = true;
      do {
        savePendingRef.current = false;
        lastOk = await performSaveOnce();
      } while (
        savePendingRef.current &&
        dirtyRef.current &&
        pageIdRef.current === activeId &&
        !suppressSaveForApplyRef.current
      );
      savePendingRef.current = false;
      return lastOk;
    })().finally(() => {
      if (saveInFlightRef.current === run) {
        saveInFlightRef.current = null;
      }
    });
    saveInFlightRef.current = run;
    return run;
  }, [performSaveOnce]);

  const saveRef = useRef(saveNow);
  saveRef.current = saveNow;

  const scheduleSave = useCallback(() => {
    if (suppressSaveForApplyRef.current) {
      wasDirtyBeforeDeleteRef.current = true;
      return;
    }
    dirtyRef.current = true;
    if (saveInFlightRef.current) {
      savePendingRef.current = true;
    }
    setSaveStatus("saving");
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => void saveRef.current(), AUTOSAVE_MS);
  }, []);

  const cancelPendingSave = useCallback(async (): Promise<void> => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    wasDirtyBeforeDeleteRef.current =
      wasDirtyBeforeDeleteRef.current ||
      dirtyRef.current ||
      savePendingRef.current ||
      Boolean(saveInFlightRef.current);
    dirtyRef.current = false;
    savePendingRef.current = false;
    suppressSaveForApplyRef.current = true;
    const inflight = saveInFlightRef.current;
    if (inflight) {
      await inflight.catch(() => false);
    }
  }, []);

  const resumeSave = useCallback(() => {
    suppressSaveForApplyRef.current = false;
    if (wasDirtyBeforeDeleteRef.current) {
      wasDirtyBeforeDeleteRef.current = false;
      scheduleSave();
    }
  }, [scheduleSave]);

  useEffect(() => {
    const onSaveNow = () => {
      if (suppressSaveForApplyRef.current) return;
      void triggerSaveAndSync(() => saveRef.current());
    };
    const onPageDeleting = (e: Event) => {
      const targetId = (e as CustomEvent<{ pageId?: string }>).detail?.pageId;
      if (targetId && targetId === pageIdRef.current) {
        void cancelPendingSave();
      }
    };
    const onPageDeleteFailed = (e: Event) => {
      const targetId = (e as CustomEvent<{ pageId?: string }>).detail?.pageId;
      if (targetId && targetId === pageIdRef.current) {
        resumeSave();
      }
    };
    const onUnloadFlush = () => {
      if (dirtyRef.current && pageIdRef.current && !suppressSaveForApplyRef.current) {
        void saveRef.current();
      }
    };
    window.addEventListener("mize:save-now", onSaveNow);
    window.addEventListener("mize:page-deleting", onPageDeleting);
    window.addEventListener("mize:page-delete-failed", onPageDeleteFailed);
    window.addEventListener("pagehide", onUnloadFlush);
    window.addEventListener("beforeunload", onUnloadFlush);
    return () => {
      window.removeEventListener("mize:save-now", onSaveNow);
      window.removeEventListener("mize:page-deleting", onPageDeleting);
      window.removeEventListener("mize:page-delete-failed", onPageDeleteFailed);
      window.removeEventListener("pagehide", onUnloadFlush);
      window.removeEventListener("beforeunload", onUnloadFlush);
    };
  }, [cancelPendingSave, resumeSave]);

  useEffect(() => {
    const seq = ++seqRef.current;
    let cancelled = false;
    suppressSaveForApplyRef.current = false;
    wasDirtyBeforeApplyRef.current = false;
    wasDirtyBeforeDeleteRef.current = false;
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
        const blocks = blocksFromMarkdownBody(editor, getMizeClient().toDisplayBody(detail.body, pageId));
        // The programmatic replace must not count as a user edit — otherwise
        // every page open would rewrite (normalize) the body on the server.
        if (blocks.length > 0) {
          suppressChangeRef.current = true;
          editor.replaceBlocks(editor.document, blocks);
        } else {
          suppressChangeRef.current = false;
        }
        lastSavedRef.current = {
          title: detail.meta.title,
          body: detail.body,
          cardIds: collectCardIds(detail.body),
          updated: detail.meta.updated ?? "",
        };
        setDiskChange(null);
        dirtyRef.current = false;
        setBodyEmpty(detail.body.trim().length === 0);
        setTocItems(extractToc(editor.document as unknown as Parameters<typeof extractToc>[0]));
        setSaveStatus("saved");
      } catch (e) {
        if (!cancelled) {
          setLoadError(formatEditorError(e, "Không thể tải trang"));
          setSaveStatus("error");
        }
      }
    })();
    return () => {
      cancelled = true;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (dirtyRef.current && !suppressSaveForApplyRef.current && pageIdRef.current === pageId) {
        void saveRef.current();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageId, editor]);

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
      if (suppressSaveForApplyRef.current) return;
      const id = pageIdRef.current;
      if (!id || !lastSavedRef.current.updated) return;
      void getMizeClient()
        .getPage(id)
        .then((detail) => {
          if (pageIdRef.current !== id || suppressSaveForApplyRef.current) return;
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
    const blocks = blocksFromMarkdownBody(editor, getMizeClient().toDisplayBody(d.body, pageIdRef.current));
    suppressChangeRef.current = true;
    if (blocks.length > 0) editor.replaceBlocks(editor.document, blocks);
    lastSavedRef.current = {
      title: d.title,
      body: d.body,
      cardIds: collectCardIds(d.body),
      updated: d.updated,
    };
    dirtyRef.current = false;
    setBodyEmpty(d.body.trim().length === 0);
    setTocItems(extractToc(editor.document as unknown as Parameters<typeof extractToc>[0]));
    setSaveStatus("saved");
    void refresh();
  }, [diskChange, editor, refresh]);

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
      const blocks = blocksFromMarkdownBody(ed, getMizeClient().toDisplayBody(body, id));
      suppressChangeRef.current = true;
      ed.replaceBlocks(ed.document, blocks.length > 0 ? blocks : [{ type: "paragraph" }]);
      if (cursorBlockId) {
        try {
          ed.setTextCursorPosition(cursorBlockId, "end");
        } catch {
          /* stale position after replace — leave caret where it landed */
        }
      }
      lastSavedRef.current = {
        ...lastSavedRef.current,
        body,
        cardIds: collectCardIds(body),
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
    [scheduleSave]
  );

  useEffect(() => {
    const onPagesSynced = () => {
      if (suppressSaveForApplyRef.current) return;
      const id = pageIdRef.current;
      if (!id || !lastSavedRef.current.updated) return;
      void getMizeClient()
        .getPage(id)
        .then((detail) => {
          if (suppressSaveForApplyRef.current) return;
          reconcilePagesSyncedDetail(id, detail, {
            currentPageId: pageIdRef.current,
            lastSaved: lastSavedRef.current,
            dirty: dirtyRef.current,
            setTitle,
            setTitleRef: (nextTitle) => {
              titleRef.current = nextTitle;
            },
            setLastSavedTitle: (nextTitle) => {
              lastSavedRef.current.title = nextTitle;
            },
            setLastSavedUpdated: (nextUpdated) => {
              lastSavedRef.current.updated = nextUpdated;
            },
            setIcon,
            applyBody: (nextBody) => {
              const ed = editorRef.current;
              if (ed) applyRemoteBody(ed, nextBody, id);
            },
            setDiskChange,
          });
        })
        .catch((e) => {
          console.warn("[useEditorSync] pages-synced refresh failed:", e);
        });
    };
    window.addEventListener("mize:pages-synced", onPagesSynced);
    return () => window.removeEventListener("mize:pages-synced", onPagesSynced);
  }, [applyRemoteBody]);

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
      dirtyRef.current && pageIdRef.current && !suppressSaveForApplyRef.current
        ? saveRef.current().then(() => undefined)
        : Promise.resolve();
    editorRemote.cancelSaveForDelete = (id: string) =>
      pageIdRef.current === id ? cancelPendingSave() : Promise.resolve();
    return () => {
      editorRemote.setBody = null;
      editorRemote.setTitle = null;
      editorRemote.isDirty = null;
      editorRemote.flushSave = null;
      editorRemote.cancelSaveForDelete = null;
    };
  }, [editor, pageId, applyRemoteBody, cancelPendingSave]);

  const isTemplate = Boolean(pages[pageId]?.isTemplate);

  useEffect(() => {
    if (isTemplate || !bodyEmpty || builtinTemplates.length > 0) return;
    let cancelled = false;
    void loadBuiltinTemplates(getMizeClient())
      .then((list) => {
        if (!cancelled) setBuiltinTemplates(list);
      })
      .catch(() => {
        // Optional quick-starter templates list; editor continues normally without it.
      });
    return () => {
      cancelled = true;
    };
  }, [isTemplate, bodyEmpty, builtinTemplates.length]);

  const applyFullPageDetail = useCallback((detail: PageDetail) => {
    const ed = editorRef.current;
    if (!ed || pageIdRef.current !== detail.meta.id) return;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    suppressSaveForApplyRef.current = false;
    wasDirtyBeforeApplyRef.current = false;
    wasDirtyBeforeDeleteRef.current = false;
    pendingAiRef.current = null;
    setPendingAi(null);
    pendingTitleRef.current = null;
    setTitleNotice(null);
    setDiskChange(null);

    titleRef.current = detail.meta.title;
    setTitle(detail.meta.title);
    setIcon(detail.meta.icon);

    const blocks = blocksFromMarkdownBody(ed, getMizeClient().toDisplayBody(detail.body, detail.meta.id));
    suppressChangeRef.current = true;
    ed.replaceBlocks(ed.document, blocks.length > 0 ? blocks : [{ type: "paragraph" }]);

    lastSavedRef.current = {
      title: detail.meta.title,
      body: detail.body,
      cardIds: collectCardIds(detail.body),
      updated: detail.meta.updated ?? "",
    };
    dirtyRef.current = false;
    setBodyEmpty(detail.body.trim().length === 0);
    setTocItems(extractToc(ed.document as unknown as Parameters<typeof extractToc>[0]));
    setSavedAt(new Date());
    setSaveStatus("saved");
  }, []);

  useEffect(() => {
    const onExternalApplyStarting = (ev: Event) => {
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
    const onExternalApplyFailed = (ev: Event) => {
      const targetId = (ev as CustomEvent<{ pageId?: string }>).detail?.pageId;
      if (!targetId || targetId !== pageIdRef.current) return;
      suppressSaveForApplyRef.current = false;
      if (wasDirtyBeforeApplyRef.current) {
        wasDirtyBeforeApplyRef.current = false;
        dirtyRef.current = true;
        scheduleSave();
      }
    };
    const onExternalApplyCompleted = (ev: Event) => {
      const detail = (ev as CustomEvent<PageDetail>).detail;
      if (detail?.meta?.id === pageIdRef.current) {
        applyFullPageDetail(detail);
        if (ev.type === "mize:page-history-restored") {
          showInfo("Đã khôi phục phiên bản từ GitHub");
        }
      }
    };
    window.addEventListener("mize:page-template-applying", onExternalApplyStarting);
    window.addEventListener("mize:page-history-restoring", onExternalApplyStarting);
    window.addEventListener("mize:page-template-apply-failed", onExternalApplyFailed);
    window.addEventListener("mize:page-history-restore-failed", onExternalApplyFailed);
    window.addEventListener("mize:page-template-applied", onExternalApplyCompleted);
    window.addEventListener("mize:page-history-restored", onExternalApplyCompleted);
    return () => {
      window.removeEventListener("mize:page-template-applying", onExternalApplyStarting);
      window.removeEventListener("mize:page-history-restoring", onExternalApplyStarting);
      window.removeEventListener("mize:page-template-apply-failed", onExternalApplyFailed);
      window.removeEventListener("mize:page-history-restore-failed", onExternalApplyFailed);
      window.removeEventListener("mize:page-template-applied", onExternalApplyCompleted);
      window.removeEventListener("mize:page-history-restored", onExternalApplyCompleted);
    };
  }, [applyFullPageDetail, scheduleSave, showInfo]);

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
        applyFullPageDetail(detail);
        await refresh();
      } catch (e) {
        suppressSaveForApplyRef.current = false;
        if (wasDirty) {
          dirtyRef.current = true;
          scheduleSave();
        }
        showInfo(formatEditorError(e, "Không thể áp dụng mẫu"));
      } finally {
        setApplyingTemplate(false);
      }
    },
    [applyingTemplate, applyFullPageDetail, refresh, scheduleSave, showInfo]
  );

  return {
    pageIdRef,
    titleRef,
    lastSavedRef,
    dirtyRef,
    titleFocusedRef,
    title,
    setTitle,
    icon,
    setIcon,
    tocItems,
    diskChange,
    setDiskChange,
    saveStatus,
    setSaveStatus,
    savedAt,
    setSavedAt,
    loadError,
    toast,
    setToast,
    showInfo,
    pendingAi,
    titleNotice,
    bodyEmpty,
    builtinTemplates,
    applyingTemplate,
    serializeDoc,
    saveNow,
    cancelPendingSave,
    resumeSave,
    scheduleSave,
    reloadFromDisk,
    applyPendingAi,
    keepMine,
    applyPendingTitle,
    handleQuickApplyBuiltin,
  };
}
