<div align="center">

# Mize-Notion

**Ghi chú kiểu Notion theo triết lý local-first — nơi file của bạn vẫn là Markdown thuần trên máy.**

[English](./README.md) | **Tiếng Việt**

[![CI](https://github.com/htthong/mize-notion/actions/workflows/ci.yml/badge.svg)](https://github.com/htthong/mize-notion/actions/workflows/ci.yml)
![Tauri v2](https://img.shields.io/badge/Tauri-v2-24C8DB?logo=tauri&logoColor=white)
![Rust](https://img.shields.io/badge/Rust-Workspace-000000?logo=rust&logoColor=white)
![React 18](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=black)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)
![SQLite FTS5](https://img.shields.io/badge/Search-SQLite%20FTS5-003B57?logo=sqlite&logoColor=white)
![License: MIT](https://img.shields.io/badge/License-MIT-emerald.svg)

<br />

![Minh họa giao diện Mize-Notion](./docs/assets/mize-notion-hero.png)

</div>

---

## Vì sao chọn Mize-Notion?

Viết thoải mái như một trình soạn thảo block hiện đại — tiêu đề, checklist, toggle, bảng, khối code, ảnh, trang lồng trang — còn bên dưới tất cả chỉ là **thư mục Markdown gọn gàng** trên máy bạn. Mở bằng VS Code, quản lý bằng Git, sao chép đi đâu cũng được. Không cloud bắt buộc, không tài khoản, không bị khóa dữ liệu.

---

## Tính năng nổi bật

- **Soạn thảo block kiểu Notion**
  Dùng BlockNote với menu `/` để chèn tiêu đề, checklist, toggle, bảng, code và ảnh. Gõ `/page` để tạo thẻ trang con thật, điều hướng nhanh bằng Mục lục (TOC), và chuyển đổi giao diện Sáng / Tối / Hệ thống đồng bộ với thanh tiêu đề cửa sổ.
- **Thư mục Markdown thuần — Không khóa dữ liệu**
  Mỗi trang là một thư mục riêng (`pages/<slug>_<shortId>/main.md` + `assets/`) có ID ổn định, nên đổi tên hay di chuyển không bao giờ gãy liên kết `[[page:id|title]]`. Bộ theo dõi file (file watcher) tự đồng bộ khi bạn chỉnh sửa file bên ngoài app.
- **Thùng rác an toàn & chống mất trang con**
  Trang bị xóa được đưa vào `.trash/` để khôi phục chỉ với một chạm. Gỡ liên kết thẻ trang con khỏi trang cha chỉ tách nó thành trang độc lập chứ không xóa mất dữ liệu.
- **Tìm kiếm toàn văn tức thì**
  Lập chỉ mục bằng **SQLite FTS5** hỗ trợ tìm tiếng Việt không dấu (~5.5 ms trên 1.000 trang) cùng bảng lệnh nhanh `Ctrl+K` / `Cmd+K`.
- **Trợ lý AI nổi (BYOK — dùng key của bạn)**
  Hỗ trợ OpenAI, OpenRouter hoặc bất kỳ gateway tương thích OpenAI. Stream trực tiếp từ lõi Rust với 9 công cụ thao tác ghi chú, xem trước diff từng dòng, hỏi xác nhận trước các thao tác nhạy cảm (xóa, di chuyển, đổi tên thư mục), lưu lịch sử nhiều phiên chat trong SQLite và đính kèm tệp (PDF, DOCX, XLSX, PPTX, code, ảnh).
- **Đồng bộ GitHub & Lá chắn chống lộ Secret**
  Đồng bộ trực tiếp lên repository GitHub của bạn qua Git Data API (state machine 3-SHA), hỗ trợ đăng nhập OAuth Device Flow hoặc Personal Access Token, giải quyết xung đột bằng diff trực quan, gắn cờ `noSync` cho từng trang riêng tư, lưu token an toàn trong OS Keychain, và tự động **quét secret trước khi đồng bộ** để chặn việc đẩy nhầm API key hay token.

---

## Kiến trúc & Dữ liệu Local-First

![Sơ đồ kiến trúc Local-First của Mize-Notion](./docs/assets/mize-notion-architecture.png)

```mermaid
flowchart LR
    UI["React 18 + Vite + BlockNote + Zustand<br/>(MizeClient)"] --> IPC["Tauri v2 IPC<br/>&amp; mize-media://"]
    IPC --> APP["mize-app<br/>(Application Coordinator)"]
    APP --> DOMAIN["mize-domain<br/>(Models, Ports, Quy tắc Markdown)"]
    APP --> STORAGE["mize-storage<br/>(Markdown FS + SQLite FTS5 + Watcher)"]
    APP --> AI["mize-ai<br/>(Streaming, 9 Tools, Trích xuất tệp)"]
    APP --> SYNC["mize-sync-github<br/>(3-SHA Sync, OAuth, Quét Secret)"]
    STORAGE --> DISK[("Ổ đĩa máy bạn<br/>pages/ · .trash/ · .mize/cache.db")]
    SYNC --> GH[("GitHub API<br/>Git Data &amp; OAuth")]
```

### Cấu trúc thư mục trên máy

```text
pages/
├── ke-hoach-q4_a1b2/
│   └── main.md               # Trang "Kế hoạch Q4"
└── tuyen-dung_t5r6/
    ├── main.md               # Trang con "Tuyển dụng"
    └── assets/               # Ảnh & tệp đính kèm riêng của trang này
        └── demo-banner.png
.trash/                       # Trang đã xóa mềm (khôi phục một chạm)
.mize/
├── index.json                # Chỉ mục workspace (tự động rebuild được)
└── cache.db                  # Cache tìm kiếm SQLite FTS5 & lịch sử chat (đã gitignore)
```

Sạch sẽ, đọc được bằng mắt thường và hoạt động độc lập kể cả khi không mở app.

---

## Cài đặt & Chạy thử

### Yêu cầu môi trường

- **Node.js** 20+ (khuyến nghị Node 22)
- **Rust** bản stable (`rustc` & `cargo`)
- **Thư viện hệ thống cho Tauri v2** theo hệ điều hành ([Tauri Prerequisites](https://v2.tauri.app/start/prerequisites/))

### Chạy ở chế độ phát triển

```bash
npm install
npm run tauri:dev
```

Repo đã có sẵn dữ liệu mẫu để bạn thử ngay các thao tác như gõ `/page`, xóa rồi khôi phục từ thùng rác, dán ảnh vào editor hoặc mở tìm kiếm nhanh `Ctrl+K` / `Cmd+K`.

Để bật **Trợ lý AI** hoặc **Đồng bộ GitHub**, bấm vào **Cài đặt** ở góc dưới bên trái thanh bên — API key và GitHub token được lưu an toàn trong OS Keychain của hệ điều hành (chỉ fallback ra file local đã gitignore khi cần) và không bao giờ bị commit lên Git.

### Đóng gói bộ cài Desktop

```bash
# Windows (.exe NSIS / .msi) hoặc macOS (.dmg / .app)
npm run tauri:build

# Script đóng gói Linux AppImage (hỗ trợ cả WSL lẫn Linux native, xuất ra dist-linux/)
./scripts/build-linux-appimage.sh
```

---

## Kiểm thử & CI/CD

### Chạy kiểm tra ở máy local

```bash
# Kiểm tra kiểu TypeScript
npm run typecheck

# Chạy unit test Frontend (Vitest)
npm test

# Chạy toàn bộ test lõi Rust (domain, storage, app, ai, sync-github)
cargo test --workspace

# Kiểm tra tính nhất quán của dữ liệu mẫu
node scripts/verify-seed.mjs
```

### Quy trình GitHub Actions

- **[`.github/workflows/ci.yml`](./.github/workflows/ci.yml)** — Tự động chạy khi push vào `main` hoặc mở Pull Request vào `main` / `production` (`npm run typecheck`, `npm test`, `npm run vite:build`, `cargo test --workspace`).
- **[`.github/workflows/release.yml`](./.github/workflows/release.yml)** — Tự động chạy khi push (merge) vào `production` hoặc chạy thủ công: chạy bước `verify` toàn diện trước, sau đó build bộ cài Windows, Linux và macOS bằng `tauri-apps/tauri-action` rồi đính lên một **Draft Release**.

---

## Tài liệu chuyên sâu

- [Tổng quan kiến trúc & Trạng thái triển khai](./docs/architecture/README.md)
- [01 — Báo cáo kiến trúc & Quyết định thiết kế (ADRs)](./docs/architecture/01-architecture-report.md)
- [02 — Đặc tả lõi Rust & Hợp đồng Tauri IPC](./docs/architecture/02-core-and-ipc-spec.md)
- [03 — Giao thức đồng bộ GitHub 3-SHA & Lộ trình chuyển đổi](./docs/architecture/03-github-sync-and-migration-plan.md)
- [Ý tưởng sản phẩm & Thiết kế dữ liệu](./docs/superpowers/specs/2026-10-04-mize-notion-ideas.md)
- [Đặc tả giao diện người dùng (UI Spec)](./docs/superpowers/specs/2026-10-04-ui-spec.md)

---

## Giấy phép

Phát hành theo [MIT License](./LICENSE).
