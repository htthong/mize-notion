# Mize-Notion Web Guest Mode & Server-Side OpenCode AI — Design Specification

**Date:** 2026-12-18  
**Status:** Draft (pending user approval)  
**Scope:** Stateless Guest access mode on Mize-Notion Web (Cloudflare Pages) using a fixed server-side access code (`GUEST_ACCESS_CODE`), an empty browser-only workspace (`guest@local` in IndexedDB), and unrestricted OpenCode AI powered by a server-only API key (`GUEST_OPENCODE_API_KEY`) that is never exposed to or extractable from the browser.

---

## 1. Intent & Why

Mize-Notion Web on Cloudflare Pages currently locks the entire app behind single-owner GitHub App OAuth (`ALLOWED_GITHUB_USER`). That protects the owner's private notes repository, but makes it impossible to let a friend, colleague, or reviewer quickly try the app (editor, page tree, backlinks, tasks/calendar, and Mize AI) without signing in with GitHub or supplying their own AI API key.

This feature adds an optional, zero-storage **Guest Mode** so anyone given the owner's fixed verification code can immediately enter an empty sandbox notebook in their browser and try all Mize AI capabilities via OpenCode — while guaranteeing:
1. Guests can **never** access the owner's GitHub account, repositories, or cached local owner data.
2. Guests can **never** see, inspect, or exfiltrate `GUEST_OPENCODE_API_KEY`.
3. The owner can revoke all active Guest sessions instantly by changing or removing `GUEST_ACCESS_CODE` in Cloudflare Pages environment variables, without signing out their own GitHub session.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **Zero Cloudflare Storage:** Remains 100% stateless on Cloudflare Pages Functions (no D1, KV, R2, or Durable Objects).
- **Fixed Passcode Login with Instant Revocation:** `POST /api/auth/guest` checks `GUEST_ACCESS_CODE` via constant-time comparison and issues an AES-256-GCM `HttpOnly` session cookie carrying `role: "guest"` and `codeHash` (SHA-256 of `GUEST_ACCESS_CODE`). Rotating or deleting `GUEST_ACCESS_CODE` immediately invalidates every active Guest cookie on the next request without touching GitHub sessions.
- **Strict Server-Side OpenCode Key Confidentiality:** `GUEST_OPENCODE_API_KEY` stays strictly inside Cloudflare Pages Functions (`functions/api/ai/proxy.ts`). It is injected into upstream `Authorization: Bearer ...` **only** when the authenticated session has `role === "guest"`, the client did not provide its own BYOK `apiKey`, and the validated target URL hostname is strictly `opencode.ai` or `*.opencode.ai` (with `redirect: "manual"`).
- **Unrestricted AI Experience for Guests:** Full parity with owner Web AI — streaming chat, multi-step note/task tools, vision, PDF extraction/rendering, OpenCode auto-reasoning-effort (`BL-42`), `/models` listing, switching between OpenCode Go and OpenCode Zen, and optional BYOK override for any provider.
- **Clean Empty Local Workspace & Browser Isolation:** Guest starts with an empty workspace in IndexedDB under `guest@local::*` and AI preferences under `mize:web:guest:ai-settings`. Local images survive page reloads via IndexedDB `blob:` hydration. Guest data and logout never read or wipe owner's `owner/repo@main::*` cache or `mize:web:ai-settings`.
- **Safe Opt-In Default:** When `GUEST_ACCESS_CODE` is unset or empty, Guest UI is hidden on `WebAuthGate` and `POST /api/auth/guest` returns `403 GUEST_DISABLED`.
- **Zero Impact on Desktop/Android & Existing GitHub Web Sessions:** No changes to `crates/`, `src-tauri/`, or desktop builds. Existing GitHub session cookies (without `role`) remain valid without forcing re-login.

### Non-Goals
- Server-side rate limiting, per-guest quotas, or usage tracking (requires stateful storage; owners control spend via OpenCode key budget limits and `GUEST_ACCESS_CODE` rotation).
- Pre-populated sample/demo notes or tasks (explicitly decided: Guest workspace starts completely empty).
- GitHub sync, repo picker, or version history inside Guest mode.
- Multiple guest passcodes or per-guest accounts.

