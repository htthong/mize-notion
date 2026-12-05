"use client";

import { create } from "zustand";
import type { SharedFileEntry } from "@/src/client";

export type PendingSharePayload =
  | { kind: "text"; text: string; subject?: string }
  | { kind: "files"; files: SharedFileEntry[] };

interface MobileIntentState {
  pendingShare: PendingSharePayload | null;
  backExitHintVisible: boolean;
  biometricLocked: boolean;
  biometricChecking: boolean;
  setPendingShare: (payload: PendingSharePayload | null) => void;
  clearPendingShare: () => void;
  setBackExitHintVisible: (visible: boolean) => void;
  setBiometricLocked: (locked: boolean) => void;
  setBiometricChecking: (checking: boolean) => void;
}

export const useMobileIntent = create<MobileIntentState>()((set) => ({
  pendingShare: null,
  backExitHintVisible: false,
  biometricLocked: false,
  biometricChecking: false,

  setPendingShare: (payload) => set({ pendingShare: payload }),
  clearPendingShare: () => set({ pendingShare: null }),
  setBackExitHintVisible: (visible) => set({ backExitHintVisible: visible }),
  setBiometricLocked: (locked) => set({ biometricLocked: locked }),
  setBiometricChecking: (checking) => set({ biometricChecking: checking }),
}));
