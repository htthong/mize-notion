# Tài liệu Kiến trúc Refactor — Mize-Notion (Rust Core + Tauri v2 + GitHub Sync)

Thư mục này là **tài liệu thiết kế chốt trước khi refactor** cho phiên bản Desktop App (Windows trước, mở đường cho Mobile Android/iOS sau) của **Mize-Notion**. Mọi bước triển khai refactor đều phải đối chiếu và giữ đúng các hợp đồng trong bộ tài liệu này.

---

## Danh mục tài liệu

| Tài liệu | Nội dung chính | Đối tượng / Mục đích |
| --- | --- | --- |
| [01-architecture-report.md](file:///d:/Root_path_Jupyter/MyProjects/mize-notion/docs/architecture/01-architecture-report.md) | Phân tích kiến trúc hiện tại (As-Is), kiến trúc mục tiêu **Multi-crate Microkernel + Hexagonal + CQRS nhẹ + Event-Driven IPC**, 7 quyết định kiến trúc (ADRs) và ma trận rủi ro | Đánh giá tổng thể, chốt ranh giới module và lý do kỹ thuật |
| [02-core-and-ipc-spec.md](file:///d:/Root_path_Jupyter/MyProjects/mize-notion/docs/architecture/02-core-and-ipc-spec.md) | Cấu trúc Rust Workspace, phụ thuộc từng crate, Models/Ports/Errors của `mize-domain`, định dạng đĩa tương thích ngược, Schema SQLite (`.mize/cache.db`), hợp đồng Tauri IPC & `MizeClient`, đặc tả `mize-ai` | Làm chuẩn implement cho `crates/*`, `src-tauri/` và lớp frontend `MizeClient` |
| [03-github-sync-and-migration-plan.md](file:///d:/Root_path_Jupyter/MyProjects/mize-notion/docs/architecture/03-github-sync-and-migration-plan.md) | Đặc tả giao thức đồng bộ GitHub Git Data API (3-SHA State Machine, xử lý conflict từng trang, sync cadence, edge cases) và lộ trình refactor 6 Phase không đứt gãy kèm Checklist nghiệm thu | Triển khai `mize-sync-github` và thực thi từng bước từ codebase v2 |

---

## Phạm vi mục tiêu & Trạng thái môi trường đã kiểm chứng

### Phạm vi triển khai
- **Mục tiêu trước mắt:** Ứng dụng Desktop **Windows x64** đóng gói bằng **Tauri v2**, toàn bộ lõi nghiệp vụ viết bằng **Rust** (chia multi-crate microkernel), giao diện **Vite + React 18 + BlockNote + Tailwind + Zustand** kế thừa ~90% từ `components/`, `store/` và `lib/*`.
- **Mở đường cho tương lai:** `mize-domain`, `mize-storage`, `mize-sync-github`, `mize-ai` và `mize-app` **không phụ thuộc vào Tauri hay Windows API**. Sau này có thể biên dịch lại cho Android/iOS (qua Tauri Mobile hoặc UniFFI) và bổ sung `LocalGitSync` cho power-user Desktop mà không phải viết lại lõi nghiệp vụ.
- **Nguyên tắc dữ liệu bất biến:** Toàn bộ trang ghi chú vẫn là file Markdown phẳng tại `pages/<slug>_<shortId>/main.md` + `assets/` — đọc/sửa được bằng VS Code, không khóa dữ liệu (zero lock-in).

### Chuỗi công cụ máy phát triển (đã kiểm chứng thực tế)

| Công cụ | Trạng thái | Phiên bản |
| --- | --- | --- |
| Hệ điều hành | Sẵn sàng | Windows 11 x64 (`NT 10.0.26300.0`, `AMD64`) |
| Rust Compiler & Cargo | Đã cài & test link | `rustc 1.100.1`, `cargo 1.100.1`, `rustup 1.29.3` (`stable-x86_64-pc-windows-msvc`) |
| C++ Build Tools & SDK | Đã có sẵn | Visual Studio Build Tools 2022 (`MSVC 14.44.35207`, `WinSDK 10.0.26100.0`) |
| WebView Runtime | Đã có sẵn | Microsoft Edge WebView2 Runtime `158.0.4370.45` |
| Node.js & Git | Đã có sẵn | `node v22.20.0`, `npm 10.9.3`, `git 2.48.1.windows.1` |
| Tauri CLI & API | Đã đồng bộ & đóng gói | `@tauri-apps/cli 2.13.0`, `tauri 2.12.7`, `@tauri-apps/api ~2.12.0` |

---

## Trạng thái triển khai & Benchmark Phase 6 (nhánh `feat/rust-tauri-core`)

Toàn bộ 6 Phase đã triển khai và nghiệm thu tự động:

1. **Benchmark hiệu năng 1.000 trang (`cargo test --release -p mize-app --test phase6_e2e_bench`)**:
   - File test: [phase6_e2e_bench.rs](file:///d:/Root_path_Jupyter/MyProjects/mize-notion/crates/mize-app/tests/phase6_e2e_bench.rs)
   - `rebuild_index()` trên 1.000 trang tiếng Việt: **129.14 ms** (mục tiêu DoD `< 500 ms`)
   - `search_content()` FTS5 trên 1.000 trang (20 lượt): trung bình **5.46 ms**, tối đa **6.40 ms** (mục tiêu DoD `< 20 ms`)
   - E2E tương thích workspace v2 (migrate `settings.json`, đọc `.trash/` cũ thiếu `trash.json`, resolve `./assets/`) và bảo toàn dữ liệu khi ghi đồng thời + AI guards + GitHub dirty tracking: **3/3 passed**.
2. **Chất lượng mã nguồn & Kiểm thử hồi quy**:
   - `cargo clippy --workspace --all-targets --offline -- -D warnings`: **0 warnings**
   - `cargo test --workspace --offline`: **27/27 tests passed** (`mize-domain`: 8, `mize-storage`: 6, `mize-app`: 7, `mize-ai`: 3, `mize-sync-github`: 3)
   - `npx tsc --noEmit`: **0 lỗi**
   - `npx vitest run`: **21/21 files, 160/160 tests passed**
   - `npm run build` (Next.js giữ song song): **Thành công (11/11 pages)**
3. **Đóng gói bộ cài Windows x64 (`npm run tauri:build`)**:
   - Standalone binary: `target/release/mize-desktop.exe`
   - NSIS installer (`.exe`): `target/release/bundle/nsis/Mize-Notion_0.1.0_x64-setup.exe` (**6.12 MiB**)
   - MSI installer (`.msi`): `target/release/bundle/msi/Mize-Notion_0.1.0_x64_en-US.msi` (**9.60 MiB**)
