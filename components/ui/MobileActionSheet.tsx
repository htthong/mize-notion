"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import {
  BACK_PRIORITY,
  ESCAPE_PRIORITY,
  registerBackHandler,
  registerEscapeHandler,
} from "@/lib/mobile/backStack";

export interface MobileActionItem {
  id: string;
  label: string;
  description?: string;
  icon?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  closeOnSelect?: boolean;
  onSelect: () => void;
}

export function MobileActionSheet({
  open,
  title,
  subtitle,
  actions,
  children,
  backPriority = BACK_PRIORITY.TOP_MODAL,
  closeDisabled = false,
  onClose,
}: {
  open: boolean;
  title: string;
  subtitle?: string;
  actions?: MobileActionItem[];
  children?: ReactNode;
  backPriority?: number;
  closeDisabled?: boolean;
  onClose: () => void;
}) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const closeDisabledRef = useRef(closeDisabled);
  closeDisabledRef.current = closeDisabled;

  useEffect(() => {
    if (!open) return;
    const unregEsc = registerEscapeHandler(ESCAPE_PRIORITY.TOP_MODAL, () => {
      if (!closeDisabledRef.current) onCloseRef.current();
      return true;
    });
    const unregBack = registerBackHandler(backPriority, () => {
      if (!closeDisabledRef.current) onCloseRef.current();
      return true;
    });
    return () => {
      unregEsc();
      unregBack();
    };
  }, [open, backPriority]);

  if (!open) return null;

  const sheet = (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 sm:items-center sm:p-4"
      onClick={() => {
        if (!closeDisabled) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
        className="safe-pb w-full max-w-lg animate-pop-in rounded-t-2xl border border-zinc-200/80 bg-white shadow-popover dark:border-white/[0.1] dark:bg-[#1b1b1f] sm:rounded-2xl"
      >
        <div className="flex justify-center pt-2.5 sm:hidden">
          <span className="h-1 w-10 rounded-full bg-zinc-300 dark:bg-zinc-600" />
        </div>
        <div className="flex items-start justify-between gap-3 border-b border-zinc-200/70 px-4 py-3 dark:border-white/[0.08]">
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              {title}
            </h2>
            {subtitle && (
              <p className="mt-0.5 truncate text-xs text-zinc-500 dark:text-zinc-400">
                {subtitle}
              </p>
            )}
          </div>
          <button
            type="button"
            disabled={closeDisabled}
            onClick={() => {
              if (!closeDisabled) onClose();
            }}
            aria-label="Đóng"
            className="flex min-h-[36px] min-w-[36px] items-center justify-center rounded-lg text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-50 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        <div className="max-h-[65dvh] overflow-y-auto px-2 py-2">
          {actions && actions.length > 0 && (
            <div className="space-y-0.5">
              {actions.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  disabled={item.disabled}
                  onClick={() => {
                    if (item.closeOnSelect !== false) {
                      onClose();
                    }
                    item.onSelect();
                  }}
                  className={`flex min-h-[44px] w-full items-center gap-3 rounded-xl px-3 py-2 text-left transition disabled:cursor-not-allowed disabled:opacity-45 ${
                    item.danger
                      ? "text-red-600 hover:bg-red-50 active:bg-red-100/70 dark:text-red-400 dark:hover:bg-red-500/10"
                      : "text-zinc-800 hover:bg-zinc-100 active:bg-zinc-200/70 dark:text-zinc-100 dark:hover:bg-white/[0.06]"
                  }`}
                >
                  {item.icon && (
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center text-current opacity-80">
                      {item.icon}
                    </span>
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[14px] font-medium">{item.label}</span>
                    {item.description && (
                      <span className="block truncate text-xs text-zinc-500 dark:text-zinc-400">
                        {item.description}
                      </span>
                    )}
                  </span>
                </button>
              ))}
            </div>
          )}
          {children}
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(sheet, document.body) : sheet;
}
