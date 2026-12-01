"use client";

import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauriRuntime } from "@/src/client/tauriClient";

export interface WindowControlActions {
  isMaximized: () => Promise<boolean>;
  minimize: () => Promise<void>;
  toggleMaximize: () => Promise<void>;
  close: () => Promise<void>;
  onResized: (cb: () => void) => Promise<() => void>;
}

export function createTauriWindowActions(): WindowControlActions {
  return {
    isMaximized: () => getCurrentWindow().isMaximized(),
    minimize: () => getCurrentWindow().minimize(),
    toggleMaximize: () => getCurrentWindow().toggleMaximize(),
    close: () => getCurrentWindow().close(),
    onResized: (cb) => getCurrentWindow().onResized(() => cb()),
  };
}

let cachedMaximized = false;

export interface WindowControlsProps {
  showDivider?: boolean;
  forceShow?: boolean;
  actions?: WindowControlActions;
}

export function WindowControls({
  showDivider = false,
  forceShow,
  actions,
}: WindowControlsProps) {
  const enabled = forceShow ?? isTauriRuntime();
  const [maximized, setMaximized] = useState(() =>
    actions || !isTauriRuntime() ? false : cachedMaximized
  );

  useEffect(() => {
    if (!enabled) return;
    const api = actions ?? (isTauriRuntime() ? createTauriWindowActions() : null);
    if (!api) return;

    let disposed = false;
    let unlisten: (() => void) | null = null;

    const syncMaximized = () => {
      void api
        .isMaximized()
        .then((next) => {
          if (disposed) return;
          cachedMaximized = next;
          setMaximized(next);
        })
        .catch(() => {});
    };

    syncMaximized();
    void api
      .onResized(() => {
        syncMaximized();
      })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [enabled, actions]);

  if (!enabled) return null;

  const getApi = (): WindowControlActions | null => {
    if (actions) return actions;
    return isTauriRuntime() ? createTauriWindowActions() : null;
  };

  const handleMinimize = () => {
    void getApi()?.minimize().catch(() => {});
  };

  const handleToggleMaximize = () => {
    const api = getApi();
    if (!api) return;
    void api
      .toggleMaximize()
      .then(() => api.isMaximized())
      .then((next) => {
        cachedMaximized = next;
        setMaximized(next);
      })
      .catch(() => {});
  };

  const handleClose = () => {
    void getApi()?.close().catch(() => {});
  };

  const captionBtnBase =
    "flex h-full w-[42px] items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-indigo-500";
  const neutralBtnClass = `${captionBtnBase} text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100`;
  const closeBtnClass = `${captionBtnBase} text-zinc-500 hover:bg-red-500 hover:text-white dark:text-zinc-400 dark:hover:bg-red-600 dark:hover:text-white`;

  return (
    <div data-mize-window-controls className="flex h-11 shrink-0 items-stretch">
      {showDivider && (
        <span
          aria-hidden="true"
          className="my-auto mr-1 h-4 w-px bg-zinc-200/80 dark:bg-white/[0.08]"
        />
      )}
      <button
        type="button"
        onClick={handleMinimize}
        aria-label="Thu nhỏ cửa sổ"
        title="Thu nhỏ"
        className={neutralBtnClass}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
          <line x1="1.5" y1="5" x2="8.5" y2="5" stroke="currentColor" strokeWidth="1.2" />
        </svg>
      </button>
      <button
        type="button"
        onClick={handleToggleMaximize}
        aria-label={maximized ? "Khôi phục kích thước cửa sổ" : "Phóng to cửa sổ"}
        title={maximized ? "Khôi phục" : "Phóng to"}
        className={neutralBtnClass}
      >
        {maximized ? (
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
            <rect
              x="1.5"
              y="3"
              width="5.5"
              height="5.5"
              rx="0.6"
              stroke="currentColor"
              strokeWidth="1.15"
            />
            <path
              d="M3.5 3V1.8C3.5 1.63 3.63 1.5 3.8 1.5H8.2C8.37 1.5 8.5 1.63 8.5 1.8V6.2C8.5 6.37 8.37 6.5 8.2 6.5H7"
              stroke="currentColor"
              strokeWidth="1.15"
            />
          </svg>
        ) : (
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
            <rect
              x="1.5"
              y="1.5"
              width="7"
              height="7"
              rx="0.7"
              stroke="currentColor"
              strokeWidth="1.15"
            />
          </svg>
        )}
      </button>
      <button
        type="button"
        onClick={handleClose}
        aria-label="Đóng cửa sổ"
        title="Đóng"
        className={closeBtnClass}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
          <line x1="1.75" y1="1.75" x2="8.25" y2="8.25" stroke="currentColor" strokeWidth="1.2" />
          <line x1="8.25" y1="1.75" x2="1.75" y2="8.25" stroke="currentColor" strokeWidth="1.2" />
        </svg>
      </button>
    </div>
  );
}
