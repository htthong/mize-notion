# Mize-Notion Web on Cloudflare Pages — Design Specification

**Date:** 2026-12-05  
**Status:** Draft (pending user approval)  
**Scope:** Single-user, zero-Cloudflare-storage web edition of Mize-Notion deployed on Cloudflare Pages, with GitHub App authentication, GitHub 3-SHA Sync, BYOK AI Chat, and full Desktop / Tablet / Mobile responsive UI in Mize-Notion's existing paper aesthetic.

---

## 1. Intent & Why

Mize-Notion is built as a local-first Markdown notebook on Desktop (Windows/macOS/Linux) and Android, syncing plain Markdown folders (`pages/`, `tasks/`, `.trash/`, `assets/`) to a private GitHub repository. However, there are times when the owner is on another computer, a tablet, or a phone browser where installing the native app is inconvenient.

This design adds a **single-user personal web edition** hosted on **Cloudflare Pages (Free Tier)** so the owner can open their notebook from any Desktop, Tablet, or Mobile browser, sign in exclusively with their GitHub account, edit notes/tasks, chat with their own BYOK AI models, and sync seamlessly back to the exact same GitHub repository — **without storing any notes, images, chat history, sessions, or API keys in Cloudflare databases or object storage**.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **Zero Cloudflare Storage:** No Cloudflare D1, KV, R2, or Durable Objects. Cloudflare Pages serves static SPA assets (`dist/`) and runs strictly stateless Pages Functions (`functions/api/*`).
- **Single-User GitHub App Auth:** Only the owner's GitHub account (`ALLOWED_GITHUB_USER`) can sign in. Permissions are scoped via a personal **GitHub App** installed on **only the chosen notes repository** (isolating all other private repositories).
- **100% Disk & Sync Format Compatibility:** Reads and writes the exact same repository layout as Desktop/Android (`pages/<slug>_<shortId>/main.md`, `pages/<slug>_<shortId>/assets/*`, `tasks/<slug>_<shortId>.md`, `.trash/*`, YAML frontmatter, `[[page:id|title]]`, `./assets/<file>`) using the same 3-SHA sync model, conflict diffing, and pre-push secret scanner.
- **Full Responsive UI (Desktop, Tablet, Mobile) in Paper Style:** Reuses existing React UI (`components/`, `store/`, `lib/`) with Mize-Notion's paper-like aesthetic (`#ffffff` / `#f7f7f5` / `#eae9e5` in light mode; `#141416` / `#101012` / `white/[0.08]` in dark mode; Geist typography; monochrome ink controls).
- **BYOK AI Chat on Web:** Users configure their own OpenAI-compatible `baseUrl`, `model`, and `apiKey` inside browser storage (never stored on Cloudflare). A stateless Cloudflare proxy handles CORS and SSE streaming safely; the AI agent loop and Mize tools execute locally in the browser against IndexedDB (including PDF reading/rendering via the existing `pdfjs-dist`).
- **Zero Impact on Desktop/Android Builds:** No changes to `crates/`, `src-tauri/`, or `pages/`. Web runtime code (`src/client/web/`) is lazy-loaded only when `!isTauriRuntime()` so native Tauri bundle size and startup remain unaffected.

### Non-Goals
- Multi-user accounts, teams, public note publishing, or real-time collaborative CRDT editing.
- Native OS-only features on Web: local filesystem `dataDir` browser, local file watcher, System Tray background runner, OS Keychain, screen region capture, Android Share Intent, Biometric hardware lock, APK self-updater, and reminder firing/alarms (neither OS alarms nor in-tab reminder timers — `reminderAt` on tasks is preserved and synced to GitHub for Desktop/Android to fire).
- Full binary Office extraction (`DOCX` / `XLSX` / `PPTX`) on Web. Web supports plain text/Markdown/code/JSON/CSV, images, and PDFs (`pdfjs-dist`); Office attachments return a clear Vietnamese notice explaining desktop-only support.
- Custom offline PWA background sync service workers beyond standard IndexedDB caching (can be evaluated later if needed).

### Anti-Goals (Failure Conditions)
- Storing any note content, image, session record, chat log, or AI API key in Cloudflare storage or server logs.
- Creating a GitHub commit on every keystroke while typing.
- Diverging from Desktop/Android YAML frontmatter, folder slugging, or Git blob SHA-1 rules (which would cause spurious conflicts or broken links across devices).
- Introducing a flashy SaaS visual theme that breaks Mize-Notion's calm paper notebook look.
- Violating existing architecture guardrails (`npm run check:arch`, 1000 LOC file cap, UI import boundaries).

---

## 3. Architectural Approaches Considered

| Approach | Summary | Trade-offs | Decision |
|---|---|---|---|
| **1. Browser-First Engine + Ultra-Thin Stateless CF Proxy + GitHub App (1 repo)** | All storage cache (IndexedDB), Markdown/frontmatter logic, Vietnamese full-text search, 3-SHA GitHub sync, and BYOK AI agent/tools run in browser (`src/client/web/`). Cloudflare Pages Functions (`functions/api/*`) handle only stateless GitHub App OAuth (AES-GCM encrypted `HttpOnly` cookie), GitHub API/media proxying, and SSRF-hardened AI SSE proxying. | Instant 0ms local editing/search/tool calls; immune to Workers 50-subrequest limit & CPU timeout; strict single-repo isolation via GitHub App; resilient to brief offline drops. Requires ~2 min GitHub App setup and a few seconds initial pull on a brand-new browser. | **Selected** |
| **2. Browser-First + GitHub OAuth App (`scope=repo`)** | Same browser engine and thin proxy, but uses a classic GitHub OAuth App so any repo can be picked or created from the Web UI. | Faster initial GitHub setup and in-app repo creation, but OAuth token grants full read/write access to *all* private repositories on the owner's GitHub account. | Rejected (broader token blast radius) |
| **3. Server-Side CRUD / Sync / AI in Cloudflare Workers** | Browser is a thin REST client; Cloudflare Workers execute CRUD, search, sync, and AI tool calls directly against GitHub API. | Without Cloudflare storage/DB, every search or multi-step AI loop must re-fetch files from GitHub — high latency, risks hitting Cloudflare Free Tier's 50-subrequest limit and execution timeout. | Rejected |

