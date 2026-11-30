import { canReparent } from "./pages/selectors";
import type { PageMeta } from "./pages/types";

export const MIZE_PAGE_DND_MIME = "application/x-mize-page-id";

export interface DragDataLike {
  types?: Iterable<string> | ArrayLike<string> | null;
  dropEffect?: "none" | "copy" | "link" | "move";
  getData?: (format: string) => string;
}

export interface DragEventLike {
  defaultPrevented: boolean;
  dataTransfer?: DragDataLike | null;
  target?: unknown;
  preventDefault(): void;
}

export interface DragEventTargetLike {
  addEventListener(
    type: "dragover" | "drop",
    listener: (e: DragEventLike) => void,
    options?: boolean
  ): void;
  removeEventListener(
    type: "dragover" | "drop",
    listener: (e: DragEventLike) => void,
    options?: boolean
  ): void;
}

function dragTypesOf(dt: DragDataLike | null | undefined): string[] {
  if (!dt?.types) return [];
  return Array.from(dt.types);
}

function isEditableTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as {
    tagName?: unknown;
    isContentEditable?: unknown;
    closest?: (selector: string) => unknown;
  };
  if (el.isContentEditable === true) return true;
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "INPUT" || tag === "TEXTAREA") return true;
  return typeof el.closest === "function"
    ? Boolean(el.closest("[contenteditable='true'], [contenteditable='']"))
    : false;
}

function shouldBlockNavigationDrop(e: DragEventLike): boolean {
  const types = dragTypesOf(e.dataTransfer);
  if (types.includes("Files")) return true;
  if (types.includes("text/uri-list") && !isEditableTarget(e.target)) return true;
  return false;
}

/**
 * Checks whether a drag operation carries external OS files (`"Files"` in `DataTransfer.types`).
 */
export function hasExternalFiles(dt: DragDataLike | null | undefined): boolean {
  return dragTypesOf(dt).includes("Files");
}

/**
 * Resolves the dragged page ID from React/ref state or the app-specific page MIME payload.
 * Ignores external file drops and `text/plain` so arbitrary external drops never reparent pages.
 */
export function extractDraggedPageId(
  draggingId: string | null | undefined,
  dt: DragDataLike | null | undefined
): string | null {
  if (hasExternalFiles(dt)) return null;
  const fromState = draggingId?.trim();
  if (fromState) return fromState;
  const fromMime = dt?.getData?.(MIZE_PAGE_DND_MIME)?.trim();
  return fromMime || null;
}

/**
 * Returns true if `srcId` can be dragged and dropped onto `targetId` as a child page.
 */
export function canDropPageOnRow(
  pages: Record<string, PageMeta>,
  srcId: string | null | undefined,
  targetId: string
): boolean {
  if (!srcId) return false;
  return canReparent(pages, srcId, targetId) && pages[srcId]?.parentId !== targetId;
}

/**
 * Returns true if `srcId` exists and is not already at `"root"`.
 */
export function canDropPageOnRoot(
  pages: Record<string, PageMeta>,
  srcId: string | null | undefined
): boolean {
  if (!srcId || !pages[srcId]) return false;
  return pages[srcId].parentId !== "root";
}

/**
 * Installs a bubble-phase window guard so unhandled external file or URL drops
 * do not cause WebView2/WebKit to navigate away from the app.
 */
export function installExternalFileDropGuard(target: DragEventTargetLike): () => void {
  const onDragOver = (e: DragEventLike) => {
    if (e.defaultPrevented || !shouldBlockNavigationDrop(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
  };

  const onDrop = (e: DragEventLike) => {
    if (e.defaultPrevented || !shouldBlockNavigationDrop(e)) return;
    e.preventDefault();
  };

  target.addEventListener("dragover", onDragOver, false);
  target.addEventListener("drop", onDrop, false);

  return () => {
    target.removeEventListener("dragover", onDragOver, false);
    target.removeEventListener("drop", onDrop, false);
  };
}
