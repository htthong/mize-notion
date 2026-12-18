"use client";

import { useEffect, useState } from "react";
import {
  AlignCenter,
  Bell,
  Clock,
  Download,
  Fingerprint,
  LogOut,
  Maximize2,
  Minimize2,
  Monitor,
  Moon,
  MoveHorizontal,
  RefreshCw,
  Smartphone,
  Sun,
  Trash2,
  Volume2,
  VolumeX,
} from "lucide-react";
import type { PageWidthPref } from "@/lib/page-width";
import type { ThemePref } from "@/lib/theme";
import {
  canUsePageWidthPref,
  getMizeClient,
  getPlatformCapabilities,
  getWebRuntimeBridge,
  type AndroidUpdateInfo,
  type ChatCacheStats,
  type NotificationPermissionState,
  type ViewportKind,
} from "@/src/client";
import { resetWorkspaceStores } from "@/store/resetWorkspaceStores";
import { useNotifications } from "@/store/useNotifications";
import { usePages } from "@/store/usePages";
import { useTasks } from "@/store/useTasks";
import { WebLogoutConfirmModal } from "./WebLogoutConfirmModal";

export async function triggerTestReminderAction(
  delaySecs: number,
  title: string
): Promise<string> {
  const created = await useNotifications.getState().scheduleTest(delaySecs, title);
  if (!created) {
    return `⚠ ${useNotifications.getState().error ?? "Không thể tạo nhắc hẹn thử"}`;
  }
  if (delaySecs < 0) {
    return "✓ Đã tạo nhắc quá giờ thử nghiệm — xem trong Mize AI.";
  }
  return `✓ Đã đặt nhắc thử — sẽ hiện thông báo sau ${delaySecs} giây.`;
}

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
  soundEnabled: boolean;
  onToggleSoundEnabled: (next: boolean) => void;
  osEnabled?: boolean;
  onToggleOsEnabled?: (next: boolean) => void;
  minimizeToTray?: boolean;
  onToggleMinimizeToTray?: (next: boolean) => void;
  biometricLock?: boolean;
  onToggleBiometricLock?: (next: boolean) => void;
  inputCls: string;
}