---

## 4. Detailed System Architecture

```mermaid
flowchart LR
    subgraph Browser["Browser (Desktop / Tablet / Mobile)"]
        UI["Existing React UI + Paper Style\n(Shell, BlockNote, Tree, Tasks, Chat)"]
        GATE["WebAuthGate\n(Paper-style GitHub Sign-in)"]
        WC["src/client/web/\n(MizeClient adapter)"]
        IDB[("IndexedDB\nfiles · baselines · media\nchat · BYOK AI settings")]
        AI["Browser AI Runner\n+ Mize Tools + pdfjs-dist"]
        UI --> WC
        GATE --> WC
        WC --> IDB
        WC --> AI
        AI --> IDB
    end

    subgraph CF["Cloudflare Pages (100% Stateless, 0 DB/Storage)"]
        STATIC["Static SPA (dist/)"]
        AUTH["/api/auth/*\nGitHub App OAuth +\nAES-GCM HttpOnly Cookie"]
        GHPROXY["/api/github/* & /api/media/*\nAuthenticated Proxy"]
        AIPROXY["/api/ai/proxy\nSSRF-Checked SSE Proxy"]
    end

    GH[("GitHub API\nSingle Private Notes Repo\npages/ · tasks/ · .trash/")]
    LLM[("Owner's BYOK LLM\nOpenAI / OpenRouter / Gemini / ...")]

    WC --> AUTH
    WC --> GHPROXY --> GH
    AI --> AIPROXY --> LLM
```

---

### 4.1 Runtime Boot & Platform Capabilities

- **Existing files touched:**
  - `src/main.tsx`
  - `src/client/index.ts`
  - `src/client/platform.ts`
- **Boot sequence:**
  1. When `isTauriRuntime()` is `true` (Desktop / Android), `src/main.tsx` mounts `<Shell />` immediately using `tauriClient` — **zero web modules are imported or bundled into the critical path**.
  2. When `isTauriRuntime()` is `false` (Browser), `src/main.tsx` mounts `<WebAppHost />` (lazy-loaded).
  3. `<WebAppHost />` dynamically imports `createWebClient()` from `src/client/web/`, registers it via `setMizeClient(webClient)`, and calls `GET /api/auth/me`.
  4. **Unauthenticated:** renders `<WebAuthGate />` (paper style). `<Shell />` is **not** mounted yet, preventing premature `listPages()` / `listTasks()` calls.
  5. **Authenticated, repo unresolved:** if `DEFAULT_GITHUB_REPO` is unset and multiple repositories are granted to the GitHub App (or zero repos are granted), renders a clean paper-style repository picker inside `<WebAuthGate />` listing repositories returned by the GitHub App installation endpoint (plus a link to manage GitHub App repo access). If `DEFAULT_GITHUB_REPO` matches an accessible repo, or if exactly 1 repo is granted, selects it automatically and proceeds immediately.
  6. **Authenticated & repo active:** initializes IndexedDB for that `owner/repo@branch`, kicks off initial sync (or loads cached IndexedDB workspace immediately while syncing in background), and mounts `<Shell />`.
- **Platform capability updates (`src/client/platform.ts`):**
  Extend `PlatformCapabilities`:
  - `isWeb: boolean` (`!inTauriRuntime`)
  - `supportsWindowControls: inTauriRuntime && !info.isMobile` *(unchanged)*
  - `supportsTray: inTauriRuntime && !info.isMobile` *(unchanged)*
  - `supportsCustomDataDir: inTauriRuntime && !info.isMobile` *(fixed: previously `!info.isMobile`, which would expose local folder picker on desktop browsers)*
  - `supportsScreenCapture: inTauriRuntime && !info.isMobile` *(fixed: desktop-only capture overlay)*
  - `supportsReminders: inTauriRuntime` *(hides the entire «Thông báo nhắc hẹn» section — sound toggle, OS toggle, and test reminder buttons — on Web so no broken controls appear; `reminderAt` remains editable and synced on Tasks for Desktop/Android)*
  - `supportsPageWidthPref: !info.isMobile` *(kept; desktop & tablet browsers retain page-width preference via `canUsePageWidthPref`)*

---

### 4.2 Authentication & Security (`functions/api/auth/*`)

#### Cloudflare Pages Environment Variables
| Variable | Type | Required | Purpose |
|---|---|---|---|
| `GITHUB_APP_CLIENT_ID` | Secret / Plain | Yes | Client ID of the owner's personal GitHub App |
| `GITHUB_APP_CLIENT_SECRET` | Secret | Yes | Client Secret of the GitHub App (never exposed to browser) |
| `ALLOWED_GITHUB_USER` | Plain / Secret | Yes | Single allowed GitHub username (case-insensitive exact match) |
| `SESSION_SECRET` | Secret | Yes | High-entropy secret (>= 32 bytes) used via HKDF to derive AES-256-GCM cookie encryption key & HMAC-SHA256 OAuth state signing key |
| `DEFAULT_GITHUB_REPO` | Plain | No | Optional default `owner/repo` (e.g. `htthong/mize-notes`) to auto-open on new devices |
| `DEFAULT_GITHUB_BRANCH` | Plain | No | Optional default branch (defaults to `"main"`) |
| `GITHUB_APP_INSTALL_URL` | Plain | No | Optional link to the GitHub App installation settings page shown in Settings so the user can add/change repository access |

