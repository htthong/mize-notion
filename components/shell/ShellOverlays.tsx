"use client";

import { Suspense, lazy, useEffect, useState } from "react";
import { nextThemePref, useTheme } from "@/lib/theme";
import { getMizeClient } from "@/src/client";
import { useAiCapture } from "@/store/useAiCapture";
import { usePages } from "@/store/usePages";
import { useSync } from "@/store/useSync";
import { useWorkspaceView, type WorkspaceViewKind } from "@/store/useWorkspaceView";
import { CommandPalette } from "../CommandPalette";
import { SettingsDialog, type SettingsTab } from "../SettingsDialog";
import { SyncConflictModal } from "../SyncConflictModal";
import { SyncSecretWarningModal } from "../SyncSecretWarningModal";
import type { TemplatePickerRequest } from "../TemplatePickerModal";
import { MobileBiometricGate } from "./MobileBiometricGate";
import { ShareIntentSheet } from "./ShareIntentSheet";
import { ShellDeleteAndToast } from "./ShellDeleteAndToast";
import type { MobileTab, ViewportMode } from "./shellLifecycle";

const LazyPageHistoryModal = lazy(() =>
  import("../PageHistoryModal").then((m) => ({ default: m.PageHistoryModal }))
);

const LazyTemplatePickerModal = lazy(() =>
  import("../TemplatePickerModal").then((m) => ({ default: m.TemplatePickerModal }))
);

export function ShellOverlays({
  settingsOpen,
  settingsTab,
  paletteOpen,
  templatePicker,
  workspaceView,
  hasCurrentPage,
  viewport,
  mobileTab,
  rightOpen,
  onCloseSettings,
  onSettingsSaved,
  onClosePalette,
  onSelectPage,
  onCreatePage,
  onOpenTemplates,
  onCloseTemplates,
  onOpenSettings,
  onToggleAi,
  onSetMobileTab,
  onCloseDrawer,
  onRefreshPages,
}: {
  settingsOpen: boolean;
  settingsTab: SettingsTab;
  paletteOpen: boolean;
  templatePicker: TemplatePickerRequest | null;
  workspaceView: WorkspaceViewKind;
  hasCurrentPage: boolean;
  viewport: ViewportMode;
  mobileTab: MobileTab;
  rightOpen: boolean;
  onCloseSettings: () => void;
  onSettingsSaved: () => void;
  onClosePalette: () => void;
  onSelectPage: (id: string) => void;
  onCreatePage: (title: string) => void;
  onOpenTemplates: () => void;
  onCloseTemplates: () => void;
  onOpenSettings: () => void;
  onToggleAi: () => void;
  onSetMobileTab: (tab: MobileTab) => void;
  onCloseDrawer: () => void;
  onRefreshPages: () => Promise<void>;
}) {
  const { pref: themePref, effective: effectiveTheme, setPref: setThemePref } = useTheme();
  const historyPageId = useSync((s) => s.historyPageId);
  const closePageHistory = useSync((s) => s.closePageHistory);
  const currentPageId = usePages((s) => s.currentId);
  const [paletteDeletePageId, setPaletteDeletePageId] = useState<string | null>(null);
  const historyPageTitle = usePages((s) =>
    historyPageId ? s.pages[historyPageId]?.title : undefined
  );

  useEffect(() => {
    void getMizeClient().setWindowTheme?.(effectiveTheme);
  }, [effectiveTheme]);

  return (
    <>
      {settingsOpen && (
        <SettingsDialog
          initialTab={settingsTab}
          onClose={onCloseSettings}
          onSaved={onSettingsSaved}
        />
      )}
      <SyncConflictModal />
      <SyncSecretWarningModal />
      {paletteOpen && (
        <CommandPalette
          onClose={onClosePalette}
          onSelectPage={(id) => {
            useWorkspaceView.getState().openPage();
            onSelectPage(id);
            if (viewport === "mobile") onSetMobileTab("page");
            if (viewport === "tablet") onCloseDrawer();
          }}
          onCreatePage={onCreatePage}
          onOpenTemplates={onOpenTemplates}
          onOpenToday={() => {
            useWorkspaceView.getState().openToday();
            if (viewport === "mobile") onSetMobileTab("tasks");
            if (viewport === "tablet") onCloseDrawer();
          }}
          onOpenCalendar={() => {
            useWorkspaceView.getState().openCalendar();
            if (viewport === "mobile") onSetMobileTab("tasks");
            if (viewport === "tablet") onCloseDrawer();
          }}
          onOpenSettings={onOpenSettings}
          onToggleAI={onToggleAi}
          onCaptureToAI={
            workspaceView === "page" && hasCurrentPage
              ? () => {
                  if (viewport === "mobile") onSetMobileTab("page");
                  useAiCapture
                    .getState()
                    .startCapture(
                      "region",
                      rightOpen || (viewport === "mobile" && mobileTab === "ai")
                    );
                }
              : undefined
          }
          onDeleteCurrentPage={
            hasCurrentPage && currentPageId
              ? () => {
                  setPaletteDeletePageId(currentPageId);
                }
              : undefined
          }
          onCycleTheme={() => setThemePref(nextThemePref(themePref))}
        />
      )}
      {templatePicker && (
        <Suspense fallback={null}>
          <LazyTemplatePickerModal
            request={templatePicker}
            onClose={onCloseTemplates}
            onCreated={async (meta) => {
              await onRefreshPages();
              useWorkspaceView.getState().openPage();
              onSelectPage(meta.id);
              if (viewport === "mobile") onSetMobileTab("page");
              if (viewport === "tablet") onCloseDrawer();
            }}
            onApplied={async (detail) => {
              window.dispatchEvent(new CustomEvent("mize:page-template-applied", { detail }));
              await onRefreshPages();
            }}
          />
        </Suspense>
      )}
      {historyPageId && (
        <Suspense fallback={null}>
          <LazyPageHistoryModal
            key={historyPageId}
            pageId={historyPageId}
            pageTitle={historyPageTitle}
            onClose={closePageHistory}
            onRestored={async () => {
              await onRefreshPages();
              void useSync.getState().refresh();
            }}
          />
        </Suspense>
      )}
      <ShareIntentSheet
        onSelectPage={onSelectPage}
        onSetMobileTab={onSetMobileTab}
        onRefreshPages={onRefreshPages}
      />
      <ShellDeleteAndToast
        deletePageId={paletteDeletePageId}
        onCloseDelete={() => setPaletteDeletePageId(null)}
        onRefreshPages={onRefreshPages}
      />
      <MobileBiometricGate />
    </>
  );
}
