const OPENCODE_URL_RE = /(?:^|\/\/|\.)opencode\.ai(?:\/|:|$)/i;

export function isOpencodeBaseUrl(baseUrl: string): boolean {
  const trimmed = baseUrl.trim();
  if (!trimmed || !OPENCODE_URL_RE.test(trimmed)) return false;
  const schemeIdx = trimmed.indexOf("://");
  const withoutScheme = schemeIdx >= 0 ? trimmed.slice(schemeIdx + 3) : trimmed;
  const beforeQuery = withoutScheme.split(/[?#]/, 1)[0] ?? "";
  const slashIdx = beforeQuery.indexOf("/");
  const rawHost = slashIdx >= 0 ? beforeQuery.slice(0, slashIdx) : beforeQuery;
  const atIdx = rawHost.lastIndexOf("@");
  const hostNoAuth = atIdx >= 0 ? rawHost.slice(atIdx + 1) : rawHost;
  const host = (hostNoAuth.split(":", 1)[0] ?? "").trim().replace(/\.$/, "").toLowerCase();
  return host === "opencode.ai" || host.endsWith(".opencode.ai");
}
