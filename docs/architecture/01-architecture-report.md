# Báo cáo Kiến trúc Tổng thể & Quyết định Thiết kế (ADRs)

**Dự án:** Mize-Notion  
**Mục tiêu:** Chuyển đổi từ Next.js Local-first Web App (v2) sang **Desktop App (Windows x64) dùng Rust Core + Tauri v2 + GitHub Repo Sync**, giữ kiến trúc sạch để mở rộng sang Mobile sau này.

---

## 1. Tóm tắt điều hành (Executive Summary)

Mize-Notion hiện đang vận hành ở mô hình Next.js Modular Monolith với kiến trúc **Ports & Adapters** rất sạch ở tầng backend (`lib/pages/*`, `lib/media/*`). Tuy nhiên, để đóng gói thành Desktop App nhẹ, mở đường cho Mobile App và hỗ trợ đồng bộ đa thiết bị qua **GitHub Repository**, việc tiếp tục chạy trên Node.js/Next.js hoặc đóng gói bằng Electron bộc lộ 3 hạn chế lớn:

1. **Chi phí runtime cao khi đóng gói Desktop:** Electron phải gánh thêm Chromium + Node (~120–200 MB bộ cài, ~250–450 MB RAM nền) và không chạy được trên Mobile.
2. **Nút thắt I/O, tìm kiếm và đồng thời:** Toàn bộ thao tác hiện tại là stateless theo từng HTTP request, đọc tuần tự file Markdown khi search/rebuild và ghi đè `.mize/index.json` không có write lock.
3. **Thiếu nền tảng đồng bộ & bảo mật chuẩn Desktop:** Metadata thùng rác nằm lẫn trong file cache `.mize/index.json` (gitignored), API key lưu plain-text trong `settings.json`, chưa có file watcher real-time trên Windows mà không đụng dev bundler.

**Kiến trúc được chốt cho bản Refactor:**
- **Mô hình đóng gói:** Single Binary Desktop App (**Tauri v2** + WebView2 có sẵn trên Windows), tiến hóa về sau không cần Node.js runtime.
- **Mô hình tổ chức mã nguồn:** **Multi-crate Microkernel** trên Rust Workspace (`mize-domain` ← `mize-storage`, `mize-sync-github`, `mize-ai` ← `mize-app` ← `src-tauri`).
- **Mô hình dữ liệu & đồng bộ:** **CQRS nhẹ** — Markdown phẳng trên đĩa là *Source of Truth* (sync lên GitHub qua Git Data API), còn SQLite WAL + FTS5 (`.mize/cache.db`) là *Read/Search/Sync Cache* cục bộ (không bao giờ commit).
- **Frontend:** Giữ nguyên ~90% UI hiện tại (`components/`, `store/`, `lib/` pure helpers) chuyển sang chạy trên Vite + React SPA và giao tiếp qua **1 cổng `MizeClient` duy nhất** + **Event-Driven IPC**.

---

## 2. Đánh giá Kiến trúc Hiện tại (As-Is)

### 2.1. Cấu trúc 4 lớp hiện tại
- **Presentation (`components/*`, `store/usePages.ts`):** React 18 + BlockNote 0.55 + Mantine 8.3 + Tailwind + Zustand. Gọi trực tiếp `fetch("/api/...")`.
- **Driving Adapters & Composition Root (`app/api/**`, `lib/pages/server.ts`, `lib/media/server.ts`):** Next.js App Router API routes mỏng, nối adapter FS vào `PageService` theo từng request.
- **Domain Core (`lib/pages/service.ts`, `lib/pages/ports.ts`, `lib/media/ports.ts`, `lib/ai/tools.ts`):** Thuần logic nghiệp vụ, hoàn toàn không import `fs`.
- **Driven Adapters (`lib/pages/fs-pages.ts`, `lib/pages/fs-index.ts`, `lib/media/fs-media.ts`, `lib/settings.ts`, `lib/ai/extract-server.ts`):** Đọc/ghi `pages/*/main.md`, `.trash/*`, `.mize/index.json`, trích xuất PDF/DOCX/XLSX/PPTX.

