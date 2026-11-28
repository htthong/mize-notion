# Đặc tả Kỹ thuật Core Rust, SQLite Schema & Tauri IPC

Tài liệu này định nghĩa chi tiết cấu trúc workspace, mô hình dữ liệu, Rust traits (Ports), schema SQLite cục bộ (`.mize/cache.db`) và hợp đồng giao tiếp giữa Frontend (`MizeClient`) với Tauri Shell (`src-tauri`) và Core (`mize-app`).

---

## 1. Cấu trúc Rust Workspace & Phụ thuộc từng Crate

### 1.1. Bố cục thư mục dự kiến

```text
mize-notion/
├── Cargo.toml                      # Workspace root
├── crates/
│   ├── mize-domain/                # Models, Ports (traits), PageService, Error Taxonomy (0 IO)
│   ├── mize-storage/               # Markdown FS, YAML frontmatter, SQLite FTS5, Media/WebP, notify
│   ├── mize-sync-github/           # GitHub Git Data API, 3-SHA state machine, Blob SHA-1
│   ├── mize-ai/                    # OpenAI-compatible SSE stream, 9 tools, DocExtractor
│   └── mize-app/                   # Stateful Composition Root, AppState, Write Lock, Event Bus
├── src-tauri/                      # Tauri v2 Desktop Shell (Windows x64)
│   ├── Cargo.toml
│   ├── tauri.conf.json
│   └── src/
│       ├── main.rs / lib.rs        # Setup AppState, register commands & mize-media protocol
│       ├── commands/               # Thin IPC handlers -> mize-app
│       ├── keychain.rs             # SecretStore dùng crate `keyring` (Windows Credential Manager)
│       └── protocol.rs             # Custom URI protocol `mize-media`
├── src/                            # Vite + React entry (thay thế app/layout.tsx & app/page.tsx)
│   ├── client/                     # MizeClient interface + httpClient.ts + tauriClient.ts
│   └── hooks/useMizeChat.ts        # Thay thế useChat của @ai-sdk/react
├── components/                     # UI React hiện có (Shell, Tree, Editor, Chat, CommandPalette, SettingsDialog)
├── lib/                            # Pure client-safe helpers (selectors, toc, pagecard, media/shared, layout, theme)
├── store/                          # usePages.ts + useSync.ts
├── index.html
└── vite.config.ts
```

### 1.2. Crate & Thư viện Rust chuẩn hóa

| Crate nội bộ | Trách nhiệm chính | Thư viện Rust chính (Crates.io) |
| --- | --- | --- |
| `mize-domain` | Entities, DTOs, Port traits, `PageService`, `slugify`, `extract_links`, `fold_vi`, `diff` logic | `serde`, `serde_json`, `thiserror`, `async-trait`, `similar`, `chrono`, `rand`, `regex` |
| `mize-storage` | Đọc/ghi `pages/` & `.trash/`, YAML frontmatter, SQLite WAL + FTS5, `rebuild` song song (`rayon`), nén WebP, `notify` watcher | `rusqlite` (`bundled`, `fts5`), `serde_yaml`, `rayon`, `tokio`, `notify`, `notify-debouncer-mini`, `image`, `uuid`, `tracing` |
| `mize-sync-github` | GitHub REST Git Data API, tính Git Blob SHA-1, 3-SHA state machine, retry fast-forward | `reqwest` (`rustls-tls`, `json`), `sha1`, `base64`, `tokio`, `tracing` |
| `mize-ai` | SSE stream OpenAI-compatible, vòng lặp 9 tools (`MAX_STEPS = 5`), guards, extract PDF/DOCX/XLSX/PPTX | `reqwest` (`rustls-tls`, `stream`), `tokio`, `zip`, `quick-xml`, `calamine`, `pdf-extract` (hoặc `lopdf`), `eventsource-stream` |
| `mize-app` | `AppState`, `tokio::sync::Mutex` (write lock), `SettingsService`, `EventSink` trait, gom orchestration | `tokio`, `serde_json`, `tracing` |
| `src-tauri` | Shell Windows: IPC commands, `mize-media` protocol, native folder dialog, Keychain, lifecycle | `tauri` (v2), `tauri-plugin-dialog`, `keyring` (feature `windows-native`) |