### Anti-Goals (Failure Conditions)
- Exposing `GUEST_OPENCODE_API_KEY` in any HTTP response, HTML/JS bundle, cookie payload, error string, or `localStorage`/`IndexedDB`.
- Injecting `GUEST_OPENCODE_API_KEY` into any non-OpenCode hostname (e.g. a guest pointing Base URL to an attacker-controlled server to capture the `Authorization` header).
- Allowing a Guest cookie to reach `/api/github/*`, `/api/media/*`, or `/api/auth/refresh`.
- Sending the passcode in URL query parameters (must be `POST` JSON body only).
- Wiping an owner's cached GitHub IndexedDB workspace or personal BYOK key when testing/exiting Guest mode on the same browser.
- Violating repo architecture guardrails (`npm run check:arch`, 1000 LOC file cap, UI import boundaries).

---

## 3. Architectural Approaches Considered

| Approach | Summary | Trade-offs | Decision |
|---|---|---|---|
| **1. Code-fingerprint bound Guest cookie (`codeHash`) + Host-pinned server OpenCode key injection (Unrestricted AI)** | `POST /api/auth/guest` issues an encrypted `HttpOnly` cookie with `role: "guest"` and `codeHash = SHA-256(GUEST_ACCESS_CODE)`. `readSessionCookie` verifies `codeHash` against current env on every request. `/api/ai/proxy` injects `GUEST_OPENCODE_API_KEY` server-side strictly for `opencode.ai` / `*.opencode.ai` when client sends no key; Guest keeps full AI freedom (model picker, Go/Zen, optional BYOK for other providers). | Zero Cloudflare DB/KV; instant revocation of all active Guest sessions when code is rotated/removed without kicking out the owner's GitHub session; key cannot be read or exfiltrated; matches unrestricted AI requirement. Slight nuance: if Guest manually switches to OpenAI/Gemini without entering BYOK key, UI prompts them to add a key or switch back to OpenCode. | **Selected** |
| **2. Same `codeHash` cookie, but lock Guest AI strictly to OpenCode only** | Blocks non-OpenCode target hosts in `/api/ai/proxy` for Guests and hides non-OpenCode presets and API key input in `AiSettingsTab`. | Simpler AI settings UI and smaller proxy surface for Guests, but prevents Guests from optionally trying their own BYOK key with OpenAI/Gemini/OpenRouter. | Rejected (conflicts with unrestricted AI goal) |
| **3. Short-TTL Guest cookie without `codeHash`** | Simpler cookie check relying solely on a 24h expiry timestamp. | Rotating or removing `GUEST_ACCESS_CODE` does not revoke already-issued Guest sessions until TTL expires (unless `SESSION_SECRET` is also rotated, which logs out the owner). | Rejected (weaker revocation for an unmetered AI key) |

---

## 4. Constraints & Base Branch Note

- **Base Branch:** Local `main` is currently 8 commits behind `origin/main` (which includes `BL-39` web auth refresh hardening, `BL-38` AI prompt parity, and `BL-42` OpenCode reasoning effort). Implementation MUST branch from the latest `origin/main`.
- **Stateless Cloudflare Pages Functions:** All backend code lives under `functions/` (`functions/tsconfig.json`, Web Crypto API only, no Node built-ins).
- **UI & Architecture Guardrails:** Components under `components/` must import only from `@/src/client` (never deep-import `src/client/web/*`), keep default workspace minimal, and pass `npm run check:arch`.

---

## 5. Detailed Design

### 5.1 Cloudflare Pages Environment Variables (`functions/api/_lib/cfTypes.ts`)

Extend `MizePagesEnv` with optional Guest configuration:

| Variable | Type | Required | Default | Purpose |
|---|---|---|---|---|
| `GUEST_ACCESS_CODE` | Secret | No | *(unset -> Guest disabled)* | Fixed verification code required by `POST /api/auth/guest` |
| `GUEST_OPENCODE_API_KEY` | Secret | No | *(unset -> Guest has no server AI key)* | Server-only OpenCode API key injected by `/api/ai/proxy` for Guests |
| `GUEST_OPENCODE_BASE_URL` | Plain | No | `https://opencode.ai/zen/go/v1` | Default OpenCode endpoint pre-selected for Guests. Validated as `https:` on `opencode.ai` / `*.opencode.ai`; invalid values fall back to default. |
| `GUEST_OPENCODE_MODEL` | Plain | No | `deepseek-v4.1-flash` (Go) or `big-pickle` (Zen) | Default OpenCode model pre-selected for Guests |
| `GUEST_SESSION_TTL_HOURS` | Plain | No | `168` (7 days, clamped `1..720`) | Lifetime of Guest session cookie & payload `expiresAt` |

