"use client";

import { AlertTriangle, Cloud, CloudOff, RefreshCw, ShieldAlert, UserRound } from "lucide-react";
import { getMizeClient, getWebRuntimeBridge } from "@/src/client";
import { useSync } from "@/store/useSync";
import type { SettingsTab } from "../SettingsDialog";

export function ShellSyncBar({
  onOpenSettings,
}: {
  onOpenSettings: (tab: SettingsTab) => void;
}) {
  const syncState = useSync((s) => s.state);
  const syncBusy = useSync((s) => s.busy);
  const isGuest = getWebRuntimeBridge()?.getSnapshot().authMode === "guest";

  if (isGuest) {
    return (
      <div className="border-t border-zinc-200/70 px-2 py-1 dark:border-white/[0.07]">
        <button
          type="button"
          onClick={() => onOpenSettings("general")}
          title="Đang dùng chế độ Guest — bấm để quản lý dữ liệu trình duyệt hoặc thoát"
          className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-[12px] font-medium text-zinc-600 transition hover:bg-black/[0.05] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-zinc-100"
        >
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-zinc-400 dark:bg-zinc-500" />
          <UserRound className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
          <span className="min-w-0 flex-1 truncate text-left">
            Chế độ Guest · Lưu trên trình duyệt
          </span>
        </button>
      </div>
    );
  }

  if (!syncState || !getMizeClient().syncNow) return null;
  const status = syncBusy ? "syncing" : syncState.status;

  let label = "Kết nối GitHub…";
  let dotCls = "bg-zinc-400";
  let Icon = Cloud;
  let onClick = () => onOpenSettings("github");
  let title = "Cấu hình đồng bộ GitHub trong Cài đặt";

  if (status === "syncing") {
    label = "Đang đồng bộ…";
    dotCls = "bg-zinc-700 dark:bg-zinc-200 animate-pulse";
    Icon = RefreshCw;
    onClick = () => {};
    title = "Đang đồng bộ với GitHub";
  } else if (status === "conflict") {
    label = `Xung đột (${syncState.conflicts.length})`;
    dotCls = "bg-amber-500";
    Icon = AlertTriangle;
    onClick = () => useSync.getState().openConflicts();
    title = "Bấm để xử lý xung đột đồng bộ";
  } else if (status === "blockedSecrets") {
    label = `Phát hiện API key (${syncState.secretWarnings?.length ?? 0})`;
    dotCls = "bg-rose-500";
    Icon = ShieldAlert;
    onClick = () => useSync.getState().openSecretWarnings();
    title = "Đồng bộ tạm dừng vì phát hiện API key — bấm để xem chi tiết";
  } else if (status === "dirty") {
    label = `Chưa đồng bộ (${syncState.dirtyCount})`;
    dotCls = "bg-amber-500";
    Icon = Cloud;
    onClick = () => void useSync.getState().syncNow();
    title = `${syncState.repo ?? "GitHub"} (${syncState.branch}) — bấm để đồng bộ ngay`;
  } else if (status === "idle") {
    label = "Đã đồng bộ";
    dotCls = "bg-emerald-500";
    Icon = Cloud;
    onClick = () => void useSync.getState().syncNow();
    title = `${syncState.repo ?? "GitHub"} (${syncState.branch}) — bấm để kiểm tra cập nhật`;
  } else if (status === "offline") {
    label = "Ngoại tuyến";
    dotCls = "bg-zinc-400";
    Icon = CloudOff;
    onClick = () => void useSync.getState().syncNow();
    title = syncState.lastError ?? "Không có kết nối mạng — bấm để thử lại";
  } else if (status === "error") {
    label = "Lỗi sync";
    dotCls = "bg-rose-500";
    Icon = AlertTriangle;
    onClick = () => onOpenSettings("github");
    title = syncState.lastError ?? "Lỗi đồng bộ GitHub — bấm để kiểm tra cài đặt";
  }

  return (
    <div className="border-t border-zinc-200/70 px-2 py-1 dark:border-white/[0.07]">
      <button
        type="button"
        disabled={status === "syncing"}
        onClick={onClick}
        title={title}
        className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-[12px] font-medium text-zinc-600 transition hover:bg-black/[0.05] hover:text-zinc-900 disabled:opacity-60 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-zinc-100"
      >
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotCls}`} />
        <Icon
          className={`h-3.5 w-3.5 shrink-0 ${status === "syncing" ? "animate-spin" : ""}`}
          strokeWidth={1.75}
        />
        <span className="min-w-0 flex-1 truncate text-left">{label}</span>
      </button>
    </div>
  );
}
