# Đặc tả GitHub Repo Sync & Lộ trình Refactor

Tài liệu này mô tả chi tiết cách hoạt động của module `mize-sync-github` (đồng bộ ghi chú hai chiều qua GitHub Repository) và kế hoạch refactor 6 Phase không làm gián đoạn ứng dụng hiện tại.

---

## 1. Đặc tả GitHub Repo Sync (`mize-sync-github`)

### 1.1. Xác thực & Liên kết Repository
- **Hai hình thức đăng nhập hỗ trợ:**
  1. **Fine-grained Personal Access Token (PAT):** Người dùng chọn đúng 1 repository ghi chú và cấp quyền tối thiểu `Contents: Read and Write` + `Metadata: Read`.
  2. **GitHub OAuth Device Flow:** Người dùng bấm *"Kết nối GitHub"*, app lấy `device_code`, hiển thị mã 8 ký tự và mở trình duyệt để xác nhận (không cần mở callback server, dùng chung được cho cả Desktop và Mobile sau này).
- **Lưu trữ bảo mật:** Token luôn lưu trong Windows Credential Manager (`SecretStore`), **không bao giờ lưu trong `settings.json`**.
- **Xác minh liên kết (`sync_github_verify`):** Gọi `GET /repos/{owner}/{repo}` để kiểm tra quyền đọc/ghi và lấy `default_branch` (mặc định `main` hoặc `master`).

### 1.2. Phạm vi file đồng bộ & `.gitignore` chuẩn
- **Chỉ đồng bộ:**
  - `pages/**` (`main.md` và `assets/*`)
  - `.trash/**` (`main.md`, `assets/*`, và `trash.json`)
  - `.gitignore` (tự tạo hoặc bổ sung nếu thiếu khi liên kết repo)
- **Tuyệt đối KHÔNG đồng bộ:**
  - `.mize/` (SQLite `cache.db`, WAL/SHM)
  - `settings.json` (cấu hình riêng từng máy)
  - `*.tmp-*`, `.git/`

### 1.3. Công thức Git Blob SHA-1 tại Local
Để so sánh trực tiếp với `sha` mà GitHub Tree API trả về mà **không cần clone `.git` hay tải lại toàn bộ nội dung**, `mize-sync-github` tính Git Blob SHA-1 theo đúng chuẩn Git trên mỗi file local:

```text
blob_sha = hex(SHA1("blob " + len(bytes).to_string() + "\0" + bytes))
```

> **Lưu ý về Line Ending trên Windows:** Khi tính SHA-1 và đẩy lên GitHub cho file `.md`/`.json`, chuẩn hóa `\r\n` → `\n` (hoặc lưu UTF-8 LF nhất quán trong `mize-storage`) để tránh báo thay đổi giả giữa Windows và macOS/Linux/Mobile.

### 1.4. State Machine 3-SHA (`base_sha`, `local_sha`, `remote_sha`)

Bảng `sync_files` trong `.mize/cache.db` lưu `base_blob_sha` (SHA tại lần đồng bộ thành công gần nhất). Ở mỗi chu kỳ sync, với từng `rel_path`:

| `base_sha` | `local_sha` | `remote_sha` | Trạng thái | Hành động tự động |
| --- | --- | --- | --- | --- |
| `A` | `A` | `A` | **Synced** | Không làm gì |
| `A` | `B` (`!= A`) | `A` | **Local Modified** | Đưa vào danh sách **Push** |
| `A` | `A` | `C` (`!= A`) | **Remote Modified** | Tự động **Pull** ghi xuống local & cập nhật SQLite |
| `None` | `B` | `None` | **Local Created** | Đưa vào danh sách **Push** |
| `None` | `None` | `C` | **Remote Created** | Tự động **Pull** ghi xuống local & cập nhật SQLite |
| `A` | `None` | `A` | **Local Deleted** | Đánh dấu xóa trong Tree mới khi **Push** |
| `A` | `A` | `None` | **Remote Deleted** | Xóa bản local tương ứng & cập nhật SQLite |
| `A` | `B` (`!= A`) | `C` (`!= A, B`) | **CONFLICT (Sửa 2 nơi)** | **DỪNG** cho file này, giữ nguyên local, emit `sync:conflict` |
| `None` | `B` | `C` (`!= B`) | **CONFLICT (Cùng tạo trùng path)** | **DỪNG** cho file này, emit `sync:conflict` |
| `A` | `B` (`!= A`) | `None` | **CONFLICT (Local sửa, Remote đã xóa)** | **DỪNG** cho file này, emit `sync:conflict` |
| `A` | `None` | `C` (`!= A`) | **CONFLICT (Local xóa, Remote đã sửa)** | **DỪNG** cho file này, emit `sync:conflict` |