---

## 2. Đặc tả `mize-domain` (Models, Ports & Error Taxonomy)

### 2.1. Core Models & DTOs

Tương thích 1-1 với `lib/pages/types.ts`, `lib/pages/search.ts`, `lib/pages/diff.ts`, `lib/media/ports.ts`:

- `PageMeta`: `{ id, title, folder, parent_id, updated, links_out: Vec<String>, icon: Option<String> }`
- `MainFrontmatter`: `{ id, title, parent_id, created, updated, icon: Option<String> }`
- `PageDetail`: `{ meta: MainFrontmatter, body: String }`
- `TrashEntry`: `{ id, title, deleted_from, deleted_at }`
- `IndexView`: `{ pages: Vec<PageMeta>, trash: Vec<TrashEntry> }`
- `FullTextHit`: `{ id, title, icon: Option<String>, parent_id, updated, match_in: MatchIn ("title" | "body" | "both"), snippet }`
- `DiffLine`: `{ kind: DiffKind ("same" | "add" | "del"), text }` *(dùng thuật toán Myers/Patience của crate `similar`, không giới hạn cứng 400 dòng như bản JS cũ)*
- `UnusedAssetItem`: `{ page_id, page_title, folder, file_name, size_bytes }`
- `PublicSettings`: `{ version: u8, ai: { base_url, model }, ai_key_configured: bool, data_dir, sync: PublicSyncSettings }`
- `SyncState`: `{ status: SyncStatus ("unconfigured" | "idle" | "syncing" | "dirty" | "conflict" | "offline" | "error"), repo: Option<String>, branch: String, dirty_count: usize, last_sync_at: Option<String>, conflicts: Vec<SyncConflict>, last_error: Option<String> }`
- `SyncConflict`: `{ page_id: Option<String>, path: String, title: String, local_sha: String, remote_sha: String, base_sha: Option<String>, remote_preview: Option<String> }`

### 2.2. Ports (Rust Traits)

Mỗi trait tương ứng trực tiếp với các port trong `lib/pages/ports.ts` và `lib/media/ports.ts`, mở rộng thêm các port cho Sync, Secret, LLM và Extract:

```rust
#[async_trait]
pub trait PageStore: Send + Sync {
    async fn read_page(&self, folder: &str) -> Result<Option<String>, DomainError>;
    async fn write_page(&self, folder: &str, raw: &str) -> Result<(), DomainError>;
    async fn list_folders(&self) -> Result<Vec<String>, DomainError>;
    async fn rename_folder(&self, from: &str, to: &str) -> Result<(), DomainError>;
    async fn move_to_trash(&self, folder: &str, trash_name: &str) -> Result<(), DomainError>;
    async fn restore_from_trash(&self, trash_name: &str, folder: &str) -> Result<(), DomainError>;
    async fn remove_trash(&self, trash_name: &str) -> Result<(), DomainError>;
    async fn read_trash(&self, trash_name: &str) -> Result<Option<String>, DomainError>;
    async fn list_trash(&self) -> Result<Vec<String>, DomainError>;
}

#[async_trait]
pub trait TrashStore: Send + Sync {
    async fn list(&self) -> Result<Vec<TrashEntry>, DomainError>;
    async fn write_meta(&self, trash_name: &str, entry: &TrashEntry) -> Result<(), DomainError>;
    async fn read_meta(&self, trash_name: &str) -> Result<Option<TrashEntry>, DomainError>;
}

#[async_trait]
pub trait IndexCache: Send + Sync {
    async fn get_view(&self) -> Result<IndexView, DomainError>;
    async fn get_page_meta(&self, id: &str) -> Result<Option<PageMeta>, DomainError>;
    async fn upsert_page(&self, meta: &PageMeta, body: &str) -> Result<(), DomainError>;
    async fn delete_page(&self, id: &str) -> Result<(), DomainError>;
    async fn upsert_trash(&self, entry: &TrashEntry) -> Result<(), DomainError>;
    async fn delete_trash(&self, id: &str) -> Result<(), DomainError>;
    async fn search_full_text(&self, query: &str, limit: usize) -> Result<Vec<FullTextHit>, DomainError>;
    async fn rebuild(&self) -> Result<RebuildStats, DomainError>;
}

#[async_trait]
pub trait MediaStore: Send + Sync {
    async fn save(&self, page_id: &str, file: MediaInput) -> Result<String, DomainError>; // trả về ./assets/<name>
    async fn resolve_asset_path(&self, page_id: &str, rel_segs: &[String]) -> Result<Option<PathBuf>, DomainError>;
}

#[async_trait]
pub trait MediaMaintenance: Send + Sync {
    async fn scan_unused(&self) -> Result<Vec<UnusedAssetItem>, DomainError>;
    async fn delete_unused(&self, items: Vec<AssetRef>) -> Result<CleanupResult, DomainError>;
}

#[async_trait]
pub trait SecretStore: Send + Sync {
    async fn get(&self, key: &str) -> Result<Option<String>, DomainError>;
    async fn set(&self, key: &str, value: &str) -> Result<(), DomainError>;
    async fn delete(&self, key: &str) -> Result<(), DomainError>;
}

#[async_trait]
pub trait SyncRemote: Send + Sync {
    async fn verify_repo(&self, repo: &str, branch: &str) -> Result<RepoInfo, DomainError>;
    async fn fetch_tree(&self, repo: &str, branch: &str) -> Result<RemoteTreeSnapshot, DomainError>;
    async fn fetch_blob(&self, repo: &str, sha: &str) -> Result<Vec<u8>, DomainError>;
    async fn push_commit(&self, req: PushCommitRequest) -> Result<PushCommitResult, DomainError>;
}

pub trait Clock: Send + Sync { fn now_iso(&self) -> String; }
pub trait IdGenerator: Send + Sync { fn next_short_id(&self) -> String; }
```

