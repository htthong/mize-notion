"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Lock, Unlock } from "lucide-react";
import {
  BACK_PRIORITY,
  ESCAPE_PRIORITY,
  registerBackHandler,
  registerEscapeHandler,
} from "@/lib/mobile/backStack";
import { getMizeClient } from "@/src/client";
import { useMobileIntent } from "@/store/useMobileIntent";

export function MobileBiometricGate() {
  const locked = useMobileIntent((s) => s.biometricLocked);
  const checking = useMobileIntent((s) => s.biometricChecking);
  const setLocked = useMobileIntent((s) => s.setBiometricLocked);
  const setChecking = useMobileIntent((s) => s.setBiometricChecking);
  const [error, setError] = useState<string | null>(null);
  const autoPromptedRef = useRef(false);

  const attemptUnlock = useCallback(async () => {
    const client = getMizeClient();
    if (!client.authenticateBiometric) {
      setLocked(false);
      return;
    }
    setChecking(true);
    setError(null);
    try {
      if (client.getBiometricStatus) {
        const status = await client.getBiometricStatus().catch(() => null);
        if (status && (!status.available || !status.enrolled)) {
          setLocked(false);
          return;
        }
      }
      const ok = await client.authenticateBiometric("Xác thực để truy cập ghi chú Mize");
      if (ok) {
        setLocked(false);
      } else {
        setError("Chưa xác thực được. Bấm thử lại để mở khóa.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Xác thực sinh trắc học thất bại.");
    } finally {
      setChecking(false);
    }
  }, [setChecking, setLocked]);

  useEffect(() => {
    if (!locked) return;
    const unregEsc = registerEscapeHandler(ESCAPE_PRIORITY.LOCK, () => true);
    const unregBack = registerBackHandler(BACK_PRIORITY.MODAL + 20, () => true);
    return () => {
      unregEsc();
      unregBack();
    };
  }, [locked]);

  useEffect(() => {
    if (!locked) {
      autoPromptedRef.current = false;
      return;
    }
    if (!checking && !autoPromptedRef.current) {
      autoPromptedRef.current = true;
      void attemptUnlock();
    }
  }, [locked, checking, attemptUnlock]);

  if (!locked) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Khóa sinh trắc học Mize-Notion"
      className="safe-pt safe-pb safe-px fixed inset-0 z-[70] flex flex-col bg-white dark:bg-[#141416]"
    >
      <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
        <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-zinc-200 bg-zinc-50 text-zinc-800 dark:border-white/[0.1] dark:bg-white/[0.05] dark:text-zinc-100">
          <Lock className="h-6 w-6" strokeWidth={1.75} />
        </div>
        <h2 className="mt-4 text-base font-semibold text-zinc-900 dark:text-zinc-100">
          Mize đang được khóa
        </h2>
        <p className="mt-1.5 max-w-xs text-sm text-zinc-500 dark:text-zinc-400">
          Dùng vân tay, khuôn mặt hoặc mã PIN thiết bị để tiếp tục.
        </p>
        {error && (
          <p className="mt-3 text-xs text-red-600 dark:text-red-400">{error}</p>
        )}
        <button
          type="button"
          disabled={checking}
          onClick={() => void attemptUnlock()}
          className="mt-6 inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-zinc-900 px-5 py-2.5 text-sm font-medium text-white transition hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
        >
          <Unlock className="h-4 w-4" strokeWidth={1.75} />
          {checking ? "Đang xác thực…" : "Mở khóa Mize"}
        </button>
      </div>
    </div>
  );
}
