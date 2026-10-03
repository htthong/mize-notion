// Client-safe media helpers (no fs imports): shared by the FS adapter and
// the editor so validation limits and body rewrites stay identical.

export const MEDIA_MAX_BYTES = 20 * 1024 * 1024;

export const MEDIA_EXTS = ["png", "jpg", "jpeg", "gif", "webp", "pdf"] as const;

// Lowercase ext of a filename, query/hash stripped ("PHOTO.PNG?x=1" -> "png").
// "" when there is no ext.
export function mediaExtOf(filename: string): string {
  const cut = filename.split(/[?#]/, 1)[0];
  const base = cut.split(/[\\/]/).pop() ?? cut;
  const i = base.lastIndexOf(".");
  if (i <= 0) return "";
  return base.slice(i + 1).toLowerCase();
}

export function isMediaExtAllowed(filename: string): boolean {
  return (MEDIA_EXTS as readonly string[]).includes(mediaExtOf(filename));
}

export function mediaContentType(ext: string): string {
  switch (ext.toLowerCase()) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "pdf":
      return "application/pdf";
    default:
      return "application/octet-stream";
  }
}

// Display URL for a stored `./assets/<name>` path on a given page.
export function mediaServeUrl(pageId: string, assetName: string): string {
  return `/api/media/${pageId}/assets/${assetName}`;
}

// Stored bodies keep relative `./assets/` refs; the editor renders through
// the serve route, so bodies are rewritten on load (display) and rewritten
// back on save (stored). PageId-scoped so other pages' URLs never match.
export function toDisplayBody(body: string, pageId: string): string {
  return body.split("(./assets/").join(`(/api/media/${pageId}/assets/`);
}

export function toStoredBody(body: string, pageId: string): string {
  return body.split(`(/api/media/${pageId}/assets/`).join("(./assets/");
}
