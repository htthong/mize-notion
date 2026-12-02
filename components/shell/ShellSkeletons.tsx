"use client";

import type { ReactNode } from "react";
import { PanelLeft } from "lucide-react";

export function SkeletonHeader({
  leftCollapsed = false,
  onOpenLeft,
  windowControls,
}: {
  leftCollapsed?: boolean;
  onOpenLeft?: () => void;
  windowControls?: ReactNode;
}) {
  if (!leftCollapsed && !windowControls) return null;
  return (
    <header
      data-tauri-drag-region
      className={`sticky top-0 z-10 flex h-11 shrink-0 select-none items-center justify-between border-b border-zinc-200/60 bg-white/95 ${windowControls ? "pl-4 pr-0" : "px-4"} backdrop-blur-md dark:border-white/[0.06] dark:bg-[#141416]/95`}
    >
      {leftCollapsed && onOpenLeft ? (
        <button
          type="button"
          onClick={onOpenLeft}
          aria-label="Mở cây trang"
          title="Mở cây trang (Ctrl/Cmd+B)"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-zinc-100"
        >
          <PanelLeft className="h-4 w-4" strokeWidth={1.75} />
        </button>
      ) : (
        <div className="pointer-events-none h-4 w-32 animate-pulse rounded bg-zinc-200/70 dark:bg-white/[0.06]" />
      )}
      <div data-tauri-drag-region className="min-w-0 flex-1 self-stretch" />
      {windowControls}
    </header>
  );
}

export function EditorSkeleton({
  widthClass,
  leftCollapsed,
  onOpenLeft,
  windowControls,
}: {
  widthClass: string;
  leftCollapsed?: boolean;
  onOpenLeft?: () => void;
  windowControls?: ReactNode;
}) {
  return (
    <div className="flex min-h-full flex-col">
      <SkeletonHeader
        leftCollapsed={leftCollapsed}
        onOpenLeft={onOpenLeft}
        windowControls={windowControls}
      />
      <div className={`mx-auto w-full ${widthClass} px-4 py-10 sm:px-10 sm:py-14 md:px-14`}>
        <div className="h-8 w-56 animate-pulse rounded-md bg-zinc-200/70 dark:bg-white/[0.06]" />
        <div className="mt-6 space-y-3">
          <div className="h-4 w-full animate-pulse rounded bg-zinc-100 dark:bg-white/[0.04]" />
          <div className="h-4 w-4/5 animate-pulse rounded bg-zinc-100 dark:bg-white/[0.04]" />
        </div>
      </div>
    </div>
  );
}

export function TaskViewSkeleton({
  leftCollapsed,
  onOpenLeft,
  windowControls,
}: {
  leftCollapsed?: boolean;
  onOpenLeft?: () => void;
  windowControls?: ReactNode;
}) {
  return (
    <div className="flex min-h-full flex-col">
      <SkeletonHeader
        leftCollapsed={leftCollapsed}
        onOpenLeft={onOpenLeft}
        windowControls={windowControls}
      />
      <div className="mx-auto w-full max-w-3xl px-4 py-8 sm:px-8">
        <div className="h-16 w-full animate-pulse rounded-xl bg-zinc-200/70 dark:bg-white/[0.06]" />
        <div className="mt-6 space-y-3">
          <div className="h-10 w-full animate-pulse rounded-lg bg-zinc-100 dark:bg-white/[0.04]" />
          <div className="h-10 w-5/6 animate-pulse rounded-lg bg-zinc-100 dark:bg-white/[0.04]" />
        </div>
      </div>
    </div>
  );
}
