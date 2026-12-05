"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, FileText, Globe, Pin, Search } from "lucide-react";
import {
  BACK_PRIORITY,
  ESCAPE_PRIORITY,
  registerBackHandler,
  registerEscapeHandler,
} from "@/lib/mobile/backStack";
import type { PageMeta } from "@/lib/pages/types";

export interface ContextPagePickerProps {
  value: "follow" | "workspace" | string;
  currentPage?: PageMeta;
  pages: PageMeta[];
  onChange: (next: "follow" | "workspace" | string) => void;
  disabled?: boolean;
}

/** Filters non-template pages matching the search query for ContextPagePicker. */
export function filterContextPages(pages: readonly PageMeta[], query: string): PageMeta[] {
  const regular = pages.filter((p) => !p.isTemplate);
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return regular;
  return regular.filter((p) => p.title.toLowerCase().includes(normalizedQuery));
}

/** Upward-opening contextual page selector for Chat composer (does not navigate Editor). */
export function ContextPagePicker({
  value,
  currentPage,
  pages,
  onChange,
  disabled = false,
}: ContextPagePickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const close = () => {
      setOpen(false);
      triggerRef.current?.focus();
    };
    const unregEsc = registerEscapeHandler(ESCAPE_PRIORITY.POPOVER, () => {
      close();
      return true;
    });
    const unregBack = registerBackHandler(BACK_PRIORITY.PALETTE, () => {
      close();
      return true;
    });
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onMouseDown);
    const t = window.setTimeout(() => searchInputRef.current?.focus(), 0);
    return () => {
      unregEsc();
      unregBack();
      window.removeEventListener("mousedown", onMouseDown);
      window.clearTimeout(t);
    };
  }, [open]);

  const regularPages = useMemo(
    () => pages.filter((p) => !p.isTemplate),
    [pages]
  );

  const pinnedPage =
    value !== "follow" && value !== "workspace"
      ? regularPages.find((p) => p.id === value)
      : undefined;

  const isWorkspace = value === "workspace";
  const isPinned = Boolean(pinnedPage);

  const triggerLabel = isWorkspace
    ? "Toàn workspace"
    : pinnedPage
      ? pinnedPage.title
      : currentPage
        ? currentPage.title
        : "Theo trang đang mở";

  const triggerTitle = isWorkspace
    ? "Đang chat ở phạm vi toàn workspace — bấm để chọn trang ngữ cảnh"
    : isPinned
      ? `Đã ghim ngữ cảnh vào “${pinnedPage?.title}” (không làm đổi trang đang xem)`
      : currentPage
        ? `Đang đọc ngữ cảnh “${currentPage.title}” — bấm để ghim trang khác mà không đổi trang đang xem`
        : "Tự động theo trang đang mở — bấm để chọn ngữ cảnh";

  const normalizedQuery = query.trim().toLowerCase();
  const filteredPages = useMemo(
    () => filterContextPages(regularPages, query),
    [regularPages, query]
  );

  const selectValue = (next: "follow" | "workspace" | string) => {
    onChange(next);
    setOpen(false);
    setQuery("");
  };

  return (
    <div ref={rootRef} className="relative min-w-0">
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-label="Trang ngữ cảnh"
        aria-haspopup="listbox"
        aria-expanded={open}
        title={triggerTitle}
        onClick={() => {
          setOpen((v) => {
            if (!v) setQuery("");
            return !v;
          });
        }}
        className="inline-flex h-7 max-w-[165px] items-center gap-1 rounded-md border border-[#e6e5e0] bg-[#f4f3ef] px-2 text-[11px] font-medium text-zinc-700 transition hover:border-zinc-300 hover:bg-[#ecebe6] disabled:opacity-45 dark:border-white/[0.08] dark:bg-white/[0.06] dark:text-zinc-200 dark:hover:border-white/[0.16] dark:hover:bg-white/[0.1]"
      >
        {isWorkspace ? (
          <Globe className="h-3 w-3 shrink-0 text-zinc-500 dark:text-zinc-400" strokeWidth={1.75} />
        ) : isPinned ? (
          <Pin className="h-3 w-3 shrink-0 text-zinc-600 dark:text-zinc-300" strokeWidth={1.75} />
        ) : (
          <FileText className="h-3 w-3 shrink-0 text-zinc-500 dark:text-zinc-400" strokeWidth={1.75} />
        )}
        <span className="min-w-0 truncate">{triggerLabel}</span>
        <ChevronDown className="h-3 w-3 shrink-0 opacity-60" strokeWidth={1.75} />
      </button>

      {open && (
        <div className="absolute bottom-full left-0 z-30 mb-1.5 w-60 overflow-hidden rounded-lg border border-zinc-200/90 bg-white shadow-[0_8px_24px_-6px_rgba(0,0,0,0.14)] dark:border-white/[0.12] dark:bg-[#19191d] dark:shadow-[0_12px_28px_-6px_rgba(0,0,0,0.55)]">
          <div className="border-b border-[#eae9e5] p-1.5 dark:border-white/[0.08]">
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-zinc-400"
                strokeWidth={1.75}
              />
              <input
                ref={searchInputRef}
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Tìm trang ngữ cảnh…"
                aria-label="Tìm trang ngữ cảnh"
                className="w-full rounded-md border border-zinc-200/80 bg-[#fafaf8] py-1 pl-6 pr-2 text-[11.5px] text-zinc-800 outline-none placeholder:text-zinc-400 focus:border-zinc-400 focus:bg-white dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:border-white/[0.24]"
              />
            </div>
          </div>

          <div
            role="listbox"
            aria-label="Danh sách ngữ cảnh"
            className="max-h-56 overflow-y-auto p-1 text-[11.5px]"
          >
            {!normalizedQuery && (
              <>
                <button
                  type="button"
                  role="option"
                  aria-selected={value === "follow"}
                  onClick={() => selectValue("follow")}
                  className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition ${
                    value === "follow"
                      ? "bg-zinc-100 font-medium text-zinc-900 dark:bg-white/[0.08] dark:text-zinc-100"
                      : "text-zinc-700 hover:bg-zinc-50 dark:text-zinc-300 dark:hover:bg-white/[0.05]"
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <FileText className="h-3.5 w-3.5 shrink-0 text-zinc-400" strokeWidth={1.75} />
                    <div className="min-w-0">
                      <div className="truncate">Theo trang đang mở</div>
                      {currentPage && (
                        <div className="truncate text-[10px] text-zinc-500 dark:text-zinc-400">
                          {currentPage.title}
                        </div>
                      )}
                    </div>
                  </div>
                  {value === "follow" && (
                    <Check className="h-3.5 w-3.5 shrink-0 text-zinc-700 dark:text-zinc-200" strokeWidth={2} />
                  )}
                </button>

                <button
                  type="button"
                  role="option"
                  aria-selected={isWorkspace}
                  onClick={() => selectValue("workspace")}
                  className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition ${
                    isWorkspace
                      ? "bg-zinc-100 font-medium text-zinc-900 dark:bg-white/[0.08] dark:text-zinc-100"
                      : "text-zinc-700 hover:bg-zinc-50 dark:text-zinc-300 dark:hover:bg-white/[0.05]"
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Globe className="h-3.5 w-3.5 shrink-0 text-zinc-400" strokeWidth={1.75} />
                    <span className="truncate">Toàn workspace</span>
                  </div>
                  {isWorkspace && (
                    <Check className="h-3.5 w-3.5 shrink-0 text-zinc-700 dark:text-zinc-200" strokeWidth={2} />
                  )}
                </button>

                {filteredPages.length > 0 && (
                  <div className="my-1 border-t border-[#eae9e5] dark:border-white/[0.08]" />
                )}
              </>
            )}

            {filteredPages.length === 0 ? (
              <p className="px-2 py-2.5 text-center text-[11px] text-zinc-400">
                Không tìm thấy trang phù hợp
              </p>
            ) : (
              filteredPages.map((p) => {
                const selected = value === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onClick={() => selectValue(p.id)}
                    className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition ${
                      selected
                        ? "bg-zinc-100 font-medium text-zinc-900 dark:bg-white/[0.08] dark:text-zinc-100"
                        : "text-zinc-700 hover:bg-zinc-50 dark:text-zinc-300 dark:hover:bg-white/[0.05]"
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <Pin
                        className={`h-3 w-3 shrink-0 ${
                          selected ? "text-zinc-700 dark:text-zinc-200" : "text-zinc-400 opacity-70"
                        }`}
                        strokeWidth={1.75}
                      />
                      <span className="truncate">{p.title}</span>
                    </div>
                    {selected && (
                      <Check className="h-3.5 w-3.5 shrink-0 text-zinc-700 dark:text-zinc-200" strokeWidth={2} />
                    )}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