### 2.2. Tài sản kiến trúc cần bảo tồn
1. **Ranh giới Ports & Adapters sạch:** `PageService` nhận `PageReader`, `PageWriter`, `IndexStore`, `TrashStore`, `Clock`, `IdGenerator` qua DI (`lib/pages/ports.ts`). Bộ contract test (`tests/pages-contract.test.ts`) chạy độc lập trên in-memory fakes.
2. **Frontend tách khỏi Next.js tới 99%:** Toàn bộ `components/`, `store/`, `lib/` chỉ có 1 import `next/dynamic` trong `components/Shell.tsx` và `next/font/local` trong `app/layout.tsx`. Không dùng `next/image`, `next/link`, hay `next/navigation`.
3. **Cấu trúc lưu trữ thân thiện với Git:** Mỗi trang là một thư mục phẳng `pages/<slug>_<shortId>/main.md` + `assets/<ts>-<rand>-<slug>.<ext>`. Đổi tiêu đề không đổi tên thư mục trừ khi chọn explicit, tên ảnh không bao giờ trùng nhau.

### 2.3. Sáu điểm nghẽn / giới hạn cần giải quyết khi Refactor

| # | Vấn đề hiện tại | Vị trí trong mã nguồn | Tác động |
| --- | --- | --- | --- |
| 1 | **Full-text search đọc tuần tự toàn bộ ổ đĩa** | `lib/pages/search.ts` (`searchFullTextWithDeps`, `findFoldedIndex`) | Mỗi lần gõ tìm kiếm phải đọc mọi file `main.md`, parse YAML bằng `gray-matter` và normalize Unicode từng ký tự |
| 2 | **Stateless per-request, không có write lock & RAM cache** | `lib/pages/service.ts`, `lib/pages/fs-index.ts` (`saveIndexAtomic`) | Autosave 800ms, AI `updateContent` và các thao tác cây có nguy cơ ghi đè mất cập nhật khi chạy trùng thời điểm (`index.json.tmp-${Date.now()}`) |
| 3 | **Metadata Thùng rác nằm chung trong file cache** | `lib/pages/fs-index.ts` (`createIndexTrashStore`) | `.mize/index.json` bị `.gitignore`, nên khi đồng bộ qua GitHub repo, máy khác sẽ mất `deletedFrom` và `deletedAt` của trang trong `.trash/` |
| 4 | **Chưa có File Watcher thật & xung đột handle Windows** | `next.config.mjs`, `lib/pages/fs-pages.ts` (`moveDirBusySafe`) | Phải chặn webpack watcher trên `pages/**`, `.trash/**`, `.mize/**` để tránh lỗi `EPERM`; sửa file bằng VS Code chỉ được phát hiện khi tab focus lại (`visibilitychange`) |
| 5 | **Diff giới hạn 400 dòng & Extract chạy single-thread** | `lib/pages/diff.ts` (`MAX_LCS_LINES = 400`), `lib/ai/extract-server.ts` | File > 400 dòng bị fallback xóa-hết-thêm-lại; giải nén PDF (`unpdf`), DOCX (`mammoth`), XLSX (`jszip`) chặn event loop Node.js |
| 6 | **UI gọi `fetch("/api/...")` phân tán & chat lưu `localStorage`** | ~32 chỗ trong `components/*.tsx`, `store/usePages.ts`, `lib/ai/client-files.ts` | Khó thay transport sang Tauri IPC; `localStorage` giới hạn dung lượng (~5 MB) và dễ mất trên WebView di động |

---

## 3. Kiến trúc Mục tiêu (To-Be)

### 3.1. Sơ đồ kiến trúc tổng thể