function SettingSwitchRow({
  label,
  checked,
  disabled = false,
  onToggle,
  icon,
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onToggle?: (next: boolean) => void;
  icon: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="flex items-center gap-2 text-xs text-zinc-700 dark:text-zinc-200">
        {icon}
        <span>{label}</span>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={() => {
          if (!disabled) onToggle?.(!checked);
        }}
        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition disabled:cursor-not-allowed disabled:opacity-45 ${
          checked ? "bg-zinc-900 dark:bg-zinc-100" : "bg-zinc-300 dark:bg-white/[0.15]"
        }`}
      >
        <span
          className={`inline-block h-3.5 w-3.5 transform rounded-full shadow transition ${
            checked
              ? "translate-x-[18px] bg-white dark:bg-zinc-900"
              : "translate-x-[3px] bg-white"
          }`}
        />
      </button>
    </div>
  );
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
  soundEnabled,
  onToggleSoundEnabled,
  osEnabled = true,
  onToggleOsEnabled,
  minimizeToTray = false,
  onToggleMinimizeToTray,
  biometricLock = false,
  onToggleBiometricLock,
  inputCls,
}: GeneralSettingsTabProps) {
  const caps = getPlatformCapabilities();
  const [viewport, setViewport] = useState<ViewportKind>("desktop");
  const [notifPerm, setNotifPerm] = useState<NotificationPermissionState | null>(null);
  const [biometricAvailable, setBiometricAvailable] = useState(false);
  const [biometricEnrolled, setBiometricEnrolled] = useState(true);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<AndroidUpdateInfo | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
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
  const [webCacheStats, setWebCacheStats] = useState<{
    fileCount: number;
    totalBytes: number;
    dirtyCount: number;
  } | null>(null);
  const [resettingWebCache, setResettingWebCache] = useState(false);
  const [webCacheMsg, setWebCacheMsg] = useState<string | null>(null);
  const webBridge = getWebRuntimeBridge();
  const isGuestWeb = webBridge?.getSnapshot().authMode === "guest";
  const [guestLogoutOpen, setGuestLogoutOpen] = useState(false);
  const [guestLogoutKeepCache, setGuestLogoutKeepCache] = useState(false);
  const [guestLoggingOut, setGuestLoggingOut] = useState(false);
  const [guestLogoutError, setGuestLogoutError] = useState<string | null>(null);
  const [testingNotif, setTestingNotif] = useState(false);
  const [notifMsg, setNotifMsg] = useState<string | null>(null);

  async function runTestReminder(delaySecs: number, title: string) {
    setTestingNotif(true);
    setNotifMsg(null);
    try {
      const msg = await triggerTestReminderAction(delaySecs, title);
      setNotifMsg(msg);
    } finally {
      setTestingNotif(false);
    }
  }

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
    if (caps.isWeb && webBridge) {
      void webBridge
        .getCacheStats()
        .then((stats) => setWebCacheStats(stats))
        .catch(() => {
          // Optional stats read in tests.
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (typeof window !== "undefined") {
      const syncViewport = () => {
        const w = window.innerWidth;
        setViewport(w < 768 ? "mobile" : w < 1024 ? "tablet" : "desktop");
      };
      syncViewport();
      window.addEventListener("resize", syncViewport);
      return () => window.removeEventListener("resize", syncViewport);
    }
  }, []);

  useEffect(() => {
    let active = true;
    const client = getMizeClient();
    if (caps.os === "android" && client.getNotificationPermission) {
      void client
        .getNotificationPermission()
        .then((s: NotificationPermissionState) => {
          if (active) setNotifPerm(s);
        })
        .catch(() => {
          // Non-fatal probe; Android notification permission check is best-effort.
        });
    }
    if (caps.isMobile && client.getBiometricStatus) {
      void client
        .getBiometricStatus()
        .then((st) => {
          if (active) {
            setBiometricAvailable(st.available);
            setBiometricEnrolled(st.enrolled);
          }
        })
        .catch(() => {
          // Non-fatal probe when biometric hardware is unavailable.
        });
    }
    return () => {
      active = false;
    };
  }, [caps.isMobile, caps.os]);

  async function handleRequestAndroidPermission() {
    const req = getMizeClient().requestNotificationPermission;
    if (!req) return;
    try {
      const next = await req();
      setNotifPerm(next);
    } catch (e) {
      setNotifMsg(`⚠ ${e instanceof Error ? e.message : "Không xin được quyền thông báo"}`);
    }
  }

  async function handleCheckAndroidUpdate() {
    const check = getMizeClient().checkAndroidUpdate;
    if (!check || checkingUpdate) return;
    setCheckingUpdate(true);
    setUpdateError(null);
    try {
      const info = await check();
      setUpdateInfo(info);
    } catch (e) {
      setUpdateError(e instanceof Error ? e.message : "Không kiểm tra được bản cập nhật.");
    } finally {
      setCheckingUpdate(false);
    }
  }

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

  const showPageWidth = canUsePageWidthPref(caps, viewport);

  return (
    <div className="space-y-3.5 text-sm">
      {caps.supportsCustomDataDir && (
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
      )}

      <div className={`space-y-1.5 ${caps.supportsCustomDataDir ? "border-t border-zinc-100 pt-3 dark:border-white/[0.07]" : ""}`}>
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
                  ? "bg-white text-zinc-900 ring-1 ring-zinc-200/80 dark:bg-white/[0.1] dark:text-zinc-100 dark:ring-white/[0.12]"
                  : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
              }`}
            >
              <Icon className="h-3.5 w-3.5" strokeWidth={1.75} />
              <span>{label}</span>
            </button>
          ))}
        </div>
        {showPageWidth && (
          <>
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
                      ? "bg-white text-zinc-900 ring-1 ring-zinc-200/80 dark:bg-white/[0.1] dark:text-zinc-100 dark:ring-white/[0.12]"
                      : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" strokeWidth={1.75} />
                  <span>{label}</span>
                </button>
              ))}
            </div>
          </>
        )}
      </div>

      {caps.isMobile && biometricAvailable && onToggleBiometricLock && (
        <div className="space-y-2 rounded-xl border border-zinc-200/80 bg-zinc-50/70 p-3 dark:border-white/[0.08] dark:bg-white/[0.02]">
          <span className="block text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
            Bảo mật thiết bị
          </span>
          <SettingSwitchRow
            label="Khóa app bằng vân tay / khuôn mặt"
            checked={biometricLock}
            disabled={!biometricEnrolled && !biometricLock}
            onToggle={(next) => {
              if (next && !biometricEnrolled) return;
              onToggleBiometricLock(next);
            }}
            icon={
              <Fingerprint
                className={`h-3.5 w-3.5 shrink-0 ${biometricLock ? "text-zinc-800 dark:text-zinc-100" : "text-zinc-400"}`}
                strokeWidth={1.75}
              />
            }
          />
          {!biometricEnrolled && (
            <p className="text-[11px] text-amber-600 dark:text-amber-400">
              Thiết bị chưa đăng ký vân tay, khuôn mặt hoặc mã PIN màn hình khóa trong Cài đặt hệ thống.
            </p>
          )}
        </div>
      )}

      {caps.supportsReminders && (
        <div className="space-y-2.5 rounded-xl border border-zinc-200/80 bg-zinc-50/70 p-3 dark:border-white/[0.08] dark:bg-white/[0.02]">
          <span className="block text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
            Thông báo nhắc hẹn
          </span>
          <SettingSwitchRow
            label="Âm thanh nhắc nhẹ trong app"
            checked={soundEnabled}
            onToggle={onToggleSoundEnabled}
            icon={
              soundEnabled ? (
                <Volume2 className="h-3.5 w-3.5 shrink-0 text-zinc-800 dark:text-zinc-100" strokeWidth={1.75} />
              ) : (
                <VolumeX className="h-3.5 w-3.5 shrink-0 text-zinc-400" strokeWidth={1.75} />
              )
            }
          />
          <SettingSwitchRow
            label="Thông báo hệ điều hành (OS Push)"
            checked={osEnabled}
            onToggle={onToggleOsEnabled}
            icon={
              <Bell
                className={`h-3.5 w-3.5 shrink-0 ${osEnabled ? "text-zinc-800 dark:text-zinc-100" : "text-zinc-400"}`}
                strokeWidth={1.75}
              />
            }
          />
          {!caps.isMobile && !caps.isWeb && (
            <SettingSwitchRow
              label="Đóng cửa sổ ẩn xuống khay hệ thống (nhẹ RAM)"
              checked={minimizeToTray}
              onToggle={onToggleMinimizeToTray}
              icon={
                <Minimize2
                  className={`h-3.5 w-3.5 shrink-0 ${minimizeToTray ? "text-zinc-800 dark:text-zinc-100" : "text-zinc-400"}`}
                  strokeWidth={1.75}
                />
              }
            />
          )}
          {caps.os === "android" && notifPerm && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-200/70 bg-white px-2.5 py-2 text-xs dark:border-white/[0.08] dark:bg-white/[0.03]">
              <span className="text-zinc-600 dark:text-zinc-300">
                {notifPerm === "granted"
                  ? "✓ Quyền thông báo Android: Đã bật"
                  : notifPerm === "denied"
                    ? "⚠ Quyền thông báo Android: Đang tắt"
                    : "Quyền thông báo Android: Chưa cấp"}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {notifPerm !== "granted" && (
                  <button
                    type="button"
                    onClick={() => void handleRequestAndroidPermission()}
                    className="rounded-md bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-white dark:bg-zinc-100 dark:text-zinc-900"
                  >
                    Cấp quyền
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    const fn = getMizeClient().openNotificationSettings;
                    if (!fn) return;
                    void fn().catch((err) => {
                      setNotifMsg(
                        err instanceof Error ? `⚠ ${err.message}` : "⚠ Không thể mở cài đặt thông báo Android."
                      );
                    });
                  }}
                  className="rounded-md border border-zinc-200 px-2.5 py-1 text-[11px] font-medium text-zinc-700 dark:border-white/[0.1] dark:text-zinc-200"
                >
                  Mở cài đặt Android
                </button>
              </div>
            </div>
          )}
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              disabled={testingNotif}
              onClick={() => void runTestReminder(5, "Nhắc hẹn thử nghiệm")}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
            >
              <Bell className="h-3 w-3" strokeWidth={1.75} />
              Thử nhắc sau 5 giây
            </button>
            <button
              type="button"
              disabled={testingNotif}
              onClick={() => void runTestReminder(-180, "Nhắc hẹn quá giờ thử nghiệm")}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-600 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
            >
              <Clock className="h-3 w-3" strokeWidth={1.75} />
              Thử nhắc quá giờ
            </button>
          </div>
          {notifMsg && <p className="text-xs text-zinc-600 dark:text-zinc-300">{notifMsg}</p>}
        </div>
      )}

      {caps.isWeb && webBridge && isGuestWeb && (
        <div className="space-y-2.5 rounded-xl border border-zinc-200/80 bg-zinc-50/70 p-3 dark:border-white/[0.08] dark:bg-white/[0.02]">
          <span className="block text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
            Chế độ Guest (Lưu trên trình duyệt)
          </span>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            {webCacheStats
              ? `${webCacheStats.fileCount} tệp cục bộ · ${
                  webCacheStats.totalBytes >= 1024 * 1024
                    ? `${(webCacheStats.totalBytes / (1024 * 1024)).toFixed(1)} MB`
                    : `${Math.max(1, Math.round(webCacheStats.totalBytes / 1024))} KB`
                } · Không đồng bộ GitHub`
              : "Ghi chú, ảnh và lịch sử chat chỉ lưu cục bộ trên trình duyệt này (IndexedDB)."}
          </p>
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              disabled={resettingWebCache}
              onClick={async () => {
                if (
                  !window.confirm(
                    "Xóa toàn bộ ghi chú, ảnh và lịch sử chat của phiên Guest trên trình duyệt này?"
                  )
                ) {
                  return;
                }
                setResettingWebCache(true);
                setWebCacheMsg(null);
                try {
                  resetWorkspaceStores();
                  await webBridge.clearGuestData();
                  const { evictPdfDocumentCache } = await import("@/lib/ai/pdf-renderer");
                  evictPdfDocumentCache();
                  await usePages.getState().refresh();
                  await useTasks.getState().refresh();
                  await refreshChatCacheStats();
                  setWebCacheStats(await webBridge.getCacheStats());
                  setWebCacheMsg("✓ Đã xóa toàn bộ dữ liệu Guest trên trình duyệt.");
                } catch (err) {
                  setWebCacheMsg(
                    `⚠ ${err instanceof Error ? err.message : "Không thể xóa dữ liệu Guest."}`
                  );
                } finally {
                  setResettingWebCache(false);
                }
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
            >
              <Trash2 className="h-3 w-3" strokeWidth={1.75} />
              {resettingWebCache ? "Đang xóa…" : "Xóa toàn bộ ghi chú Guest"}
            </button>
            <button
              type="button"
              onClick={() => {
                setGuestLogoutError(null);
                setGuestLogoutKeepCache(false);
                setGuestLogoutOpen(true);
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-white px-2.5 py-1.5 text-xs font-medium text-rose-600 transition hover:bg-rose-50 dark:border-rose-500/30 dark:bg-white/[0.04] dark:text-rose-400 dark:hover:bg-rose-950/40"
            >
              <LogOut className="h-3 w-3" strokeWidth={1.75} />
              Thoát chế độ Guest
            </button>
          </div>
          {webCacheMsg && <p className="text-xs text-zinc-600 dark:text-zinc-300">{webCacheMsg}</p>}
          {guestLogoutOpen && (
            <WebLogoutConfirmModal
              isGuest
              summary={{ dirtyCount: 0, noSyncCount: 0 }}
              busy={guestLoggingOut}
              error={guestLogoutError}
              keepLocalCache={guestLogoutKeepCache}
              onToggleKeepLocalCache={setGuestLogoutKeepCache}
              onSyncAndLogout={() => {}}
              onCancel={() => setGuestLogoutOpen(false)}
              onConfirmLogout={async () => {
                setGuestLoggingOut(true);
                setGuestLogoutError(null);
                try {
                  const res = await webBridge.logoutWithOptions({
                    keepLocalCache: guestLogoutKeepCache,
                  });
                  if (!res.ok) {
                    setGuestLogoutError(res.error || "Không thể thoát chế độ Guest.");
                    return;
                  }
                  setGuestLogoutOpen(false);
                } catch (err) {
                  setGuestLogoutError(
                    err instanceof Error ? err.message : "Không thể thoát chế độ Guest."
                  );
                } finally {
                  setGuestLoggingOut(false);
                }
              }}
            />
          )}
        </div>
      )}

      {caps.isWeb && webBridge && !isGuestWeb && (
        <div className="space-y-2 rounded-xl border border-zinc-200/80 bg-zinc-50/70 p-3 dark:border-white/[0.08] dark:bg-white/[0.02]">
          <span className="block text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
            Bộ nhớ trình duyệt (Cache cục bộ)
          </span>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            {webCacheStats
              ? `${webCacheStats.fileCount} tệp đệm · ${
                  webCacheStats.totalBytes >= 1024 * 1024
                    ? `${(webCacheStats.totalBytes / (1024 * 1024)).toFixed(1)} MB`
                    : `${Math.max(1, Math.round(webCacheStats.totalBytes / 1024))} KB`
                }${webCacheStats.dirtyCount > 0 ? ` · ${webCacheStats.dirtyCount} thay đổi chưa push` : ""}`
              : "Ghi chú được lưu tạm trong IndexedDB của trình duyệt và đồng bộ lên GitHub."}
          </p>
          <button
            type="button"
            disabled={resettingWebCache}
            onClick={async () => {
              const dirty = webCacheStats?.dirtyCount ?? 0;
              if (
                dirty > 0 &&
                !window.confirm(
                  `Hiện có ${dirty} thay đổi chưa đồng bộ lên GitHub. Xóa cache cục bộ sẽ làm mất các thay đổi này. Bạn vẫn muốn tiếp tục?`
                )
              ) {
                return;
              }
              setResettingWebCache(true);
              setWebCacheMsg(null);
              try {
                await webBridge.clearCacheAndResync();
                await usePages.getState().refresh();
                setWebCacheStats(await webBridge.getCacheStats());
                setWebCacheMsg("✓ Đã xóa cache cục bộ và tải lại từ GitHub.");
              } catch (err) {
                setWebCacheMsg(
                  `⚠ ${err instanceof Error ? err.message : "Không thể làm mới cache cục bộ."}`
                );
              } finally {
                setResettingWebCache(false);
              }
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
          >
            <RefreshCw className={`h-3 w-3 ${resettingWebCache ? "animate-spin" : ""}`} strokeWidth={1.75} />
            {resettingWebCache ? "Đang tải lại…" : "Xóa cache & tải lại từ GitHub"}
          </button>
          {webCacheMsg && <p className="text-xs text-zinc-600 dark:text-zinc-300">{webCacheMsg}</p>}
        </div>
      )}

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

      {caps.os === "android" && (
        <div className="space-y-2 rounded-xl border border-zinc-200/80 bg-zinc-50/70 p-3 dark:border-white/[0.08] dark:bg-white/[0.02]">
          <span className="block text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
            Cập nhật ứng dụng (Android)
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={checkingUpdate}
              onClick={() => void handleCheckAndroidUpdate()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
            >
              <Smartphone className="h-3.5 w-3.5" strokeWidth={1.75} />
              {checkingUpdate ? "Đang kiểm tra…" : "Kiểm tra bản cập nhật APK"}
            </button>
            {updateInfo?.hasUpdate && updateInfo.downloadUrl && (
              <button
                type="button"
                onClick={() => {
                  const fn = getMizeClient().openExternalUrl;
                  if (!fn) return;
                  void fn(updateInfo.downloadUrl!).catch((err) => {
                    setUpdateError(
                      err instanceof Error ? err.message : "Không thể mở liên kết tải APK."
                    );
                  });
                }}
                className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-white transition hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
              >
                <Download className="h-3.5 w-3.5" strokeWidth={1.75} />
                Tải APK v{updateInfo.latestVersion}
              </button>
            )}
          </div>
          {updateError && <p className="text-xs text-red-600 dark:text-red-400">{updateError}</p>}
          {updateInfo && (
            <div className="space-y-1 text-xs text-zinc-600 dark:text-zinc-300">
              <p>
                {updateInfo.hasUpdate
                  ? `Có bản mới: v${updateInfo.latestVersion} (hiện tại v${updateInfo.currentVersion}).`
                  : `Bạn đang dùng bản mới nhất (v${updateInfo.currentVersion}).`}
              </p>
              {updateInfo.hasUpdate && updateInfo.notes && (
                <p className="line-clamp-3 whitespace-pre-wrap text-[11px] text-zinc-500 dark:text-zinc-400">
                  {updateInfo.notes}
                </p>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
