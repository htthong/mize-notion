"use client";

import { create } from "zustand";
import { parseYmd, todayYmd } from "@/lib/tasks/selectors";

export type WorkspaceViewKind = "page" | "today" | "calendar";

interface WorkspaceViewStore {
  view: WorkspaceViewKind;
  focusedTaskId: string | null;
  calendarDate: string;
  openPage: () => void;
  openToday: (taskId?: string | null) => void;
  openCalendar: (dateYmd?: string) => void;
  setCalendarDate: (dateYmd: string) => void;
  setFocusedTask: (taskId: string | null) => void;
}

export const useWorkspaceView = create<WorkspaceViewStore>((set) => ({
  view: "page",
  focusedTaskId: null,
  calendarDate: todayYmd(),

  openPage: () => set({ view: "page", focusedTaskId: null }),

  openToday: (taskId) =>
    set({ view: "today", focusedTaskId: taskId ?? null }),

  openCalendar: (dateYmd) =>
    set((prev) => ({
      view: "calendar",
      focusedTaskId: null,
      calendarDate:
        dateYmd && parseYmd(dateYmd) ? dateYmd : prev.calendarDate,
    })),

  setCalendarDate: (dateYmd) =>
    set((prev) => ({
      calendarDate: parseYmd(dateYmd) ? dateYmd : prev.calendarDate,
    })),

  setFocusedTask: (taskId) => set({ focusedTaskId: taskId }),
}));