*(Trường hợp `local_sha == remote_sha` nhưng khác `base_sha`: hai máy sửa giống hệt nhau → tự cập nhật `base_sha = local_sha`, không báo conflict).*

### 1.5. Luồng Pull / Push / Conflict qua GitHub Git Data API

```mermaid
sequenceDiagram
    participant UI as "Frontend UI"
    participant Core as "mize-sync-github (Rust)"
    participant Disk as "Disk + SQLite Cache"
    participant GH as "GitHub Git Data API"

    UI->>Core: sync_now()
    Core->>GH: GET /repos/{owner}/{repo}/git/refs/heads/{branch}
    GH-->>Core: remote_head_commit_sha
    Core->>GH: GET /repos/{owner}/{repo}/git/trees/{commit_sha}?recursive=1
    GH-->>Core: Danh sach path + remote_blob_sha

    Core->>Disk: Quet local_sha & doc base_sha (sync_files)
    Core->>Core: Phan loai 3-SHA (Pull / Push / Conflict)

    opt Co file chi thay doi o Remote
        Core->>GH: GET /git/blobs/{remote_sha} (song song)
        GH-->>Core: Noi dung file moi
        Core->>Disk: Ghi atomic xuong dia + cap nhat SQLite & base_sha
        Core-->>UI: Emit event pages:changed
    end

    alt Co >= 1 file Conflict
        Core-->>UI: Emit event sync:conflict (tam dung Push file conflict)
    else Khong co Conflict va co file can Push
        Core->>GH: POST /git/blobs (cho tung file moi/sua)
        Core->>GH: POST /git/trees (base_tree = remote_tree_sha + thay doi)
        Core->>GH: POST /git/commits (parents = [remote_head_commit_sha])
        Core->>GH: PATCH /git/refs/heads/{branch} (force = false)
        alt Fast-forward thanh cong (HTTP 200)
            Core->>Disk: Cap nhat base_sha & last_remote_commit_sha
            Core-->>UI: Emit sync:status = idle
        else HTTP 422 (Co may khac vua push truoc do)
            Core->>Core: Tu dong chay lai chu ky Sync (toi da 2 lan)
        end
    end
```

### 1.6. Trải nghiệm xử lý Conflict theo từng trang (UX)

Khi có `SyncConflict`, UI hiển thị banner/modal liệt kê từng trang đang conflict (không khóa toàn bộ ứng dụng). Với mỗi trang, người dùng có **3 lựa chọn rõ ràng**:

1. **Tải bản mới từ GitHub (Reload):**
   - Tải blob mới từ `remote_sha`, ghi đè bản local của riêng file đó, cập nhật `base_sha = remote_sha`, reload lại nội dung đang mở trong Editor nếu trùng `pageId`.
2. **Ghi đè bằng bản máy này (Overwrite Remote):**
   - **Tuyệt đối không dùng `force: true` trên nhánh.**
   - Thay vào đó, lấy `remote_head_commit_sha` mới nhất làm `parent` + `base_tree`, chỉ thay đổi blob của đúng đường dẫn file đang conflict rồi tạo **1 commit mới sạch sẽ** (`sync: resolve conflict by local overwrite`). Các trang khác mà máy kia vừa sửa vẫn được giữ nguyên 100%.
3. **Xem Diff / Tách thành bản sao:**
   - Gọi hàm `compute_line_diff(remote_text, local_text)` bằng `similar` để xem khác biệt từng dòng, hoặc lưu bản local thành 1 trang mới (`PageService::create_page`) rồi Reload trang cũ.

### 1.7. Nhịp đồng bộ (Sync Cadence) & Edge Cases

- **Tách biệt lưu local và đồng bộ GitHub:**
  - **Autosave local:** Vẫn giữ debounce ~800ms xuống đĩa + SQLite (offline hoàn toàn, không đụng mạng).
  - **Auto-sync GitHub:** Debounce **30–60 giây** sau lần chỉnh sửa cuối (cấu hình qua `sync.autoSyncSec`, mặc định 45s) **+ các mốc chủ động**: mở app, cửa sổ focus trở lại (throttle tối thiểu 30s), bấm nút **Sync ngay / `Ctrl+S`**, hoặc trước khi đóng app.
