"use client";

import { useEffect, useState } from "react";
import { AlignCenter, Maximize2, Monitor, Moon, MoveHorizontal, RefreshCw, Sun, Trash2 } from "lucide-react";
import type { PageWidthPref } from "@/lib/page-width";
import type { ThemePref } from "@/lib/theme";
import { getMizeClient, type ChatCacheStats } from "@/src/client";
import { usePages } from "@/store/usePages";

interface GeneralSettingsTabProps {
  dataDir: string;
  setDataDir: (v: string) => void;
  dirStatus: string | null;
  checkDir: (p: string) => Promise<void>;
  onStartBrowse: () => void;
  themePref: ThemePref;
  setThemePref: (t: ThemePref) => void;
  pageWidthPref: PageWidthPref;
  setPageWidthPref: (w: PageWidthPref) => void;
  inputCls: string;
}

export function GeneralSettingsTab({
  dataDir,
  setDataDir,
  dirStatus,
  checkDir,
  onStartBrowse,
  themePref,
  setThemePref,
  pageWidthPref,
  setPageWidthPref,
  inputCls,
}: GeneralSettingsTabProps) {
  const [rebuilding, setRebuilding] = useState(false);
  const [rebuildMsg, setRebuildMsg] = useState<string | null>(null);
  const [scanningMedia, setScanningMedia] = useState(false);
  const [cleaningMedia, setCleaningMedia] = useState(false);
  const [unusedAssets, setUnusedAssets] = useState<
    { pageId: string; pageTitle: string; fileName: string; sizeBytes: number }[] | null
  >(null);
  const [unusedBytes, setUnusedBytes] = useState(0);
  const [mediaMsg, setMediaMsg] = useState<string | null>(null);
  const [confirmMediaDel, setConfirmMediaDel] = useState(false);
  const [chatCacheStats, setChatCacheStats] = useState<ChatCacheStats | null>(null);
  const [clearingCache, setClearingCache] = useState(false);
  const [cacheMsg, setCacheMsg] = useState<string | null>(null);

  async function refreshChatCacheStats() {
    const fn = getMizeClient().getChatCacheStats;
    if (!fn) return;
    try {
      const stats = await fn();
      setChatCacheStats(stats);
    } catch {
      // Ignore stats probe errors if workspace is not ready yet.
    }
  }

  useEffect(() => {
    void refreshChatCacheStats();
  }, []);

  async function handleClearChatCache() {
    const clearFn = getMizeClient().clearChatCache;
    if (!clearFn) return;
    setClearingCache(true);
    setCacheMsg(null);
    try {
      const res = await clearFn();
      const { evictPdfDocumentCache } = await import("@/lib/ai/pdf-renderer");
      evictPdfDocumentCache();
      await refreshChatCacheStats();
      const freed =
        res.freedBytes >= 1024 * 1024
          ? `${(res.freedBytes / (1024 * 1024)).toFixed(2)} MB`
          : `${Math.round(res.freedBytes / 1024)} KB`;
      setCacheMsg(
        res.deletedCount > 0
          ? `✓ Đã xóa ${res.deletedCount} tài liệu trong cache (giải phóng ${freed}).`
          : "✓ Bộ nhớ đệm tài liệu AI đang trống."
      );
    } catch (e) {
      setCacheMsg(`⚠ ${e instanceof Error ? e.message : "xóa cache thất bại"}`);
    } finally {
      setClearingCache(false);
    }
  }

  async function runRebuild() {
    setRebuilding(true);
    setRebuildMsg(null);
    try {
      const d = await getMizeClient().rebuildIndex();
      await usePages.getState().refresh();
      setRebuildMsg(`✓ Đã đồng bộ ${d.count ?? 0} trang (${d.trashCount ?? 0} trong thùng rác)`);
    } catch (e) {
      setRebuildMsg(`⚠ ${e instanceof Error ? e.message : "rebuild thất bại"}`);
    } finally {
      setRebuilding(false);
    }
  }

  async function scanUnusedMedia() {
    setScanningMedia(true);
    setMediaMsg(null);
    setConfirmMediaDel(false);
    try {
      const d = await getMizeClient().scanUnusedMedia();
      const list = d.items ?? [];
      setUnusedAssets(list);
      setUnusedBytes(d.totalBytes ?? 0);
      if (list.length === 0) setMediaMsg("✓ Không có ảnh thừa nào.");
    } catch (e) {
      setMediaMsg(`⚠ ${e instanceof Error ? e.message : "quét thất bại"}`);
    } finally {
      setScanningMedia(false);
    }
  }

  async function deleteUnusedMedia() {
    if (!unusedAssets || unusedAssets.length === 0) return;
    setCleaningMedia(true);
    setMediaMsg(null);
    try {
      const d = await getMizeClient().deleteUnusedMedia(
        unusedAssets.map((a) => ({ pageId: a.pageId, fileName: a.fileName }))
      );
      setUnusedAssets([]);
      setUnusedBytes(0);
      setConfirmMediaDel(false);
      setMediaMsg(
        `✓ Đã xóa ${d.deletedCount ?? 0} ảnh (${Math.max(1, Math.round((d.freedBytes ?? 0) / 1024))} KB)`
      );
    } catch (e) {
      setMediaMsg(`⚠ ${e instanceof Error ? e.message : "xóa thất bại"}`);
    } finally {
      setCleaningMedia(false);
    }
  }

  return (
    <div className="space-y-3.5 text-sm">
      <div className="space-y-1.5">
        <p className="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">Lưu trữ</p>
        <span className="block text-xs text-zinc-500 dark:text-zinc-400">
          Thư mục data (trống = thư mục app; đổi là dùng ngay)
        </span>
        <div className="flex gap-1.5">
          <input
            value={dataDir}
            onChange={(e) => setDataDir(e.target.value)}
            onBlur={(e) => void checkDir(e.target.value)}
            placeholder="(mặc định)"
            className={`min-w-0 flex-1 ${inputCls}`}
          />
          <button
            type="button"
            onClick={() => {
              const pick = getMizeClient().pickFolder;
              if (pick) {
                void pick().then((picked) => {
                  if (picked) {
                    setDataDir(picked);
                    void checkDir(picked);
                  }
                });
                return;
              }
              onStartBrowse();
            }}
            className="shrink-0 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
          >
            Duyệt…
          </button>
        </div>
        {dirStatus && <span className="block text-xs text-zinc-500 dark:text-zinc-400">{dirStatus}</span>}
      </div>

      <div className="space-y-1.5 border-t border-zinc-100 pt-3 dark:border-white/[0.07]">
        <p className="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">Giao diện</p>
        <div
          className="grid grid-cols-3 gap-1 rounded-xl border border-zinc-200/80 bg-zinc-100/70 p-1 dark:border-white/[0.08] dark:bg-white/[0.03]"
          role="group"
          aria-label="Chọn giao diện"
        >
          {(
            [
              { id: "system", label: "Hệ thống", Icon: Monitor },
              { id: "light", label: "Sáng", Icon: Sun },
              { id: "dark", label: "Tối", Icon: Moon },
            ] as { id: ThemePref; label: string; Icon: typeof Sun }[]
          ).map(({ id, label, Icon }) => (
            <button
              key={id}
              type="button"
              aria-pressed={themePref === id}
              onClick={() => setThemePref(id)}
              className={`flex items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium transition ${
                themePref === id
                  ? "bg-white text-zinc-900 shadow-soft dark:bg-white/[0.1] dark:text-zinc-100"
                  : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
              }`}
            >
              <Icon className="h-3.5 w-3.5" strokeWidth={1.75} />
              <span>{label}</span>
            </button>
          ))}
        </div>
        <span className="block pt-1 text-xs text-zinc-500 dark:text-zinc-400">
          Độ rộng trang ghi chú
        </span>
        <div
          className="grid grid-cols-3 gap-1 rounded-xl border border-zinc-200/80 bg-zinc-100/70 p-1 dark:border-white/[0.08] dark:bg-white/[0.03]"
          role="group"
          aria-label="Chọn độ rộng trang ghi chú"
        >
          {(
            [
              { id: "standard", label: "Tiêu chuẩn", title: "740px — mặc định", Icon: AlignCenter },
              { id: "wide", label: "Rộng", title: "1060px", Icon: MoveHorizontal },
              { id: "full", label: "Toàn màn", title: "Tràn toàn bộ khung soạn thảo", Icon: Maximize2 },
            ] as { id: PageWidthPref; label: string; title: string; Icon: typeof AlignCenter }[]
          ).map(({ id, label, title, Icon }) => (
            <button
              key={id}
              type="button"
              title={title}
              aria-pressed={pageWidthPref === id}
              onClick={() => setPageWidthPref(id)}
              className={`flex items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium transition ${
                pageWidthPref === id
                  ? "bg-white text-zinc-900 shadow-soft dark:bg-white/[0.1] dark:text-zinc-100"
                  : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
              }`}
            >
              <Icon className="h-3.5 w-3.5" strokeWidth={1.75} />
              <span>{label}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="space-y-2 rounded-xl border border-zinc-200/80 bg-zinc-50/70 p-3 dark:border-white/[0.08] dark:bg-white/[0.02]">
        <span className="block text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
          Bảo trì dữ liệu
        </span>
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            disabled={rebuilding}
            onClick={() => void runRebuild()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
          >
            <RefreshCw className={`h-3 w-3 ${rebuilding ? "animate-spin" : ""}`} strokeWidth={1.75} />
            {rebuilding ? "Đang đồng bộ…" : "Đồng bộ / Rebuild index"}
          </button>
          <button
            type="button"
            disabled={scanningMedia}
            onClick={() => void scanUnusedMedia()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
          >
            <Trash2 className="h-3 w-3" strokeWidth={1.75} />
            {scanningMedia ? "Đang quét…" : "Quét ảnh không dùng"}
          </button>
          <button
            type="button"
            disabled={clearingCache || !chatCacheStats || chatCacheStats.fileCount === 0}
            onClick={() => void handleClearChatCache()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
          >
            <Trash2 className="h-3 w-3" strokeWidth={1.75} />
            {clearingCache
              ? "Đang xóa cache…"
              : `Xóa cache tài liệu AI (${
                  chatCacheStats && chatCacheStats.fileCount > 0
                    ? `${chatCacheStats.fileCount} tệp · ${
                        chatCacheStats.totalBytes >= 1024 * 1024
                          ? `${(chatCacheStats.totalBytes / (1024 * 1024)).toFixed(1)} MB`
                          : `${Math.max(1, Math.round(chatCacheStats.totalBytes / 1024))} KB`
                      }`
                    : "Trống"
                })`}
          </button>
        </div>
        {rebuildMsg && <p className="text-xs text-zinc-600 dark:text-zinc-300">{rebuildMsg}</p>}
        {mediaMsg && <p className="text-xs text-zinc-600 dark:text-zinc-300">{mediaMsg}</p>}
        {cacheMsg && <p className="text-xs text-zinc-600 dark:text-zinc-300">{cacheMsg}</p>}
        {unusedAssets && unusedAssets.length > 0 && (
          <div className="space-y-1.5 rounded-lg border border-amber-200 bg-amber-50/70 p-2.5 text-xs dark:border-amber-900/60 dark:bg-amber-950/30">
            <p className="font-medium text-amber-900 dark:text-amber-200">
              Tìm thấy {unusedAssets.length} file không còn dùng (
              {unusedBytes >= 1024 * 1024
                ? `${(unusedBytes / (1024 * 1024)).toFixed(2)} MB`
                : `${Math.max(1, Math.round(unusedBytes / 1024))} KB`}
              ):
            </p>
            <ul className="max-h-24 space-y-0.5 overflow-y-auto font-mono text-[11px] text-zinc-600 dark:text-zinc-400">
              {unusedAssets.map((a) => (
                <li key={`${a.pageId}-${a.fileName}`} className="truncate">
                  {a.pageTitle}: {a.fileName}
                </li>
              ))}
            </ul>
            {!confirmMediaDel ? (
              <button
                type="button"
                onClick={() => setConfirmMediaDel(true)}
                className="rounded-md border border-red-300 bg-white px-2 py-0.5 text-xs text-red-600 transition hover:bg-red-50 dark:border-red-800 dark:bg-transparent dark:text-red-300 dark:hover:bg-red-950/60"
              >
                Xóa {unusedAssets.length} ảnh thừa…
              </button>
            ) : (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={cleaningMedia}
                  onClick={() => void deleteUnusedMedia()}
                  className="rounded-md bg-red-600 px-2.5 py-0.5 text-xs font-medium text-white transition hover:bg-red-700 disabled:opacity-50"
                >
                  {cleaningMedia ? "Đang xóa…" : "Xác nhận xóa vĩnh viễn"}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmMediaDel(false)}
                  className="rounded-md border border-zinc-200 px-2 py-0.5 text-xs dark:border-white/[0.1]"
                >
                  Hủy
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
