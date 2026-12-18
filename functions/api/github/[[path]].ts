import type { PagesHandler } from "../_lib/cfTypes";
import { assertMutationCsrf, jsonResponse, readSessionCookie } from "../_lib/session";

const GITHUB_UA = "Mize-Notion-Web/1.0";
const REPO_SEG_RE = /^[A-Za-z0-9._-]+$/;
const TOKEN_EXPIRY_SKEW_MS = 5_000;

function normalizePathSegments(raw: string | string[] | undefined): string[] | null {
  const parts = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split("/") : [];
  if (parts.length === 0) return null;
  const decoded: string[] = [];
  for (const part of parts) {
    if (!part) return null;
    let seg: string;
    try {
      seg = decodeURIComponent(part);
    } catch {
      return null;
    }
    if (
      !seg ||
      seg === "." ||
      seg === ".." ||
      seg.includes("/") ||
      seg.includes("\\") ||
      seg.includes("\0")
    ) {
      return null;
    }
    decoded.push(seg);
  }
  return decoded;
}

function isAllowedGithubPath(segments: string[]): boolean {
  if (segments.length === 1 && segments[0] === "user") return true;
  if (segments.length === 2 && segments[0] === "user" && segments[1] === "installations") {
    return true;
  }
  if (
    segments.length === 4 &&
    segments[0] === "user" &&
    segments[1] === "installations" &&
    /^\d+$/.test(segments[2]) &&
    segments[3] === "repositories"
  ) {
    return true;
  }
  if (segments[0] !== "repos" || segments.length < 3) return false;
  const [, owner, repo, ...rest] = segments;
  if (!REPO_SEG_RE.test(owner) || !REPO_SEG_RE.test(repo)) return false;
  if (rest.length === 0) return true;
  if (rest[0] === "commits") return true;
  if (rest[0] === "contents" && rest.length >= 2) return true;
  if (rest[0] === "git" && rest.length >= 2) {
    return (
      rest[1] === "ref" ||
      rest[1] === "refs" ||
      rest[1] === "trees" ||
      rest[1] === "blobs" ||
      rest[1] === "commits"
    );
  }
  return false;
}

export const onRequest: PagesHandler<{ path?: string | string[] }> = async ({
  request,
  env,
  params,
}) => {
  const csrfErr = assertMutationCsrf(request);
  if (csrfErr) return csrfErr;

  const session = await readSessionCookie(request, env);
  if (!session) {
    return jsonResponse({ code: "SESSION_MISSING", error: "Not authenticated" }, 401);
  }
  if (session.role === "guest") {
    return jsonResponse({ code: "GUEST_FORBIDDEN", error: "GitHub API is disabled in Guest mode" }, 403);
  }

  if (session.expiresAt && Date.now() >= session.expiresAt - TOKEN_EXPIRY_SKEW_MS) {
    return jsonResponse(
      { code: "TOKEN_EXPIRED", canRefresh: Boolean(session.refreshToken) },
      401
    );
  }

  const segments = normalizePathSegments(params.path);
  if (!segments || !isAllowedGithubPath(segments)) {
    return jsonResponse({ error: "GitHub API path is not allowed" }, 403);
  }

  const incomingUrl = new URL(request.url);
  const encodedPath = segments.map((s) => encodeURIComponent(s)).join("/");
  const targetUrl = `https://api.github.com/${encodedPath}${incomingUrl.search}`;

  const upstreamHeaders = new Headers({
    Authorization: `Bearer ${session.accessToken}`,
    Accept: request.headers.get("Accept") || "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": GITHUB_UA,
  });
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch) upstreamHeaders.set("If-None-Match", ifNoneMatch);
  const contentType = request.headers.get("Content-Type");
  if (contentType) upstreamHeaders.set("Content-Type", contentType);

  const method = request.method.toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";

  let upstream: Response;
  try {
    upstream = await fetch(targetUrl, {
      method,
      headers: upstreamHeaders,
      body: hasBody ? request.body : undefined,
    });
  } catch {
    return jsonResponse({ error: "Failed to reach GitHub API" }, 502);
  }

  // Never clear cookies on proxy 401 — let client serialize POST /api/auth/refresh
  if (upstream.status === 401) {
    return jsonResponse(
      { code: "TOKEN_EXPIRED", canRefresh: Boolean(session.refreshToken) },
      401
    );
  }

  const outHeaders = new Headers({
    "Cache-Control": "no-store",
  });
  const ct = upstream.headers.get("Content-Type");
  if (ct) outHeaders.set("Content-Type", ct);
  const etag = upstream.headers.get("ETag");
  if (etag) outHeaders.set("ETag", etag);
  const rateRem = upstream.headers.get("X-RateLimit-Remaining");
  if (rateRem) outHeaders.set("X-RateLimit-Remaining", rateRem);

  return new Response(upstream.body, {
    status: upstream.status,
    headers: outHeaders,
  });
};
