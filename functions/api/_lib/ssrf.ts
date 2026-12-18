const ALLOWED_FORWARD_HEADERS = new Set([
  "http-referer",
  "x-title",
  "x-opencode-session",
  "x-session-id",
  "x-client-request-id",
  "anthropic-version",
]);

function isBlockedHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".localdomain") ||
    host.endsWith(".internal") ||
    host.endsWith(".arpa")
  ) {
    return true;
  }
  // Reject IPv6 literals (URL.hostname wraps them in brackets or contains colons)
  if (host.startsWith("[") || host.includes(":")) return true;
  // Reject IPv4 dotted literals and numeric/hex/octal single-label IP encodings
  if (/^\d+(?:\.\d+){0,3}$/.test(host)) return true;
  if (/^0x[0-9a-f]+$/i.test(host)) return true;
  if (/^0[0-7]+(?:\.0?[0-7]+)*$/.test(host)) return true;
  // Require at least one dot (public DNS hostname)
  if (!host.includes(".")) return true;
  return false;
}

function hasUnsafePathSegments(rawUrl: string): boolean {
  const afterScheme = rawUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "");
  const slashIdx = afterScheme.indexOf("/");
  if (slashIdx < 0) return true;
  const rawPath = afterScheme.slice(slashIdx).split(/[?#]/, 1)[0];
  if (rawPath.includes("\\")) return true;
  for (const rawSeg of rawPath.split("/")) {
    if (!rawSeg) continue;
    let cur = rawSeg;
    for (let i = 0; i < 3; i += 1) {
      if (cur === "." || cur === ".." || cur.includes("/") || cur.includes("\\") || cur.includes("\0")) {
        return true;
      }
      if (!cur.includes("%")) break;
      let next: string;
      try {
        next = decodeURIComponent(cur);
      } catch {
        return true;
      }
      if (next === cur) break;
      cur = next;
    }
    if (
      cur === "." ||
      cur === ".." ||
      cur.includes("/") ||
      cur.includes("\\") ||
      cur.includes("\0") ||
      cur.includes("%")
    ) {
      return true;
    }
  }
  return false;
}

export function isOpencodeHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!host || host.startsWith(".")) return false;
  return host === "opencode.ai" || host.endsWith(".opencode.ai");
}

export function validateAiProxyTargetUrl(
  rawUrl: string
): { ok: true; url: URL } | { ok: false; reason: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, reason: "Missing targetUrl" };
  }
  if (hasUnsafePathSegments(trimmed)) {
    return { ok: false, reason: "Path traversal or unsafe encoding is not allowed" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Invalid URL" };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "Only https:// AI endpoints are allowed" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "Credentials in URL are not allowed" };
  }
  if (parsed.port && parsed.port !== "443") {
    return { ok: false, reason: "Non-standard ports are not allowed" };
  }
  if (isBlockedHostname(parsed.hostname)) {
    return { ok: false, reason: "Blocked or private hostname" };
  }
  const normPath = parsed.pathname.replace(/\/+$/, "");
  if (!normPath.endsWith("/models") && !normPath.endsWith("/chat/completions")) {
    return {
      ok: false,
      reason: "Target path must end with /models or /chat/completions",
    };
  }
  return { ok: true, url: parsed };
}

export function filterAiForwardHeaders(
  extraHeaders?: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!extraHeaders) return out;
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (typeof v !== "string") continue;
    const lower = k.trim().toLowerCase();
    if (!ALLOWED_FORWARD_HEADERS.has(lower)) continue;
    if (/[\r\n]/.test(v)) continue;
    out[k.trim()] = v.trim();
  }
  return out;
}