### 5.2 Session Cookie & Cryptography (`functions/api/_lib/crypto.ts`, `functions/api/_lib/session.ts`)

#### Payload Shape (Backward-Compatible)
```ts
export interface GithubSessionPayload {
  v: 1;
  role?: "github"; // omitted in legacy cookies -> treated as "github"
  login: string;
  name?: string;
  avatarUrl?: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  issuedAt: number;
}

export interface GuestSessionPayload {
  v: 1;
  role: "guest";
  login: "guest";
  name: "Guest";
  codeHash: string; // base64url(SHA-256(trimmed GUEST_ACCESS_CODE))
  issuedAt: number;
  expiresAt: number;
}

export type EncryptedSessionPayload = GithubSessionPayload | GuestSessionPayload;
```

- **Constant-Time Passcode Comparison (`crypto.ts`):**
  - `sha256Base64Url(input: string): Promise<string>` computes SHA-256 digest and encodes via `bytesToBase64Url`.
  - `timingSafeEqualStrings(a: string, b: string): Promise<boolean>` hashes both `a` and `b` with SHA-256 into fixed 32-byte buffers before comparing via `timingSafeEqualBytes`, preventing passcode-length side channels.
- **Validation in `decryptSessionPayload`:**
  - If `parsed.role === "guest"`: require `parsed.v === 1`, non-empty `codeHash`, finite `issuedAt`, finite `expiresAt`, and reject if `accessToken` is present.
  - Otherwise (`parsed.role === undefined || parsed.role === "github"`): keep existing validation (`v === 1`, non-empty `login`, non-empty `accessToken`, finite `issuedAt`).
- **Guest Verification in `readSessionCookie(request, env)`:**
  - After decrypting, if `session.role === "guest"`:
    1. Read `guestEnv = readTrimmedGuestEnv(env)`.
    2. If `!guestEnv.accessCode` -> return `null` (Guest disabled).
    3. If `Date.now() >= session.expiresAt` -> return `null` (expired).
    4. Compute `expectedHash = await sha256Base64Url(guestEnv.accessCode)` and compare with `session.codeHash` via `timingSafeEqualBytes` (decoded or UTF-8 bytes of equal length). If mismatch -> return `null` (instant revocation).
- **Cookie `Max-Age`:** `buildSessionSetCookie(encoded, isHttps, maxAgeSec = SESSION_MAX_AGE_SEC)` accepts optional `maxAgeSec` so Guest cookies set `Max-Age=${guestEnv.sessionTtlSec}` while GitHub cookies keep 30 days.

### 5.3 Backend Endpoints (`functions/api/*`)

#### 1. `POST /api/auth/guest` (`functions/api/auth/guest.ts` — NEW)
- Enforces `assertMutationCsrf(request)` (`X-Mize-Web: 1` + same-origin check).
- Requires `SESSION_SECRET` (`>= 16` chars); otherwise returns `500 { code: "SERVER_MISCONFIGURED", error: "Server session secret is not configured" }`.
- Checks `guestEnv.accessCode`; if empty, returns `403 { code: "GUEST_DISABLED", error: "Chế độ Guest hiện chưa được bật." }`.
- Parses JSON body `{ code?: unknown }`; rejects missing/non-string/empty/`> 256` chars with `400 { code: "INVALID_REQUEST", error: "Vui lòng nhập mã xác nhận." }`.
- Compares `code.trim()` against `guestEnv.accessCode` via `timingSafeEqualStrings`. On mismatch -> `401 { code: "INVALID_GUEST_CODE", error: "Mã xác nhận không đúng." }`.
- On match -> creates `GuestSessionPayload` (`codeHash`, `issuedAt = now`, `expiresAt = now + ttlMs`), encrypts with `SESSION_SECRET`, sets `Set-Cookie` via `buildSessionSetCookie(encoded, isHttps, guestEnv.sessionTtlSec)`, and returns `200` JSON:
  ```json
  {
    "authenticated": true,
    "authMode": "guest",
    "guestEnabled": true,
    "user": { "login": "guest", "name": "Guest" },
    "expiresAt": 1766000000000,
    "issuedAt": 1765395200000,
    "canRefresh": false,
    "guestAi": {
      "configured": true,
      "defaultBaseUrl": "https://opencode.ai/zen/go/v1",
      "defaultModel": "deepseek-v4.1-flash"
    }
  }
  ```

