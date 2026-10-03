import { promises as fs } from "fs";
import path from "path";
import type { PageReader, PageWriter } from "./ports";

// FS adapter for page files. Root layout:
//   <root>/pages/<folder>/main.md  — live pages
//   <root>/.trash/<trashName>/main.md — trashed pages
export function createFsPages(root: string): PageReader & PageWriter {
  const pagesDir = path.join(root, "pages");
  const trashDir = path.join(root, ".trash");
  const mainOf = (dir: string, name: string) => path.join(dir, name, "main.md");
  return {
    read: async (folder: string) => {
      try {
        return await fs.readFile(mainOf(pagesDir, folder), "utf8");
      } catch {
        return null;
      }
    },
    listFolders: async () => {
      const ents = await fs.readdir(pagesDir, { withFileTypes: true }).catch(() => []);
      return ents.filter((e) => e.isDirectory()).map((e) => e.name).sort();
    },
    write: async (folder: string, raw: string) => {
      await fs.mkdir(path.join(pagesDir, folder), { recursive: true });
      await fs.writeFile(mainOf(pagesDir, folder), raw, "utf8");
    },
    renameFolder: async (fromFolder: string, toFolder: string) => {
      if (fromFolder === toFolder) return;
      await fs.mkdir(pagesDir, { recursive: true });
      await fs.rename(path.join(pagesDir, fromFolder), path.join(pagesDir, toFolder));
    },
    moveToTrash: async (folder: string, trashName: string) => {
      await fs.mkdir(trashDir, { recursive: true });
      await fs.rename(path.join(pagesDir, folder), path.join(trashDir, trashName));
    },
    restoreFromTrash: async (trashName: string, folder: string) => {
      await fs.mkdir(pagesDir, { recursive: true });
      await fs.rename(path.join(trashDir, trashName), path.join(pagesDir, folder));
    },
    removeTrash: async (trashName: string) => {
      await fs.rm(path.join(trashDir, trashName), { recursive: true, force: true });
    },
    readTrash: async (trashName: string) => {
      try {
        return await fs.readFile(mainOf(trashDir, trashName), "utf8");
      } catch {
        return null;
      }
    },
    listTrash: async () => {
      const ents = await fs.readdir(trashDir, { withFileTypes: true }).catch(() => []);
      return ents.filter((e) => e.isDirectory()).map((e) => e.name).sort();
    },
  };
}
