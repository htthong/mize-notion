"use client";

import { useEffect, useRef, useState } from "react";
import {
  Check,
  Copy,
  ExternalLink,
  FolderPlus,
  GitBranch,
  LogIn,
  LogOut,
  RefreshCw,
} from "lucide-react";
import {
  getMizeClient,
  getPlatformCapabilities,
  getWebRuntimeBridge,
  type WebLogoutSummary,
} from "@/src/client";
import type {
  DeviceFlowStart,
  GithubRepoSummary,
  GithubUserProfile,
} from "@/src/client/MizeClient";
import { useSync } from "@/store/useSync";
import { WebLogoutConfirmModal } from "./WebLogoutConfirmModal";

interface GithubSettingsTabProps {
  syncEnabled: boolean;
  setSyncEnabled: (v: boolean) => void;
  syncRepo: string;
  setSyncRepo: (v: string) => void;
  syncBranch: string;
  setSyncBranch: (v: string) => void;
  syncAutoSec: string;
  setSyncAutoSec: (v: string) => void;
  oauthClientId: string;
  setOauthClientId: (v: string) => void;
  wifiOnlyMedia?: boolean;
  setWifiOnlyMedia?: (v: boolean) => void;
  tokenConfigured: boolean;
  setTokenConfigured: (v: boolean) => void;
  inputCls: string;
}

const GITHUB_TOKEN_CREATE_URL =
  "https://github.com/settings/tokens/new?description=Mize-Notion&scopes=repo";
const GITHUB_DEV_SETTINGS_URL = "https://github.com/settings/developers";

function errorMessage(e: unknown, fallback: string): string {
  if (e instanceof Error && e.message.trim()) return e.message;
  if (typeof e === "string" && e.trim()) return e;
  return fallback;
}

