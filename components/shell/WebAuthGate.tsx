"use client";

import { useEffect, useState } from "react";
import { ExternalLink, GitBranch, KeyRound, Loader2, Lock, LogIn, ShieldAlert } from "lucide-react";
import type { WebAuthSnapshot } from "@/src/client";

export type WebAuthErrorCode =
  | "oauth_denied"
  | "redirect_uri_mismatch"
  | "missing_state_cookie"
  | "state_mismatch"
  | "server_misconfigured"
  | "token_exchange_failed"
  | "github_user_failed"
  | "forbidden"
  | "oauth_failed";

export function shouldWarnBeforeUnload(dirtyCount: number, isSyncing: boolean): boolean {
  return isSyncing || dirtyCount > 0;
}

export function authErrorMessage(code: string | null | undefined): string | null {
  if (!code) return null;
  switch (code) {
    case "forbidden":
      return "Tài khoản GitHub này không được phép truy cập sổ tay này.";
    case "oauth_denied":
      return "Bạn đã hủy cấp quyền hoặc GitHub từ chối yêu cầu đăng nhập. Vui lòng thử lại.";
    case "redirect_uri_mismatch":
      return "Callback URL không khớp cấu hình GitHub App (thường gặp khi mở URL Preview *.pages.dev thay vì tên miền chính).";
    case "missing_state_cookie":
      return "Trình duyệt không gửi lại cookie xác thực từ GitHub (thường gặp khi mở từ PWA độc lập trên iOS/Android, trình duyệt chặn cookie, hoặc lệch tên miền). Hãy mở trực tiếp trang này trên trình duyệt chính (Safari/Chrome) và đăng nhập lại.";
    case "state_mismatch":
      return "Phiên đăng nhập đã quá hạn (10 phút), bị bấm đúp hoặc quay lại trang cũ. Vui lòng bấm đăng nhập lại.";
    case "server_misconfigured":
      return "Máy chủ thiếu hoặc sai biến môi trường OAuth trên Cloudflare Pages (kiểm tra cả Production và Preview).";
    case "token_exchange_failed":
      return "Không đổi được mã xác thực với GitHub (kiểm tra Client ID/Secret hoặc xem Cloudflare Functions Logs). Vui lòng thử lại.";
    case "github_user_failed":
      return "Không lấy được thông tin tài khoản từ GitHub API. Vui lòng thử lại sau giây lát.";
    default:
      return "Đăng nhập GitHub chưa hoàn tất. Vui lòng thử lại.";
  }
}

export function isStandaloneDisplayMode(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  try {
    return window.matchMedia("(display-mode: standalone)").matches;
  } catch {
    // Fallback safely if matchMedia throws in a restricted environment.
    return false;
  }
}