#### 2. `GET /api/auth/me` (`functions/api/auth/me.ts`)
- Always computes `guestEnabled = Boolean(guestEnv.accessCode)`.
- **Unauthenticated:** returns `{ authenticated: false, guestEnabled, defaultRepo, defaultBranch, appInstallUrl }`.
- **Guest session (`session.role === "guest"`):** returns `{ authenticated: true, authMode: "guest", guestEnabled: true, user: { login: "guest", name: "Guest" }, expiresAt: session.expiresAt, issuedAt: session.issuedAt, canRefresh: false, guestAi: { configured: Boolean(guestEnv.opencodeApiKey), defaultBaseUrl: guestEnv.defaultBaseUrl, defaultModel: guestEnv.defaultModel } }`. Does **not** return `GUEST_OPENCODE_API_KEY`, `defaultRepo`, or `appInstallUrl`.
- **GitHub session:** returns `authMode: "github"`, `guestEnabled`, plus all existing fields unchanged.

#### 3. Hard-Blocking Guest on GitHub Endpoints
- `functions/api/github/[[path]].ts`: if `session.role === "guest"` -> `403 { code: "GUEST_FORBIDDEN", error: "GitHub API is disabled in Guest mode" }`.
- `functions/api/media/[[path]].ts`: if `session.role === "guest"` -> `403 { code: "GUEST_FORBIDDEN", error: "GitHub media proxy is disabled in Guest mode" }`.
- `functions/api/auth/refresh.ts`: check `readSessionCookie` before GitHub OAuth refresh; if `session?.role === "guest"` -> `403 { code: "GUEST_FORBIDDEN", error: "Guest sessions cannot refresh GitHub tokens" }` (without clearing the Guest cookie).

#### 4. Host-Pinned OpenCode Key Injection (`functions/api/ai/proxy.ts` + `functions/api/_lib/ssrf.ts`)
- Export `isOpencodeHostname(hostname: string): boolean` in `functions/api/_lib/ssrf.ts`:
  ```ts
  export function isOpencodeHostname(hostname: string): boolean {
    const host = hostname.trim().toLowerCase().replace(/\.$/, "");
    return host === "opencode.ai" || host.endsWith(".opencode.ai");
  }
  ```
- In `functions/api/ai/proxy.ts`:
  - `readSessionCookie(request, env)` authorizes both GitHub and valid Guest sessions (`codeHash` + expiry verified).
  - `models.dev` catalog GET continues to work unchanged for both modes (so `BL-42` OpenCode reasoning capabilities work identically for Guests).
  - For validated `/models` and `/chat/completions` requests:
    ```ts
    const clientApiKey = typeof payload.apiKey === "string" ? payload.apiKey.trim() : "";
    const serverGuestKey =
      !clientApiKey &&
      session.role === "guest" &&
      isOpencodeHostname(validated.url.hostname)
        ? trimEnvValue(env.GUEST_OPENCODE_API_KEY)
        : "";
    const effectiveApiKey = clientApiKey || serverGuestKey;
    if (effectiveApiKey && !/[\r\n]/.test(effectiveApiKey)) {
      upstreamHeaders.set("Authorization", `Bearer ${effectiveApiKey}`);
    }
    ```
  - **Key-invisibility guarantees:**
    1. `GUEST_OPENCODE_API_KEY` is never returned in any API response or embedded in any client bundle.
    2. It is injected **only** after `validateAiProxyTargetUrl` succeeds (`https:`, no URL credentials, port 443, non-private public DNS, safe path ending in `/models` or `/chat/completions`) AND `isOpencodeHostname(validated.url.hostname)` is strictly true.
    3. `redirect: "manual"` with `3xx -> 502` ensures redirects cannot carry `Authorization` to a third-party host.
    4. GitHub sessions never receive `GUEST_OPENCODE_API_KEY`.
    5. Guests can still override with their own `apiKey` (e.g. for OpenAI/Gemini/OpenRouter or their own OpenCode key).

