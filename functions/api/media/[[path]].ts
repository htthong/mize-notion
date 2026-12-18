import type { PagesHandler } from "../_lib/cfTypes";
import { jsonResponse, readSessionCookie } from "../_lib/session";

const GITHUB_UA = "Mize-Notion-Web/1.0";
const REPO_SEG_RE = /^[A-Za-z0-9._-]+$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]+$/;
const TOKEN_EXPIRY_SKEW_MS = 5_000;

const SAFE_MEDIA_MIMES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  bmp: "image/bmp",
  pdf: "application/pdf",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
};

function decodeSafeSegments(raw: string | string[] | undefined): string[] | null {
  const parts = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split("/") : [];
  if (parts.length !== 7) return null;
  const out: string[] = [];
  for (const part of parts) {
    if (!part) return null;
    let seg: string;
    try {
      seg = decodeURIComponent(part);
    } catch {
      return null;
    }
    if (!seg || seg === "." || seg === ".." || seg.includes("\\") || seg.includes("\0")) {
      return null;
    }
    out.push(seg);
  }
  return out;
}

export const onRequestGet: PagesHandler<{ path?: string | string[] }> = async ({
  request,
  env,
  params,
}) => {
  const session = await readSessionCookie(request, env);
  if (!session) {
    return jsonResponse({ code: "SESSION_MISSING", error: "Not authenticated" }, 401);
  }
  if (session.role === "guest") {
    return jsonResponse(
      { code: "GUEST_FORBIDDEN", error: "GitHub media proxy is disabled in Guest mode" },
      403
    );
  }
  if (session.expiresAt && Date.now() >= session.expiresAt - TOKEN_EXPIRY_SKEW_MS) {
    return jsonResponse(
      { code: "TOKEN_EXPIRED", canRefresh: Boolean(session.refreshToken) },
      401
    );
  }

  const segs = decodeSafeSegments(params.path);
  if (!segs) {
    return jsonResponse({ error: "Invalid media path" }, 403);
  }

  const [owner, repo, branch, area, folder, assetsDir, fileName] = segs;
  if (
    !REPO_SEG_RE.test(owner) ||
    !REPO_SEG_RE.test(repo) ||
    !BRANCH_RE.test(branch) ||
    branch.includes("..") ||
    (area !== "pages" && area !== ".trash") ||
    folder.includes("/") ||
    assetsDir !== "assets" ||
    fileName.includes("/")
  ) {
    return jsonResponse({ error: "Media path is not allowed" }, 403);
  }

  const dotIdx = fileName.lastIndexOf(".");
  const ext = dotIdx > 0 ? fileName.slice(dotIdx + 1).toLowerCase() : "";
  const mime = SAFE_MEDIA_MIMES[ext];
  if (!mime) {
    return jsonResponse({ error: "Unsupported media file type" }, 403);
  }

  const relPath = [area, folder, "assets", fileName]
    .map((s) => encodeURIComponent(s))
    .join("/");
  const targetUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${relPath}?ref=${encodeURIComponent(branch)}`;

  let upstream: Response;
  try {
    upstream = await fetch(targetUrl, {
      headers: {
        Authorization: `Bearer ${session.accessToken}`,
        Accept: "application/vnd.github.raw+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": GITHUB_UA,
      },
    });
  } catch {
    return jsonResponse({ error: "Failed to fetch media from GitHub" }, 502);
  }

  if (upstream.status === 401) {
    return jsonResponse(
      { code: "TOKEN_EXPIRED", canRefresh: Boolean(session.refreshToken) },
      401
    );
  }
  if (!upstream.ok) {
    return jsonResponse({ error: "Media not found" }, upstream.status);
  }

  return new Response(upstream.body, {
    status: 200,
    headers: {
      "Content-Type": mime,
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox",
    },
  });
};
