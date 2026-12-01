"use client";

import { create } from "zustand";
import type { PreparedAttachment } from "@/lib/ai/client-files";

export type CaptureMode = "region" | "block";

export interface PendingSelection {
  text: string;
  pageId?: string | null;
  pageTitle?: string;
  intent?: "ask" | "extract_tasks";
}

interface AiCaptureState {
  active: boolean;
  mode: CaptureMode;
  reopenChatOnFinish: boolean;
  queuedAttachments: PreparedAttachment[];
  pendingSelection: PendingSelection | null;
  startCapture: (mode?: CaptureMode, reopenChatOnFinish?: boolean) => void;
  setMode: (mode: CaptureMode) => void;
  cancelCapture: () => boolean;
  enqueueAttachment: (item: PreparedAttachment) => void;
  consumeQueuedAttachments: () => PreparedAttachment[];
  enqueueSelection: (selection: PendingSelection) => void;
  consumePendingSelection: () => PendingSelection | null;
}

export const useAiCapture = create<AiCaptureState>()((set, get) => ({
  active: false,
  mode: "region",
  reopenChatOnFinish: false,
  queuedAttachments: [],
  pendingSelection: null,

  startCapture: (mode = "region", reopenChatOnFinish = false) =>
    set({
      active: true,
      mode,
      reopenChatOnFinish,
    }),

  setMode: (mode) => set({ mode }),

  cancelCapture: () => {
    const shouldReopen = get().reopenChatOnFinish;
    set({
      active: false,
      reopenChatOnFinish: false,
    });
    return shouldReopen;
  },

  enqueueAttachment: (item) =>
    set((state) => ({
      active: false,
      reopenChatOnFinish: false,
      queuedAttachments: [...state.queuedAttachments, item],
    })),

  consumeQueuedAttachments: () => {
    const items = get().queuedAttachments;
    if (items.length === 0) return [];
    set({ queuedAttachments: [] });
    return items;
  },

  enqueueSelection: (selection) => set({ pendingSelection: selection }),

  consumePendingSelection: () => {
    const item = get().pendingSelection;
    if (!item) return null;
    set({ pendingSelection: null });
    return item;
  },
}));
