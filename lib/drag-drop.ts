export const MIZE_PAGE_DND_MIME = "application/x-mize-page-id";

export interface DragDataLike {
  types?: Iterable<string> | ArrayLike<string> | null;
  dropEffect?: "none" | "copy" | "link" | "move";
  getData?: (format: string) => string;
}

export interface DragEventLike {
  defaultPrevented: boolean;
  dataTransfer?: DragDataLike | null;
  preventDefault(): void;
}

export interface DragEventTargetLike {
  addEventListener(type: "dragover" | "drop", listener: (e: DragEventLike) => void): void;
  removeEventListener(type: "dragover" | "drop", listener: (e: DragEventLike) => void): void;
}

/**
 * Checks whether a drag operation carries external OS files (`"Files"` in `DataTransfer.types`).
 */
export function hasExternalFiles(dt: DragDataLike | null | undefined): boolean {
  if (!dt?.types) return false;
  return Array.from(dt.types).includes("Files");
}

/**
 * Resolves the dragged page ID from React/ref state or the app-specific page MIME payload.
 * Deliberately ignores `text/plain` so external text drops never reparent pages.
 */
export function extractDraggedPageId(
  draggingId: string | null | undefined,
  dt: DragDataLike | null | undefined
): string | null {
  const fromState = draggingId?.trim();
  if (fromState) return fromState;
  const fromMime = dt?.getData?.(MIZE_PAGE_DND_MIME)?.trim();
  return fromMime || null;
}

/**
 * Installs a bubble-phase window guard so unhandled external file drops do not
 * cause WebView2/WebKit to navigate away from the app.
 */
export function installExternalFileDropGuard(target: DragEventTargetLike): () => void {
  const onDragOver = (e: DragEventLike) => {
    if (e.defaultPrevented || !hasExternalFiles(e.dataTransfer)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
  };

  const onDrop = (e: DragEventLike) => {
    if (e.defaultPrevented || !hasExternalFiles(e.dataTransfer)) return;
    e.preventDefault();
  };

  target.addEventListener("dragover", onDragOver);
  target.addEventListener("drop", onDrop);

  return () => {
    target.removeEventListener("dragover", onDragOver);
    target.removeEventListener("drop", onDrop);
  };
}