#### Stateless Encrypted Cookie Session
- **Cookie name:** `mize_session` (on HTTPS production, `__Host-mize_session` if served over HTTPS, falling back to `mize_session` on `http://localhost` local dev).
- **Flags:** `HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000` (30 days) + `Secure` whenever `url.protocol === "https:"`.
- **Payload (JSON, encrypted with Web Crypto AES-256-GCM, 12-byte random IV, authenticated with AAD `"mize-session-v1"`):**
  ```ts
  interface EncryptedSessionPayload {
    v: 1;
    login: string;
    name?: string;
    avatarUrl?: string;
    accessToken: string;
    refreshToken?: string;
    expiresAt?: number; // epoch ms when accessToken expires
    issuedAt: number;
  }
  ```
- **Size budget:** Plaintext ~300–500 bytes -> base64url encrypted cookie ~450–700 bytes, comfortably below the 4,096-byte cookie limit.
- **Token refresh (GitHub App rotating single-use refresh tokens — engineering call):**
  - GitHub Apps default to expiring user access tokens (8 hours) paired with **strictly single-use, rotated** refresh tokens (`ghr_*`, 6 months). Refreshing inline inside parallel `/api/github/*` or `<img>` `/api/media/*` requests would trigger concurrent refresh races where request #2 fails with `bad_refresh_token` and clobbers request #1's new cookie.
  - To prevent refresh races with **zero Cloudflare storage**:
    1. **Single refresh endpoint:** ONLY `POST /api/auth/refresh` (requires `X-Mize-Web: 1` + same-origin check) is permitted to call GitHub's `grant_type=refresh_token`, re-encrypt the rotated token pair into `Set-Cookie`, and clear `mize_session` on an unrecoverable `401 SESSION_EXPIRED`.
    2. **Non-destructive proxy `401`s:** `/api/github/*`, `/api/media/*`, `/api/ai/proxy`, and `/api/auth/me` **never** perform inline token refresh and **never** clear `mize_session` on GitHub `401`. Instead, if the decrypted token is expired (or GitHub rejects it with `401`), they return `401 { code: "TOKEN_EXPIRED", canRefresh: Boolean(refreshToken) }` without touching cookies (and `401 { code: "SESSION_MISSING" }` only when no valid cookie is present).
    3. **Cross-tab client serialization (`src/client/web/auth.ts`):** `/api/auth/me` and `/api/auth/refresh` return `{ expiresAt }` metadata (never exposing raw tokens). The client serializes all refreshes across concurrent requests and across open tabs using `navigator.locks.request("mize-github-refresh", ...)` (with an in-tab promise mutex fallback when Web Locks is unavailable). It schedules a pre-emptive refresh 5 minutes before `expiresAt`, and queues any `401 TOKEN_EXPIRED` retry behind the same single refresh call.
    4. **Private `<img>` recovery:** Because `<img>` loads `/api/media/...` directly, pre-emptive refresh keeps cookies valid during active sessions; if an image fails after a long idle sleep (`onError` near/past `expiresAt`), the media layer runs the serialized refresh and reloads failed images via a cache-busting revision parameter (or fetches into `media_blobs` via authenticated `fetch()`).
    5. **Unrecoverable session expiry:** Only when `POST /api/auth/refresh` itself fails with `401 SESSION_EXPIRED` (or `canRefresh === false`) does the client transition to `<WebAuthGate />` (`session_expired`) — **preserving all unsynced IndexedDB drafts and BYOK AI settings** until the owner signs in again.
- **Explicit Logout & Shared-Device Cleanup (User Decision 1A):**
  - Clicking **"Đăng xuất"** in Settings opens a paper-style confirmation dialog before clearing anything:
    - Inspects active workspace for `dirtyCount > 0` (unsynced edits) and `noSyncCount > 0` (`noSync: true` pages that exist only in this browser).
    - Default action: **wipes all local browser data for Mize Web** (active IndexedDB stores: `files`, `baselines`, `sync_meta`, `media_blobs`, `chat_sessions`, `chat_messages`, `chat_doc_cache`, revokes `blob:` URLs, and clears BYOK AI settings & API key `mize:web:ai-settings`), then calls `POST /api/auth/logout` and returns to `<WebAuthGate />`.
    - When `dirtyCount > 0`: prominently offers **"Đồng bộ rồi đăng xuất"** (runs `syncNow()` first; if conflicts or secret warnings block sync, aborts logout so the user can resolve them) alongside **"Đăng xuất & xóa dữ liệu cục bộ"**.
    - When `noSyncCount > 0`: explicitly warns that `noSync` pages exist only on this browser and will be permanently removed if cache is cleared.
    - Provides an unchecked-by-default checkbox **"Giữ lại cache & AI key trên máy cá nhân này"** — when checked, only calls `POST /api/auth/logout` (clearing the GitHub session cookie) while preserving IndexedDB and BYOK AI settings on a trusted personal device.
- **OAuth CSRF protection:**
  - `GET /api/auth/login` generates a 16-byte random `nonce`, signs `${nonce}.${issuedAt}` with HMAC-SHA256 (`SESSION_SECRET`), stores it in a 10-minute `HttpOnly` cookie `mize_oauth_state`, and redirects to `https://github.com/login/oauth/authorize?client_id=...&redirect_uri=...&state=...`.
  - `GET /api/auth/callback` verifies the `state` query param matches the signed cookie using constant-time comparison and checks TTL `<= 10 min`, exchanges `code` for tokens, calls `GET https://api.github.com/user`, enforces `user.login.toLowerCase() === env.ALLOWED_GITHUB_USER.toLowerCase()`, sets `mize_session`, clears `mize_oauth_state`, and redirects `302` to `/`.
  - Wrong GitHub account: clears both cookies and redirects to `/?auth_error=forbidden` so `<WebAuthGate />` renders a clear Vietnamese message ("Tài khoản GitHub này không được phép truy cập.").
- **Mutation CSRF protection:**
  - All state-changing `/api/*` endpoints (`POST`/`PUT`/`PATCH`/`DELETE`) verify that the `Origin` header (when present) matches the request URL origin, AND require custom header `X-Mize-Web: 1` (preventing simple cross-site form submissions).