### 5.4 Frontend Runtime & Storage Isolation (`src/client/*`)

- **Public Client Types (`src/client/index.ts`):**
  - `export type WebAuthMode = "github" | "guest";`
  - `export interface GuestAiInfo { configured: boolean; defaultBaseUrl: string; defaultModel: string; }`
  - Extend `WebAuthSnapshot` with `authMode: WebAuthMode | null`, `guestEnabled: boolean`, `guestAi?: GuestAiInfo | null`.
  - Extend `WebRuntimeBridge` with:
    - `loginAsGuest(code: string): Promise<{ ok: boolean; error?: string }>`
    - `clearGuestData(): Promise<void>`
- **Auth Coordinator (`src/client/web/auth.ts`):**
  - Extend `WebAuthMeResponse` with `authMode?: WebAuthMode`, `guestEnabled?: boolean`, `guestAi?: GuestAiInfo` and accept those fields in `isValidAuthMePayload`.
  - Add `loginAsGuest(code: string)` sending `POST /api/auth/guest` with `X-Mize-Web: 1`, `credentials: "same-origin"`, and JSON `{ code }`. Updates `lastMeta` on success.
  - Because Guest returns `canRefresh: false`, no preemptive GitHub refresh timer runs; if `GUEST_ACCESS_CODE` is rotated/removed and `/api/ai/proxy` returns `401 SESSION_MISSING`, existing `fetchAuthenticated` triggers `onSessionExpired()` cleanly.
- **Namespace-Isolated Settings (`src/client/web/storage/settingsStore.ts`):**
  - Support switching active mode (`setMode("github" | "guest", guestAiDefaults?)`).
  - GitHub mode continues using `mize:web:ai-settings` & `mize:web:sync-settings`.
  - Guest mode reads/writes `mize:web:guest:ai-settings` exclusively (defaulting `baseUrl` & `model` to `guestAi.defaultBaseUrl` & `guestAi.defaultModel`, with `apiKey: ""`).
  - `clearGuestSettings()` clears only `mize:web:guest:ai-settings`, leaving owner's `mize:web:ai-settings` and `mize:web:sync-settings` untouched.
  - In Guest mode, `getSettings()` reports `aiKeyConfigured: Boolean(ai.apiKey.trim())`, `dataDir: "guest://local"`, `sync: { enabled: false, repo: "", branch: "main", autoSyncSec: 15 }`, `githubTokenConfigured: false`.
- **Web Client & AI Runner (`src/client/web/webClient.ts`, `src/client/web/ai/chatRunner.ts`):**
  - Constant `GUEST_REPO_KEY = "guest@local"`.
  - Helper `usesGuestServerOpenCodeKey()`: `snapshot.authMode === "guest" && Boolean(snapshot.guestAi?.configured) && isOpencodeBaseUrl(settings.getAiConfig().baseUrl)`.
  - `hasAiKey()` returns `Boolean(settings.getAiConfig().apiKey.trim()) || usesGuestServerOpenCodeKey()`.
  - `startWebAiChat` accepts `allowEmptyApiKey?: () => boolean` in `WebAiRunnerDeps`; when `apiKey` is empty and `allowEmptyApiKey?.()` is `true`, proceeds directly to `streamWebChatCompletion` with `apiKey: ""` so `/api/ai/proxy` injects `GUEST_OPENCODE_API_KEY`. If Guest switches to a non-OpenCode `baseUrl` without a local key, `allowEmptyApiKey()` is `false` and chat displays a clear Vietnamese prompt to enter a BYOK key or switch back to OpenCode.
  - **Guest Activation (`activateGuestSession`):** shared by `bootstrap()` (when `/api/auth/me` returns `authMode === "guest"`) and `bridge.loginAsGuest(code)`:
    1. Revokes previous object URLs, sets `settings.setMode("guest", me.guestAi)`, sets `store.setRepoKey(GUEST_REPO_KEY)`.
    2. Calls `await store.listPages()` and `await media.hydrateLocalObjectUrls()`.
    3. Updates snapshot to `{ status: "ready", authMode: "guest", guestEnabled: true, guestAi: me.guestAi ?? null, user: me.user, repos: [], selectedRepo: "", selectedBranch: "", authError: null }`.
    4. Never invokes `githubApi` or `syncEngine.syncNow()`.
  - **Offline Guest Fallback:** if `/api/auth/me` fails with `networkError` and no cached GitHub repo exists, keep existing unauthenticated behavior (Guest requires online auth to use server AI and verify passcode; if already in-tab, local editing continues).
  - **GitHub/Sync methods in Guest mode:** `getSyncState()` returns `{ status: "disabled", dirtyCount: 0, conflicts: [] }`; `syncNow()` and `syncOnFocus()` are safe no-ops returning disabled state; `hasUnsyncedChanges()` returns `false`; `isSyncing()` returns `false`; `getGithubUser()` returns `null`; `listGithubRepos()` returns `[]`.
  - **Guest Logout (`logoutWithOptions`):** ignores `syncFirst`; when `!keepLocalCache`, wipes only `guest@local::*` via `store.clearRepoData()` plus `settings.clearGuestSettings()`; calls `auth.logout(...)`; resets snapshot to `status: "unauthenticated"`, `authMode: null`, `user: null`, `guestAi: null` while preserving `guestEnabled`.