export function WebAuthGate({
  snapshot,
  onLogin,
  onGuestLogin,
  onSelectRepo,
}: {
  snapshot: WebAuthSnapshot;
  onLogin: () => void;
  onGuestLogin?: (code: string) => Promise<{ ok: boolean; error?: string }>;
  onSelectRepo: (repo: string, branch: string) => void | Promise<void>;
}) {
  const [chosenRepo, setChosenRepo] = useState(
    snapshot.selectedRepo || snapshot.repos[0]?.fullName || ""
  );
  const [chosenBranch, setChosenBranch] = useState(snapshot.selectedBranch || "main");
  const [opening, setOpening] = useState(false);
  const [loggingIn, setLoggingIn] = useState(false);
  const [guestCode, setGuestCode] = useState("");
  const [guestLoggingIn, setGuestLoggingIn] = useState(false);
  const [guestError, setGuestError] = useState<string | null>(null);

  // Reset loggingIn if user returns via browser back/bfcache or auth error updates in-place.
  useEffect(() => {
    setLoggingIn(false);
    setGuestLoggingIn(false);
    setGuestError(null);
  }, [snapshot.authError, snapshot.status]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPageShow = () => {
      setLoggingIn(false);
    };
    window.addEventListener("pageshow", onPageShow);
    return () => {
      window.removeEventListener("pageshow", onPageShow);
    };
  }, []);

  if (snapshot.status === "loading") {
    return (
      <div className="safe-pt safe-pb safe-px flex min-h-dvh w-full flex-col items-center justify-center bg-white px-6 text-center dark:bg-[#141416]">
        <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-zinc-200/80 bg-[#f7f7f5] text-zinc-700 dark:border-white/[0.08] dark:bg-[#101012] dark:text-zinc-200">
          <Loader2 className="h-5 w-5 animate-spin" strokeWidth={1.75} />
        </div>
        <p className="mt-4 text-sm text-zinc-500 dark:text-zinc-400">
          Đang kiểm tra phiên GitHub…
        </p>
      </div>
    );
  }

  if (snapshot.status === "select_repo") {
    const effectiveRepo = chosenRepo || snapshot.repos[0]?.fullName || "";
    return (
      <div className="safe-pt safe-pb safe-px flex min-h-dvh w-full flex-col items-center justify-center bg-white px-6 py-12 dark:bg-[#141416]">
        <div className="w-full max-w-md rounded-2xl border border-zinc-200/80 bg-[#f7f7f5]/60 p-6 dark:border-white/[0.08] dark:bg-[#101012]">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-zinc-200 bg-white text-zinc-800 dark:border-white/[0.1] dark:bg-[#141416] dark:text-zinc-100">
              <GitBranch className="h-5 w-5" strokeWidth={1.75} />
            </div>
            <div className="min-w-0">
              <h1 className="text-base font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
                Chọn kho lưu trữ ghi chú
              </h1>
              <p className="truncate text-xs text-zinc-500 dark:text-zinc-400">
                Đã đăng nhập với @{snapshot.user?.login ?? "github"}
              </p>
            </div>
          </div>

          {snapshot.repos.length > 0 ? (
            <div className="mt-5 space-y-3">
              <div>
                <label className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-300">
                  Repository được cấp quyền cho GitHub App
                </label>
                <select
                  value={effectiveRepo}
                  onChange={(e) => {
                    const next = e.target.value;
                    setChosenRepo(next);
                    const found = snapshot.repos.find((r) => r.fullName === next);
                    if (found?.defaultBranch) setChosenBranch(found.defaultBranch);
                  }}
                  className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-900 outline-none focus:border-zinc-400 dark:border-white/[0.1] dark:bg-[#141416] dark:text-zinc-100"
                >
                  {snapshot.repos.map((r) => (
                    <option key={r.fullName} value={r.fullName}>
                      {r.private ? "🔒 " : ""}
                      {r.fullName}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-300">
                  Nhánh đồng bộ
                </label>
                <input
                  type="text"
                  value={chosenBranch}
                  onChange={(e) => setChosenBranch(e.target.value)}
                  className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-sm text-zinc-900 outline-none focus:border-zinc-400 dark:border-white/[0.1] dark:bg-[#141416] dark:text-zinc-100"
                />
              </div>
              <button
                type="button"
                disabled={!effectiveRepo || opening}
                onClick={async () => {
                  setOpening(true);
                  try {
                    await onSelectRepo(effectiveRepo, chosenBranch.trim() || "main");
                  } finally {
                    setOpening(false);
                  }
                }}
                className="mt-2 inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-zinc-900 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
              >
                {opening ? "Đang mở…" : "Mở kho ghi chú"}
              </button>
            </div>
          ) : (
            <div className="mt-5 rounded-xl border border-zinc-200/80 bg-white p-4 text-xs leading-relaxed text-zinc-600 dark:border-white/[0.08] dark:bg-[#141416] dark:text-zinc-300">
              Chưa có repository nào được cấp quyền cho GitHub App. Hãy mở trang cài đặt GitHub App và chọn đúng 1 repo ghi chú của bạn.
            </div>
          )}

          {snapshot.appInstallUrl && (
            <a
              href={snapshot.appInstallUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-4 inline-flex items-center gap-1.5 text-xs text-zinc-500 underline underline-offset-2 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
            >
              <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} />
              Quản lý quyền repository trên GitHub App
            </a>
          )}
        </div>
      </div>
    );
  }

  const isExpired = snapshot.status === "session_expired";
  const isGuestExpired = isExpired && snapshot.authMode === "guest";
  const errText = authErrorMessage(snapshot.authError);
  const showStandaloneCookieTip =
    snapshot.authError === "missing_state_cookie" && isStandaloneDisplayMode();
  const showGuestEntry = Boolean(snapshot.guestEnabled);

  async function handleGuestSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!onGuestLogin || guestLoggingIn) return;
    const trimmed = guestCode.trim();
    if (!trimmed) {
      setGuestError("Vui lòng nhập mã xác nhận.");
      return;
    }
    setGuestLoggingIn(true);
    setGuestError(null);
    try {
      const res = await onGuestLogin(trimmed);
      if (!res.ok) {
        setGuestError(res.error || "Mã xác nhận không đúng.");
      } else {
        setGuestCode("");
      }
    } catch (err) {
      setGuestError(err instanceof Error ? err.message : "Không thể đăng nhập Guest.");
    } finally {
      setGuestLoggingIn(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Đăng nhập Mize-Notion Web"
      className="safe-pt safe-pb safe-px flex min-h-dvh w-full flex-col items-center justify-center bg-white px-6 text-center dark:bg-[#141416]"
    >
      <div className="w-full max-w-sm rounded-2xl border border-zinc-200/80 bg-[#f7f7f5]/60 px-6 py-8 dark:border-white/[0.08] dark:bg-[#101012]">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-zinc-200 bg-white text-zinc-800 dark:border-white/[0.1] dark:bg-[#141416] dark:text-zinc-100">
          <Lock className="h-5 w-5" strokeWidth={1.75} />
        </div>
        <h1 className="mt-4 text-lg font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
          Mize-Notion
        </h1>
        <p className="mt-1.5 text-[13px] leading-relaxed text-zinc-500 dark:text-zinc-400">
          Sổ tay Markdown cá nhân · Đồng bộ trực tiếp với kho GitHub riêng tư của bạn.
        </p>

        {isExpired && (
          <div className="mt-4 rounded-xl border border-amber-200/80 bg-amber-50/70 px-3.5 py-2.5 text-left text-xs leading-relaxed text-amber-900 dark:border-amber-500/20 dark:bg-amber-500/10 dark:text-amber-200">
            {isGuestExpired
              ? showGuestEntry
                ? "Phiên Guest đã hết hạn hoặc mã truy cập đã thay đổi — các ghi chú cục bộ trên trình duyệt vẫn được giữ nguyên. Nhập lại mã mới hoặc đăng nhập bằng GitHub."
                : "Phiên Guest đã hết hạn và chế độ Guest hiện đã tắt — các ghi chú cục bộ trên trình duyệt vẫn được giữ nguyên. Đăng nhập bằng GitHub nếu bạn là chủ sở hữu."
              : "Phiên GitHub đã hết hạn — các bản nháp chưa đồng bộ trên trình duyệt vẫn được giữ nguyên. Đăng nhập lại để tiếp tục đồng bộ."}
          </div>
        )}

        {errText && (
          <div className="mt-4 flex items-start gap-2 rounded-xl border border-red-200/80 bg-red-50/70 px-3.5 py-2.5 text-left text-xs leading-relaxed text-red-700 dark:border-red-500/20 dark:bg-red-500/10 dark:text-red-300">
            <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
            <div className="space-y-1">
              <p>{errText}</p>
              {showStandaloneCookieTip && (
                <p className="text-[11px] text-red-600/90 dark:text-red-300/90">
                  Đang chạy ở chế độ PWA độc lập — nếu lỗi lặp lại, hãy mở URL này trực tiếp trong Safari/Chrome để đăng nhập.
                </p>
              )}
            </div>
          </div>
        )}

        <button
          type="button"
          disabled={loggingIn || guestLoggingIn}
          onClick={() => {
            if (loggingIn || guestLoggingIn) return;
            setLoggingIn(true);
            onLogin();
          }}
          className="mt-6 inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-zinc-900 px-5 py-2.5 text-sm font-medium text-white transition hover:bg-zinc-800 active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-60 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
        >
          {loggingIn ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.75} />
              Đang chuyển sang GitHub…
            </>
          ) : (
            <>
              <LogIn className="h-4 w-4" strokeWidth={1.75} />
              {isExpired && !isGuestExpired ? "Đăng nhập lại bằng GitHub" : "Đăng nhập bằng GitHub"}
            </>
          )}
        </button>

        {showGuestEntry && (
          <div className="mt-5 border-t border-zinc-200/80 pt-5 dark:border-white/[0.08]">
            <p className="text-[11.5px] font-medium text-zinc-500 dark:text-zinc-400">
              Hoặc trải nghiệm nhanh không cần GitHub
            </p>
            <form onSubmit={(e) => void handleGuestSubmit(e)} className="mt-2.5 space-y-2">
              <input
                type="password"
                value={guestCode}
                disabled={guestLoggingIn || loggingIn}
                onChange={(e) => {
                  setGuestCode(e.target.value);
                  if (guestError) setGuestError(null);
                }}
                placeholder="Nhập mã trải nghiệm Guest"
                aria-label="Nhập mã trải nghiệm Guest"
                autoComplete="off"
                className="w-full rounded-xl border border-zinc-200 bg-white px-3.5 py-2.5 text-sm text-zinc-900 outline-none transition placeholder:text-zinc-400 focus:border-zinc-400 focus:ring-2 focus:ring-zinc-900/10 disabled:opacity-60 dark:border-white/[0.1] dark:bg-[#141416] dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:border-white/30"
              />
              {guestError && (
                <p className="text-left text-xs text-red-600 dark:text-red-400">{guestError}</p>
              )}
              <button
                type="submit"
                disabled={guestLoggingIn || loggingIn || !onGuestLogin}
                className="inline-flex min-h-[42px] w-full items-center justify-center gap-2 rounded-xl border border-zinc-200/90 bg-white px-4 py-2 text-sm font-medium text-zinc-800 transition hover:bg-zinc-50 active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-60 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-100 dark:hover:bg-white/[0.08]"
              >
                {guestLoggingIn ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.75} />
                    Đang xác thực mã…
                  </>
                ) : (
                  <>
                    <KeyRound className="h-4 w-4" strokeWidth={1.75} />
                    Vào chế độ Guest
                  </>
                )}
              </button>
            </form>
          </div>
        )}

        <p className="mt-4 text-[11.5px] text-zinc-400 dark:text-zinc-500">
          {showGuestEntry
            ? "Không lưu ghi chú trên máy chủ · Dữ liệu Guest chỉ lưu tạm trên trình duyệt"
            : "Không lưu ghi chú trên máy chủ · Chỉ tài khoản chủ sở hữu mới được truy cập"}
        </p>
      </div>
    </div>
  );
}
