"use client";

import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowUp,
  ChevronRight,
  Folder,
  FolderPlus,
  GitBranch,
  HardDrive,
  Settings,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import {
  BACK_PRIORITY,
  ESCAPE_PRIORITY,
  registerBackHandler,
  registerEscapeHandler,
} from "@/lib/mobile/backStack";
import { usePageWidth } from "@/lib/page-width";
import { useTheme } from "@/lib/theme";
import {
  getMizeClient,
  getWebRuntimeBridge,
  type PublicSettings,
  type SettingsPatch,
} from "@/src/client";
import { useNotifications } from "@/store/useNotifications";
import { usePages } from "@/store/usePages";
import { useSync } from "@/store/useSync";
import { AiSettingsTab } from "./settings/AiSettingsTab";
import { GeneralSettingsTab } from "./settings/GeneralSettingsTab";
import { GithubSettingsTab } from "./settings/GithubSettingsTab";

export type SettingsTab = "general" | "ai" | "github";

export function persistNotificationSettingsPatch(
  patch: NonNullable<SettingsPatch["notifications"]>
): void {
  if (typeof patch.soundEnabled === "boolean") {
    useNotifications.getState().setSoundEnabled(patch.soundEnabled);
  }
  void getMizeClient()
    .saveSettings({ notifications: patch })
    .catch((err) => {
      console.warn("[SettingsDialog] Failed persisting notification settings:", err);
    });
}

export function persistNotificationSoundSetting(next: boolean): void {
  persistNotificationSettingsPatch({ soundEnabled: next });
}

export function shouldCloseSettingsOnEscape(key: string): boolean {
  return key === "Escape";
}

export function buildSettingsSavePatch({
  baseUrl,
  model,
  apiKey,
  clearAiKey,
  dataDir,
  soundEnabled,
  osEnabled,
  minimizeToTray,
  syncSupported,
  syncEnabled,
  syncRepo,
  syncBranch,
  syncAutoSec,
  oauthClientId,
  wifiOnlyMedia,
  biometricLock,
}: {
  baseUrl: string;
  model: string;
  apiKey: string;
  clearAiKey: boolean;
  dataDir: string;
  soundEnabled: boolean;
  osEnabled?: boolean;
  minimizeToTray?: boolean;
  syncSupported: boolean;
  syncEnabled: boolean;
  syncRepo: string;
  syncBranch: string;
  syncAutoSec: string;
  oauthClientId: string;
  wifiOnlyMedia?: boolean;
  biometricLock?: boolean;
}): SettingsPatch {
  const parsedAutoSec = Math.max(10, Number.parseInt(syncAutoSec, 10) || 45);
  return {
    ai: {
      baseUrl,
      model,
      ...(clearAiKey ? { apiKey: "" } : apiKey ? { apiKey } : {}),
    },
    dataDir,
    notifications: {
      soundEnabled,
      ...(osEnabled !== undefined ? { osEnabled } : {}),
      ...(minimizeToTray !== undefined ? { minimizeToTray } : {}),
    },
    ...(syncSupported
      ? {
          sync: {
            enabled: syncEnabled,
            repo: syncRepo.trim(),
            branch: syncBranch.trim() || "main",
            autoSyncSec: parsedAutoSec,
            oauthClientId: oauthClientId.trim(),
            ...(wifiOnlyMedia !== undefined ? { wifiOnlyMedia } : {}),
          },
        }
      : {}),
    ...(biometricLock !== undefined ? { mobile: { biometricLock } } : {}),
  };
}

async function fetchPublic(): Promise<PublicSettings> {
  return getMizeClient().getSettings();
}

