"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  FormattingToolbarController,
  SuggestionMenuController,
  useCreateBlockNote,
} from "@blocknote/react";
import { BlockNoteView } from "@blocknote/mantine";
import { editorRemote } from "@/lib/editor/editorRemote";
import { pageWidthContainerClass, usePageWidth } from "@/lib/page-width";
import { backlinksOf, templatePages, validParentCandidates } from "@/lib/pages/selectors";
import { useTheme } from "@/lib/theme";
import { usePages } from "@/store/usePages";
import { useWorkspaceView } from "@/store/useWorkspaceView";
import { CaptureOverlay } from "./CaptureOverlay";
import type { TemplatePickerRequest } from "./TemplatePickerModal";
import { PageTasksSection } from "./tasks/PageTasksSection";
import {
  BacklinksSection,
  CardDeleteModal,
  DiskChangeBanner,
  EditorToast,
  OrphanParentBanner,
  PendingAiModal,
  QuickTemplateStarter,
  SoftDeleteConfirm,
  TemplateEditingBanner,
  TitleNoticeBanner,
  countAffected,
} from "./editor/EditorBanners";
import { EditorHeader, EditorTitleRow } from "./editor/EditorHeader";
import { EditorFormattingToolbar, MobileFormattingBar } from "./editor/EditorToolbar";
import {
  editorSchema,
  PageCardActionsCtx,
  type EditorInstance,
} from "./editor/PageCardBlock";
import { uploadEditorMediaFile, useEditorActions } from "./editor/useEditorActions";
import { useEditorSync } from "./editor/useEditorSync";