- **Gom commit sạch:** Tất cả các trang/ảnh sửa giữa 2 lần sync được đóng gói thành **1 commit duy nhất** (ví dụ: `sync: update 2 pages (Kế hoạch Q4, Tuyển dụng)`).
- **Edge cases bắt buộc xử lý:**
  - **Repo hoàn toàn trống (chưa có commit nào / 409 Git Repository is empty):** Dùng `PUT /repos/{owner}/{repo}/contents/README.md` (hoặc `.gitignore`) để khởi tạo commit đầu tiên, sau đó đồng bộ bình thường qua Git Data API.
  - **Mất mạng (Offline):** Chuyển `SyncStatus` sang `offline`, mọi thay đổi vẫn lưu an toàn ở local; khi có mạng trở lại tự động đối chiếu 3-SHA và đẩy lên.
  - **Đổi tên folder (`renameFolder`):** Phát hiện là 1 `Delete(old_folder)` + 1 `Create(new_folder)` trong cùng 1 commit tree trên GitHub để giữ nguyên tính nhất quán.
  - **Giới hạn kích thước & nén ảnh:** Tự động nén ảnh paste (`png`/`jpg`) sang `webp` trong `mize-storage` và giữ giới hạn <= 20 MB/file để tránh làm phình repo GitHub.

---

## 2. Lộ trình Refactor 6 Phase (Incremental, Zero-Breakage)

Mỗi Phase đều có điểm kiểm chứng rõ ràng; chỉ chuyển Phase sau khi mọi test của Phase hiện tại đạt 100%.

### Phase 0 — Chuẩn bị & Chốt mốc Git
- **Việc cần làm:**
  1. Chạy `npx vitest run` và `node scripts/verify-seed.mjs` xác nhận baseline v2 hiện tại pass 100%.
  2. Commit chốt toàn bộ các thay đổi v2 đang chờ trên nhánh `master` (theo xác nhận của người dùng).
  3. Tạo nhánh mới `feat/rust-tauri-core` để triển khai refactor, giữ nguyên `master` làm bản dự phòng ổn định.
- **Kết quả đầu ra:** Clean git working tree trên `feat/rust-tauri-core`.

### Phase 1 — Trừu tượng hóa Frontend qua `MizeClient` (vẫn chạy Next.js)
- **Việc cần làm:**
  1. Tạo `src/client/MizeClient.ts` và `src/client/httpClient.ts` (bọc toàn bộ ~32 lời gọi `fetch("/api/...")` hiện tại).
  2. Thay thế trực tiếp `fetch` trong `store/usePages.ts`, `components/Tree.tsx`, `components/Editor.tsx`, `components/CommandPalette.tsx`, `components/SettingsDialog.tsx`, `components/Shell.tsx`, `components/Chat.tsx` (trừ transport `useChat` sẽ đổi ở Phase 4), `lib/ai/client-files.ts`.
  3. Bọc `mediaServeUrl` qua `MizeClient.mediaUrl(...)` (mặc định trả `/api/media/...` ở `httpClient`).
- **Kết quả đầu ra:** Ứng dụng Next.js và toàn bộ test Vitest chạy xanh bình thường, nhưng UI đã hoàn toàn tách khỏi `fetch` thô.

### Phase 2 — Dựng Rust Workspace (`mize-domain`, `mize-storage`, `mize-app`)
- **Việc cần làm:**
  1. Khởi tạo `Cargo.toml` workspace + 3 crate đầu tiên (`mize-domain`, `mize-storage`, `mize-app`).
  2. Implement `mize-domain`: models, traits, `PageService` (create, update_body, rename_page, unlink_child, reparent + cycle guard, set_icon, move_to_trash, restore_page, delete_permanently, empty_trash), `extract_links`, `slugify`, `fold_vi`, `diff` (`similar`).
  3. Implement `mize-storage`: FS adapter đọc/ghi `pages/` + `.trash/*/trash.json` (có tương thích ngược đọc folder cũ thiếu `trash.json` và fallback Windows `EPERM` copy+rm), `SqliteCache` (WAL + FTS5 + `rebuild` song song bằng `rayon`), `MediaStore` (nén WebP + `MediaMaintenance`), `notify` watcher.
  4. Implement `mize-app`: `AppState` với `tokio::sync::Mutex` cho write lock, `SettingsService` + migrate secrets sang `SecretStore`.
  5. Viết bộ **Rust Contract Tests** đối chiếu 1-1 với hành vi của `tests/pages-contract.test.ts`, `tests/frontmatter.test.ts`, `tests/search.test.ts`, `tests/media.test.ts`, `tests/diff.test.ts`, `tests/task9.test.ts`.
- **Kết quả đầu ra:** `cargo test --workspace` pass 100% trên Windows, đọc/ghi chuẩn dữ liệu mẫu `pages/` hiện có.

### Phase 3 — Dựng Tauri v2 Desktop + Vite SPA (`src-tauri` + `tauriClient.ts`)
- **Việc cần làm:**
  1. Cài `@tauri-apps/cli`, `@tauri-apps/api`, `@tauri-apps/plugin-dialog`, cấu hình `vite.config.ts`, `index.html`, `src/main.tsx` (thay `next/dynamic` ở `Shell.tsx` bằng `React.lazy`, thay `next/font/local` ở `app/layout.tsx` bằng `@font-face` CSS).
  2. Khởi tạo `src-tauri/`: đăng ký các Tauri commands cho Pages, Media, Settings, Search, Dialog chọn thư mục; cài đặt `KeychainSecretStore` (`keyring`) và Custom URI Protocol `mize-media`.
  3. Implement `src/client/tauriClient.ts` + lắng nghe event `pages:changed` từ `notify` watcher.