```mermaid
flowchart TD
    UI["Frontend SPA: Vite + React 18 + BlockNote + Zustand"]
    Client["MizeClient Adapter: tauriClient / httpClient"]
    IPC["Tauri v2 Shell: Commands, Events, Channels, mize-media Protocol"]
    App["mize-app: Stateful Composition Root + Write Lock"]

    Domain["mize-domain: Models, Ports Traits, PageService, Error Taxonomy"]
    Storage["mize-storage: Markdown FS, SQLite FTS5, WebP Media, notify Watcher"]
    Sync["mize-sync-github: GitHub Git Data API, 3-SHA Engine"]
    AI["mize-ai: LLM SSE Stream, 9 Tools, PDF/DOCX/XLSX Extract"]

    Disk["Disk Source of Truth: pages/*/main.md + assets + .trash/*/trash.json"]
    SQLite["Local Cache SQLite: .mize/cache.db WAL + FTS5 (gitignored)"]
    Keychain["OS Keychain: Windows Credential Manager (API Key + GitHub Token)"]
    GitHub["GitHub Repository (Git Data REST API)"]
    LLM["OpenAI-compatible LLM Provider"]

    UI --> Client
    Client --> IPC
    IPC --> App
    IPC -. "Events & Channels" .-> Client

    App --> Domain
    App --> Storage
    App --> Sync
    App --> AI

    Storage --> Domain
    Sync --> Domain
    AI --> Domain

    Storage --> Disk
    Storage --> SQLite
    IPC --> Keychain
    Sync --> GitHub
    AI --> LLM
```

### 3.2. Đồ thị phụ thuộc giữa các Crate (Multi-crate Microkernel)

Trình biên dịch Rust ép cứng đồ thị phụ thuộc một chiều (DAG) — không một crate hạ tầng nào được phép gọi chéo trực tiếp sang crate hạ tầng khác khi chưa đi qua Port trait ở `mize-domain`:

```mermaid
flowchart LR
    Domain["mize-domain (0 IO, pure traits & models)"]
    Storage["mize-storage"]
    Sync["mize-sync-github"]
    AI["mize-ai"]
    App["mize-app (Composition Root)"]
    Tauri["src-tauri (Windows Shell)"]

    Storage --> Domain
    Sync --> Domain
    AI --> Domain

    App --> Domain
    App --> Storage
    App --> Sync
    App --> AI

    Tauri --> App
    Tauri --> Domain
```

### 3.3. Bốn trụ cột của kiến trúc mục tiêu

1. **Multi-crate Microkernel (Single Binary):** Đóng gói thành 1 file `.exe` gọn nhẹ nhưng mã nguồn tách thành các crate có ranh giới biên dịch nghiêm ngặt. Mỗi capability (`storage`, `sync`, `ai`) có thể test độc lập hoặc thay thế implementation (ví dụ: sau này thêm `mize-sync-git-cli` hay `mize-mobile`) mà không sửa `mize-domain`.
2. **Hexagonal Architecture (Ports & Adapters):** Toàn bộ nghiệp vụ Page, Trash, Reparent, Link Extraction, AI Guard (`R-T8-merge`, `R-T8-conflict`, `R-T8-confirm`) nằm trong `mize-domain` và giao tiếp ra ngoài thông qua Rust `trait`.
3. **CQRS nhẹ (Command/Write vs Query/Read):**
   - **Write Path:** Mọi thao tác ghi đều đi qua hàng đợi/lock tập trung trong `mize-app` → ghi atomic ra Markdown (`pages/`, `.trash/`) → đồng bộ cập nhật vào `.mize/cache.db` trong cùng transaction logic.
   - **Read Path:** Dựng cây, backlinks, search không dấu tiếng Việt, danh sách thùng rác, lịch sử chat đọc trực tiếp từ SQLite WAL + FTS5 với độ trễ dưới 5 ms.
4. **Event-Driven IPC:** Frontend không polling. Mọi thay đổi từ file watcher (`notify`), tiến trình sync GitHub (`dirty`/`syncing`/`conflict`), hay stream token AI đều được Rust đẩy thẳng lên UI qua Tauri Events & Channels.

---

## 4. Architecture Decision Records (ADRs)

### ADR-001: Chọn Multi-crate Microkernel (Single Binary) thay vì Local Daemon hoặc Microservices
- **Bối cảnh:** Cần chạy ứng dụng local-first trên Windows Desktop, tương lai mở rộng Android/iOS, đồng thời tránh mã nguồn bị rối kiểu "cục monolith khó bảo trì".
- **Quyết định:** Tách Rust Workspace thành 5 crate (`mize-domain`, `mize-storage`, `mize-sync-github`, `mize-ai`, `mize-app`) và biên dịch thành 1 process duy nhất trong `src-tauri`.
- **Hệ quả:** Không phải quản lý tiến trình daemon con, port localhost, hay zombie process trên Windows; độ trễ IPC chỉ là in-memory function call; hoàn toàn tương thích khi đóng gói iOS/Android về sau.