- **Local IndexedDB Media Hydration (`src/client/web/media.ts`):**
  - Add `hydrateLocalObjectUrls(): Promise<void>` on `WebMediaManager`: reads `store.listSyncedFiles()`, filters `pages/<folder>/assets/<fileName>`, and pre-populates `objectUrlByRelPath` via `cacheObjectUrl`.
  - Also in `readAssetBytes`, when reading local bytes from IndexedDB, call `cacheObjectUrl` if not already cached.
  - Ensures images pasted/uploaded by Guests render reliably after page reloads without any `/api/media/*` network calls.

### 5.5 UI Surfaces (`components/*`)

All UI updates follow Mize-Notion's monochrome paper aesthetic and progressive-disclosure guardrails:

1. **`components/shell/WebAuthGate.tsx`:**
   - When `snapshot.guestEnabled` is `true` (on both `unauthenticated` and `session_expired` views):
     - Retain the existing GitHub login button as primary.
     - Below a subtle divider (`"hoặc trải nghiệm nhanh"`), render a password input (`placeholder="Nhập mã trải nghiệm Guest"`, `autoComplete="off"`, Enter submits) + `"Vào chế độ Guest"` button with inline loading and Vietnamese error feedback (`Mã xác nhận không đúng.`, etc.).
     - On `session_expired`: if previous `authMode === "guest"` (tracked in component/snapshot or message), explain that the Guest session expired or the access code changed while local browser notes remain preserved.
   - When `snapshot.guestEnabled` is `false`: render the exact existing GitHub-only card unchanged.
2. **`components/shell/WebAppHost.tsx`:**
   - Wire `onGuestLogin={(code) => bridge.loginAsGuest(code)}` to `<WebAuthGate />`.
   - Skip the `/api/media/*` image auth-recovery effect when `snapshot.authMode === "guest"`.
3. **`components/shell/ShellSyncBar.tsx`:**
   - When `webBridge?.getSnapshot().authMode === "guest"`: render a single calm footer row (`"Chế độ Guest · Lưu trên trình duyệt"`) that opens `onOpenSettings("general")`.
4. **`components/Shell.tsx` / `components/shell/ShellWelcomeView.tsx`:**
   - Do not pass/render the `"Kết nối GitHub & kéo ghi chú từ PC"` CTA in Guest mode.
5. **`components/SettingsDialog.tsx`:**
   - Hide the `"GitHub"` tab in Guest mode (`!isGuest`).
6. **`components/settings/GeneralSettingsTab.tsx`:**
   - In Guest mode, replace the GitHub cache card with a **"Chế độ Guest (Lưu trên trình duyệt)"** card displaying local storage stats, **"Xóa toàn bộ ghi chú Guest"** (calls `webBridge.clearGuestData()` after confirm and refreshes pages/tasks), and **"Thoát chế độ Guest"** (reuses a clean Guest-adapted confirmation dialog or direct confirm calling `logoutWithOptions({ keepLocalCache: false })` by default, with optional checkbox to keep browser drafts).