- **Kết quả đầu ra:** Chạy `npm run tauri dev` mở thành công ứng dụng Desktop Windows hoàn chỉnh: tạo/sửa/kéo-thả/xóa/khôi phục trang, paste ảnh WebP, tìm kiếm FTS5 tức thì, đồng bộ real-time khi sửa file từ VS Code.

### Phase 4 — Port AI Assistant & Document Extraction (`mize-ai`)
- **Việc cần làm:**
  1. Xây crate `mize-ai`: `DocExtractor` (PDF, DOCX, XLSX, PPTX, text), OpenAI-compatible `/models` và SSE streaming + vòng lặp `MAX_STEPS = 5` với đủ 9 tools và guards (`R-T8-merge`, `R-T8-conflict`, `R-T8-confirm`).
  2. Chuyển lưu lịch sử chat từ `localStorage` vào bảng `chat_threads` / `chat_messages` trong `.mize/cache.db`.
  3. Tạo hook `useMizeChat` nhận `AiStreamEvent` qua Tauri `Channel`, nối vào `components/Chat.tsx` (giữ nguyên UI preview diff, Apply/Undo, confirm card, quick prompts, đính kèm file/ảnh).
- **Kết quả đầu ra:** AI Chat chạy native qua Rust, API key nằm an toàn trong Windows Credential Manager.

### Phase 5 — Xây dựng GitHub Repo Sync (`mize-sync-github`)
- **Việc cần làm:**
  1. Xây crate `mize-sync-github` implement `SyncRemote` và engine 3-SHA (`sync_files`).
  2. Thêm UI cài đặt GitHub Sync trong `SettingsDialog.tsx` (chọn repo/branch, nhập PAT hoặc OAuth Device Flow, kiểm tra kết nối).
  3. Thêm `store/useSync.ts`, badge trạng thái Sync trên Topbar/Left footer (`Đã đồng bộ`, `Chưa đồng bộ (N)`, `Đang đồng bộ...`, `Conflict`), và Modal giải quyết Conflict (Reload / Ghi đè / Xem Diff).
- **Kết quả đầu ra:** Đồng bộ 2 chiều qua GitHub repo thật; kiểm thử đủ cả 4 tình huống (Auto-pull, Auto-push, Fast-forward retry, Conflict Reload & Overwrite).

### Phase 6 — Kiểm thử Tổng thể, Benchmark & Đóng gói Windows
- **Việc cần làm:**
  1. Chạy kiểm thử toàn bộ checklist chấp nhận (UI Spec §8–§9 + Sync scenarios) và benchmark hiệu năng với tập dữ liệu lớn (1.000+ trang).
  2. Build bản release Windows (`npm run tauri build`) kiểm tra file `.exe`/`.msi` cài đặt sạch trên máy không cần Node.js.
  3. Quyết định giữ hay dọn thư mục `app/` (Next.js cũ) theo nhu cầu dự án.

---

## 3. Definition of Done & Checklist Kiểm thử Hồi quy

| Hạng mục | Tiêu chí đạt chuẩn (Pass Criteria) |
| --- | --- |
| **Tương thích dữ liệu v2** | Mở trực tiếp thư mục `pages/` + `.trash/` cũ từ bản Next.js mà không mất trang, không mất link `[[page:]]`, không lỗi ảnh `./assets/` |
| **Toàn vẹn đồng thời** | Gõ liên tục (autosave 800ms) đồng thời kích hoạt AI `updateContent` và Sync không gây corrupt file hay mất dữ liệu |
| **Hiệu năng Desktop** | Search FTS5 trên 1.000 trang trả kết quả < 20 ms; rebuild cache < 500 ms; bộ cài `.exe`/`.msi` chạy độc lập không cần Node |
| **AI Tools & Bảo mật** | Toàn bộ 9 tools + 3 guards (`R-T8-merge`, `R-T8-conflict`, `R-T8-confirm`) hoạt động đúng; `ai.apiKey` và `github.token` chỉ nằm trong Windows Credential Manager |
| **GitHub Sync & Conflict** | Sửa khác trang tự động merge (pull + push); sửa cùng 1 trang kích hoạt cảnh báo Reload / Ghi đè / Xem Diff; không bao giờ đẩy `.mize/cache.db` hay `settings.json` lên repo |
| **Chất lượng mã nguồn** | `cargo test --workspace`, `cargo clippy -- -D warnings`, `npx vitest run` đều pass sạch |