### 2.3. Error Taxonomy (`DomainError`)

Mọi lỗi đều được gắn mã lỗi cấu trúc để Frontend phân biệt chính xác 400/404/409/500 mà không phụ thuộc so khớp chuỗi lỗi:

| Variant | Mã lỗi IPC (`code`) | Trường hợp xảy ra |
| --- | --- | --- |
| `NotFound(String)` | `NOT_FOUND` | Không tìm thấy page, trash entry, hoặc file `main.md` |
| `InvalidParent(String)` | `INVALID_PARENT` | `parentId` không tồn tại hoặc rỗng |
| `CycleDetected(String)` | `CYCLE_DETECTED` | `reparent` tạo vòng lặp cha-con / tự làm cha của mình |
| `Validation(String)` | `VALIDATION` | Title rỗng, thư mục không hợp lệ, ID collision sau 10 lần |
| `StaleContent { current_body, current_updated }` | `STALE_CONTENT` | Guard `R-T8-conflict`: `baseUpdated` của AI tool lệch với thực tế |
| `CardsWouldDrop { dropped: Vec<String> }` | `CARDS_WOULD_DROP` | Guard `R-T8-merge`: `updateContent` làm mất `[[page:]]` khi chưa cho phép |
| `NeedsConfirm { action, preview }` | `NEEDS_CONFIRM` | Guard `R-T8-confirm`: thao tác phá hủy cấu trúc chưa có `confirm: true` |
| `MediaTooLarge` / `UnsupportedMedia` | `MEDIA_ERROR` | File > 20 MB hoặc không thuộc `png, jpg, jpeg, gif, webp, pdf` |
| `SyncConflict(Vec<SyncConflict>)` | `SYNC_CONFLICT` | File thay đổi cả ở local lẫn GitHub remote |
| `AuthRequired(String)` | `AUTH_REQUIRED` | Thiếu hoặc hết hạn API key LLM / GitHub Token |
| `Network(String)` | `NETWORK_ERROR` | Mất mạng, timeout, hoặc lỗi từ GitHub/LLM endpoint |
| `Io(String)` | `IO_ERROR` | Lỗi đọc/ghi ổ đĩa, permission/`EPERM` sau khi đã retry |

---

## 3. Định dạng Dữ liệu trên Đĩa (On-Disk Format & Backward Compatibility)

