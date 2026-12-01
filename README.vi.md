<div align="center">

# Mize-Notion

**Cuốn sổ ghi chú local-first nhỏ gọn mình tự làm để phục vụ việc ghi chép khi làm nghiên cứu.**

[English](./README.md) | **Tiếng Việt**

[![CI](https://github.com/htthong/mize-notion/actions/workflows/ci.yml/badge.svg)](https://github.com/htthong/mize-notion/actions/workflows/ci.yml)
![Tauri v2](https://img.shields.io/badge/Tauri-v2-24C8DB?logo=tauri&logoColor=white)
![Rust](https://img.shields.io/badge/Rust-Workspace-000000?logo=rust&logoColor=white)
![License: MIT](https://img.shields.io/badge/License-MIT-emerald.svg)

<br />

![Giao diện Mize-Notion](./docs/assets/mize-notion-hero.png)

</div>

---

Mình viết **Mize-Notion** chủ yếu để phục vụ thói quen ghi chú của bản thân khi làm nghiên cứu — đọc paper, ghi lại log thí nghiệm, dán biểu đồ/ảnh chụp màn hình, rồi tách dần các ý lớn thành từng trang con cho đỡ rối.

Mình thích cảm giác gõ block thoải mái như Notion, nhưng lại không muốn ghi chú nghiên cứu bị nhốt trong một database đóng trên cloud. Thế nên toàn bộ dữ liệu ở đây chỉ là các thư mục Markdown thuần nằm ngay trên máy: mở bằng VS Code sửa trực tiếp cũng được, đẩy lên Git theo dõi lịch sử cũng tiện, không phụ thuộc tài khoản hay server nào.

---

## Mình dùng nó vào những việc gì

- **Gõ ghi chú thoải mái** — Dùng BlockNote nên chỉ cần gõ `/` là chèn tiêu đề, checklist, toggle, bảng, khối code hoặc ảnh. Gõ `/page` để tách ra một trang con thật, và có mục lục (TOC) nhảy nhanh khi bài ghi chú dài.
- **Thư mục Markdown thuần, không gãy liên kết** — Mỗi trang là một thư mục `pages/<slug>_<shortId>/main.md` kèm thư mục `assets/` riêng. Liên kết giữa các trang dùng ID ổn định (`[[page:id|title]]`) nên đổi tên hay dời chỗ thoải mái; có file watcher tự cập nhật nếu mình chỉnh file từ VS Code.
- **Xóa không sợ hớ** — Trang xóa đi sẽ nằm trong `.trash/` để khôi phục một chạm; gỡ thẻ trang con khỏi trang cha chỉ tách nó ra độc lập chứ không xóa mất nội dung.
- **Tìm kiếm offline nhanh** — Dùng **SQLite FTS5** hỗ trợ tìm tiếng Việt không dấu (tầm ~5.5 ms với 1.000 trang), bấm `Ctrl+K` / `Cmd+K` là lục lại ghi chú cũ ngay.
- **Có trợ lý AI nhỏ ngồi cạnh khi cần (dùng key riêng)** — Cắm key của mình (OpenAI, OpenRouter hoặc endpoint tương thích), stream trực tiếp từ Rust. Đọc được file đính kèm (`PDF`, `DOCX`, `XLSX`, `PPTX`, code, ảnh), gợi ý sửa nội dung kèm diff từng dòng, luôn hỏi xác nhận trước khi xóa/di chuyển, và lưu lịch sử chat vào SQLite local.
- **Đồng bộ GitHub khi cần chuyển máy** — Đồng bộ thẳng lên repo GitHub cá nhân qua Git Data API (3-SHA), đánh dấu `noSync` cho các ghi chú nhạy cảm, lưu token trong OS Keychain, xem diff khi có xung đột, và tự quét chặn trước nếu trong ghi chú lỡ dính API key hay token.

---

## Dữ liệu nằm trên máy như thế nào

```text
pages/
├── ke-hoach-q4_a1b2/
│   └── main.md               # Nội dung Markdown + frontmatter YAML
└── tuyen-dung_t5r6/
    ├── main.md               # Trang con
    └── assets/               # Ảnh & tệp đính kèm riêng của trang này
        └── demo-banner.png
.trash/                       # Trang đã xóa mềm (khôi phục được)
.mize/
├── index.json                # Chỉ mục workspace (tự tạo lại được nếu xóa)
└── cache.db                  # Cache tìm kiếm SQLite FTS5 & lịch sử chat (đã gitignore)
```

![Kiến trúc local-first của Mize-Notion](./docs/assets/mize-notion-architecture.png)

<details>
<summary>Bên dưới chạy như thế nào (sơ đồ crate Rust + Tauri v2)</summary>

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

</details>

---

## Tự chạy trên máy

Cần cài sẵn **Node.js 20+** (khuyến nghị 22), **Rust** (`stable`) và các thư viện hệ thống của [Tauri v2](https://v2.tauri.app/start/prerequisites/) theo hệ điều hành.

```bash
# Chạy bản dev
npm install
npm run tauri:dev

# Đóng gói bộ cài (.exe / .msi trên Windows, .dmg trên macOS)
npm run tauri:build

# Đóng gói AppImage cho Linux (chạy được từ Linux native hoặc WSL -> dist-linux/)
./scripts/build-linux-appimage.sh
```

Trong `pages/` đã có sẵn vài trang mẫu để mở lên thử ngay `/page`, xóa/khôi phục, dán ảnh và tìm kiếm `Ctrl+K`. Khi muốn dùng AI chat hoặc đồng bộ GitHub, bấm **Cài đặt** ở góc dưới bên trái — API key và token được cất trong OS Keychain, không lưu vào Git.

### Kiểm tra & CI

```bash
npm run typecheck             # Kiểm tra kiểu TypeScript
npm test                      # Chạy unit test Frontend (Vitest)
cargo test --workspace        # Chạy test toàn bộ lõi Rust
node scripts/verify-seed.mjs  # Kiểm tra tính nhất quán của dữ liệu mẫu
```

- [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) tự chạy các bài kiểm tra trên mỗi lần push vào `main` hoặc mở PR.
- [`.github/workflows/release.yml`](./.github/workflows/release.yml) chạy toàn bộ kiểm tra, build bộ cài Windows, Linux, macOS thành **Draft Release** mỗi khi merge vào `production`, kèm `SHA256SUMS.txt` và chứng thực nguồn gốc SLSA Build Provenance.

### Xác minh bản cài & bảo mật

Trước khi mở bộ cài tải từ GitHub Releases, bạn có thể kiểm tra cả mã băm lẫn nguồn gốc build công khai từ GitHub Actions:

```bash
gh attestation verify <installer-file> --repo htthong/mize-notion
sha256sum -c SHA256SUMS.txt --ignore-missing   # Linux (trên macOS dùng `shasum -a 256 -c`)
```

Xem thêm chính sách bảo mật và cách báo lỗi tại [`SECURITY.md`](./SECURITY.md), hoặc lộ trình ký số/phân phối trên từng hệ điều hành tại [`docs/release-trust.md`](./docs/release-trust.md).

---

## Ghi chú thiết kế & kiến trúc

Nếu bạn muốn xem mình thiết kế phần lõi và đồng bộ ra sao:

- [Tổng quan kiến trúc](./docs/architecture/README.md)
- [01 — Báo cáo kiến trúc & các quyết định thiết kế (ADRs)](./docs/architecture/01-architecture-report.md)
- [02 — Đặc tả lõi Rust & Tauri IPC](./docs/architecture/02-core-and-ipc-spec.md)
- [03 — Giao thức đồng bộ GitHub 3-SHA & lộ trình chuyển đổi](./docs/architecture/03-github-sync-and-migration-plan.md)
- [Lộ trình tăng độ tin cậy khi phát hành (Release Trust)](./docs/release-trust.md)
- [Ý tưởng ban đầu & thiết kế dữ liệu](./docs/superpowers/specs/2026-10-04-mize-notion-ideas.md)
- [Đặc tả giao diện (UI Spec)](./docs/superpowers/specs/2026-10-04-ui-spec.md)

---

## Giấy phép

Phát hành theo [MIT License](./LICENSE).