### ADR-002: Chọn Tauri v2 + Vite/React SPA thay vì Electron hoặc tiếp tục giữ Next.js
- **Bối cảnh:** Cần Desktop App nhẹ RAM/installer và loại bỏ phụ thuộc Node.js runtime ở phía người dùng cuối.
- **Quyết định:** Tách UI ra khỏi Next.js App Router sang Vite + React 18 SPA, bọc bằng Tauri v2 sử dụng Microsoft Edge WebView2 có sẵn trên Windows 11.
- **Hệ quả:** Giữ lại ~90% code `components/` hiện có (chỉ thay 1 chỗ `next/dynamic` ở `Shell.tsx` và `next/font/local` ở `app/layout.tsx`). Giảm dung lượng bộ cài xuống ~10–20 MB và RAM nền còn ~60–120 MB.

### ADR-003: CQRS nhẹ — Flat Markdown (Source of Truth) + SQLite WAL/FTS5 (`.mize/cache.db`)
- **Bối cảnh:** Tìm kiếm toàn văn và rebuild index hiện đọc tuần tự từng file; autosave không có lock dễ xung đột ghi `.mize/index.json`.
- **Quyết định:** Giữ `pages/<slug>_<id>/main.md` làm nguồn sự thật duy nhất (tương thích 100% VS Code/Git). Thay `.mize/index.json` bằng `.mize/cache.db` (SQLite WAL + FTS5, gitignored) để cache cây, links, FTS5 tiếng Việt không dấu, bảng theo dõi `sync_files`, và `chat_messages`.
- **Hệ quả:** Tìm kiếm toàn văn tức thì, lịch sử chat bền vững không phụ thuộc `localStorage`, mất `.mize/cache.db` có thể `rebuild` lại toàn bộ từ đĩa. *(Nếu cần đọc dữ liệu v2 cũ chưa có `cache.db`, lần khởi động đầu tự quét `pages/` để tạo DB mới).*

### ADR-004: Tách Trash Metadata sang `.trash/<id>_<ts>/trash.json`
- **Bối cảnh:** Hiện tại `deletedFrom` và `deletedAt` nằm trong `.mize/index.json` vốn bị `.gitignore` nên không thể đồng bộ Thùng rác giữa nhiều máy qua GitHub.
- **Quyết định:** Lưu metadata thùng rác ngay trong từng thư mục bị xóa tại `.trash/<id>_<ts>/trash.json`. Khi `rebuild`, nếu gặp thư mục cũ chưa có `trash.json`, tự phân giải ngược từ tên thư mục `<id>_<ts>` và đọc `title` từ `main.md` (giữ tương thích ngược với v2).
- **Hệ quả:** Thư mục `.mize/` trở thành cache thuần túy 100%, không bao giờ phải sync lên GitHub.

### ADR-005: Đồng bộ GitHub bằng Git Data REST API (3-SHA State Machine) trước `LocalGitSync`
- **Bối cảnh:** Người dùng muốn liên kết 1 GitHub repo để lưu và đồng bộ ghi chú, hỗ trợ Pull/Push commit và cảnh báo Reload/Ghi đè khi conflict; đồng thời kiến trúc phải gọn nhẹ để mang lên Mobile sau này.
- **Quyết định:** Định nghĩa port `SyncRemote` trong `mize-domain` và cài đặt adapter đầu tiên `mize-sync-github` dùng GitHub Git Data API qua HTTPS thuần (`reqwest` + `rustls`), tính Git Blob SHA-1 cục bộ để đối chiếu 3 chiều `(base_sha, local_sha, remote_sha)` ở cấp độ từng file/trang.
- **Hệ quả:** Không cần nhúng `libgit2`/OpenSSL hay thư mục `.git` nặng nề, kiểm soát conflict chính xác tới từng trang mà không bao giờ phải `force push` cả repo. Sau này dễ dàng gắn thêm `LocalGitSync` cho power-user Desktop nếu cần.

