import type { IndexShape, PageMeta, TrashEntry } from "./types";

export interface PageReader {
  read(folder: string): Promise<string | null>;
  listFolders(): Promise<string[]>;
}

export interface PageWriter {
  write(folder: string, raw: string): Promise<void>;
  renameFolder(fromFolder: string, toFolder: string): Promise<void>;
  moveToTrash(folder: string, trashName: string): Promise<void>;
  restoreFromTrash(trashName: string, folder: string): Promise<void>;
  removeTrash(trashName: string): Promise<void>;
  readTrash(trashName: string): Promise<string | null>;
  listTrash(): Promise<string[]>;
}

export interface IndexStore {
  load(): Promise<IndexShape | null>;
  saveAtomic(idx: IndexShape): Promise<void>;
  rebuild(): Promise<IndexShape>;
}

export interface TrashStore {
  list(): Promise<TrashEntry[]>;
  add(e: TrashEntry): Promise<void>;
  remove(id: string): Promise<void>;
}

export interface Clock {
  now(): string;
}

export interface IdGenerator {
  next(): string;
}

// Re-export consumed shapes so Task 4 can depend on ports.ts alone.
export type { IndexShape, PageMeta, TrashEntry };
