import { promises as fs } from "fs";
import path from "path";
import type { PageReader, PageWriter } from "./ports";

function isBusyError(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return code === "EPERM" || code === "EBUSY";
}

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
      const from = path.join(pagesDir, folder);
      const to = path.join(trashDir, trashName);
      try {
        await fs.rename(from, to);
      } catch (e) {
        if (!isBusyError(e)) throw e;
        // Windows: a transient outside handle (dev watcher / AV) on a
        // runtime-created subdir (assets/) can fail the atomic rename with
        // EPERM/EBUSY. Fall back to copy + remove-source with retries. The
        // service adds the trash record only after we return, so throwing
        // here always leaves the page live (no half-moved state escapes).
        try {
          await fs.cp(from, to, { recursive: true });
        } catch (cpErr) {
          await fs.rm(to, { recursive: true, force: true }).catch(() => {});
          throw cpErr;
        }
        for (let attempt = 0; ; attempt++) {
          try {
            await fs.rm(from, { recursive: true, force: true });
            return;
          } catch (rmErr) {
            if (!isBusyError(rmErr) || attempt >= 2) {
              await fs.rm(to, { recursive: true, force: true }).catch(() => {});
              throw rmErr;
            }
            await new Promise((r) => setTimeout(r, 100));
          }
        }
      }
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
