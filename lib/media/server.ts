import { promises as fs } from "fs";
import path from "path";
import { createFsIndexStore } from "../pages/fs-index";
import { resolveRoot } from "../pages/server";
import { createFsMediaMaintenance, createFsMediaStore } from "./fs-media";
import { mediaContentType, mediaExtOf } from "./shared";
import type { MediaMaintenance, MediaStore } from "./ports";

// Composition root for media (mirrors lib/pages/server.ts): the ONLY place
// that wires FS adapters into the MediaStore. Route handlers call
// getMediaStore()/getMediaAsset() and never touch fs/* directly, keeping the
// routes DIP-clean. root defaults to resolveRoot() per call (evaluated at
// call time, not import time).
// (R-T7-env: no server.ts change needed — same pattern).

export function getMediaStore(root: string = resolveRoot()): MediaStore {
  return createFsMediaStore(root, createFsIndexStore(root));
}

export function getMediaMaintenance(root: string = resolveRoot()): MediaMaintenance {
  return createFsMediaMaintenance(root, createFsIndexStore(root));
}

export interface MediaAsset {
  data: Buffer;
  contentType: string;
  fileName: string;
}

// Resolve pageId -> folder via the index, then serve one file from that
// page's assets/. Returns null for missing files/dirs; throws
// `page not found: <id>` for unknown pageId. Traversal-safe: the normalized
// resolved path must stay strictly under assets/ (`..` + absolute segments
// collapse via join+normalize and fail the startsWith check).
export async function getMediaAsset(
  pageId: string,
  segs: string[],
  root: string = resolveRoot()
): Promise<MediaAsset | null> {
  const idx = await createFsIndexStore(root).load();
  const meta = idx?.pages[pageId];
  if (!meta) throw new Error(`page not found: ${pageId}`);
  const assetsDir = path.join(root, "pages", meta.folder, "assets");
  // The URL carries the assets/ prefix (/api/media/<id>/assets/<file>), so
  // resolve from the page folder and require the result to stay strictly
  // under assets/.
  const resolved = path.normalize(path.join(root, "pages", meta.folder, ...segs));
  if (!resolved.startsWith(assetsDir + path.sep)) return null;
  let st;
  try {
    st = await fs.stat(resolved);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  const data = await fs.readFile(resolved);
  return { data, contentType: mediaContentType(mediaExtOf(resolved)), fileName: path.basename(resolved) };
}
