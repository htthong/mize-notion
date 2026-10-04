"use client";

import { useEffect, useState } from "react";
import type { PublicSettings } from "@/lib/settings";
import { usePages } from "@/store/usePages";

async function fetchPublic(): Promise<PublicSettings> {
  const r = await fetch("/api/settings");
  if (!r.ok) throw new Error("không tải được cài đặt");
  return (await r.json()) as PublicSettings;
}

export function SettingsDialog({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [keyConfigured, setKeyConfigured] = useState(false);
  const [dataDir, setDataDir] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [browsePath, setBrowsePath] = useState("");
  const [browseParent, setBrowseParent] = useState<string | null>(null);
  const [browseEntries, setBrowseEntries] = useState<{ name: string; hasPages: boolean; hasIndex: boolean }[]>([]);
  const [browseDrives, setBrowseDrives] = useState<string[]>([]);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [mkdirName, setMkdirName] = useState("");
  const [dirStatus, setDirStatus] = useState<string | null>(null);
  const [savedDataDir, setSavedDataDir] = useState("");

  async function loadBrowse(p: string) {
    setBrowseError(null);
    try {
      const r = await fetch(`/api/settings/browse?path=${encodeURIComponent(p)}`);
      const d = (await r.json()) as {
        error?: string;
        path?: string;
        parent?: string | null;
        entries?: { name: string; hasPages: boolean; hasIndex: boolean }[];
        drives?: string[];
      };
      if (!r.ok) throw new Error(d.error ?? "không duyệt được");
      setBrowsePath(d.path ?? "");
      setBrowseParent(d.parent ?? null);
      setBrowseEntries(d.entries ?? []);
      setBrowseDrives(d.drives ?? []);
    } catch (e) {
      setBrowseError(e instanceof Error ? e.message : "không duyệt được");
    }
  }

  async function checkDir(p: string) {
    const t = p.trim();
    if (!t) {
      setDirStatus(null);
      return;
    }
    try {
      const r = await fetch(`/api/settings/browse?path=${encodeURIComponent(t)}`);
      const d = (await r.json()) as { error?: string; entries?: { name: string; hasPages: boolean }[] };
      if (!r.ok) {
        setDirStatus(`⚠ ${d.error ?? "không dùng được"}`);
        return;
      }
      const has = (d.entries ?? []).some((e) => e.name === "pages" && e.hasPages);
      setDirStatus(has ? "✓ thư mục có dữ liệu pages" : "✓ thư mục tồn tại (trống — sẽ tạo pages khi dùng)");
    } catch {
      setDirStatus("⚠ không kiểm tra được");
    }
  }

  async function makeDir() {
    const name = mkdirName.trim();
    if (!name || !browsePath) return;
    setBrowseError(null);
    try {
      const r = await fetch("/api/settings/browse", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "mkdir", path: browsePath, name }),
      });
      const d = (await r.json()) as { error?: string; path?: string };
      if (!r.ok) throw new Error(d.error ?? "tạo thất bại");
      setMkdirName("");
      await loadBrowse(browsePath);
      if (d.path) {
        setDataDir(d.path);
        void checkDir(d.path);
      }
    } catch (e) {
      setBrowseError(e instanceof Error ? e.message : "tạo thất bại");
    }
  }

  useEffect(() => {
    fetchPublic()
      .then((s) => {
        setBaseUrl(s.ai.baseUrl);
        setModel(s.ai.model);
        setKeyConfigured(s.aiKeyConfigured);
        setDataDir(s.dataDir);
        setSavedDataDir(s.dataDir);
        setLoaded(true);
      })
      .catch((e) => setError(e instanceof Error ? e.message : "không tải được cài đặt"));
  }, []);

  async function save(clearKey: boolean) {
    setError(null);
    setSaving(true);
    try {
      const r = await fetch("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ai: {
            baseUrl,
            model,
            // Empty key field = keep existing (placeholder), unless clearing explicitly.
            ...(clearKey ? { apiKey: "" } : apiKey ? { apiKey } : {}),
          },
          dataDir,
        }),
      });
      const d = (await r.json()) as { error?: string };
      if (!r.ok) throw new Error(d.error ?? "lưu thất bại");
      setApiKey("");
      // dataDir đổi → tải lại cây từ thư mục mới ngay, không cần restart dev.
      // Trang đang mở không còn thì về màn hình chào (editor unmount, không mất
      // dữ liệu cũ vì dữ liệu nằm ở thư mục cũ).
      if (dataDir.trim() !== savedDataDir) {
        await usePages.getState().refresh();
        const st = usePages.getState();
        if (st.error) throw new Error(`đã lưu, nhưng không tải được dữ liệu mới: ${st.error}`);
        if (st.currentId && !st.pages[st.currentId]) st.select(null);
        setSavedDataDir(dataDir.trim());
      }
      onSaved();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "lưu thất bại");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-30 flex items-center justify-center bg-black/30" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Cài đặt"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
        }}
        className="mx-4 w-full max-w-md animate-pop-in rounded-2xl border border-neutral-200/80 bg-white p-5 shadow-lift dark:border-neutral-700 dark:bg-neutral-900"
      >
        <h2 className="text-sm font-semibold">Cài đặt</h2>
        {!loaded && !error ? (
          <p className="mt-3 text-xs text-neutral-500">Đang tải…</p>
        ) : (
          <div className="mt-3 flex flex-col gap-3 text-sm">
            <label className="flex flex-col gap-1">
              <span className="text-xs text-neutral-500">Base URL (OpenAI-compatible, trống = mặc định OpenAI)</span>
              <input
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="https://…"
                className="rounded-xl border border-neutral-200 bg-white/80 px-2.5 py-1.5 outline-none transition focus:border-indigo-300 focus:ring-2 focus:ring-indigo-100 dark:border-neutral-700 dark:bg-neutral-900"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs text-neutral-500">Model</span>
              <input
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder="gpt-4o-mini"
                className="rounded-xl border border-neutral-200 bg-white/80 px-2.5 py-1.5 outline-none transition focus:border-indigo-300 focus:ring-2 focus:ring-indigo-100 dark:border-neutral-700 dark:bg-neutral-900"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs text-neutral-500">
                API key {keyConfigured ? "(đã lưu — để trống để giữ nguyên)" : "(chưa có)"}
              </span>
              <input
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={keyConfigured ? "••••••••" : "sk-…"}
                autoComplete="off"
                className="rounded-xl border border-neutral-200 bg-white/80 px-2.5 py-1.5 outline-none transition focus:border-indigo-300 focus:ring-2 focus:ring-indigo-100 dark:border-neutral-700 dark:bg-neutral-900"
              />
            </label>
            <div className="flex flex-col gap-1">
              <span className="text-xs text-neutral-500">
                Thư mục data (trống = thư mục app; đổi là dùng ngay, không cần restart)
              </span>
              <div className="flex gap-1.5">
                <input
                  value={dataDir}
                  onChange={(e) => {
                    setDataDir(e.target.value);
                  }}
                  onBlur={(e) => void checkDir(e.target.value)}
                  placeholder="(mặc định)"
                  className="min-w-0 flex-1 rounded-xl border border-neutral-200 bg-white/80 px-2.5 py-1.5 outline-none transition focus:border-indigo-300 focus:ring-2 focus:ring-indigo-100 dark:border-neutral-700 dark:bg-neutral-900"
                />
                <button
                  type="button"
                  onClick={() => {
                    setBrowsing((v) => !v);
                    if (!browsing) void loadBrowse(dataDir.trim());
                  }}
                  aria-expanded={browsing}
                  className="shrink-0 rounded-xl border border-neutral-200 px-2.5 py-1.5 text-sm shadow-sm transition hover:shadow active:scale-95 dark:border-neutral-700"
                >
                  Duyệt…
                </button>
              </div>
              {dirStatus && <span className="text-xs text-neutral-500">{dirStatus}</span>}
              {browsing && (
                <div className="rounded-xl border border-neutral-200/80 bg-stone-50/60 p-2 dark:border-neutral-700 dark:bg-neutral-900/60">
                  <div className="flex items-center gap-1 text-xs">
                    {browseParent !== null && browsePath ? (
                      <button
                        type="button"
                        onClick={() => void loadBrowse(browseParent ?? "")}
                        className="shrink-0 rounded-lg px-1.5 py-0.5 transition hover:bg-stone-200 active:scale-95 dark:hover:bg-neutral-700"
                      >
                        ↑ Lên
                      </button>
                    ) : null}
                    <span className="min-w-0 flex-1 truncate font-mono" title={browsePath || "(chọn ổ đĩa)"}>
                      {browsePath || "(chọn ổ đĩa)"}
                    </span>
                    {browsePath ? (
                      <button
                        type="button"
                        onClick={() => {
                          setDataDir(browsePath);
                          void checkDir(browsePath);
                          setBrowsing(false);
                        }}
                        className="shrink-0 rounded-lg bg-indigo-500 px-2 py-0.5 text-xs font-medium text-white shadow-sm transition hover:bg-indigo-600 active:scale-95"
                      >
                        Chọn thư mục này
                      </button>
                    ) : null}
                  </div>
                  {!browsePath && browseDrives.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {browseDrives.map((d) => (
                        <button
                          key={d}
                          type="button"
                          onClick={() => void loadBrowse(d)}
                          className="rounded-lg border border-neutral-200 bg-white px-2 py-0.5 font-mono text-xs shadow-sm transition hover:shadow active:scale-95 dark:border-neutral-700 dark:bg-neutral-800"
                        >
                          {d}
                        </button>
                      ))}
                    </div>
                  )}
                  {browsePath ? (
                    <ul className="mt-1.5 max-h-40 overflow-y-auto">
                      {browseEntries.map((e) => {
                        const sep = browsePath.includes("\\") && !browsePath.includes("/") ? "\\" : "/";
                        const next = `${browsePath}${browsePath.endsWith(sep) ? "" : sep}${e.name}`;
                        return (
                          <li key={e.name}>
                            <button
                              type="button"
                              onClick={() => void loadBrowse(next)}
                            className="flex w-full items-center gap-1.5 rounded-lg px-1.5 py-1 text-left text-xs transition hover:bg-stone-200/70 active:scale-[0.99] dark:hover:bg-neutral-700/60"
                          >
                            <span aria-hidden>📁</span>
                            <span className="min-w-0 flex-1 truncate">{e.name}</span>
                            {e.hasPages ? (
                              <span className="shrink-0 rounded-full bg-indigo-100 px-1.5 text-[10px] font-medium text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200">
                                pages
                              </span>
                            ) : null}
                          </button>
                        </li>
                        );
                      })}
                      {browseEntries.length === 0 && (
                        <li className="px-1.5 py-1 text-xs text-neutral-400">Thư mục trống.</li>
                      )}
                    </ul>
                  ) : null}
                  {browsePath ? (
                    <div className="mt-1.5 flex gap-1.5">
                      <input
                        value={mkdirName}
                        onChange={(e) => setMkdirName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void makeDir();
                        }}
                        placeholder="Tên thư mục mới…"
                        aria-label="Tên thư mục mới"
                        className="min-w-0 flex-1 rounded-lg border border-neutral-200 bg-white px-2 py-0.5 text-xs outline-none transition focus:border-indigo-300 focus:ring-2 focus:ring-indigo-100 dark:border-neutral-700 dark:bg-neutral-900"
                      />
                      <button
                        type="button"
                        onClick={() => void makeDir()}
                        disabled={!mkdirName.trim()}
                        className="shrink-0 rounded-lg border border-neutral-200 bg-white px-2 py-0.5 text-xs shadow-sm transition hover:shadow active:scale-95 disabled:opacity-50 dark:border-neutral-700 dark:bg-neutral-800"
                      >
                        Tạo mới
                      </button>
                    </div>
                  ) : null}
                  {browseError && (
                    <p role="alert" className="mt-1.5 text-xs text-red-600">
                      {browseError}
                    </p>
                  )}
                </div>
              )}
            </div>
            {error && (
              <p role="alert" className="rounded-xl border border-red-200 bg-red-50/80 px-2.5 py-1.5 text-xs text-red-700">
                {error}
              </p>
            )}
            <div className="flex justify-end gap-2">
              {keyConfigured && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void save(true)}
                  className="rounded-xl px-3 py-1.5 text-xs text-red-600 transition hover:bg-red-50 active:scale-95 disabled:opacity-50"
                >
                  Xóa key
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                className="rounded-xl border border-neutral-200 px-3 py-1.5 text-sm shadow-sm transition hover:shadow active:scale-95 dark:border-neutral-700"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void save(false)}
                className="rounded-xl bg-indigo-500 px-3 py-1.5 text-sm font-medium text-white shadow-soft transition hover:bg-indigo-600 hover:shadow active:scale-95 disabled:opacity-50"
              >
                {saving ? "Đang lưu…" : "Lưu"}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