7. **`components/settings/AiSettingsTab.tsx`:**
   - When `isGuest && guestAi?.configured`:
     - When `isOpencodeBaseUrl(baseUrl)`: show a calm status box noting that OpenCode is authenticated via a server-managed hidden key (never displayed in the browser), and Guests can freely load/select any OpenCode model or enter their own key below to override.
     - Keep the API key `<input>` blank unless the Guest enters their own BYOK override key; only show `"Xóa key"` when `keyConfigured` (local BYOK key) is `true`.
     - When `baseUrl` is not OpenCode and `!keyConfigured`: show a calm hint that third-party providers require a BYOK key, or they can switch back to OpenCode Go / Zen.

---

## 6. Verification & Testing Plan

- **Cloudflare Functions unit tests (`tests/web-functions-endpoints.test.ts` or new `tests/web-guest-mode.test.ts`):**
  - `POST /api/auth/guest`: `403 GUEST_DISABLED` when env unset, `403` CSRF check, `400` empty code, `401 INVALID_GUEST_CODE` on wrong code, `200` + encrypted `HttpOnly` cookie on valid code.
  - Instant revocation: rotating or clearing `GUEST_ACCESS_CODE` makes `GET /api/auth/me` return `authenticated: false` and `POST /api/ai/proxy` return `401 SESSION_MISSING` while leaving GitHub cookies unaffected.
  - Expiry check: expired Guest cookie is rejected cleanly.
  - Hard-block: Guest cookie gets `403 GUEST_FORBIDDEN` on `/api/github/user`, `/api/media/...`, and `/api/auth/refresh`.
  - Key-invisibility & host pinning in `/api/ai/proxy`:
    - Injects `GUEST_OPENCODE_API_KEY` for `https://opencode.ai/zen/go/v1/chat/completions`, `https://opencode.ai/zen/v1/models`, `https://sub.opencode.ai/v1/models`.
    - Does **NOT** inject `GUEST_OPENCODE_API_KEY` for `https://evil.example/v1/chat/completions`, `https://opencode.ai.evil.example/v1/chat/completions`, `https://evil.example/opencode.ai/v1/chat/completions`, or `https://api.openai.com/v1/chat/completions`.
    - Never injects `GUEST_OPENCODE_API_KEY` for GitHub sessions.
    - Respects client-supplied `apiKey` override when present.
    - Never leaks `GUEST_OPENCODE_API_KEY` in `/api/auth/me`, `/api/auth/guest`, or `/api/ai/proxy` response bodies/headers.
- **Web Client & Isolation tests:**
  - Guest login & bootstrap start with an empty workspace (`0` pages, `0` tasks), do not call GitHub endpoints, and default AI to server's `guestAi` preset.
  - Local IndexedDB image hydration restores `blob:` URLs after creating a fresh `WebClientBundle` over the same `WebKVStore` (simulating page reload).
  - `hasAiKey()` and `startWebAiChat` succeed for Guest on OpenCode without a local key, and reject non-OpenCode providers until a BYOK key is entered.
  - Owner/Guest browser isolation: Guest cannot read owner's `mize:web:ai-settings` or `owner/repo@main::*` IndexedDB data, and Guest logout does not wipe owner's cached repo or BYOK key.
- **UI & Guardrail checks:**
  - `WebAuthGate` renders Guest passcode form only when `guestEnabled: true`.
  - `AiSettingsTab` renders server-managed OpenCode status and never populates a secret value.
  - `npm run typecheck`, `npm test`, `npm run vite:build`, `npm run check:arch`.

---

## 7. What's Left to the Builder

- Exact visual micro-copy, icons, and spacing details for the Guest passcode form in `WebAuthGate`, Guest footer pill in `ShellSyncBar`, Guest section in `GeneralSettingsTab`, and server-key hint in `AiSettingsTab` (consistent with Mize-Notion's monochrome paper style).
- Updating `README.md` / `README.vi.md` Cloudflare Pages env documentation if web deployment env variables are documented there.
- Checking whether `components/settings/WebLogoutConfirmModal.tsx` should accept an optional `isGuest` prop (simplest reuse) vs a tiny inline confirm in `GeneralSettingsTab`.
- Ensuring all modified/new files stay well within `npm run check:arch` LOC and import boundary rules.