### 3.1. Bố cục thư mục `dataDir`

```text
<dataDir>/
├── .gitignore                        # Bắt buộc bỏ qua: .mize/, settings.json, *.tmp-*
├── pages/
│   └── <slug>_<shortId>/
│       ├── main.md                   # Source of Truth (YAML frontmatter + Markdown body)
│       └── assets/
│           └── <YYYYMMDD-HHMMSS>-<rand4>-<slug>.<ext>
├── .trash/
│   └── <shortId>_<timestampAlnum>/
│       ├── main.md
│       ├── assets/                   # (nếu có)
│       └── trash.json                # MỚI: { id, title, deletedFrom, deletedAt }
└── .mize/
    └── cache.db                      # MỚI: SQLite WAL + FTS5 (gitignored, có thể rebuild 100%)
```

- **Tương thích ngược v2:**
  1. `main.md` giữ nguyên 100% schema YAML frontmatter (`id`, `title`, `parentId`, `created`, `updated`, `icon?`) và cú pháp thẻ trang con `[[page:<id>|<title>]]`, ảnh `./assets/<name>`.
  2. Khi mở `dataDir` cũ từ bản v2 lần đầu (chỉ có `.mize/index.json` mà chưa có `.mize/cache.db` hoặc `.trash/*/trash.json`):
     - Nếu thiếu `trash.json` trong `.trash/<id>_<ts>/`, `mize-storage` tự suy ra `id` + `deletedAt` từ tên thư mục (và đọc lại `title` từ `main.md`, fallback `deletedFrom` từ `.mize/index.json` cũ nếu còn tồn tại).
     - `rebuild_cache()` quét toàn bộ `pages/` và `.trash/` để khởi tạo `.mize/cache.db` ngay lập tức.

### 3.2. Tách biệt Cấu hình (`settings.json`) và Bí mật (`OS Keychain`)

- **`settings.json`** (nằm ở thư mục cấu hình app hoặc repo root — **không bao giờ chứa secret**):
  ```json
  {
    "version": 2,
    "dataDir": "",
    "ai": {
      "baseUrl": "",
      "model": "gpt-4o-mini"
    },
    "sync": {
      "enabled": false,
      "repo": "",
      "branch": "main",
      "autoSyncSec": 45
    }
  }
  ```
- **Windows Credential Manager** (qua crate `keyring`, service `"mize-notion"`):
  - Key `"ai_api_key"` → LLM API Key.
  - Key `"github_token"` → GitHub PAT / OAuth Token.
  - Tự động migrate: nếu phát hiện `settings.json` v1 cũ còn trường `ai.apiKey`, lần chạy đầu tiên chuyển nó vào Credential Manager và xóa khỏi file JSON.

---

## 4. Schema SQLite Đầy đủ (`.mize/cache.db`)

Kết nối luôn chạy với `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;`.

