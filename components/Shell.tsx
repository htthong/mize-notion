"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useRef, useState } from "react";
import { Chat } from "./Chat";
import { Tree } from "./Tree";
import { SettingsDialog } from "./SettingsDialog";
import { usePages } from "@/store/usePages";

// BlockNote touches `window` at module init — client-only (also keeps
// `next build` prerender safe; the loading fallback renders on the server).
const Editor = dynamic(() => import("./Editor").then((m) => m.Editor), {
  ssr: false,
  loading: () => <p className="mx-auto max-w-2xl px-8 py-10 text-sm text-neutral-500">Đang tải editor…</p>,
});

const LEFT_DEFAULT = 264;
const LEFT_MIN = 200;
const LEFT_MAX = 480;
const RIGHT_OPEN_W = 300;
const RIGHT_RAIL_W = 48;

// 3-column fluid shell: resizable left tree (clamped, persisted),
// centered main column, right AI rail (48px) / panel (persisted).
export function Shell() {
  const { pages, currentId } = usePages();
  const [leftW, setLeftW] = useState(LEFT_DEFAULT);
  const [rightOpen, setRightOpen] = useState(false);
  const [resizing, setResizing] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const persisted = useRef(false);

  useEffect(() => {
    const w = Number(window.localStorage.getItem("mize:leftW"));
    if (Number.isFinite(w) && w >= LEFT_MIN && w <= LEFT_MAX) setLeftW(w);
    setRightOpen(window.localStorage.getItem("mize:rightOpen") === "1");
  }, []);

  const onResizeMove = useCallback((e: MouseEvent) => {
    setLeftW(Math.min(LEFT_MAX, Math.max(LEFT_MIN, e.clientX)));
  }, []);

  const stopResize = useCallback(() => {
    setResizing(false);
    window.removeEventListener("mousemove", onResizeMove);
  }, [onResizeMove]);

  useEffect(() => {
    if (!resizing) return;
    window.addEventListener("mousemove", onResizeMove);
    window.addEventListener("mouseup", stopResize, { once: true });
    return () => {
      window.removeEventListener("mousemove", onResizeMove);
      window.removeEventListener("mouseup", stopResize);
    };
  }, [resizing, onResizeMove, stopResize]);

  // R-T9-t5minors: guard the persist so the mount render never overwrites
  // the stored width with the default before the read effect applies it.
  useEffect(() => {
    if (!persisted.current) {
      persisted.current = true;
      return;
    }
    if (!resizing) window.localStorage.setItem("mize:leftW", String(leftW));
  }, [resizing, leftW]);

  const toggleRight = () => {
    setRightOpen((v) => {
      window.localStorage.setItem("mize:rightOpen", v ? "0" : "1");
      return !v;
    });
  };

  const openRight = () => {
    window.localStorage.setItem("mize:rightOpen", "1");
    setRightOpen(true);
  };

  const current = currentId ? pages[currentId] : undefined;

  function handleSettingsSaved() {
    setSettingsOpen(false);
    window.dispatchEvent(new Event("mize:settings-saved"));
  }

  return (
    <div
      className="grid h-screen w-full"
      style={{
        gridTemplateColumns: `${leftW}px minmax(0,1fr) ${rightOpen ? RIGHT_OPEN_W : RIGHT_RAIL_W}px`,
      }}
    >
      <aside aria-label="Điều hướng" className="relative flex min-h-0 flex-col border-r border-neutral-200/70 bg-stone-50/70 py-2 dark:border-neutral-800 dark:bg-neutral-900/60">
        <div className="px-2 pb-1 text-xs font-semibold uppercase text-neutral-500">Mize</div>
        <div className="min-h-0 flex-1">
          <Tree />
        </div>
        <div className="border-t border-neutral-200/70 px-2 py-1.5 dark:border-neutral-800">
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            aria-label="Cài đặt"
            title="Cài đặt AI và thư mục data"
            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-sm text-neutral-600 transition-colors duration-150 hover:bg-stone-100 active:scale-[0.98] dark:text-neutral-400 dark:hover:bg-neutral-800/70"
          >
            <span aria-hidden>⚙</span>
            <span>Cài đặt</span>
          </button>
        </div>
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Đổi độ rộng cột trái"
          onMouseDown={() => setResizing(true)}
          className="absolute inset-y-0 right-0 w-1.5 cursor-col-resize rounded-full transition-colors hover:bg-indigo-200 dark:hover:bg-indigo-900"
        />
      </aside>

      <main className="min-h-0 overflow-y-auto">
        {current ? (
          <Editor key={current.id} pageId={current.id} onOpenAI={openRight} />
        ) : (
          <div className="mx-auto max-w-2xl px-8 py-10">
            <h1 className="text-2xl font-bold">Chào mừng đến với Mize</h1>
            <p className="mt-2 text-sm text-neutral-500">Chọn một trang ở cây bên trái để bắt đầu.</p>
          </div>
        )}
      </main>

      <aside aria-label="Trợ lý AI" className="flex min-h-0 flex-col border-l border-neutral-200/70 bg-stone-50/70 dark:border-neutral-800 dark:bg-neutral-900/60">
        {rightOpen ? (
          <div className="flex min-h-0 flex-1 animate-fade-in flex-col p-3">
            <div className="flex items-center justify-between pb-2">
              <span className="text-sm font-semibold">AI Chat</span>
              <button
                type="button"
                onClick={toggleRight}
                aria-label="Thu gọn panel AI"
                className="rounded-full border border-neutral-200 px-2 py-0.5 text-sm shadow-sm transition hover:bg-white hover:shadow active:scale-95 dark:border-neutral-700 dark:hover:bg-neutral-800"
              >
                »
              </button>
            </div>
            <Chat />
          </div>
        ) : (
          <div className="flex flex-1 flex-col items-center pt-2">
            <button
              type="button"
              onClick={toggleRight}
              aria-label="Mở rộng panel AI"
              title="AI chat"
              className="rounded-full border border-neutral-200 bg-white px-2 py-1 text-sm shadow-sm transition hover:shadow active:scale-95 dark:border-neutral-700 dark:bg-neutral-800"
            >
              💬
            </button>
          </div>
        )}
      </aside>

      {settingsOpen && <SettingsDialog onClose={() => setSettingsOpen(false)} onSaved={handleSettingsSaved} />}
    </div>
  );
}
