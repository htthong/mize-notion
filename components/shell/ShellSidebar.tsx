"use client";

import { Monitor, Moon, PanelLeftClose, Search, Settings, Sun } from "lucide-react";
import { nextThemePref, useTheme } from "@/lib/theme";
import type { SettingsTab } from "../SettingsDialog";
import type { TemplatePickerRequest } from "../TemplatePickerModal";
import { Tree } from "../Tree";
import { ShellSyncBar } from "./ShellSyncBar";
import type { ViewportMode } from "./shellLifecycle";

function ThemeIcon({ pref }: { pref: "system" | "light" | "dark" }) {
  if (pref === "light") return <Sun className="h-3.5 w-3.5" strokeWidth={1.75} />;
  if (pref === "dark") return <Moon className="h-3.5 w-3.5" strokeWidth={1.75} />;
  return <Monitor className="h-3.5 w-3.5" strokeWidth={1.75} />;
}

function themeLabel(pref: "system" | "light" | "dark") {
  if (pref === "light") return "Sáng";
  if (pref === "dark") return "Tối";
  return "Hệ thống";
}

export function ShellSidebar({
  viewport,
  onPickPage,
  onOpenPalette,
  onToggleLeft,
  onOpenTemplatePicker,
  onOpenSettings,
}: {
  viewport: ViewportMode;
  onPickPage?: () => void;
  onOpenPalette: () => void;
  onToggleLeft: () => void;
  onOpenTemplatePicker: (req?: TemplatePickerRequest) => void;
  onOpenSettings: (tab: SettingsTab) => void;
}) {
  const { pref: themePref, setPref: setThemePref } = useTheme();
  const draggable = !onPickPage;

  return (
    <>
      <div
        data-tauri-drag-region={draggable ? "" : undefined}
        className="flex h-11 shrink-0 select-none items-center gap-2 border-b border-zinc-200/60 px-3 dark:border-white/[0.06]"
      >
        <div
          data-tauri-drag-region={draggable ? "" : undefined}
          className="flex items-center gap-2"
        >
          <span className="pointer-events-none flex h-5 w-5 items-center justify-center rounded-md bg-zinc-900 text-[11px] font-semibold text-white dark:bg-zinc-100 dark:text-zinc-900">
            M
          </span>
          <span className="pointer-events-none text-[13px] font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
            Mize
          </span>
        </div>
        <div
          data-tauri-drag-region={draggable ? "" : undefined}
          className="min-w-0 flex-1 self-stretch"
        />
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={onOpenPalette}
            title="Tìm nhanh (Ctrl/Cmd+K)"
            aria-label="Tìm nhanh"
            className="flex h-7 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.07] dark:hover:text-zinc-100"
          >
            <Search className="h-3 w-3" strokeWidth={1.75} />
            <span className="font-mono text-[10px] opacity-80">⌘K</span>
          </button>
          {viewport === "desktop" && (
            <button
              type="button"
              onClick={onToggleLeft}
              title="Thu gọn cây trang (Ctrl/Cmd+B)"
              aria-label="Thu gọn cây trang"
              className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-black/[0.05] hover:text-zinc-700 dark:hover:bg-white/[0.07] dark:hover:text-zinc-200"
            >
              <PanelLeftClose className="h-3.5 w-3.5" strokeWidth={1.75} />
            </button>
          )}
        </div>
      </div>
      <div className="min-h-0 flex-1">
        <Tree
          onSelect={onPickPage}
          onNavigateView={onPickPage}
          onOpenTemplatePicker={onOpenTemplatePicker}
        />
      </div>
      <ShellSyncBar onOpenSettings={onOpenSettings} />
      <div className="flex items-center gap-1 border-t border-zinc-200/70 px-2 py-1.5 dark:border-white/[0.07]">
        <button
          type="button"
          onClick={() => onOpenSettings("general")}
          aria-label="Cài đặt"
          title="Cài đặt chung, AI và GitHub"
          className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-[13px] font-medium text-zinc-600 transition hover:bg-black/[0.05] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-zinc-100"
        >
          <Settings className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
          <span className="truncate">Cài đặt</span>
        </button>
        <button
          type="button"
          onClick={() => setThemePref(nextThemePref(themePref))}
          aria-label={`Giao diện: ${themeLabel(themePref)}`}
          title={`Giao diện: ${themeLabel(themePref)} (bấm để đổi)`}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-zinc-100"
        >
          <ThemeIcon pref={themePref} />
        </button>
      </div>
    </>
  );
}
