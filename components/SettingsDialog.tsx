"use client";

import { useEffect, useState } from "react";
import {
  ArrowLeft,
  ArrowUp,
  ChevronRight,
  Folder,
  FolderPlus,
  GitBranch,
  HardDrive,
  Monitor,
  Moon,
  RefreshCw,
  Settings,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import type { PublicSettings } from "@/lib/settings";
import { useTheme, type ThemePref } from "@/lib/theme";
import { getMizeClient } from "@/src/client";
import type { GithubRepoSummary } from "@/src/client/MizeClient";
import { usePages } from "@/store/usePages";
import { useSync } from "@/store/useSync";

const AI_PRESETS = [
  { label: "OpenAI", baseUrl: "", model: "gpt-4o-mini" },
  { label: "OpenCode Go", baseUrl: "https://opencode.ai/zen/go/v1", model: "deepseek-v4.1-flash" },
  { label: "OpenCode Zen", baseUrl: "https://opencode.ai/zen/v1", model: "big-pickle" },
  { label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", model: "anthropic/claude-sonnet-4" },
  {
    label: "Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/",
    model: "gemini-2.5-flash",
  },
];

async function fetchPublic(): Promise<PublicSettings> {
  return getMizeClient().getSettings();
}

export function SettingsDialog({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const { pref: themePref, setPref: setThemePref } = useTheme();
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
  const [loadingModels, setLoadingModels] = useState(false);
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [modelsMsg, setModelsMsg] = useState<string | null>(null);
  const [syncSupported] = useState(() => Boolean(getMizeClient().listGithubRepos));
  const [syncEnabled, setSyncEnabled] = useState(false);
  const [syncRepo, setSyncRepo] = useState("");
  const [syncBranch, setSyncBranch] = useState("main");
  const [syncAutoSec, setSyncAutoSec] = useState("45");
  const [ghToken, setGhToken] = useState("");
  const [ghTokenConfigured, setGhTokenConfigured] = useState(false);
  const [clearGhToken, setClearGhToken] = useState(false);
  const [ghRepos, setGhRepos] = useState<GithubRepoSummary[]>([]);
  const [loadingRepos, setLoadingRepos] = useState(false);
  const [verifyingRepo, setVerifyingRepo] = useState(false);
  const [syncMsg, setSyncMsg] = useState<string | null>(null);

  async function loadBrowse(p: string) {
    setBrowseError(null);
    try {
      const d = await getMizeClient().browseDir(p);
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
      const d = await getMizeClient().browseDir(t);
      const has = (d.entries ?? []).some((e) => e.name === "pages" && e.hasPages);
      setDirStatus(has ? "✓ Thư mục có dữ liệu pages" : "✓ Thư mục tồn tại (trống — sẽ tạo pages khi dùng)");
    } catch (e) {
      setDirStatus(`⚠ ${e instanceof Error ? e.message : "Không kiểm tra được"}`);
    }
  }

  async function makeDir() {
    const name = mkdirName.trim();
    if (!name || !browsePath) return;
    setBrowseError(null);
    try {
      const d = await getMizeClient().makeDir(browsePath, name);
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

  async function loadModelsList() {
    setLoadingModels(true);
    setModelsMsg(null);
    try {
      const list = await getMizeClient().listModels({
        baseUrl,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      });
      setAvailableModels(list);
      setModelsMsg(list.length > 0 ? `✓ Đã tải ${list.length} model` : "Endpoint không trả về model nào");
    } catch (e) {
      setModelsMsg(`⚠ ${e instanceof Error ? e.message : "không tải được model"}`);
    } finally {
      setLoadingModels(false);
    }
  }

  async function loadGithubRepos() {
    const fn = getMizeClient().listGithubRepos;
    if (!fn) return;
    setLoadingRepos(true);
    setSyncMsg(null);
    try {
      const repos = await fn(ghToken.trim() || undefined);
      setGhRepos(repos);
      if (repos.length === 0) {
        setSyncMsg("Token hợp lệ nhưng chưa có repo nào (hoặc token chưa được cấp quyền truy cập repo).");
      } else {
        setSyncMsg(`✓ Đã tải ${repos.length} repository`);
      }
    } catch (e) {
      setSyncMsg(`⚠ ${e instanceof Error ? e.message : "Không tải được danh sách repo"}`);
    } finally {
      setLoadingRepos(false);
    }
  }

  async function verifyRepoConnection() {
    const fn = getMizeClient().verifyGithubRepo;
    if (!fn) return;
    if (!syncRepo.trim()) {
      setSyncMsg("⚠ Hãy nhập hoặc chọn repo dạng owner/repo trước.");
      return;
    }
    setVerifyingRepo(true);
    setSyncMsg(null);
    try {
      const res = await fn(syncRepo.trim(), syncBranch.trim() || "main", ghToken.trim() || undefined);
      if (res.isEmpty) {
        setSyncMsg(`✓ ${res.fullName}: Repo trống — sẵn sàng khởi tạo branch "${syncBranch.trim() || res.defaultBranch}" khi sync.`);
      } else if (!res.branchExists) {
        setSyncMsg(`✓ ${res.fullName}: Hợp lệ (nhánh "${syncBranch.trim() || res.defaultBranch}" chưa tồn tại, sẽ tự tạo khi push).`);
      } else {
        setSyncMsg(`✓ ${res.fullName} (${res.private ? "private" : "public"}) kết nối tốt.`);
      }
    } catch (e) {
      setSyncMsg(`⚠ ${e instanceof Error ? e.message : "Kiểm tra kết nối thất bại"}`);
    } finally {
      setVerifyingRepo(false);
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
        if (s.sync) {
          setSyncEnabled(s.sync.enabled);
          setSyncRepo(s.sync.repo);
          setSyncBranch(s.sync.branch || "main");
          setSyncAutoSec(String(s.sync.autoSyncSec || 45));
        }
        if (typeof s.githubTokenConfigured === "boolean") {
          setGhTokenConfigured(s.githubTokenConfigured);
        }
        setLoaded(true);
      })
      .catch((e) => setError(e instanceof Error ? e.message : "không tải được cài đặt"));
  }, []);

  async function save(clearKey: boolean) {
    setError(null);
    setSaving(true);
    try {
      const parsedAutoSec = Math.max(10, Number.parseInt(syncAutoSec, 10) || 45);
      await getMizeClient().saveSettings({
        ai: {
          baseUrl,
          model,
          ...(clearKey ? { apiKey: "" } : apiKey ? { apiKey } : {}),
        },
        dataDir,
        ...(syncSupported
          ? {
              sync: {
                enabled: syncEnabled,
                repo: syncRepo.trim(),
                branch: syncBranch.trim() || "main",
                autoSyncSec: parsedAutoSec,
                ...(clearGhToken
                  ? { githubToken: "" }
                  : ghToken.trim()
                    ? { githubToken: ghToken.trim() }
                    : {}),
              },
            }
          : {}),
      });
      setApiKey("");
      setGhToken("");
      setClearGhToken(false);
      if (dataDir.trim() !== savedDataDir) {
        await usePages.getState().refresh();
        const st = usePages.getState();
        if (st.error) throw new Error(`đã lưu, nhưng không tải được dữ liệu mới: ${st.error}`);
        if (st.currentId && !st.pages[st.currentId]) st.select(null);
        setSavedDataDir(dataDir.trim());
      }
      await useSync.getState().refresh();
      onSaved();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "lưu thất bại");
    } finally {
      setSaving(false);
    }
  }

  const inputCls =
    "rounded-lg border border-zinc-200/90 bg-white px-2.5 py-1.5 text-[13px] text-zinc-900 outline-none transition placeholder:text-zinc-400 focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/15 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:border-indigo-500/60";

  return (
    <div
      className="fixed inset-0 z-30 flex items-center justify-center bg-black/40 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Cài đặt"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
        }}
        className="mx-4 flex max-h-[85vh] w-full max-w-md animate-pop-in flex-col rounded-2xl border border-zinc-200/90 bg-white p-5 shadow-popover dark:border-white/[0.1] dark:bg-[#18181b]"
      >
        <div className="flex items-center justify-between border-b border-zinc-100 pb-3 dark:border-white/[0.07]">
          {browsing ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setBrowsing(false)}
                aria-label="Quay lại cài đặt"
                className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 dark:hover:bg-white/[0.07] dark:hover:text-zinc-100"
              >
                <ArrowLeft className="h-4 w-4" strokeWidth={1.75} />
              </button>
              <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Chọn thư mục data</h2>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <Settings className="h-4 w-4 text-zinc-500 dark:text-zinc-400" strokeWidth={1.75} />
              <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Cài đặt</h2>
            </div>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng"
            className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-white/[0.07] dark:hover:text-zinc-200"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        {!loaded && !error ? (
          <p className="mt-4 text-xs text-zinc-500">Đang tải…</p>
        ) : browsing ? (
          <div className="mt-3 flex min-h-0 flex-col gap-2.5 text-sm">
            <div className="flex items-center gap-1.5 rounded-lg border border-zinc-200/80 bg-zinc-50 px-2.5 py-1.5 dark:border-white/[0.08] dark:bg-white/[0.03]">
              {browseParent !== null && browsePath ? (
                <button
                  type="button"
                  onClick={() => void loadBrowse(browseParent ?? "")}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-zinc-600 transition hover:bg-zinc-200/70 dark:text-zinc-300 dark:hover:bg-white/[0.08]"
                >
                  <ArrowUp className="h-3 w-3" />
                  Lên
                </button>
              ) : null}
              <span className="min-w-0 flex-1 truncate font-mono text-xs text-zinc-700 dark:text-zinc-300" title={browsePath || "Máy tính"}>
                {browsePath || "Máy tính"}
              </span>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              {!browsePath ? (
                <div className="grid grid-cols-3 gap-2">
                  {browseDrives.map((d) => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => void loadBrowse(d)}
                      className="flex flex-col items-center gap-1.5 rounded-xl border border-zinc-200/80 bg-white px-2 py-3 transition hover:border-zinc-300 hover:bg-zinc-50 dark:border-white/[0.08] dark:bg-white/[0.03] dark:hover:bg-white/[0.06]"
                    >
                      <HardDrive className="h-5 w-5 text-zinc-500 dark:text-zinc-400" strokeWidth={1.6} />
                      <span className="font-mono text-xs text-zinc-700 dark:text-zinc-200">{d}</span>
                    </button>
                  ))}
                  {browseDrives.length === 0 && (
                    <p className="col-span-3 text-xs text-zinc-400">Không tìm thấy ổ đĩa.</p>
                  )}
                </div>
              ) : (
                <ul className="flex flex-col gap-0.5">
                  {browseEntries.map((e) => {
                    const sep = browsePath.includes("\\") && !browsePath.includes("/") ? "\\" : "/";
                    const next = `${browsePath}${browsePath.endsWith(sep) ? "" : sep}${e.name}`;
                    return (
                      <li key={e.name}>
                        <button
                          type="button"
                          onClick={() => void loadBrowse(next)}
                          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] transition hover:bg-zinc-100 dark:hover:bg-white/[0.06]"
                        >
                          <Folder className="h-4 w-4 shrink-0 text-zinc-400" strokeWidth={1.75} />
                          <span className="min-w-0 flex-1 truncate text-zinc-800 dark:text-zinc-200">{e.name}</span>
                          {e.hasPages ? (
                            <span className="shrink-0 rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300">
                              pages
                            </span>
                          ) : null}
                          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-300 dark:text-zinc-600" />
                        </button>
                      </li>
                    );
                  })}
                  {browseEntries.length === 0 && (
                    <li className="px-2 py-4 text-center text-xs text-zinc-400">Thư mục trống.</li>
                  )}
                </ul>
              )}
            </div>
            {browseError && (
              <p role="alert" className="text-xs text-red-600 dark:text-red-400">
                {browseError}
              </p>
            )}
            {browsePath ? (
              <div className="flex gap-1.5">
                <input
                  value={mkdirName}
                  onChange={(e) => setMkdirName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void makeDir();
                  }}
                  placeholder="Tên thư mục mới…"
                  aria-label="Tên thư mục mới"
                  className={`min-w-0 flex-1 ${inputCls}`}
                />
                <button
                  type="button"
                  onClick={() => void makeDir()}
                  disabled={!mkdirName.trim()}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-40 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200"
                >
                  <FolderPlus className="h-3.5 w-3.5" strokeWidth={1.75} />
                  Tạo mới
                </button>
              </div>
            ) : null}
            <div className="flex shrink-0 justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setBrowsing(false)}
                className="rounded-lg border border-zinc-200 px-3 py-1.5 text-[13px] font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-white/[0.1] dark:text-zinc-200 dark:hover:bg-white/[0.06]"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={!browsePath}
                onClick={() => {
                  setDataDir(browsePath);
                  void checkDir(browsePath);
                  setBrowsing(false);
                }}
                className="rounded-lg bg-zinc-900 px-3 py-1.5 text-[13px] font-medium text-white transition hover:bg-zinc-800 disabled:opacity-40 dark:bg-indigo-500 dark:hover:bg-indigo-400"
              >
                Chọn thư mục này
              </button>
            </div>
          </div>
        ) : (
          <div className="mt-3 flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto pr-0.5 text-sm">
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <p className="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">Trợ lý AI</p>
              </div>
              <div className="flex flex-wrap gap-1" role="group" aria-label="Chọn nhanh provider">
                {AI_PRESETS.map((preset) => {
                  const active = baseUrl.trim() === preset.baseUrl;
                  return (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() => {
                        setBaseUrl(preset.baseUrl);
                        setModel(preset.model);
                        setAvailableModels([]);
                        setModelsMsg(null);
                      }}
                      className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition ${
                        active
                          ? "border-indigo-400 bg-indigo-50 text-indigo-700 dark:border-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-200"
                          : "border-zinc-200/90 bg-white text-zinc-600 hover:bg-zinc-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
                      }`}
                    >
                      {preset.label}
                    </button>
                  );
                })}
              </div>
              <label className="flex flex-col gap-1">
                <span className="text-xs text-zinc-500 dark:text-zinc-400">
                  Base URL (OpenAI-compatible, trống = mặc định OpenAI)
                </span>
                <input
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="https://…"
                  className={inputCls}
                />
              </label>
              {/opencode\.ai\/zen\/go(?:\/|$)/i.test(baseUrl.trim()) && (
                <p className="rounded-lg border border-amber-200 bg-amber-50/80 px-2.5 py-1.5 text-[11px] leading-relaxed text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
                  Lưu ý: Gói OpenCode Go được thiết kế cho coding agent (không phải API đa dụng). Hãy kiểm tra điều
                  khoản tại{" "}
                  <a
                    href="https://opencode.ai/v2/docs/console/go/#where-can-i-use-it"
                    target="_blank"
                    rel="noreferrer"
                    className="underline underline-offset-2 hover:text-amber-950 dark:hover:text-amber-100"
                  >
                    opencode.ai/v2/docs/console/go
                  </a>{" "}
                  hoặc chọn <strong>OpenCode Zen</strong> để dùng theo token không giới hạn client.
                </p>
              )}
              <div className="flex flex-col gap-1">
                <span className="text-xs text-zinc-500 dark:text-zinc-400">Model</span>
                <div className="flex gap-1.5">
                  <input
                    value={model}
                    list="mize-models-list"
                    onChange={(e) => setModel(e.target.value)}
                    placeholder="gpt-4o-mini"
                    aria-label="Model"
                    className={`min-w-0 flex-1 ${inputCls}`}
                  />
                  <button
                    type="button"
                    disabled={loadingModels}
                    onClick={() => void loadModelsList()}
                    className="shrink-0 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
                  >
                    {loadingModels ? "Đang tải…" : "Tải model"}
                  </button>
                </div>
                <datalist id="mize-models-list">
                  {availableModels.map((m) => (
                    <option key={m} value={m} />
                  ))}
                </datalist>
                {availableModels.length > 0 && (
                  <select
                    aria-label="Chọn nhanh từ danh sách model đã tải"
                    value={availableModels.includes(model) ? model : ""}
                    onChange={(e) => {
                      if (e.target.value) setModel(e.target.value);
                    }}
                    className={inputCls}
                  >
                    <option value="">Chọn từ {availableModels.length} model đã tải…</option>
                    {availableModels.map((m) => (
                      <option key={m} value={m} className="dark:bg-zinc-900">
                        {m}
                      </option>
                    ))}
                  </select>
                )}
                {modelsMsg && <span className="text-xs text-zinc-500 dark:text-zinc-400">{modelsMsg}</span>}
              </div>
              <label className="flex flex-col gap-1">
                <span className="text-xs text-zinc-500 dark:text-zinc-400">
                  API key {keyConfigured ? "(đã lưu — để trống để giữ nguyên)" : "(chưa có)"}
                </span>
                <input
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={keyConfigured ? "••••••••" : "sk-…"}
                  autoComplete="off"
                  className={inputCls}
                />
              </label>
            </div>

            <div className="space-y-1.5 border-t border-zinc-100 pt-3 dark:border-white/[0.07]">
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
                    setBrowsing(true);
                    void loadBrowse(dataDir.trim());
                  }}
                  className="shrink-0 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
                >
                  Duyệt…
                </button>
              </div>
              {dirStatus && <span className="block text-xs text-zinc-500 dark:text-zinc-400">{dirStatus}</span>}
            </div>

            {syncSupported && (
              <div className="space-y-2 border-t border-zinc-100 pt-3 dark:border-white/[0.07]">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5">
                    <GitBranch className="h-3.5 w-3.5 text-zinc-500 dark:text-zinc-400" strokeWidth={1.75} />
                    <p className="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
                      Đồng bộ GitHub
                    </p>
                  </div>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-zinc-600 dark:text-zinc-300">
                    <input
                      type="checkbox"
                      checked={syncEnabled}
                      onChange={(e) => setSyncEnabled(e.target.checked)}
                      className="rounded border-zinc-300 text-indigo-600 focus:ring-indigo-500"
                    />
                    <span>Bật sync</span>
                  </label>
                </div>

                <label className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs text-zinc-500 dark:text-zinc-400">
                      GitHub Token{" "}
                      {clearGhToken
                        ? "(sẽ xóa khi Lưu)"
                        : ghTokenConfigured
                          ? "(đã lưu trong Keychain — để trống để giữ)"
                          : "(Fine-grained PAT: Contents R/W)"}
                    </span>
                    {ghTokenConfigured && !clearGhToken && (
                      <button
                        type="button"
                        onClick={() => {
                          setClearGhToken(true);
                          setGhToken("");
                        }}
                        className="text-[11px] text-rose-600 hover:underline dark:text-rose-400"
                      >
                        Xóa token
                      </button>
                    )}
                  </div>
                  <input
                    type="password"
                    value={ghToken}
                    onChange={(e) => {
                      setGhToken(e.target.value);
                      if (clearGhToken) setClearGhToken(false);
                    }}
                    placeholder={ghTokenConfigured && !clearGhToken ? "••••••••" : "github_pat_…"}
                    autoComplete="off"
                    className={inputCls}
                  />
                </label>

                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs text-zinc-500 dark:text-zinc-400">Repository (owner/repo)</span>
                    <button
                      type="button"
                      disabled={loadingRepos}
                      onClick={() => void loadGithubRepos()}
                      className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 py-0.5 text-[11.5px] font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
                    >
                      <RefreshCw className={`h-3 w-3 ${loadingRepos ? "animate-spin" : ""}`} />
                      {loadingRepos ? "Đang tải…" : "Tải danh sách repo"}
                    </button>
                  </div>
                  <input
                    value={syncRepo}
                    onChange={(e) => setSyncRepo(e.target.value)}
                    placeholder="username/mize-notes"
                    className={inputCls}
                  />
                  {ghRepos.length > 0 && (
                    <select
                      aria-label="Chọn repository GitHub"
                      value={ghRepos.some((r) => r.fullName === syncRepo) ? syncRepo : ""}
                      onChange={(e) => {
                        const chosen = ghRepos.find((r) => r.fullName === e.target.value);
                        if (chosen) {
                          setSyncRepo(chosen.fullName);
                          if (chosen.defaultBranch) setSyncBranch(chosen.defaultBranch);
                        }
                      }}
                      className={inputCls}
                    >
                      <option value="">Chọn từ {ghRepos.length} repo…</option>
                      {ghRepos.map((r) => (
                        <option key={r.fullName} value={r.fullName} className="dark:bg-zinc-900">
                          {r.fullName} ({r.private ? "private" : "public"}
                          {r.permissionsPush ? "" : " · chỉ đọc"})
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-zinc-500 dark:text-zinc-400">Branch</span>
                    <input
                      value={syncBranch}
                      onChange={(e) => setSyncBranch(e.target.value)}
                      placeholder="main"
                      className={inputCls}
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-zinc-500 dark:text-zinc-400">Auto-sync (giây)</span>
                    <input
                      type="number"
                      min={10}
                      value={syncAutoSec}
                      onChange={(e) => setSyncAutoSec(e.target.value)}
                      className={inputCls}
                    />
                  </label>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={verifyingRepo}
                    onClick={() => void verifyRepoConnection()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
                  >
                    {verifyingRepo ? "Đang kiểm tra…" : "Kiểm tra kết nối"}
                  </button>
                </div>
                {syncMsg && <p className="text-xs text-zinc-600 dark:text-zinc-300">{syncMsg}</p>}
              </div>
            )}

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
              </div>
              {rebuildMsg && <p className="text-xs text-zinc-600 dark:text-zinc-300">{rebuildMsg}</p>}
              {mediaMsg && <p className="text-xs text-zinc-600 dark:text-zinc-300">{mediaMsg}</p>}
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

            {error && (
              <p role="alert" className="rounded-lg border border-red-200 bg-red-50/80 px-2.5 py-1.5 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
                {error}
              </p>
            )}

            <div className="flex shrink-0 justify-end gap-2 border-t border-zinc-100 pt-3 dark:border-white/[0.07]">
              {keyConfigured && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void save(true)}
                  className="mr-auto rounded-lg px-2.5 py-1.5 text-xs text-red-600 transition hover:bg-red-50 disabled:opacity-50 dark:text-red-400 dark:hover:bg-red-950/50"
                >
                  Xóa key
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-zinc-200 px-3 py-1.5 text-[13px] font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-white/[0.1] dark:text-zinc-200 dark:hover:bg-white/[0.06]"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void save(false)}
                className="rounded-lg bg-zinc-900 px-3.5 py-1.5 text-[13px] font-medium text-white transition hover:bg-zinc-800 disabled:opacity-50 dark:bg-indigo-500 dark:hover:bg-indigo-400"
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