```sql
-- 1. Metadata cây trang (thay thế pages trong index.json)
CREATE TABLE IF NOT EXISTS pages (
    id           TEXT PRIMARY KEY,
    title        TEXT NOT NULL,
    title_folded TEXT NOT NULL,
    folder       TEXT NOT NULL UNIQUE,
    parent_id    TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    icon         TEXT
);
CREATE INDEX IF NOT EXISTS idx_pages_parent ON pages(parent_id);
CREATE INDEX IF NOT EXISTS idx_pages_updated ON pages(updated_at DESC);

-- 2. Liên kết giữa các trang để tính Backlinks tức thì (backlinksOf)
CREATE TABLE IF NOT EXISTS page_links (
    source_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    target_id TEXT NOT NULL,
    PRIMARY KEY (source_id, target_id)
);
CREATE INDEX IF NOT EXISTS idx_page_links_target ON page_links(target_id);

-- 3. Tìm kiếm toàn văn không dấu tiếng Việt (FTS5)
--    Lưu title_folded & body_folded (đã xử lý đ/Đ -> d, NFD bỏ dấu, lowercase)
--    và giữ raw_plain ở bảng phụ hoặc tái tạo snippet chính xác trên chuỗi gốc.
CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
    page_id UNINDEXED,
    title_folded,
    body_folded,
    tokenize = 'unicode61 remove_diacritics 0'
);

-- 4. Cache Thùng rác (dựng từ .trash/*/trash.json)
CREATE TABLE IF NOT EXISTS trash_cache (
    id           TEXT PRIMARY KEY,
    title        TEXT NOT NULL,
    deleted_from TEXT NOT NULL,
    deleted_at   TEXT NOT NULL,
    trash_folder TEXT NOT NULL UNIQUE
);

-- 5. Trạng thái GitHub Repo Sync (3-SHA State Machine)
CREATE TABLE IF NOT EXISTS sync_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
-- Lưu: last_remote_commit_sha, last_sync_at, repo, branch

CREATE TABLE IF NOT EXISTS sync_files (
    rel_path       TEXT PRIMARY KEY,   -- vd: "pages/ke-hoach-q4_a1b2/main.md"
    base_blob_sha  TEXT,               -- Git blob SHA-1 tại lần sync gần nhất (NULL nếu file mới)
    local_blob_sha TEXT,               -- Git blob SHA-1 hiện tại trên đĩa (NULL nếu mới xóa local)
    last_synced_at TEXT
);

-- 6. Lịch sử AI Chat bền vững (thay thế localStorage của Chat.tsx)
CREATE TABLE IF NOT EXISTS chat_threads (
    page_id    TEXT PRIMARY KEY,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_messages (
    id          TEXT PRIMARY KEY,
    page_id     TEXT NOT NULL REFERENCES chat_threads(page_id) ON DELETE CASCADE,
    seq         INTEGER NOT NULL,
    role        TEXT NOT NULL,         -- 'user' | 'assistant'
    payload_json TEXT NOT NULL,        -- UIMessage compact (parts, toolInvocations, attachments metadata)
    created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_page_seq ON chat_messages(page_id, seq);
```

### Quy trình `rebuild_cache()` song song
1. Dùng `rayon` quét song song tất cả thư mục con trong `pages/*/main.md` và `.trash/*/{trash.json,main.md}`.
2. Bỏ qua các file frontmatter lỗi hoặc thiếu trường bắt buộc (giữ nguyên rule `R-T3-validate` & `R-T9-fixwave`).
3. Tính `links_out`, chuỗi `title_folded` & `body_folded` (hàm `fold_vi`: `đ/Đ -> d`, Unicode NFD bỏ combining marks, strip cú pháp Markdown).
4. Thực hiện **1 SQLite transaction duy nhất** xóa sạch và chèn lại `pages`, `page_links`, `pages_fts`, `trash_cache`. Thời gian rebuild 5.000 trang giảm từ vài giây xuống vài chục millisecond.

---

## 5. Đặc tả Tauri IPC Contract & `MizeClient`

### 5.1. Ánh xạ 1-1 từ 13 Next.js API Routes sang Tauri Commands