export function SettingsDialog({
  onClose,
  onSaved,
  initialTab = "general",
}: {
  onClose: () => void;
  onSaved: () => void;
  initialTab?: SettingsTab;
}) {
  const { pref: themePref, setPref: setThemePref } = useTheme();
  const { pref: pageWidthPref, setPref: setPageWidthPref } = usePageWidth();
  const [syncSupported] = useState(
    () =>
      Boolean(getMizeClient().listGithubRepos) &&
      getWebRuntimeBridge()?.getSnapshot().authMode !== "guest"
  );
  const [activeTab, setActiveTab] = useState<SettingsTab>(() =>
    initialTab === "github" &&
    (!getMizeClient().listGithubRepos || getWebRuntimeBridge()?.getSnapshot().authMode === "guest")
      ? "general"
      : initialTab
  );

  // AI settings state
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [keyConfigured, setKeyConfigured] = useState(false);

  // General / Storage settings state
  const [dataDir, setDataDir] = useState("");
  const [savedDataDir, setSavedDataDir] = useState("");
  const [dirStatus, setDirStatus] = useState<string | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const [browsePath, setBrowsePath] = useState("");
  const [browseParent, setBrowseParent] = useState<string | null>(null);
  const [browseEntries, setBrowseEntries] = useState<
    { name: string; hasPages: boolean; hasIndex: boolean }[]
  >([]);
  const [browseDrives, setBrowseDrives] = useState<string[]>([]);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [mkdirName, setMkdirName] = useState("");

  // GitHub Sync settings state
  const [syncEnabled, setSyncEnabled] = useState(false);
  const [syncRepo, setSyncRepo] = useState("");
  const [syncBranch, setSyncBranch] = useState("main");
  const [syncAutoSec, setSyncAutoSec] = useState("45");
  const [oauthClientId, setOauthClientId] = useState("");
  const [wifiOnlyMedia, setWifiOnlyMedia] = useState(false);
  const [ghTokenConfigured, setGhTokenConfigured] = useState(false);

  // Notifications & Mobile settings state
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [osEnabled, setOsEnabled] = useState(true);
  const [minimizeToTray, setMinimizeToTray] = useState(false);
  const [biometricLock, setBiometricLock] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [loaded, setLoaded] = useState(false);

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
      setDirStatus(
        has ? "✓ Thư mục có dữ liệu pages" : "✓ Thư mục tồn tại (trống — sẽ tạo pages khi dùng)"
      );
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
          setOauthClientId(s.sync.oauthClientId ?? "");
          setWifiOnlyMedia(Boolean(s.sync.wifiOnlyMedia));
        }
        setBiometricLock(Boolean(s.mobile?.biometricLock));
        if (typeof s.githubTokenConfigured === "boolean") {
          setGhTokenConfigured(s.githubTokenConfigured);
        }
        const initialSound = s.notifications?.soundEnabled ?? true;
        setSoundEnabled(initialSound);
        setOsEnabled(s.notifications?.osEnabled ?? true);
        setMinimizeToTray(s.notifications?.minimizeToTray ?? false);
        useNotifications.getState().setSoundEnabled(initialSound);
        setLoaded(true);
      })
      .catch((e) => setError(e instanceof Error ? e.message : "không tải được cài đặt"));
  }, []);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const savingRef = useRef(saving);
  savingRef.current = saving;
  const browsingRef = useRef(browsing);
  browsingRef.current = browsing;

  const handleClose = () => {
    if (!savingRef.current) onCloseRef.current();
  };

  useEffect(() => {
    const dismissTopLayer = () => {
      if (savingRef.current) return true;
      if (browsingRef.current) {
        setBrowsing(false);
        return true;
      }
      onCloseRef.current();
      return true;
    };
    const unregEsc = registerEscapeHandler(ESCAPE_PRIORITY.MODAL, dismissTopLayer);
    const unregBack = registerBackHandler(BACK_PRIORITY.MODAL, dismissTopLayer);
    return () => {
      unregEsc();
      unregBack();
    };
  }, []);

  function handleToggleSound(next: boolean) {
    setSoundEnabled(next);
    persistNotificationSoundSetting(next);
  }

  function handleToggleOsEnabled(next: boolean) {
    setOsEnabled(next);
    persistNotificationSettingsPatch({ osEnabled: next });
  }

  function handleToggleMinimizeToTray(next: boolean) {
    setMinimizeToTray(next);
    persistNotificationSettingsPatch({ minimizeToTray: next });
  }

  function handleToggleBiometricLock(next: boolean) {
    setBiometricLock(next);
    void getMizeClient()
      .saveSettings({ mobile: { biometricLock: next } })
      .catch((e) => {
        setBiometricLock(!next);
        setError(e instanceof Error ? e.message : "Không lưu được khóa sinh trắc học.");
      });
  }

  async function save(clearAiKey: boolean) {
    if (saving || !loaded) return;
    setError(null);
    setSaving(true);
    try {
      await getMizeClient().saveSettings(
        buildSettingsSavePatch({
          baseUrl,
          model,
          apiKey,
          clearAiKey,
          dataDir,
          soundEnabled,
          osEnabled,
          minimizeToTray,
          syncSupported,
          syncEnabled,
          syncRepo,
          syncBranch,
          syncAutoSec,
          oauthClientId,
          wifiOnlyMedia,
          biometricLock,
        })
      );
      setApiKey("");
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
    "rounded-lg border border-zinc-200/90 bg-white px-2.5 py-1.5 text-base text-zinc-900 outline-none transition placeholder:text-zinc-400 focus:border-zinc-400 focus:ring-2 focus:ring-zinc-900/10 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:border-white/30 sm:text-[13px]";

  const tabs: { id: SettingsTab; label: string; Icon: typeof Settings }[] = [
    { id: "general", label: "Chung", Icon: SlidersHorizontal },
    { id: "ai", label: "AI", Icon: Sparkles },
    ...(syncSupported ? [{ id: "github" as SettingsTab, label: "GitHub", Icon: GitBranch }] : []),
  ];

  return (
    <div
      className="fixed inset-0 z-30 flex items-center justify-center bg-black/40 p-0 backdrop-blur-[2px] sm:p-4"
      onClick={handleClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Cài đặt"
        onClick={(e) => e.stopPropagation()}
        className="safe-pt safe-pb safe-px flex h-dvh w-full max-w-none animate-pop-in flex-col rounded-none border border-zinc-200/90 bg-white shadow-popover dark:border-white/[0.1] dark:bg-[#18181b] sm:h-auto sm:max-h-[86dvh] sm:max-w-lg sm:rounded-2xl"
      >
        <div className="flex min-h-0 flex-1 flex-col p-4 sm:p-5">
        <div className="flex items-center justify-between border-b border-zinc-100 pb-3 dark:border-white/[0.07]">
          {browsing ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={() => setBrowsing(false)}
                aria-label="Quay lại cài đặt"
                className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-50 dark:hover:bg-white/[0.07] dark:hover:text-zinc-100"
              >
                <ArrowLeft className="h-4 w-4" strokeWidth={1.75} />
              </button>
              <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                Chọn thư mục data
              </h2>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={handleClose}
                aria-label="Quay lại"
                className="flex h-9 w-9 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-50 dark:hover:bg-white/[0.07] dark:hover:text-zinc-100 sm:hidden"
              >
                <ArrowLeft className="h-4 w-4" strokeWidth={1.75} />
              </button>
              <Settings className="hidden h-4 w-4 text-zinc-500 dark:text-zinc-400 sm:block" strokeWidth={1.75} />
              <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Cài đặt</h2>
            </div>
          )}
          <button
            type="button"
            disabled={saving}
            onClick={handleClose}
            aria-label="Đóng"
            className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 disabled:opacity-50 dark:hover:bg-white/[0.07] dark:hover:text-zinc-200"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        {!loaded && !error ? (
          <p className="mt-4 flex-1 text-xs text-zinc-500">Đang tải…</p>
        ) : browsing ? (
          <div className="mt-3 flex min-h-0 flex-1 flex-col gap-2.5 text-sm">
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
              <span
                className="min-w-0 flex-1 truncate font-mono text-xs text-zinc-700 dark:text-zinc-300"
                title={browsePath || "Máy tính"}
              >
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
                          <span className="min-w-0 flex-1 truncate text-zinc-800 dark:text-zinc-200">
                            {e.name}
                          </span>
                          {e.hasPages ? (
                            <span className="shrink-0 rounded bg-zinc-100 px-1.5 py-0.5 text-[10px] font-medium text-zinc-700 dark:bg-white/[0.08] dark:text-zinc-300">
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
                className="rounded-lg bg-zinc-900 px-3 py-1.5 text-[13px] font-medium text-white transition hover:bg-zinc-800 disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
              >
                Chọn thư mục này
              </button>
            </div>
          </div>
        ) : (
          <div className="mt-3 flex min-h-0 flex-1 flex-col gap-3">
            {/* Tab Bar */}
            <div
              role="tablist"
              aria-label="Nhóm cài đặt"
              className="grid shrink-0 gap-1 rounded-xl border border-zinc-200/80 bg-zinc-100/80 p-1 dark:border-white/[0.08] dark:bg-white/[0.03]"
              style={{ gridTemplateColumns: `repeat(${tabs.length}, minmax(0, 1fr))` }}
            >
              {tabs.map(({ id, label, Icon }) => {
                const selected = activeTab === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => setActiveTab(id)}
                    className={`flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                      selected
                        ? "bg-white text-zinc-900 ring-1 ring-zinc-200/80 dark:bg-white/[0.1] dark:text-zinc-100 dark:ring-white/[0.12]"
                        : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" strokeWidth={1.75} />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto pr-1">
              {activeTab === "general" && (
                <GeneralSettingsTab
                  dataDir={dataDir}
                  setDataDir={setDataDir}
                  dirStatus={dirStatus}
                  checkDir={checkDir}
                  onStartBrowse={() => {
                    setBrowsing(true);
                    void loadBrowse(dataDir.trim());
                  }}
                  themePref={themePref}
                  setThemePref={setThemePref}
                  pageWidthPref={pageWidthPref}
                  setPageWidthPref={setPageWidthPref}
                  soundEnabled={soundEnabled}
                  onToggleSoundEnabled={handleToggleSound}
                  osEnabled={osEnabled}
                  onToggleOsEnabled={handleToggleOsEnabled}
                  minimizeToTray={minimizeToTray}
                  onToggleMinimizeToTray={handleToggleMinimizeToTray}
                  biometricLock={biometricLock}
                  onToggleBiometricLock={handleToggleBiometricLock}
                  inputCls={inputCls}
                />
              )}

              {activeTab === "ai" && (
                <AiSettingsTab
                  baseUrl={baseUrl}
                  setBaseUrl={setBaseUrl}
                  model={model}
                  setModel={setModel}
                  apiKey={apiKey}
                  setApiKey={setApiKey}
                  keyConfigured={keyConfigured}
                  onDeleteKey={() => void save(true)}
                  saving={saving}
                  inputCls={inputCls}
                />
              )}

              {activeTab === "github" && syncSupported && (
                <GithubSettingsTab
                  syncEnabled={syncEnabled}
                  setSyncEnabled={setSyncEnabled}
                  syncRepo={syncRepo}
                  setSyncRepo={setSyncRepo}
                  syncBranch={syncBranch}
                  setSyncBranch={setSyncBranch}
                  syncAutoSec={syncAutoSec}
                  setSyncAutoSec={setSyncAutoSec}
                  oauthClientId={oauthClientId}
                  setOauthClientId={setOauthClientId}
                  wifiOnlyMedia={wifiOnlyMedia}
                  setWifiOnlyMedia={setWifiOnlyMedia}
                  tokenConfigured={ghTokenConfigured}
                  setTokenConfigured={setGhTokenConfigured}
                  inputCls={inputCls}
                />
              )}
            </div>

            {error && (
              <p
                role="alert"
                className="rounded-lg border border-red-200 bg-red-50/80 px-2.5 py-1.5 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
              >
                {error}
              </p>
            )}

            <div className="flex shrink-0 justify-end gap-2 border-t border-zinc-100 pt-3 dark:border-white/[0.07]">
              <button
                type="button"
                disabled={saving}
                onClick={handleClose}
                className="rounded-lg border border-zinc-200 px-3 py-1.5 text-[13px] font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:text-zinc-200 dark:hover:bg-white/[0.06]"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={saving || !loaded}
                onClick={() => void save(false)}
                className="rounded-lg bg-zinc-900 px-3.5 py-1.5 text-[13px] font-medium text-white transition hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
              >
                {saving ? "Đang lưu…" : "Lưu"}
              </button>
            </div>
          </div>
        )}
        </div>
      </div>
    </div>
  );
}