export function GithubSettingsTab({
  syncEnabled,
  setSyncEnabled,
  syncRepo,
  setSyncRepo,
  syncBranch,
  setSyncBranch,
  syncAutoSec,
  setSyncAutoSec,
  oauthClientId,
  setOauthClientId,
  wifiOnlyMedia = false,
  setWifiOnlyMedia,
  tokenConfigured,
  setTokenConfigured,
  inputCls,
}: GithubSettingsTabProps) {
  const caps = getPlatformCapabilities();
  const webBridge = getWebRuntimeBridge();
  const webSnap = webBridge?.getSnapshot() ?? null;
  const syncBusy = useSync((s) => s.busy);
  const [ghUser, setGhUser] = useState<GithubUserProfile | null>(() => webSnap?.user ?? null);
  const [loadingUser, setLoadingUser] = useState(false);
  const [tokenInput, setTokenInput] = useState("");
  const [loggingInToken, setLoggingInToken] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [webLogoutSummary, setWebLogoutSummary] = useState<WebLogoutSummary | null>(null);
  const [webLogoutKeepCache, setWebLogoutKeepCache] = useState(false);
  const [webLogoutError, setWebLogoutError] = useState<string | null>(null);

  const [showOAuthSetup, setShowOAuthSetup] = useState(false);
  const [deviceFlow, setDeviceFlow] = useState<DeviceFlowStart | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [oauthStatus, setOauthStatus] = useState<string | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const cancelledRef = useRef(false);

  const [ghRepos, setGhRepos] = useState<GithubRepoSummary[]>(() => webSnap?.repos ?? []);
  const [loadingRepos, setLoadingRepos] = useState(false);
  const [verifyingRepo, setVerifyingRepo] = useState(false);
  const [showCreateRepo, setShowCreateRepo] = useState(false);
  const [newRepoName, setNewRepoName] = useState("mize-notes");
  const [newRepoPrivate, setNewRepoPrivate] = useState(true);
  const [creatingRepo, setCreatingRepo] = useState(false);

  const [authMsg, setAuthMsg] = useState<string | null>(null);
  const [syncMsg, setSyncMsg] = useState<string | null>(null);

  function stopDevicePolling() {
    cancelledRef.current = true;
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    setDeviceFlow(null);
    setOauthStatus(null);
  }

  useEffect(() => {
    cancelledRef.current = false;
    return () => {
      cancelledRef.current = true;
      if (pollTimerRef.current !== null) {
        window.clearTimeout(pollTimerRef.current);
      }
    };
  }, []);

  async function refreshUserAndRepos() {
    const client = getMizeClient();
    if (!client.getGithubUser) return;
    setLoadingUser(true);
    try {
      const user = await client.getGithubUser();
      setGhUser(user);
      setTokenConfigured(Boolean(user));
      if (user && client.listGithubRepos) {
        try {
          const repos = await client.listGithubRepos();
          setGhRepos(repos);
        } catch (repoErr) {
          console.warn("[GithubSettingsTab] Failed fetching GitHub repos:", repoErr);
          setSyncMsg(
            repoErr instanceof Error
              ? `⚠ ${repoErr.message}`
              : "⚠ Không tải được danh sách repository GitHub."
          );
        }
      }
    } catch (err) {
      console.warn("[GithubSettingsTab] Failed fetching GitHub profile:", err);
      setGhUser(null);
      if (tokenConfigured) {
        setAuthMsg(
          err instanceof Error
            ? `⚠ ${err.message}`
            : "⚠ Không kiểm tra được tài khoản GitHub (kiểm tra mạng hoặc token)."
        );
      }
    } finally {
      setLoadingUser(false);
    }
  }

  useEffect(() => {
    if (tokenConfigured) {
      void refreshUserAndRepos();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function openUrl(url: string) {
    try {
      const fn = getMizeClient().openExternalUrl;
      if (fn) {
        await fn(url);
      } else {
        window.open(url, "_blank", "noopener,noreferrer");
      }
    } catch (err) {
      console.warn("[GithubSettingsTab] Failed opening external URL:", err);
      setAuthMsg("Không thể mở trình duyệt ngoài cho liên kết GitHub.");
    }
  }

  async function loadGithubRepos() {
    const fn = getMizeClient().listGithubRepos;
    if (!fn) return;
    setLoadingRepos(true);
    setSyncMsg(null);
    try {
      const repos = await fn();
      setGhRepos(repos);
      setSyncMsg(
        repos.length === 0
          ? "Tài khoản chưa có repo nào — bạn có thể bấm “+ Tạo repo mới” ngay bên dưới."
          : `✓ Đã tải ${repos.length} repository`
      );
    } catch (e) {
      setSyncMsg(`⚠ ${e instanceof Error ? e.message : "Không tải được danh sách repo"}`);
    } finally {
      setLoadingRepos(false);
    }
  }

  async function handleTokenLogin() {
    const client = getMizeClient();
    if (!client.loginGithubWithToken) return;
    const tok = tokenInput.trim();
    if (!tok) {
      setAuthMsg("⚠ Hãy dán GitHub token trước.");
      return;
    }
    setLoggingInToken(true);
    setAuthMsg(null);
    try {
      const user = await client.loginGithubWithToken(tok);
      setTokenInput("");
      setGhUser(user);
      setTokenConfigured(true);
      setAuthMsg(`✓ Đã đăng nhập với tài khoản @${user.login}`);
      await useSync.getState().refresh();
      await loadGithubRepos();
    } catch (e) {
      setAuthMsg(`⚠ ${e instanceof Error ? e.message : "Đăng nhập token thất bại"}`);
    } finally {
      setLoggingInToken(false);
    }
  }

  async function handleLogout() {
    if (caps.isWeb && webBridge) {
      setWebLogoutError(null);
      setWebLogoutKeepCache(false);
      try {
        const summary = await webBridge.getLogoutSummary();
        setWebLogoutSummary(summary);
      } catch {
        setWebLogoutSummary({ dirtyCount: 0, noSyncCount: 0 });
      }
      return;
    }
    const fn = getMizeClient().logoutGithub;
    if (!fn) return;
    stopDevicePolling();
    setLoggingOut(true);
    setAuthMsg(null);
    try {
      await fn();
      setGhUser(null);
      setGhRepos([]);
      setTokenConfigured(false);
      setSyncEnabled(false);
      await useSync.getState().refresh();
      setAuthMsg("Đã đăng xuất GitHub.");
    } catch (e) {
      setAuthMsg(`⚠ ${e instanceof Error ? e.message : "Đăng xuất thất bại"}`);
    } finally {
      setLoggingOut(false);
    }
  }

  async function executeWebLogout(syncFirst: boolean) {
    if (!webBridge) return;
    setLoggingOut(true);
    setWebLogoutError(null);
    try {
      const res = await webBridge.logoutWithOptions({
        syncFirst,
        keepLocalCache: webLogoutKeepCache,
      });
      if (!res.ok) {
        setWebLogoutError(res.error || "Không thể đăng xuất.");
        return;
      }
      setWebLogoutSummary(null);
      setGhUser(null);
      setGhRepos([]);
      setTokenConfigured(false);
    } catch (e) {
      setWebLogoutError(e instanceof Error ? e.message : "Đăng xuất thất bại.");
    } finally {
      setLoggingOut(false);
    }
  }

  function schedulePoll(deviceCode: string, intervalSec: number, clientIdSnap: string) {
    if (cancelledRef.current) return;
    pollTimerRef.current = window.setTimeout(async () => {
      if (cancelledRef.current) return;
      const pollFn = getMizeClient().pollGithubDeviceFlow;
      if (!pollFn) return;
      try {
        const res = await pollFn(deviceCode, intervalSec, clientIdSnap || undefined);
        if (cancelledRef.current) return;

        if (res.status === "pending") {
          schedulePoll(deviceCode, intervalSec, clientIdSnap);
        } else if (res.status === "slowDown") {
          schedulePoll(deviceCode, res.interval, clientIdSnap);
        } else if (res.status === "authorized") {
          setDeviceFlow(null);
          setOauthStatus(null);
          setGhUser(res.user);
          setTokenConfigured(true);
          setAuthMsg(`✓ Đã đăng nhập GitHub (@${res.user.login})`);
          await useSync.getState().refresh();
          await loadGithubRepos();
        } else if (res.status === "expired") {
          setDeviceFlow(null);
          setOauthStatus(null);
          setAuthMsg("⚠ Mã đăng nhập đã hết hạn, vui lòng thử lại.");
        } else if (res.status === "denied") {
          setDeviceFlow(null);
          setOauthStatus(null);
          setAuthMsg("Bạn đã hủy cấp quyền trên GitHub.");
        } else {
          setDeviceFlow(null);
          setOauthStatus(null);
          setAuthMsg(`⚠ ${res.message}`);
        }
      } catch (e) {
        if (!cancelledRef.current) {
          setDeviceFlow(null);
          setOauthStatus(null);
          setAuthMsg(`⚠ ${e instanceof Error ? e.message : "Lỗi xác thực GitHub"}`);
        }
      }
    }, Math.max(5, intervalSec) * 1000);
  }

  async function handleStartDeviceFlow() {
    const startFn = getMizeClient().startGithubDeviceFlow;
    if (!startFn) return;
    setAuthMsg(null);
    const cid = oauthClientId.trim();
    if (!cid) {
      setShowOAuthSetup(true);
      setAuthMsg("Nhập GitHub OAuth Client ID (1 lần) rồi bấm Lấy mã, hoặc dùng Đăng nhập nhanh bằng Token bên dưới.");
      return;
    }

    try {
      cancelledRef.current = false;
      const started = await startFn(cid);
      setShowOAuthSetup(false);
      setDeviceFlow(started);
      setOauthStatus("Đang chờ bạn xác nhận trên trình duyệt…");
      try {
        await navigator.clipboard.writeText(started.userCode);
        setCopiedCode(true);
        window.setTimeout(() => setCopiedCode(false), 2000);
      } catch {
        /* clipboard optional */
      }
      await openUrl(started.verificationUri);
      schedulePoll(started.deviceCode, started.interval, cid);
    } catch (e) {
      setAuthMsg(`⚠ ${e instanceof Error ? e.message : "Không khởi tạo được đăng nhập GitHub"}`);
    }
  }

  async function handleCreateRepo() {
    const fn = getMizeClient().createGithubRepo;
    if (!fn) return;
    const name = newRepoName.trim();
    if (!name) {
      setSyncMsg("⚠ Nhập tên repository mới.");
      return;
    }
    setCreatingRepo(true);
    setSyncMsg(null);
    try {
      const created = await fn(name, newRepoPrivate);
      setGhRepos((prev) => [created, ...prev.filter((r) => r.fullName !== created.fullName)]);
      setSyncRepo(created.fullName);
      setSyncBranch(created.defaultBranch || "main");
      setSyncEnabled(true);
      setShowCreateRepo(false);
      setSyncMsg(`✓ Đã tạo repo ${created.fullName} (${created.private ? "private" : "public"})`);
    } catch (e) {
      setSyncMsg(`⚠ ${e instanceof Error ? e.message : "Tạo repo thất bại"}`);
    } finally {
      setCreatingRepo(false);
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
      const res = await fn(syncRepo.trim(), syncBranch.trim() || "main");
      if (res.isEmpty) {
        setSyncMsg(
          `✓ ${res.fullName}: Repo trống — sẵn sàng tạo nhánh "${syncBranch.trim() || res.defaultBranch}" khi sync.`
        );
      } else if (!res.branchExists) {
        setSyncMsg(
          `✓ ${res.fullName}: Hợp lệ (nhánh "${syncBranch.trim() || res.defaultBranch}" sẽ tự tạo khi push).`
        );
      } else {
        setSyncMsg(`✓ ${res.fullName} (${res.private ? "private" : "public"}) kết nối tốt.`);
      }
    } catch (e) {
      setSyncMsg(`⚠ ${e instanceof Error ? e.message : "Kiểm tra kết nối thất bại"}`);
    } finally {
      setVerifyingRepo(false);
    }
  }

  return (
    <div className="space-y-3.5 text-sm">
      {/* Section 1: Tài khoản GitHub */}
      <div className="space-y-2.5 rounded-xl border border-zinc-200/80 bg-zinc-50/60 p-3 dark:border-white/[0.08] dark:bg-white/[0.02]">
        <div className="flex items-center justify-between">
          <span className="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
            Tài khoản GitHub
          </span>
          {loadingUser && <span className="text-[11px] text-zinc-400">Đang kiểm tra…</span>}
        </div>

        {ghUser ? (
          <div className="flex items-center justify-between gap-2.5">
            <div className="flex min-w-0 items-center gap-2.5">
              {ghUser.avatarUrl ? (
                <img
                  src={ghUser.avatarUrl}
                  alt={ghUser.login}
                  className="h-8 w-8 shrink-0 rounded-full border border-zinc-200 dark:border-white/[0.12]"
                />
              ) : (
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-zinc-900 text-xs font-semibold text-white dark:bg-zinc-100 dark:text-zinc-900">
                  {ghUser.login.slice(0, 2).toUpperCase()}
                </div>
              )}
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">
                    @{ghUser.login}
                  </span>
                  <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                    Đã đăng nhập
                  </span>
                </div>
                {ghUser.name && (
                  <div className="truncate text-xs text-zinc-500 dark:text-zinc-400">
                    {ghUser.name}
                  </div>
                )}
              </div>
            </div>
            <button
              type="button"
              disabled={loggingOut}
              onClick={() => void handleLogout()}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-xs font-medium text-rose-600 transition hover:bg-rose-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-rose-400 dark:hover:bg-rose-950/40"
            >
              <LogOut className="h-3.5 w-3.5" strokeWidth={1.75} />
              {loggingOut ? "Đang thoát…" : "Đăng xuất"}
            </button>
          </div>
        ) : deviceFlow ? (
          <div className="space-y-2.5 rounded-lg border border-zinc-200/90 bg-zinc-50/90 p-3 dark:border-white/[0.1] dark:bg-white/[0.04]">
            <p className="text-xs text-zinc-700 dark:text-zinc-200">
              Nhập mã bên dưới vào trang GitHub vừa mở (đã tự copy nếu trình duyệt hỗ trợ):
            </p>
            <div className="flex items-center justify-between gap-2 rounded-lg border border-zinc-200 bg-white px-3 py-2 dark:border-white/[0.1] dark:bg-zinc-900">
              <span className="font-mono text-lg font-bold tracking-widest text-zinc-900 dark:text-zinc-100">
                {deviceFlow.userCode}
              </span>
              <button
                type="button"
                onClick={() => {
                  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
                    setAuthMsg("Không thể copy tự động trên thiết bị này, hãy bôi đen và copy mã thủ công.");
                    return;
                  }
                  void navigator.clipboard
                    .writeText(deviceFlow.userCode)
                    .then(() => {
                      setCopiedCode(true);
                      window.setTimeout(() => setCopiedCode(false), 1800);
                    })
                    .catch((e) => {
                      console.warn("[GithubSettingsTab] Failed copying device code:", e);
                      setAuthMsg("Không thể copy tự động trên thiết bị này, hãy bôi đen và copy mã thủ công.");
                    });
                }}
                className="inline-flex items-center gap-1 rounded-md border border-zinc-200 px-2 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-50 dark:border-white/[0.1] dark:text-zinc-200 dark:hover:bg-white/[0.06]"
              >
                {copiedCode ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                {copiedCode ? "Đã copy" : "Copy mã"}
              </button>
            </div>
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => void openUrl(deviceFlow.verificationUri)}
                className="inline-flex items-center gap-1 text-xs font-medium text-zinc-800 underline-offset-2 hover:underline dark:text-zinc-200"
              >
                <ExternalLink className="h-3 w-3" />
                Mở lại trang xác nhận
              </button>
              <button
                type="button"
                onClick={stopDevicePolling}
                className="rounded-md border border-zinc-200 bg-white px-2.5 py-1 text-xs text-zinc-600 hover:bg-zinc-50 dark:border-white/[0.1] dark:bg-white/[0.05] dark:text-zinc-300"
              >
                Hủy
              </button>
            </div>
            {oauthStatus && (
              <p className="text-[11.5px] text-zinc-600 dark:text-zinc-300">{oauthStatus}</p>
            )}
          </div>
        ) : caps.isWeb ? (
          <div className="flex items-center justify-between gap-2 text-xs text-zinc-500 dark:text-zinc-400">
            <span>Chưa có phiên GitHub đang hoạt động.</span>
            {webBridge && (
              <button
                type="button"
                onClick={() => webBridge.startLogin()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900"
              >
                <LogIn className="h-3.5 w-3.5" strokeWidth={1.75} />
                Đăng nhập GitHub
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-2.5">
            {/* Option 1: Browser OAuth Device Flow */}
            <div className="space-y-1.5">
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleStartDeviceFlow()}
                  className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
                >
                  <LogIn className="h-3.5 w-3.5" strokeWidth={1.75} />
                  Đăng nhập qua trình duyệt (OAuth)
                </button>
                <button
                  type="button"
                  onClick={() => setShowOAuthSetup((v) => !v)}
                  className="rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs text-zinc-600 hover:bg-zinc-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-300"
                >
                  Client ID
                </button>
              </div>

              {showOAuthSetup && (
                <div className="space-y-1.5 rounded-lg border border-zinc-200/80 bg-white p-2.5 dark:border-white/[0.08] dark:bg-black/20">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11.5px] text-zinc-500 dark:text-zinc-400">
                      GitHub OAuth Client ID (tick bật <strong>Device Flow</strong>):
                    </span>
                    <button
                      type="button"
                      onClick={() => void openUrl(GITHUB_DEV_SETTINGS_URL)}
                      className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-zinc-700 underline-offset-2 hover:underline dark:text-zinc-300"
                    >
                      <ExternalLink className="h-3 w-3" />
                      Tạo OAuth App
                    </button>
                  </div>
                  <input
                    value={oauthClientId}
                    onChange={(e) => setOauthClientId(e.target.value)}
                    placeholder="Ov23li…"
                    className={`w-full ${inputCls}`}
                  />
                </div>
              )}
            </div>

            <div className="relative flex items-center py-0.5">
              <div className="flex-grow border-t border-zinc-200/80 dark:border-white/[0.08]" />
              <span className="mx-2 shrink text-[11px] text-zinc-400">hoặc đăng nhập nhanh bằng Token</span>
              <div className="flex-grow border-t border-zinc-200/80 dark:border-white/[0.08]" />
            </div>

            {/* Option 2: 1-click Token */}
            <div className="space-y-1.5">
              <button
                type="button"
                onClick={() => void openUrl(GITHUB_TOKEN_CREATE_URL)}
                className="inline-flex items-center gap-1 text-xs font-medium text-zinc-700 underline-offset-2 hover:underline dark:text-zinc-300"
              >
                <ExternalLink className="h-3 w-3" />
                Mở trang tạo GitHub Token (đã chọn sẵn quyền repo)
              </button>
              <div className="flex gap-1.5">
                <input
                  type="password"
                  value={tokenInput}
                  onChange={(e) => setTokenInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleTokenLogin();
                  }}
                  placeholder="Dán token (ghp_… hoặc github_pat_…)"
                  autoComplete="off"
                  className={`min-w-0 flex-1 ${inputCls}`}
                />
                <button
                  type="button"
                  disabled={loggingInToken || !tokenInput.trim()}
                  onClick={() => void handleTokenLogin()}
                  className="shrink-0 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-800 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.06] dark:text-zinc-100 dark:hover:bg-white/[0.1]"
                >
                  {loggingInToken ? "Đang kiểm…" : "Đăng nhập"}
                </button>
              </div>
            </div>
          </div>
        )}

        {authMsg && <p className="text-xs text-zinc-600 dark:text-zinc-300">{authMsg}</p>}
      </div>

      {/* Section 2: Kho lưu trữ & Đồng bộ */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5">
            <GitBranch className="h-3.5 w-3.5 text-zinc-500 dark:text-zinc-400" strokeWidth={1.75} />
            <p className="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
              Kho lưu trữ & Đồng bộ
            </p>
          </div>
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-zinc-700 dark:text-zinc-200">
            <input
              type="checkbox"
              checked={syncEnabled}
              onChange={(e) => setSyncEnabled(e.target.checked)}
              className="rounded border-zinc-300 text-zinc-900 focus:ring-zinc-500 dark:text-zinc-100"
            />
            <span>Bật đồng bộ tự động</span>
          </label>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-zinc-500 dark:text-zinc-400">Repository (owner/repo)</span>
            <div className="flex items-center gap-1">
              {!caps.isWeb && (
                <button
                  type="button"
                  disabled={!tokenConfigured}
                  onClick={() => setShowCreateRepo((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 py-0.5 text-[11.5px] font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-45 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
                >
                  <FolderPlus className="h-3 w-3" />
                  Tạo repo mới
                </button>
              )}
              <button
                type="button"
                disabled={loadingRepos || !tokenConfigured}
                onClick={() => void loadGithubRepos()}
                className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 py-0.5 text-[11.5px] font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-45 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
              >
                <RefreshCw className={`h-3 w-3 ${loadingRepos ? "animate-spin" : ""}`} />
                {loadingRepos ? "Đang tải…" : "Tải repo"}
              </button>
            </div>
          </div>

          {showCreateRepo && (
            <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-zinc-200 bg-zinc-50 p-2 dark:border-white/[0.08] dark:bg-white/[0.03]">
              <input
                value={newRepoName}
                onChange={(e) => setNewRepoName(e.target.value)}
                placeholder="mize-notes"
                className={`min-w-[120px] flex-1 ${inputCls}`}
              />
              <label className="inline-flex items-center gap-1 text-xs text-zinc-600 dark:text-zinc-300">
                <input
                  type="checkbox"
                  checked={newRepoPrivate}
                  onChange={(e) => setNewRepoPrivate(e.target.checked)}
                  className="rounded border-zinc-300 text-zinc-900 dark:text-zinc-100"
                />
                Private
              </label>
              <button
                type="button"
                disabled={creatingRepo}
                onClick={() => void handleCreateRepo()}
                className="rounded-md bg-zinc-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
              >
                {creatingRepo ? "Đang tạo…" : "Tạo"}
              </button>
            </div>
          )}

          <input
            value={syncRepo}
            onChange={(e) => setSyncRepo(e.target.value)}
            placeholder="username/mize-notes"
            className={`w-full ${inputCls}`}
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
              className={`w-full ${inputCls}`}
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
          <label className="flex min-w-0 flex-col gap-1">
            <span className="text-xs text-zinc-500 dark:text-zinc-400">Branch</span>
            <input
              value={syncBranch}
              onChange={(e) => setSyncBranch(e.target.value)}
              placeholder="main"
              className={`w-full min-w-0 ${inputCls}`}
            />
          </label>
          <label className="flex min-w-0 flex-col gap-1">
            <span className="text-xs text-zinc-500 dark:text-zinc-400">Auto-sync (giây)</span>
            <input
              type="number"
              min={10}
              value={syncAutoSec}
              onChange={(e) => setSyncAutoSec(e.target.value)}
              className={`w-full min-w-0 ${inputCls}`}
            />
          </label>
        </div>

        {!caps.isWeb && setWifiOnlyMedia && (
          <div className="flex items-center justify-between gap-3 rounded-lg border border-zinc-200/70 bg-white px-2.5 py-2 dark:border-white/[0.08] dark:bg-white/[0.03]">
            <div className="min-w-0">
              <div className="text-xs font-medium text-zinc-800 dark:text-zinc-200">
                Chỉ đồng bộ ảnh qua Wi-Fi
              </div>
              <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                Tiết kiệm dữ liệu di động khi đang dùng 4G/5G (vẫn đồng bộ Markdown).
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={wifiOnlyMedia}
              aria-label="Chỉ đồng bộ ảnh qua Wi-Fi"
              onClick={() => setWifiOnlyMedia(!wifiOnlyMedia)}
              className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition ${
                wifiOnlyMedia ? "bg-zinc-900 dark:bg-zinc-100" : "bg-zinc-300 dark:bg-white/[0.15]"
              }`}
            >
              <span
                className={`inline-block h-3.5 w-3.5 transform rounded-full shadow transition ${
                  wifiOnlyMedia
                    ? "translate-x-[18px] bg-white dark:bg-zinc-900"
                    : "translate-x-[3px] bg-white"
                }`}
              />
            </button>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={verifyingRepo || !tokenConfigured}
            onClick={() => void verifyRepoConnection()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-45 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
          >
            {verifyingRepo ? "Đang kiểm tra…" : "Kiểm tra kết nối"}
          </button>
          <button
            type="button"
            disabled={syncBusy || !tokenConfigured || !syncRepo.trim()}
            onClick={() => void useSync.getState().syncNow()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-45 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
          >
            <RefreshCw className={`h-3 w-3 ${syncBusy ? "animate-spin" : ""}`} />
            {syncBusy ? "Đang đồng bộ…" : "Đồng bộ ngay"}
          </button>
        </div>

        {syncMsg && <p className="text-xs text-zinc-600 dark:text-zinc-300">{syncMsg}</p>}
      </div>
      {caps.isWeb && webSnap?.appInstallUrl && (
        <a
          href={webSnap.appInstallUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 text-xs text-zinc-500 underline underline-offset-2 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
        >
          <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} />
          Quản lý quyền repository trên GitHub App
        </a>
      )}

      {webLogoutSummary && (
        <WebLogoutConfirmModal
          summary={webLogoutSummary}
          busy={loggingOut}
          error={webLogoutError}
          keepLocalCache={webLogoutKeepCache}
          onToggleKeepLocalCache={setWebLogoutKeepCache}
          onSyncAndLogout={() => void executeWebLogout(true)}
          onConfirmLogout={() => void executeWebLogout(false)}
          onCancel={() => setWebLogoutSummary(null)}
        />
      )}
    </div>
  );
}
