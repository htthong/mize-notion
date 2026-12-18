"use client";

import { create } from "zustand";
import { todayYmd } from "@/lib/tasks/selectors";
import { getMizeClient } from "@/src/client";
import type {
  CreateTaskInput,
  TaskItem,
  UpdateTaskInput,
} from "@/src/client/MizeClient";
import { useNotifications } from "./useNotifications";

interface TasksStore {
  tasks: TaskItem[];
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  createTask: (input: CreateTaskInput) => Promise<TaskItem | null>;
  updateTask: (id: string, patch: UpdateTaskInput) => Promise<TaskItem | null>;
  toggleTask: (id: string, done: boolean) => Promise<TaskItem | null>;
  rescheduleOverdue: (today?: string) => Promise<TaskItem[]>;
  deleteTask: (id: string) => Promise<boolean>;
  reset: () => void;
}

let refreshSeq = 0;
let latestRefreshPromise: Promise<void> | null = null;

/** Copies only defined patch keys while keeping explicit `null` values intact. */
function buildUpdateTaskPatch(patch: UpdateTaskInput): UpdateTaskInput {
  const clean: UpdateTaskInput = {};
  if (patch.title !== undefined) clean.title = patch.title;
  if (patch.dueDate !== undefined) clean.dueDate = patch.dueDate;
  if (patch.dueTime !== undefined) clean.dueTime = patch.dueTime;
  if (patch.reminderAt !== undefined) clean.reminderAt = patch.reminderAt;
  if (patch.repeat !== undefined) clean.repeat = patch.repeat;
  if (patch.pageId !== undefined) clean.pageId = patch.pageId;
  if (patch.notes !== undefined) clean.notes = patch.notes;
  if (patch.status !== undefined) clean.status = patch.status;
  return clean;
}

export const useTasks = create<TasksStore>((set, get) => ({
  tasks: [],
  loading: false,
  error: null,

  reset: () => {
    refreshSeq += 1;
    latestRefreshPromise = null;
    set({
      tasks: [],
      loading: false,
      error: null,
    });
  },

  refresh: () => {
    const seq = ++refreshSeq;
    let run!: Promise<void>;
    run = (async () => {
      set({ loading: true, error: null });
      try {
        const items = await getMizeClient().listTasks();
        if (seq !== refreshSeq) {
          const pending = latestRefreshPromise;
          if (pending && pending !== run) {
            await pending;
          }
          return;
        }
        set({ tasks: items, loading: false });
      } catch (e) {
        if (seq !== refreshSeq) {
          const pending = latestRefreshPromise;
          if (pending && pending !== run) {
            await pending;
          }
          return;
        }
        set({
          loading: false,
          error:
            e instanceof Error
              ? e.message
              : "Không tải được danh sách công việc",
        });
      } finally {
        if (latestRefreshPromise === run) {
          latestRefreshPromise = null;
        }
      }
    })();
    latestRefreshPromise = run;
    return run;
  },

  createTask: async (input) => {
    set({ error: null });
    try {
      const created = await getMizeClient().createTask(input);
      await get().refresh();
      void useNotifications.getState().refresh();
      return created;
    } catch (e) {
      set({
        error: e instanceof Error ? e.message : "Không thể tạo công việc",
      });
      return null;
    }
  },

  updateTask: async (id, patch) => {
    set({ error: null });
    try {
      const updated = await getMizeClient().updateTask(
        id,
        buildUpdateTaskPatch(patch)
      );
      await get().refresh();
      void useNotifications.getState().refresh();
      return updated;
    } catch (e) {
      set({
        error: e instanceof Error ? e.message : "Không thể cập nhật công việc",
      });
      return null;
    }
  },

  toggleTask: async (id, done) => {
    set({ error: null });
    try {
      const updated = await getMizeClient().toggleTask(id, done);
      await get().refresh();
      void useNotifications.getState().refresh();
      return updated;
    } catch (e) {
      set({
        error:
          e instanceof Error
            ? e.message
            : "Không thể đổi trạng thái công việc",
      });
      return null;
    }
  },

  rescheduleOverdue: async (today) => {
    set({ error: null });
    try {
      const moved = await getMizeClient().rescheduleOverdueTasks(
        today ?? todayYmd()
      );
      await get().refresh();
      void useNotifications.getState().refresh();
      return moved;
    } catch (e) {
      set({
        error:
          e instanceof Error
            ? e.message
            : "Không thể dời lịch công việc quá hạn",
      });
      return [];
    }
  },

  deleteTask: async (id) => {
    set({ error: null });
    try {
      const deleted = await getMizeClient().deleteTask(id);
      await get().refresh();
      void useNotifications.getState().refresh();
      return deleted;
    } catch (e) {
      set({
        error: e instanceof Error ? e.message : "Không thể xóa công việc",
      });
      return false;
    }
  },
}));
