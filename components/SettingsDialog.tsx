"use client";

import { useEffect, useState } from "react";
import type { PublicSettings } from "@/lib/settings";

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

  useEffect(() => {
    fetchPublic()
      .then((s) => {
        setBaseUrl(s.ai.baseUrl);
        setModel(s.ai.model);
        setKeyConfigured(s.aiKeyConfigured);
        setDataDir(s.dataDir);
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
            <label className="flex flex-col gap-1">
              <span className="text-xs text-neutral-500">
                Thư mục data (trống = thư mục app; cần restart dev server sau khi đổi)
              </span>
              <input
                value={dataDir}
                onChange={(e) => setDataDir(e.target.value)}
                placeholder="(mặc định)"
                className="rounded-xl border border-neutral-200 bg-white/80 px-2.5 py-1.5 outline-none transition focus:border-indigo-300 focus:ring-2 focus:ring-indigo-100 dark:border-neutral-700 dark:bg-neutral-900"
              />
            </label>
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