### ADR-006: Di chuyển AI Streaming & 9 Tools vào `mize-ai` (Rust) + OS Keychain
- **Bối cảnh:** `app/api/ai/chat/route.ts` dùng Vercel AI SDK chạy trên Node server để giấu API key khỏi client JS (`lib/settings.ts`). Khi bỏ Next.js server, cần giữ nguyên cam kết bảo mật key và hành vi 9 tools.
- **Quyết định:** Chuyển toàn bộ OpenAI-compatible SSE streaming, vòng lặp multi-step tool calling (`MAX_STEPS = 5`), guards (`R-T8-merge`, `R-T8-conflict`, `R-T8-confirm`), và trích xuất tài liệu (PDF/DOCX/XLSX/PPTX) vào `mize-ai`. Lưu `ai.apiKey` và `github.token` trong Windows Credential Manager qua crate `keyring`.
- **Hệ quả:** API key và GitHub token không nằm dưới dạng plain-text trong `settings.json` và không bao giờ đi qua JS memory của WebView. Phía UI thay `useChat` bằng `useMizeChat` nhận Tauri `Channel<AiStreamEvent>`.

### ADR-007: Gom HTTP API về `MizeClient` duy nhất + Serve ảnh qua Custom URI Protocol
- **Bối cảnh:** Có ~32 lời gọi `fetch("/api/...")` rải rác trong `components/` và `store/usePages.ts`; ảnh nhúng dạng `./assets/<name>` đang rewrite qua `/api/media/<pageId>/assets/<name>`.
- **Quyết định:** Tạo interface `MizeClient` duy nhất ở Frontend (có `httpClient` cho Next.js giai đoạn chuyển tiếp và `tauriClient` cho Desktop). Đăng ký Custom Protocol `mize-media` trong `src-tauri` để stream file ảnh trực tiếp từ đĩa với kiểm tra chống path-traversal và header `X-Content-Type-Options: nosniff`.
- **Hệ quả:** Frontend hoàn toàn độc lập với transport; nâng cấp dần từng component mà không phá vỡ bản v2 đang chạy.

---

## 5. Ma trận Rủi ro & Biện pháp Giảm thiểu

| Rủi ro | Mức độ | Biện pháp giảm thiểu |
| --- | --- | --- |
| **Xung đột file lock trên Windows (`EPERM` / Antivirus / VS Code)** | Trung bình | Giữ logic retry/fallback `moveDirBusySafe` trong `mize-storage`; mọi write qua mutex tập trung; ghi file tạm với UUID ngẫu nhiên (`tmp-<uuid>`) trước khi atomic rename |
| **Repo GitHub phình to vì ảnh chụp màn hình PNG** | Cao | Tự động nén/chuyển ảnh paste mới sang WebP (giới hạn kích thước hợp lý) trong `mize-storage` và giữ nguyên công cụ dọn ảnh mồ côi `MediaMaintenance` |
| **Thay thế `useChat` (`@ai-sdk/react`) làm vỡ UI diff/confirm card** | Trung bình | Thiết kế `AiStreamEvent` và cấu trúc `ChatMessage` đầu ra của `useMizeChat` khớp 100% cấu trúc dữ liệu `components/Chat.tsx` đang render (`toolInvocations`, `needsConfirm`, `prevBody`) |
| **Conflict đồng bộ khi sửa cùng 1 trang trên 2 máy** | Cao | Không bao giờ auto-overwrite hay `git push --force`. Dừng ở mức trang conflict, giữ bản local an toàn, cho user chọn: Reload bản GitHub / Ghi đè riêng file đó / Xem Diff bằng `similar` |
| **Chặn nhánh hoặc mất tương thích dữ liệu v2 cũ** | Trung bình | Dùng chung bộ fixtures/contract tests để kiểm chứng `mize-storage` đọc được 100% folder `pages/` + `.trash/` cũ (kể cả khi thiếu `trash.json` hoặc chưa có `cache.db`) |
| **Sửa cùng lúc nhiều file khi refactor lớn** | Cao | Thực hiện theo lộ trình 6 Phase độc lập; chốt commit v2 trên `master` và tách nhánh riêng; Phase 1 (`MizeClient`) vẫn chạy xanh 100% trên Next.js trước khi chạm sang Rust |