| Next.js Route hiện tại | Tauri Command (`#[tauri::command]`) | Input chính | Output chính |
| --- | --- | --- | --- |
| `GET /api/pages?q=` | `pages_list` | `{ q?: string }` | `IndexView` (`{ pages, trash }`) |
| `POST /api/pages` | `pages_create` | `{ title, parentId }` | `PageMeta` |
| `GET /api/pages/[id]` | `pages_get` | `{ id }` | `PageDetail` (`{ meta, body }`) |
| `PATCH /api/pages/[id]` | `pages_update` | `{ id, title?, body?, parentId?, icon?, renameFolder?, unlinkChildId? }` | `PageMeta` |
| `DELETE /api/pages/[id]` | `pages_delete` | `{ id, permanent?: boolean }` | `TrashEntry` hoặc `{ deleted }` |
| `POST /api/pages/[id]/restore` | `pages_restore` | `{ id }` | `PageMeta` |
| `POST /api/pages/rebuild` | `pages_rebuild` | `void` | `{ count, trashCount, rebuiltAt }` |
| `GET /api/pages/search?q=` | `pages_search` | `{ q, limit? }` | `{ hits: FullTextHit[] }` |
| `POST /api/media` | `media_save` | `{ pageId, filename, mime, bytesBase64 }` | `{ path: "./assets/..." }` |
| `GET /api/media/[pageId]/[...path]` | *(Custom Protocol)* | URL `mize-media://...` | Binary stream + `Content-Type` |
| `GET/POST /api/media/cleanup` | `media_scan_unused` / `media_delete_unused` | `void` / `{ items }` | `{ items, totalBytes }` / `{ deletedCount, freedBytes }` |
| `GET/PUT /api/settings` | `settings_get` / `settings_update` | `void` / `SettingsPatch` | `PublicSettings` |
| `GET/POST /api/settings/browse` | `dialog_pick_folder` *(native)* + `fs_browse` | `void` / `{ path, name }` | `{ path }` |
| `POST /api/settings/models` | `ai_list_models` | `{ baseUrl?, apiKey? }` | `{ models: string[] }` |
| `POST /api/ai/extract` | `ai_extract_document` | `{ filename, mimeType?, bytesBase64 }` | `ExtractedDocument` |
| `GET/POST /api/ai/chat` | `ai_status` / `ai_chat_stream` / `ai_chat_abort` | `{ pageId, sessionId, messages, includeTree, channel }` | Stream `AiStreamEvent` qua Tauri `Channel` |
| *(Mới — Phase 4)* | `chat_history_get` / `chat_history_save` / `chat_history_clear` | `{ pageId, messages? }` | `UIMessage[]` / `void` |
| *(Mới — Phase 5)* | `sync_get_state` / `sync_now` / `sync_resolve_conflict` / `sync_github_verify` | `{ resolution? }` | `SyncState` |

### 5.2. Interface `MizeClient` ở Frontend (`src/client/MizeClient.ts`)

Toàn bộ `components/` và `store/` chỉ gọi qua interface này, tuyệt đối không gọi `fetch("/api/...")` hay `invoke(...)` trực tiếp:

```ts
export interface MizeClient {
  // Pages
  listPages(q?: string): Promise<IndexView>;
  createPage(title: string, parentId: string): Promise<PageMeta>;
  getPage(id: string): Promise<PageDetail>;
  updatePage(id: string, patch: PagePatch): Promise<PageMeta>;
  deletePage(id: string, permanent?: boolean): Promise<TrashEntry | { deleted: string }>;
  restorePage(id: string): Promise<PageMeta>;
  rebuildIndex(): Promise<{ count: number; trashCount: number; rebuiltAt: string }>;
  searchContent(q: string): Promise<{ hits: FullTextHit[] }>;

  // Media
  saveMedia(input: { pageId: string; filename: string; mime: string; base64: string }): Promise<{ path: string }>;
  scanUnusedMedia(): Promise<{ items: UnusedAssetItem[]; totalBytes: number }>;
  deleteUnusedMedia(items: { pageId: string; fileName: string }[]): Promise<{ deletedCount: number; freedBytes: number }>;
  mediaUrl(pageId: string, assetName: string): string;

  // Settings & Folder Picker
  getSettings(): Promise<PublicSettings>;
  saveSettings(patch: SettingsPatch): Promise<PublicSettings>;
  pickFolder(): Promise<string | null>;

  // AI & Documents
  hasAiKey(): Promise<boolean>;
  listModels(input?: { baseUrl?: string; apiKey?: string }): Promise<string[]>;
  extractDocument(input: { filename: string; mimeType?: string; bytes: Uint8Array }): Promise<ExtractedDocument>;
  startAiChat(req: AiChatRequest, onEvent: (ev: AiStreamEvent) => void): Promise<() => void>; // trả về hàm abort
  loadChatHistory(pageId: string): Promise<UIMessage[]>;
  saveChatHistory(pageId: string, messages: UIMessage[]): Promise<void>;

  // GitHub Sync & Events
  getSyncState(): Promise<SyncState>;
  syncNow(): Promise<SyncState>;
  resolveSyncConflict(path: string, action: "reload" | "overwrite" | "duplicate"): Promise<SyncState>;
  verifyGithubRepo(repo: string, branch: string, token?: string): Promise<{ ok: boolean; defaultBranch: string }>;
  subscribe(handlers: MizeEventHandlers): () => void;
}
```