// R-T6-editor-shell: remote-body hook for the AI task (T8). The editor
// assigns `setBody` on mount; callers replace the whole body while the caret
// is preserved on a best-effort basis. Wired but unused in T6.
// R-T9-race: setBody never silently replaces unsaved keystrokes — when the
// editor is dirty it stashes the body and shows a confirm dialog instead.
// R-T9-title: setTitle mirrors setBody for AI renames (1-line input: set
// directly unless focused, else a banner with a reload action).
export { editorRemote };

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
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const [iconTab, setIconTab] = useState<"lucide" | "emoji">("lucide");
  const [customIcon, setCustomIcon] = useState("");
  const [backlinksOpen, setBacklinksOpen] = useState(true);
  const [tocOpen, setTocOpen] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const editorCaptureRef = useRef<HTMLDivElement | null>(null);
  const pageIdLiveRef = useRef(pageId);
  pageIdLiveRef.current = pageId;
  const errorToastRef = useRef<(message: string) => void>(() => {});

  const editor = useCreateBlockNote({
    schema: editorSchema,
    // R-T7-editor: real uploader — paste/drop/slash-menu images upload via
    // client saveMedia and serializeDoc rewrites URLs back to `./assets/`.
    uploadFile: (file: File) =>
      uploadEditorMediaFile(pageIdLiveRef.current, file, (msg) => errorToastRef.current(msg)),
  }) as EditorInstance;

  const sync = useEditorSync({ editor, pageId, pages, refresh });
  errorToastRef.current = (message: string) => sync.setToast({ kind: "error", message });

  const actions = useEditorActions({
    editor,
    pages,
    trash,
    select,
    refresh,
    pageIdRef: sync.pageIdRef,
    titleRef: sync.titleRef,
    lastSavedRef: sync.lastSavedRef,
    dirtyRef: sync.dirtyRef,
    toast: sync.toast,
    setToast: sync.setToast,
    setSavedAt: sync.setSavedAt,
    setSaveStatus: sync.setSaveStatus,
    setIcon: sync.setIcon,
    showInfo: sync.showInfo,
    serializeDoc: sync.serializeDoc,
    scheduleSave: sync.scheduleSave,
    cancelPendingSave: sync.cancelPendingSave,
    resumeSave: sync.resumeSave,
  });

  useEffect(() => {
    const onRequestDelete = (e: Event) => {
      const targetId = (e as CustomEvent<{ pageId?: string }>).detail?.pageId;
      if (!targetId || targetId === pageIdLiveRef.current) {
        setDeleteConfirmOpen(true);
      }
    };
    window.addEventListener("mize:request-delete-page", onRequestDelete);
    return () => window.removeEventListener("mize:request-delete-page", onRequestDelete);
  }, []);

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

  const noSync = Boolean(pages[pageId]?.noSync);
  const isTemplate = Boolean(pages[pageId]?.isTemplate);
  const customTemplateCount = useMemo(() => templatePages(pages).length, [pages]);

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

  const savedTimeText = sync.savedAt
    ? sync.savedAt.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" })
    : null;

  return (
    <PageCardActionsCtx.Provider
      value={{
        openCard: actions.openCard,
        deleteCard: actions.deleteCard,
        restoreCard: actions.restoreCard,
        removeBrokenCard: actions.removeBrokenCard,
      }}
    >
      <div className="flex min-h-full flex-col">
        <EditorHeader
          leftCollapsed={leftCollapsed}
          onOpenLeft={onOpenLeft}
          crumbs={crumbs}
          title={sync.title}
          saveStatus={sync.saveStatus}
          savedTimeText={savedTimeText}
          noSync={noSync}
          togglingNoSync={actions.togglingNoSync}
          pageWidthPref={pageWidthPref}
          tocItems={sync.tocItems}
          tocOpen={tocOpen}
          windowControls={windowControls}
          onSelectCrumb={select}
          onToggleNoSync={() => void actions.toggleNoSync()}
          onChangePageWidth={setPageWidthPref}
          onSetTocOpen={setTocOpen}
          onCreateSubpage={() => void actions.createChildPage("Trang mới")}
          onOpenTemplatePicker={
            onOpenTemplatePicker && !isTemplate
              ? () =>
                  onOpenTemplatePicker({
                    applyToPageId: pageId,
                    targetParentId: pages[pageId]?.parentId ?? "root",
                    currentTitle: sync.titleRef.current,
                  })
              : undefined
          }
          onDeletePage={pages[pageId] ? () => setDeleteConfirmOpen(true) : undefined}
        />

        <div
          ref={editorCaptureRef}
          className={`mx-auto w-full flex-1 ${pageWidthContainerClass(pageWidthPref)} px-4 pb-28 pt-6 transition-[max-width] duration-200 sm:px-10 sm:pt-10 md:px-14`}
        >
          {isTemplate && (
            <TemplateEditingBanner pageId={pageId} onOpenTemplatePicker={onOpenTemplatePicker} />
          )}

          <EditorTitleRow
            title={sync.title}
            currentIcon={sync.icon || pages[pageId]?.icon}
            iconPickerOpen={iconPickerOpen}
            iconTab={iconTab}
            customIcon={customIcon}
            titleFocusedRef={sync.titleFocusedRef}
            onToggleIconPicker={() => setIconPickerOpen((v) => !v)}
            onCloseIconPicker={() => setIconPickerOpen(false)}
            onChangeIconTab={setIconTab}
            onChangeCustomIcon={setCustomIcon}
            onApplyIcon={(nextIcon) => {
              setIconPickerOpen(false);
              setCustomIcon("");
              void actions.applyIcon(nextIcon);
            }}
            onChangeTitle={(val) => {
              sync.setTitle(val);
              sync.scheduleSave();
            }}
            onFocusEditor={() => editor.focus()}
          />

          {!sync.loadError &&
            sync.saveStatus !== "loading" &&
            !isTemplate &&
            sync.bodyEmpty &&
            sync.builtinTemplates.length > 0 && (
              <QuickTemplateStarter
                pageId={pageId}
                parentId={pages[pageId]?.parentId ?? "root"}
                currentTitle={sync.titleRef.current}
                builtinTemplates={sync.builtinTemplates}
                customTemplateCount={customTemplateCount}
                applyingTemplate={sync.applyingTemplate}
                onQuickApply={(tpl) => void sync.handleQuickApplyBuiltin(tpl)}
                onOpenTemplatePicker={onOpenTemplatePicker}
              />
            )}

          {orphanParentId && (
            <OrphanParentBanner
              orphanParentId={orphanParentId}
              orphanIsTemplate={Boolean(pages[orphanParentId]?.isTemplate)}
              parentCandidates={parentCandidates}
              onReparent={(newParentId) => void actions.reparentTo(newParentId)}
            />
          )}

          {sync.titleNotice !== null && <TitleNoticeBanner onApply={sync.applyPendingTitle} />}

          {sync.diskChange && (
            <DiskChangeBanner
              onReload={sync.reloadFromDisk}
              onDismiss={() => sync.setDiskChange(null)}
            />
          )}

          {sync.loadError ? (
            <div
              role="alert"
              className="mt-6 rounded-lg border border-red-200 bg-red-50/80 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
            >
              Không tải được trang: {sync.loadError}{" "}
              <button type="button" className="underline" onClick={() => window.location.reload()}>
                Tải lại
              </button>
            </div>
          ) : (
            <div className="mize-editor mt-4" aria-label="Nội dung trang">
              <BlockNoteView
                editor={editor}
                theme={effectiveTheme}
                slashMenu={false}
                formattingToolbar={false}
              >
                <FormattingToolbarController formattingToolbar={EditorFormattingToolbar} />
                <SuggestionMenuController triggerCharacter="/" getItems={actions.getSlashItems} />
                <SuggestionMenuController
                  triggerCharacter="[["
                  getItems={actions.getWikiLinkItems}
                />
              </BlockNoteView>
            </div>
          )}

          <PageTasksSection pageId={pageId} />

          <BacklinksSection
            backlinks={backlinks}
            open={backlinksOpen}
            onToggleOpen={() => setBacklinksOpen((v) => !v)}
            onSelectBacklink={(id) => {
              useWorkspaceView.getState().openPage();
              select(id);
            }}
          />
        </div>

        {sync.toast && (
          <EditorToast
            toast={sync.toast}
            onUndoUnlink={actions.undoUnlink}
            onClose={() => sync.setToast(null)}
          />
        )}

        {sync.pendingAi !== null && (
          <PendingAiModal onKeepMine={sync.keepMine} onApplyAi={sync.applyPendingAi} />
        )}

        {actions.cardDeleteTarget && (
          <CardDeleteModal
            targetTitle={actions.cardDeleteTarget.title}
            onCancel={() => actions.setCardDeleteTarget(null)}
            onConfirm={() => void actions.confirmDeleteCard()}
          />
        )}
        {deleteConfirmOpen && pages[pageId] && (
          <SoftDeleteConfirm
            page={pages[pageId]}
            affected={countAffected(pages, pageId)}
            onCancel={() => setDeleteConfirmOpen(false)}
            onConfirm={() => {
              setDeleteConfirmOpen(false);
              void actions.deleteCurrentPage();
            }}
          />
        )}
        <MobileFormattingBar editor={editor} pageId={pageId} onError={sync.showInfo} />
        <CaptureOverlay containerRef={editorCaptureRef} pageTitle={sync.title} />
      </div>
    </PageCardActionsCtx.Provider>
  );
}
