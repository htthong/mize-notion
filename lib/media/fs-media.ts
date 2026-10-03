import { promises as fs } from "fs";
import path from "path";
import { slugify } from "../pages/types";
import type { IndexStore } from "../pages/ports";
import { MEDIA_EXTS, MEDIA_MAX_BYTES, mediaExtOf } from "./shared";
import type { MediaFile, MediaStore } from "./ports";

// Safe asset name: {YYYYMMDD-HHMMSS}-{rand4}-{slug}.{ext} (R-T7-safe).
// slug = slugify(basename) (T1), fallback "file" when the basename carries no
// latin content (slugify yields "untitled" for e.g. all-emoji names) — except
// a basename that literally is "untitled". ext is lowercased, query stripped.
// The filename never reaches the disk path except via slug+ext, so `..` or
// absolute names cannot escape assets/.
export function safeMediaName(filename: string, now: Date = new Date()): string {
  const ext = mediaExtOf(filename);
  const noQuery = filename.split(/[?#]/, 1)[0];
  const rawBase = (noQuery.split(/[\\/]/).pop() ?? noQuery).replace(/\.[^.]*$/, "");
  const base = rawBase.trim() || "file";
  let slug = slugify(base);
  if (slug === "untitled" && base.toLowerCase() !== "untitled") slug = "file";
  const rand = Math.random().toString(36).slice(2, 6);
  const p = (n: number) => String(n).padStart(2, "0");
  const ts = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(
    now.getMinutes()
  )}${p(now.getSeconds())}`;
  return `${ts}-${rand}-${slug}.${ext}`;
}

export function createFsMediaStore(root: string, index: IndexStore): MediaStore {
  return {
    save: async (pageId: string, file: MediaFile) => {
      if (file.data.byteLength > MEDIA_MAX_BYTES) {
        throw new Error(`media too large: ${file.data.byteLength} bytes (max ${MEDIA_MAX_BYTES})`);
      }
      const ext = mediaExtOf(file.name);
      if (!(MEDIA_EXTS as readonly string[]).includes(ext)) {
        throw new Error(`unsupported media type: ${ext || file.name}`);
      }
      const idx = await index.load();
      const meta = idx?.pages[pageId];
      if (!meta) throw new Error(`page not found: ${pageId}`);
      const dir = path.join(root, "pages", meta.folder, "assets");
      const name = safeMediaName(file.name);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, name), file.data);
      return { path: `./assets/${name}` };
    },
  };
}