### 5.3. Tauri Events & Custom URI Protocol `mize-media`

- **Tauri Events (Backend → Frontend):**
  - `pages:changed`: `{ reason: "watcher" | "sync" | "ai", touchedIds: string[] }` → `usePages.refresh()` và thông báo nếu trang đang mở bị sửa ngoài app.
  - `sync:status`: `SyncState` → cập nhật badge trạng thái Sync theo thời gian thực.
  - `sync:conflict`: `SyncConflict[]` → tự động bật modal/banner xử lý conflict.
- **Custom URI Protocol `mize-media`:**
  - Trên Windows WebView2, Tauri ánh xạ custom scheme `mize-media` thành `http://mize-media.localhost/<pageId>/assets/<fileName>` (hoặc qua `convertFileSrc` nếu dùng protocol riêng).
  - Handler trong `src-tauri/src/protocol.rs` dùng `MediaStore::resolve_asset_path(page_id, segs)`:
    1. Tra `page_id` → `folder` trong `IndexCache`.
    2. Chuẩn hóa đường dẫn và kiểm tra `canonical_path.starts_with(assets_dir)` (chống traversal `..`, symlink escape).
    3. Trả HTTP 200 kèm `Content-Type` chuẩn (`png`, `jpg`, `gif`, `webp`, `pdf`) + `X-Content-Type-Options: nosniff` + `Content-Disposition: inline`.

---

## 6. Đặc tả `mize-ai` (Streaming & 9 Tools)

### 6.1. Bảo toàn 100% tập Tools & Guard Semantics
Giữ nguyên toàn bộ 9 tools từ `lib/ai/tools.ts` với `MAX_STEPS = 5`:
1. `getPage({ id })`
2. `searchPages({ q })`
3. `searchContent({ q })`
4. `updateContent({ pageId, newBody, baseUpdated, allowDropCards? })`:
   - **R-T8-merge:** So sánh `extractLinks(currentBody)` vs `extractLinks(newBody)`. Nếu mất `id` nào và `allowDropCards != true` → trả về cho model `{ error: "would drop page cards", dropped }`.
   - **R-T8-conflict:** Nếu `baseUpdated != meta.updated` → trả về `{ error: "stale", currentBody }` để model tự rebase.
   - Trả về `{ meta, body, prevBody }` để UI render Diff và nút Hoàn tác.
5. `createSubPage({ parentId, title })` *(không tự chèn `[[page:]]` vào cha — frontend tự chèn sau khi tool thành công như hiện tại)*.
6. `renamePage({ id, title, renameFolder?, confirm? })` *(khi `renameFolder == true` mà thiếu `confirm: true` → trả về `{ needsConfirm: true, preview }`)*.
7. `movePage({ id, newParentId, confirm? })` *(luôn yêu cầu `confirm: true`, lần đầu trả về `{ needsConfirm: true, preview }`)*.
8. `moveToTrash({ id, confirm? })` *(luôn yêu cầu `confirm: true`, lần đầu trả về `{ needsConfirm: true, preview }`)*.
9. `restorePage({ id })` *(undo an toàn, không cần confirm)*.

### 6.2. Giao thức `AiStreamEvent` thay thế Vercel `useChat`

```ts
export type AiStreamEvent =
  | { type: "text-delta"; delta: string }
  | { type: "tool-call"; toolCallId: string; toolName: string; args: Record<string, unknown> }
  | { type: "tool-result"; toolCallId: string; toolName: string; result: unknown }
  | { type: "step-finish"; step: number }
  | { type: "done"; messageId: string }
  | { type: "error"; message: string };
```

Hook `useMizeChat` (bên phía React) nhận `AiStreamEvent` qua Tauri `Channel` và cập nhật mảng `UIMessage[]` theo đúng cấu trúc `parts` / `toolInvocations` mà `components/Chat.tsx` đang dùng để hiển thị diff (`computeLineDiff`) và card xác nhận (`needsConfirm`). Nhờ đó, **toàn bộ giao diện render tin nhắn, preview diff, nút Áp dụng / Hoàn tác và nút Xác nhận được giữ nguyên**.