#### Security Headers (`public/_headers`)
- Applied by Cloudflare Pages to all routes:
  - `X-Frame-Options: DENY`
  - `X-Content-Type-Options: nosniff`
  - `Referrer-Policy: same-origin`
  - `Permissions-Policy: camera=(), geolocation=()` (microphone kept available for optional speech-to-text if supported by browser)
  - `Content-Security-Policy`: `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' blob: data: https:; connect-src 'self' blob: data:; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`
  - Note: `public/_headers` is ignored by Tauri Desktop/Android (`tauri.conf.json` owns Tauri's CSP).

---

### 4.3 Stateless Cloudflare Pages Functions (`functions/api/*`)

All Functions live under `functions/` with an isolated `functions/tsconfig.json` (excluded from root `tsconfig.json` so DOM and Cloudflare Worker types never clash).

| Endpoint | Methods | Responsibility |
|---|---|---|
| `functions/api/auth/login.ts` | `GET` | Creates signed OAuth state cookie and redirects to GitHub App authorization URL |
| `functions/api/auth/callback.ts` | `GET` | Validates state, exchanges code, verifies `ALLOWED_GITHUB_USER`, writes encrypted `mize_session` cookie |
| `functions/api/auth/me.ts` | `GET` | Decrypts cookie without refreshing; returns `{ authenticated, user, expiresAt, canRefresh, defaultRepo, defaultBranch, appInstallUrl }` |
| `functions/api/auth/refresh.ts` | `POST` | Sole endpoint performing GitHub App `grant_type=refresh_token` rotation; writes rotated encrypted cookie and returns `{ expiresAt }`, or clears cookie with `401 SESSION_EXPIRED` on unrecoverable failure |
| `functions/api/auth/logout.ts` | `POST` | Clears session cookie |
| `functions/api/github/[[path]].ts` | `GET`, `POST`, `PUT`, `PATCH`, `DELETE` | Authenticated allowlisted proxy to `https://api.github.com/...` (never refreshes inline or clears cookies; returns non-destructive `401 TOKEN_EXPIRED`). Allowed path prefixes ONLY: `/user`, `/user/installations`, `/repos/:owner/:repo` (verify, `git/ref`, `git/refs`, `git/trees`, `git/blobs`, `git/commits`, `commits`, `contents`). Rejects any other path with `403`. |
| `functions/api/media/[[path]].ts` | `GET` | Authenticated media proxy: `/api/media/:owner/:repo/:branch/pages/:folder/assets/:file` (and `.trash/:folder/assets/:file`). Validates path segments (no `..`, allowed media extensions only), fetches raw asset from GitHub Contents/Git API using session cookie, streams binary back with safe `Content-Type`, `Cache-Control: private, max-age=3600`, `X-Content-Type-Options: nosniff`. |
| `functions/api/ai/proxy.ts` | `POST` | Authenticated stateless BYOK proxy for OpenAI-compatible endpoints (`GET .../models` and `POST .../chat/completions`). Receives `{ targetUrl, method, apiKey, extraHeaders?, body? }` from browser, enforces strict SSRF guard, streams upstream response body (`text/event-stream` or `application/json`) directly back with zero storage and zero logging. |

#### SSRF Guard on `/api/ai/proxy`
To prevent the AI proxy from ever acting as an open proxy or reaching internal networks:
1. Requires valid authenticated `mize_session` cookie + `X-Mize-Web: 1` + same-origin check.
2. Parses `targetUrl` with `new URL()`:
   - Protocol MUST be `https:`.
   - `username` and `password` MUST be empty.
   - `port` MUST be empty or `"443"`.
   - `hostname` MUST NOT be `localhost`, end with `.localhost` / `.local` / `.internal`, or be an IP literal (IPv4 dotted quad, integer IP, or IPv6 bracketed address).
   - `pathname` MUST end with `/models` or `/chat/completions` (normalized without trailing slash).
3. Only forwards safe headers (`Authorization`, `Content-Type`, `Accept`, `User-Agent`, and OpenCode/OpenRouter standard headers like `HTTP-Referer`, `X-Title`, `x-opencode-session` matching `crates/mize-ai/src/prompt.rs`).

---

### 4.4 Browser-First Engine (`src/client/web/`)

#### Module Structure (every file strictly `<= 1000` LOC)
```text
src/client/web/
├── index.ts                 # Exports createWebClient(), checkWebAuth(), WebAuthState
├── webClient.ts             # Implements MizeClient interface by wiring store/sync/media/ai
├── auth.ts                  # /api/auth/me, serialized /api/auth/refresh (Web Locks), logout + IDB cleanup, 401 session-expired hook
├── storage/
│   ├── idb.ts               # Lightweight typed IndexedDB wrapper (database "mize-web-v1")
│   ├── workspaceStore.ts    # Pages, Tasks, Trash, Templates CRUD + event emitters
│   └── settingsStore.ts     # Browser-local settings (selected repo/branch, autoSyncSec, BYOK AI config)
├── domain/
│   ├── frontmatter.ts       # Exact TS mirror of crates/mize-domain frontmatter & task_frontmatter
│   ├── text.ts              # Exact TS mirror of fold_vi, slugify, page_folder, task_file_name, new_short_id, extract_links
│   ├── search.ts            # Vietnamese accent-insensitive full-text search + snippet builder
│   ├── templates.ts         # Built-in templates + custom template creation/application
│   ├── secretScan.ts        # Exact TS mirror of 13 secret rules in crates/mize-sync-github/src/secret_scan.rs
│   └── gitSha.ts            # Git blob SHA-1 ("blob <len>\0" + CRLF->LF text normalization)
├── sync/
│   ├── githubProxyApi.ts    # Calls /api/github/* for Git Data API, installations, repos, commits
│   └── syncEngine.ts        # 3-SHA reconcile, conflict diffing, secret scan gate, atomic commit push, history
├── media.ts                 # saveMedia, scanUnusedMedia, deleteUnusedMedia, listPageAssets, blob/proxy URL rewrite
└── ai/
    ├── aiProxyClient.ts     # Calls /api/ai/proxy for listModels & SSE chat stream parsing
    ├── budget.ts            # Exact TS port of StepBudget (MAX_STEPS=24, MAX_RAW_ROUNDS=48, MAX_SAME_GROUP_MERGE=6) & StallDetector
    ├── compaction.ts        # Exact TS port of ProgressLedger, MAX_AUTO_COMPACTS=2, buildCompactedContinuation
    ├── vision.ts            # Canvas image optimizer (VISION_MAX_DIM=1536, VISION_DOC_MAX_DIM=1280), pruneOldToolImages, auto page-image preloading (MAX_AUTO_PAGE_IMAGES=4)
    ├── chatRunner.ts        # Full Desktop-parity multi-step agent loop emitting AiStreamEvent
    ├── prompt.ts            # System prompt, page context, tree snapshot, task summary, time context
    ├── tools.ts             # 25 tool definitions + execution directly against workspaceStore, media & docCache
    └── docExtract.ts        # Text/code/image extraction + PDF extraction/rendering via lib/ai/pdf-renderer.ts
```

#### IndexedDB Schema (`mize-web-v1`)
All workspace records are namespaced by `repoKey = "${owner}/${repo}@${branch}"` so switching repositories cleanly isolates local state without collisions:
- `files` (key: `[repoKey, relPath]`): `{ repoKey, relPath, bytes: Uint8Array, sha1: string, updatedAt: number }`
- `baselines` (key: `[repoKey, relPath]`): `{ repoKey, relPath, baseSha: string, remoteSha: string }`
- `sync_meta` (key: `repoKey`): `{ repoKey, lastCommitSha?: string, lastSyncAt?: string, conflicts: SyncConflict[] }`
- `media_blobs` (key: `[repoKey, relPath]`): `{ repoKey, relPath, sha1: string, mime: string, bytes: Uint8Array }` (cached remote assets + unsynced uploads)
- `chat_sessions` (key: `id`): `{ id, repoKey, contextKey, title, messageCount, createdAt, updatedAt }`
- `chat_messages` (key: `id`, index `by_session`): `{ id, sessionId, role, payloadJson, createdAt }`
- `chat_doc_cache` (key: `fileId`): `{ fileId, meta, bytes: Uint8Array, pages: CachedDocumentPage[] }`

#### Domain & Sync Invariants (100% Parity with Rust)
1. **Path & Naming Rules (`domain/text.ts`):**
   - `foldVi`: maps `đ`/`Đ` -> `d`, Unicode NFD, strips `\u0300-\u036f`, lowercases.
   - `slugify`: ASCII alphanumeric + single `-`, max 60 chars, fallback `"untitled"`.
   - Page folder: `pages/${slugify(title)}_${shortId}/main.md` (`shortId` = 4 chars from `[0-9a-z]`).
   - Task file: `tasks/${slugify(title)}_${shortId}.md`.
   - Soft delete: moves folder to `.trash/${id}_${alnumTimestamp}/`.
2. **YAML Frontmatter (`domain/frontmatter.ts`):**
   - Pages: `id`, `title`, `parentId`, `created`, `updated`, optional `icon`, optional `noSync: true`, optional `isTemplate: true`.
   - Tasks: `id`, `title`, `status` (`todo` | `done`), optional `dueDate`, `dueTime`, `reminderAt`, `repeat`, `pageId`, `completedAt`, `created`, `updated`.
   - Serializer uses deterministic YAML formatting (proper quoting when strings contain `:`, `#`, quotes, leading/trailing spaces, or YAML booleans/numbers) so Desktop `serde_yaml` and Web parse each other cleanly.
3. **3-SHA Sync Engine (`sync/syncEngine.ts`):**
   - Follows `crates/mize-sync-github/src/engine.rs`:
     - Uses `gitSha` (`blob <byteLen>\0` with CRLF -> LF normalization on `.md`/`.json`/`.txt`/`.yml`/`.yaml`/`.gitignore`) so SHAs match GitHub and Windows Desktop identically.
     - Pulls remote tree via 1 request (`GET /git/trees/:headSha?recursive=1`).
     - Fetches changed text blobs in bounded batches (concurrency = 6); **media assets (`pages/*/assets/*`) are NOT eagerly downloaded during initial sync** — only their SHA metadata is recorded, and binary bytes are fetched lazily when a page displaying that image is opened!
     - Reconciles `(localSha, baseSha, remoteSha)`:
       - Only remote changed -> pull into IndexedDB.
       - Only local changed -> queue for push (excluding `noSync: true` page folders).
       - Both changed differently -> record `SyncConflict`, emit `onSyncConflict`, support `getConflictDiff` (reusing `lib/pages/diff.ts`) and `resolveSyncConflict` (`reload` | `overwrite` | `duplicate`).
     - Secret scanner runs on all outbound text changes before creating blobs; findings block push with `status: "blockedSecrets"` and open existing `SyncSecretWarningModal`.
     - Pushes all changes in **one atomic commit** via Git Data API (`createBlob` -> `createTree` -> `createCommit` -> `updateRef`), retrying up to 2 times on non-fast-forward.
     - Empty repository bootstrap: if the remote repo is completely empty (no commits yet), initializes the branch via `PUT /contents/.gitignore` with `DEFAULT_GITIGNORE` before pushing notes.
   - **Auto-Sync & Tab-Close Safety:**
     - Edits save instantly to IndexedDB (`0ms`), incrementing `dirtyCount` in `useSync`.
     - Debounced auto-sync triggers after 15 seconds of inactivity (configurable via `autoSyncSec` in Settings, minimum 10s), plus automatic pull check on tab `visibilitychange` (throttled to >= 30s).
     - `window.addEventListener("beforeunload", ...)` warns the user if `dirtyCount > 0` or a push is currently in progress.
     - Pull-to-refresh on mobile web triggers `syncNow()`.

#### Media Display & Upload (`src/client/web/media.ts`)
- Stored markdown ALWAYS keeps `./assets/<filename>`.
- When uploading/pasting an image (`saveMedia`):
  - Saves binary to IndexedDB `files` (`pages/<folder>/assets/<filename>`) + `media_blobs`.
  - Creates & caches an in-memory `URL.createObjectURL(blob)` so the image renders immediately before syncing to GitHub.
- When displaying a page (`mediaUrl(pageId, assetName)`):
  - If an unsynced or locally cached object URL exists for that asset, returns it immediately.
  - Otherwise returns `/api/media/${owner}/${repo}/${branch}/pages/${folder}/assets/${encodeURIComponent(assetName)}`. Because the browser automatically attaches the `HttpOnly` `mize_session` cookie on same-origin `<img>` requests, private images load seamlessly with zero token exposure!
  - If an `<img>` request fails after a long idle sleep near/past token expiry, the media layer triggers the serialized `/api/auth/refresh` lock and retries loading the image (never triggering parallel token refreshes).
- `toStoredBody(body, pageId)` converts both `blob:` URLs (mapped via internal reverse map) and `/api/media/...` URLs (stripping any cache-busting revision query param) cleanly back to `./assets/<filename>`.

#### BYOK AI Chat on Web (`src/client/web/ai/` — Full Desktop Parity, User Decision 3B)
- **Key storage:** Stored exclusively in browser local storage (`mize:web:ai-settings`), never persisted on Cloudflare; wiped automatically on explicit Logout unless the user opts to keep cache on a personal device.
- **Model listing:** `listModels()` routes `GET <baseUrl>/models` through `POST /api/ai/proxy`.
- **Full Desktop-Parity Agent Loop (`budget.ts`, `compaction.ts`, `vision.ts`, `chatRunner.ts`):**
  - Ports the full orchestration engine from `crates/mize-ai/src/chat/` and `crates/mize-ai/src/vision.rs` verbatim:
    - **Budget & Stall Control (`budget.ts`):** `MAX_STEPS = 24` logical steps, `MAX_RAW_ROUNDS = 48`, `StepBudget` with `toolActionGroup` merging (`MAX_SAME_GROUP_MERGE = 6`), and `StallDetector`.
    - **Auto-Compaction (`compaction.ts`):** `ProgressLedger`, `MAX_AUTO_COMPACTS = 2`, `buildCompactedContinuation`, emitting `compactContext` tool events so long multi-page research/PDF sessions never run out of context.
    - **Vision & Image Management (`vision.ts`):**
      - `pruneOldToolImages` (`MAX_RECENT_TOOL_IMAGE_TURNS = 2`) and `MAX_STEP_INJECTED_IMAGES = 8` per step.
      - Auto-preloading up to `MAX_AUTO_PAGE_IMAGES = 4` images referenced in the current page when `req.includePageImages !== false` (fetching lazy remote images through authenticated `/api/media/*` into `media_blobs` as needed, then resizing/optimizing via browser `<canvas>` using `VISION_MAX_DIM = 1536`, `VISION_DOC_MAX_DIM = 1280`, `VISION_PASSTHROUGH_BYTES = 300 KB`, `VISION_MAX_RAW_BYTES = 20 MB`, `VISION_MAX_OUTPUT_BYTES = 4 MB`).
  - Streams tokens via `POST /api/ai/proxy` -> `<baseUrl>/chat/completions` (`stream: true`), parsing OpenAI SSE deltas (`content` + incremental `tool_calls`) and emitting the exact `AiStreamEvent` union so `useChatRuntime` and `Chat.tsx` work unchanged.
  - Supports `AbortController` so the user's Stop button cancels in-flight streams cleanly.
  - Implements all **25 Mize tools** directly against `workspaceStore`, `media`, and `chat_doc_cache`:
    - Pages (9): `getPage`, `searchPages`, `searchContent`, `updateContent` (preserving `[[page:id|...]]` cards, checking stale `baseUpdated`, honoring `reviewEditsBeforeApply` diff proposals), `createSubPage`, `renamePage`, `movePage`, `moveToTrash`, `restorePage`.
    - Templates (3): `listTemplates`, `createPageFromTemplate`, `savePageAsTemplate`.
    - Tasks (7): `listTasks`, `createTask`, `updateTask`, `completeTask`, `rescheduleTasks`, `deleteTask`, `proposeTaskPlan`.
    - Media & Docs (6): `listPageImages`, `readPageImage` (base64 data URL optimized via `vision.ts`), `searchDocument`, `readDocumentPages`, `renderDocumentPage` (dispatches directly to `lib/ai/pdf-renderer.ts` using existing `pdfjs-dist`!), `saveDocumentImageToPage`.
  - **Document extraction (`extractDocument`):**
    - Caps match Desktop (`MAX_UPLOAD_BYTES = 25 MB`, `MAX_TEXT_CHARS = 30_000`).
    - `.md`, `.txt`, `.json`, `.csv`, `.yml`, `.yaml`, code files: decoded directly as UTF-8 in browser.
    - Images (`png`, `jpg`, `webp`, `gif`): optimized via `vision.ts` / `lib/mobile/imageCompress.ts`.
    - `.pdf`: text extraction + page rendering via existing `lib/ai/pdf-renderer.ts` (`pdfjs-dist`).
    - `.docx`, `.xlsx`, `.pptx`: returns a friendly Vietnamese error ("Định dạng Office (.docx/.xlsx/.pptx) hiện chỉ hỗ trợ trên bản Desktop/Android; trên Web hỗ trợ PDF, ảnh và file văn bản/code.").
  - **Chat sessions:** Persisted locally in IndexedDB (`chat_sessions`, `chat_messages`), never pushed to GitHub (matching `.mize/cache.db` being gitignored on Desktop).
- **Reminders on Web (User Decision 2A):**
  - `webClient` intentionally omits `NotificationsClient` (all optional reminder methods remain `undefined`). No `reminders` IndexedDB store or background `setInterval` poller runs in browser tabs; `reminderAt` on tasks is stored and synced purely as task metadata for Desktop/Android to fire.

---

### 4.5 Paper-Style Visual Design & Responsive Web UX

All new and adapted Web UI strictly inherits Mize-Notion's existing paper design system (`src/globals.css`, `ShellWelcomeView.tsx`, `MobileBiometricGate.tsx`):
- **Palette:** Light mode paper (`#ffffff` canvas, `#f7f7f5` warm paper surface, `#eae9e5` hairline borders, `#18181b` ink text/buttons); Dark mode (`#141416` canvas, `#101012` surface, `white/[0.08]` borders, `#ececef` text, `zinc-100` primary CTA).
- **Typography:** Geist Sans & Geist Mono (`src/fonts/*.woff`), `15px` editor body (`16px` on `<768px` mobile viewports to prevent iOS Safari zoom on input focus).
- **Progressive Disclosure:** No extra toolbars or chrome clutter on the default workspace.

#### New Component: `components/shell/WebAuthGate.tsx`
- Mirrors `MobileBiometricGate.tsx` and `ShellWelcomeView.tsx` styling:
  - Centered minimal paper layout (`bg-white dark:bg-[#141416]`) with hairline bordered icon tile (`border-zinc-200/80 bg-[#f7f7f5] dark:border-white/[0.08] dark:bg-white/[0.04]`).
  - Title: **"Mize-Notion"** + subtitle *"Ghi chú Markdown cá nhân · Đồng bộ qua GitHub"*.
  - Single monochrome ink CTA button (`min-h-[44px]` touch-friendly): **"Đăng nhập bằng GitHub"**.
  - **States handled cleanly:**
    1. `loading`: minimal paper skeleton/spinner while checking `/api/auth/me`.
    2. `unauthenticated`: login card (plus clear inline Vietnamese error if `?auth_error=forbidden` or `?auth_error=oauth_failed`).
    3. `session_expired`: login card with warm banner *"Phiên GitHub đã hết hạn — bản nháp chưa đồng bộ trên trình duyệt vẫn được giữ nguyên. Đăng nhập lại để tiếp tục."*
    4. `select_repo`: when authenticated and no repo is selected yet (or multiple repos granted to the GitHub App), shows a clean paper list of accessible repositories + branch input (`main`) + primary **"Mở kho ghi chú"** button, or if 0 repos are granted, a helpful link to install/configure the GitHub App on a repository.

#### Responsive Breakpoint Matrix (Desktop · Tablet · Mobile)
| Breakpoint | Layout & Interactions | Web-Specific Polish |
|---|---|---|
| **Desktop (`>= 1024px`)** | Resizable left `ShellSidebar` + main `Editor` / `TodayView` / `CalendarView` + `ShellFloatingAi` button & side panel. Keyboard shortcuts (`Ctrl/Cmd+K`, `Ctrl/Cmd+B`, `Ctrl/Cmd+J`, `Esc`). | Hides `WindowControls`, local `dataDir`, System Tray, Screen Capture. Sync bar shows repo name, dirty badge, manual Sync button. |
| **Tablet (`768px–1023px`)** | 44px top header with `☰ Cây` button + edge-swipe-right slide-over Drawer (`ShellSidebar`) + full-width Editor (retains page-width preference via `canUsePageWidthPref`) + `ShellFloatingAi`. | Add quick Search (`🔍`) & Settings (`⚙`) icon buttons to the right side of the tablet header (when `!showWindowControls`) so tablet touch users don't need `Cmd+K` or extra drawer taps; touch targets `>= 40px`. |
| **Mobile (`< 768px`)** | `ShellMobileLayout`: merged 44px header + full-height content + `MobileFormattingBar` on editor + 4-tab bottom bar (`Cây · Trang · Việc · AI`) that hides automatically when virtual keyboard opens (`useKeyboardVisible`). | `viewport-fit=cover` already set in `index.html`; `usePullToRefresh` triggers `syncNow()`; `MobileActionSheet` for page actions; `>= 16px` inputs prevent iOS Safari zoom; safe-area bottom padding works on Safari & Chrome mobile. |

#### Settings Dialog Adaptations on Web (`caps.isWeb`)
- **General tab (`GeneralSettingsTab.tsx`):**
  - Keeps Theme (`Sáng / Tối / Theo hệ thống`), Page Width (on desktop/tablet), and Unused Media scan/cleanup.
  - Hides `dataDir` picker, System Tray, the entire **"Thông báo nhắc hẹn"** section (sound toggle + OS notification toggle + test reminder buttons, gated by `caps.supportsReminders`), Biometric Lock, and Android APK update.
  - Adds a compact **"Bộ nhớ trình duyệt (Cache cục bộ)"** block showing cached size/dirty count and a **"Xóa cache & tải lại từ GitHub"** action (blocked with warning if unsynced dirty changes exist unless confirmed).
- **GitHub tab (`GithubSettingsTab.tsx`):**
  - In Web mode (`caps.isWeb`): hides PAT paste & OAuth Device Flow; displays signed-in GitHub user (`@login`) with **"Đăng xuất"** button (opening the pre-logout cleanup/sync confirmation dialog per Section 4.2), dropdown of repositories granted to the GitHub App, branch & auto-sync interval fields, optional link to GitHub App repository settings (`appInstallUrl`), and **"Đồng bộ ngay"** button.
- **AI tab (`AiSettingsTab.tsx`):**
  - Unchanged OpenAI-compatible presets, Base URL, Model list loader, API key input & clear button.
  - Displays a quiet 1-line note in Web mode: *"API key chỉ lưu trên trình duyệt này (BYOK), không lưu trên máy chủ Cloudflare."*

---

## 5. Repository Structure, Guardrails & Build Impact

### Files Added / Modified
- **Added:**
  - `functions/tsconfig.json`
  - `functions/api/_lib/` (`session.ts`, `crypto.ts`, `cors.ts`, `ssrf.ts`, `githubRefresh.ts`)
  - `functions/api/auth/` (`login.ts`, `callback.ts`, `me.ts`, `refresh.ts`, `logout.ts`)
  - `functions/api/github/[[path]].ts`
  - `functions/api/media/[[path]].ts`
  - `functions/api/ai/proxy.ts`
  - `src/client/web/` (as mapped in Section 4.4)
  - `components/shell/WebAuthGate.tsx`
  - `public/_headers`
  - `tests/web-*.test.ts` (unit & integration tests for crypto/session, SSRF guard, frontmatter/text parity, Git SHA-1, 3-SHA sync engine, IndexedDB store, AI proxy/tools, responsive WebAuthGate & tablet header)
- **Modified (minimal, surgical):**
  - `src/main.tsx` (branch on `isTauriRuntime()` to lazy-load `WebAppHost` in browser)
  - `src/client/index.ts` (export web auth types/helpers without eagerly importing `src/client/web/`)
  - `src/client/platform.ts` (add `isWeb`, `supportsReminders`; gate `supportsCustomDataDir` and `supportsScreenCapture` on `inTauriRuntime`)
  - `components/Shell.tsx` (tablet header quick Search/Settings buttons when `!showWindowControls`)
  - `components/settings/GeneralSettingsTab.tsx`, `GithubSettingsTab.tsx`, `AiSettingsTab.tsx` (web-mode visibility & BYOK note)
  - `tsconfig.json` (exclude `"functions"`)
  - `package.json` (add `@cloudflare/workers-types` + `fake-indexeddb` as devDependencies; add optional `typecheck:functions` script)
  - `scripts/check-arch-guardrails.mjs` (extend `fe-client-public-entry` regex to also reject deep imports into `src/client/web/*` from `components/`)
- **Untouched:**
  - `crates/*`, `src-tauri/*`, `pages/*`, `store/*` (except if a minor web event hook is needed, keeping zero circular imports), `lib/*`.

### Verification & Guardrails
- `npm run typecheck` (frontend) + `npm run typecheck:functions` (Cloudflare Workers types)
- `npm test` (Vitest covering web domain parity, 3-SHA sync, IndexedDB, Functions auth/SSRF/proxy, and responsive UI components)
- `npm run vite:build` (confirms Tauri `dist/` builds cleanly and web engine chunks are code-split)
- `npm run check:arch` (0 violations, every file `<= 1000` LOC, UI fan-out `<= 15`)
- `cargo test --workspace` & `cargo clippy --workspace --all-targets -- -D warnings` (ensures zero unintended regressions)

---

## 6. Deployment & Setup Flow (Cloudflare Pages + GitHub App)

1. **Create a personal GitHub App** (`github.com/settings/apps/new`):
   - Homepage URL: `https://<your-pages-domain>`
   - Callback URL: `https://<your-pages-domain>/api/auth/callback`
   - Permissions: **Repository → Contents: Read and write**, **Metadata: Read-only**.
   - Install the GitHub App on **Only select repositories → `<your-notes-repo>`**.
2. **Connect repo to Cloudflare Pages:**
   - Build command: `npm run vite:build`
   - Build output directory: `dist`
   - Set environment variables: `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `ALLOWED_GITHUB_USER`, `SESSION_SECRET` (plus optional `DEFAULT_GITHUB_REPO`, `DEFAULT_GITHUB_BRANCH`, `GITHUB_APP_INSTALL_URL`).
3. **Verify:** Open `https://<your-pages-domain>` on Desktop, Tablet, and Phone → sign in with GitHub → edit a note & task → Sync → confirm commit appears in private repo and pulls cleanly into Mize-Notion Desktop/Android.

---

## 7. Phased Implementation Roadmap

To keep each milestone independently testable and deployable:
- **Phase 1 — Foundation, Auth, Responsive Web Core & GitHub Sync:**
  - Platform capability updates + `functions/api/auth/*`, `functions/api/github/*`, `functions/api/media/*`, `public/_headers`.
  - `src/client/web/` domain parity (`frontmatter`, `text`, `gitSha`, `secretScan`, `search`, `templates`), IndexedDB `workspaceStore`, `media`, and `syncEngine` (3-SHA sync + conflict diff + page version history).
  - Paper-style `WebAuthGate`, responsive Desktop/Tablet/Mobile Web polish, Settings Web adaptations, and `beforeunload` draft guard.
- **Phase 2 — Full Desktop-Parity BYOK AI Chat, Tools & PDF on Web:**
  - `functions/api/ai/proxy.ts` (with strict SSRF protection & SSE passthrough).
  - `src/client/web/ai/` (`aiProxyClient`, `budget` (`MAX_STEPS=24`, `MAX_RAW_ROUNDS=48`, `StepBudget`, `StallDetector`), `compaction` (`ProgressLedger`, `MAX_AUTO_COMPACTS=2`), `vision` (canvas optimization + `pruneOldToolImages` + `MAX_AUTO_PAGE_IMAGES=4` preloading), `chatRunner`, `prompt`, 25 Mize tools, `docExtract` with `pdfjs-dist` PDF reading/rendering, IndexedDB chat history & doc cache).
  - End-to-end verification across Desktop, Tablet, and Mobile viewports.

---

## 8. Left to the Builder

The implementation plan and implementer may freely settle:
- Exact internal helper decomposition and TypeScript utility names inside `src/client/web/` and `functions/api/_lib/` (as long as each file stays well under 1000 LOC and honors `check:arch`).
- Exact IndexedDB helper abstraction (raw `IDBDatabase` Promise wrapper vs tiny zero-dep helper — avoid adding heavy runtime dependencies).
- Exact local development workflow helper (`wrangler.toml` / `npm run web:dev` script) for testing `functions/` locally alongside Vite.
- Exact test fixture contents and mock GitHub API harness structure inside `tests/`.
