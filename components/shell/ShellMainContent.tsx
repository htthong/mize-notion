"use client";

import { Suspense, lazy } from "react";
import { pageWidthContainerClass, usePageWidth } from "@/lib/page-width";
import type { PageMeta } from "@/lib/pages/types";
import type { WorkspaceViewKind } from "@/store/useWorkspaceView";
import type { TemplatePickerRequest } from "../TemplatePickerModal";
import { WindowControls } from "../WindowControls";
import type { ViewportMode } from "./shellLifecycle";
import { EditorSkeleton, TaskViewSkeleton } from "./ShellSkeletons";
import { ShellWelcomeView } from "./ShellWelcomeView";

// BlockNote touches `window` at module init — client-only lazy load.
const LazyEditor = lazy(() => import("../Editor").then((m) => ({ default: m.Editor })));
const LazyTodayView = lazy(() =>
  import("../tasks/TodayView").then((m) => ({ default: m.TodayView }))
);
const LazyCalendarView = lazy(() =>
  import("../tasks/CalendarView").then((m) => ({ default: m.CalendarView }))
);

export function ShellMainContent({
  workspaceView,
  current,
  pages,
  mounted,
  viewport,
  leftOpen,
  showWindowControls,
  forceWindowControls,
  onToggleLeft,
  onCreateQuickPage,
  onOpenTemplatePicker,
  onOpenPalette,
  onOpenGithubSync,
  onPickRecentPage,
}: {
  workspaceView: WorkspaceViewKind;
  current: PageMeta | undefined;
  pages: Record<string, PageMeta>;
  mounted: boolean;
  viewport: ViewportMode;
  leftOpen: boolean;
  showWindowControls: boolean;
  forceWindowControls?: boolean;
  onToggleLeft: () => void;
  onCreateQuickPage: (title: string) => void;
  onOpenTemplatePicker: (req?: TemplatePickerRequest) => void;
  onOpenPalette: () => void;
  onOpenGithubSync?: () => void;
  onPickRecentPage: (id: string) => void;
}) {
  const { pref: pageWidthPref } = usePageWidth();
  const leftCollapsed = viewport === "desktop" && !leftOpen;
  const desktopWindowControls =
    viewport === "desktop" && showWindowControls ? (
      <WindowControls forceShow={forceWindowControls} />
    ) : undefined;
  const desktopWindowControlsWithDivider =
    viewport === "desktop" && showWindowControls ? (
      <WindowControls showDivider forceShow={forceWindowControls} />
    ) : undefined;

  if (workspaceView === "today") {
    return (
      <Suspense
        fallback={
          <TaskViewSkeleton
            leftCollapsed={leftCollapsed}
            onOpenLeft={onToggleLeft}
            windowControls={desktopWindowControls}
          />
        }
      >
        <LazyTodayView
          leftCollapsed={leftCollapsed}
          onOpenLeft={onToggleLeft}
          windowControls={desktopWindowControls}
        />
      </Suspense>
    );
  }

  if (workspaceView === "calendar") {
    return (
      <Suspense
        fallback={
          <TaskViewSkeleton
            leftCollapsed={leftCollapsed}
            onOpenLeft={onToggleLeft}
            windowControls={desktopWindowControls}
          />
        }
      >
        <LazyCalendarView
          leftCollapsed={leftCollapsed}
          onOpenLeft={onToggleLeft}
          windowControls={desktopWindowControlsWithDivider}
        />
      </Suspense>
    );
  }

  const skeletonWidthClass = pageWidthContainerClass(pageWidthPref);
  if (current) {
    if (!mounted) {
      return (
        <EditorSkeleton
          widthClass={skeletonWidthClass}
          leftCollapsed={leftCollapsed}
          onOpenLeft={onToggleLeft}
          windowControls={desktopWindowControls}
        />
      );
    }
    return (
      <Suspense
        fallback={
          <EditorSkeleton
            widthClass={skeletonWidthClass}
            leftCollapsed={leftCollapsed}
            onOpenLeft={onToggleLeft}
            windowControls={desktopWindowControls}
          />
        }
      >
        <LazyEditor
          key={current.id}
          pageId={current.id}
          leftCollapsed={leftCollapsed}
          onOpenLeft={onToggleLeft}
          windowControls={desktopWindowControlsWithDivider}
          onOpenTemplatePicker={onOpenTemplatePicker}
        />
      </Suspense>
    );
  }

  return (
    <ShellWelcomeView
      pages={pages}
      viewport={viewport}
      leftOpen={leftOpen}
      showWindowControls={showWindowControls}
      desktopWindowControls={desktopWindowControls}
      onToggleLeft={onToggleLeft}
      onCreateQuickPage={onCreateQuickPage}
      onOpenTemplatePicker={onOpenTemplatePicker}
      onOpenPalette={onOpenPalette}
      onOpenGithubSync={onOpenGithubSync}
      onPickRecentPage={onPickRecentPage}
    />
  );
}
