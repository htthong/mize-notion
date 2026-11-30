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
- [`.github/workflows/release.yml`](./.github/workflows/release.yml) chạy toàn bộ kiểm tra rồi build bộ cài Windows, Linux, macOS thành **Draft Release** mỗi khi merge vào `production`.

---

## Danh sách TODO / Lộ trình

Những tính năng mình dự định làm tiếp, xếp theo mức độ ưu tiên:

### Ưu tiên cao
- [ ] **Đa ngôn ngữ (i18n)** — Bổ sung giao diện và ngữ cảnh AI bằng Tiếng Anh bên cạnh Tiếng Việt, có bộ chọn ngôn ngữ trong Cài đặt.
- [x] **AI đọc ảnh trong trang/tệp, render/cắt tài liệu & chụp vùng thành ảnh** — Cho phép AI đọc ảnh nhúng trong `./assets/` và tệp đính kèm (`DOCX`/`PPTX`/`PDF`/`XLSX` kèm cache tài liệu SHA-256 cục bộ), render và cắt khung hình từ tài liệu chèn thẳng vào trang, kèm chế độ khoanh vùng/block trên trang chụp thành ảnh gửi vào khung chat.
- [ ] **Hoàn thiện các mốc tự động đồng bộ GitHub** — Tự sync khi cửa sổ focus trở lại (có throttle), khi nhấn `Ctrl+S`, và lưu/sync an toàn trước khi đóng app.
- [ ] **Lịch & quản lý Task trong ngày (thư mục `tasks/` riêng)** — Lưu mỗi task thành file Markdown độc lập (không đụng tới `pages/` cũ), đồng bộ GitHub, liên kết 2 chiều với trang ghi chú (`[[task:...]]` / `/task` + mục *Task liên quan* cuối trang), góc nhìn Hôm nay / Quá hạn / Inbox / Lịch tháng & tuần.
- [ ] **Trợ lý AI đặt lịch & quản lý Task** — Bộ tool AI giúp đặt lịch bằng ngôn ngữ tự nhiên, trích xuất đầu việc từ trang đang mở, xem lịch trong ngày và dời lịch hàng loạt (luôn xác nhận trước khi xóa).

### Ưu tiên trung bình
- [ ] **Nút Dọn sạch thùng rác (Empty Trash)** — Nối hàm `empty_trash` đã có sẵn ở lõi Rust lên giao diện cây kèm hộp thoại xác nhận 2 bước.
- [ ] **Tối ưu GitHub Sync Engine** — Tải nhiều blob song song, tự thử lại tối đa 2 lần khi non-fast-forward (HTTP 422), và sinh commit message liệt kê tên trang đã sửa.
- [ ] **Chế độ duyệt trước diff khi AI sửa trang** — Tùy chọn xem diff trước rồi bấm *Áp dụng* mới ghi xuống đĩa cho `updateContent`.
- [ ] **Đa cấu hình AI (Model Profiles)** — Lưu nhiều cấu hình LLM (nhanh, đọc ảnh Vision, Ollama cục bộ) và chuyển nhanh ngay trong khung chat.
- [ ] **Lịch sử phiên bản từng trang** — Xem danh sách commit GitHub của riêng trang đang mở, so sánh diff và khôi phục phiên bản cũ trong một cú bấm.
- [ ] **`@mention` trang trong Chat & Inline AI** — Gõ `@` để kéo thêm trang vào ngữ cảnh hỏi đáp, và hiện thanh công cụ AI nhanh khi bôi đen đoạn văn trong Editor.
- [ ] **Ghim trang yêu thích & nhãn `#tag` trong frontmatter** — Ghim các trang hay dùng lên đầu cây và lọc theo `#tag` trong `Ctrl+K`.
- [ ] **Tối ưu giao diện Tablet** — Dùng `h-dvh`, xoay ngang/dọc mượt, gộp 2 thanh header chồng nhau, tăng kích thước nút chạm cho cảm ứng/bút stylus và tối ưu vị trí khung AI.
- [ ] **Hệ thống Thông báo dùng chung** — Hỗ trợ thông báo gốc của hệ điều hành (OS Notification), hộp thông báo trong app và tùy chọn thu gọn xuống khay hệ thống (System Tray) để nhận nhắc hẹn.
- [ ] **Prompt Caching đa nhà cung cấp cho AI** — Hỗ trợ cache prompt cho Anthropic/Claude và OpenRouter (`cache_control`), truyền `prompt_cache_key` cho OpenAI và theo dõi lượng token trúng cache khi chạy nhiều lượt tool.

### Ưu tiên thấp
- [ ] **Tiến trình upload ảnh & thử lại tại chỗ** — Hiện placeholder mờ kèm `%` đang tải và nút thử lại ngay trên block ảnh nếu lưu lỗi.
- [ ] **Đánh bóng thẻ trang & tiêu đề** — Menu `…` trên `pageCard` (*Mở / Gỡ liên kết / Xóa*) và hiện slug thư mục khi rê chuột vào tiêu đề.
- [ ] **Chốt kiểm thử giao diện thủ công** — Rà soát toàn bộ kịch bản sử dụng thực tế trên desktop, tablet và màn hình hẹp.
- [ ] **Ghi chú theo ngày (Daily Notes) & Quick Capture** — Mở nhanh trang ngày hôm nay (`YYYY-MM-DD`) và phím tắt toàn hệ thống để ghi nhanh vào Inbox.
- [ ] **Tổng hợp checklist toàn workspace** — Quét các dòng `- [ ]` viết tay trong các trang ghi chú vào một danh sách chung có bộ lọc.
- [ ] **Mẫu trang (Page Templates)** — Đánh dấu một trang làm mẫu để tạo nhanh biên bản họp, kế hoạch tuần hoặc log thí nghiệm.
- [ ] **Tabs hoặc chia đôi màn hình (Split View)** — Mở song song 2 trang để vừa tham khảo vừa viết.
- [ ] **Import & Export** — Xuất trang/nhánh con ra PDF, HTML hoặc Markdown ZIP kèm ảnh; nhập dữ liệu từ Notion ZIP hoặc Obsidian vault.
- [ ] **Biểu đồ Mermaid & công thức toán LaTeX/KaTeX** — Render trực tiếp trong Editor nhưng vẫn giữ Markdown chuẩn trên đĩa.
- [ ] **Kiểm tra & tự cập nhật trong app** — Tích hợp `tauri-plugin-updater` ký số qua GitHub Releases (hỗ trợ tự cập nhật cho Windows NSIS và Linux AppImage, fallback mở link tải cho `.deb`).
- [ ] **Tối ưu giao diện Mobile & cảm ứng** — `h-dvh` + safe-area, gộp header trên tab Trang, tăng vùng chạm, tránh toast đè tab bar đáy và hiển thị Sync/Theme trong tab Cây.
- [ ] **Hướng dẫn sử dụng tích hợp trong app** — Hướng dẫn bắt đầu nhanh chạy offline, bảng phím tắt (nút `?`, `Ctrl+K`, `F1` / `Ctrl+/`) và màn hình làm quen nhẹ khi workspace còn trống.

### Dài hạn
- [ ] **Ứng dụng Android** — Tái sử dụng lõi Rust qua Tauri Mobile hoặc UniFFI.
- [ ] **Đồng bộ qua Git CLI cục bộ (`LocalGitSync`)** — Tùy chọn cho người dùng Desktop muốn dùng trực tiếp repo `.git` có sẵn.
- [ ] **Tự động dọn ảnh không dùng sau N ngày** — Lên lịch tự quét và dọn ảnh mồ côi định kỳ.
- [ ] **Hỗ trợ iOS** *(ưu tiên thấp nhất / có thể không triển khai)* — Đóng gói Tauri Mobile cho iOS và tinh chỉnh riêng cho iOS WebKit.

---

## Ghi chú thiết kế & kiến trúc

Nếu bạn muốn xem mình thiết kế phần lõi và đồng bộ ra sao:

- [Tổng quan kiến trúc](./docs/architecture/README.md)
- [01 — Báo cáo kiến trúc & các quyết định thiết kế (ADRs)](./docs/architecture/01-architecture-report.md)
- [02 — Đặc tả lõi Rust & Tauri IPC](./docs/architecture/02-core-and-ipc-spec.md)
- [03 — Giao thức đồng bộ GitHub 3-SHA & lộ trình chuyển đổi](./docs/architecture/03-github-sync-and-migration-plan.md)
- [Ý tưởng ban đầu & thiết kế dữ liệu](./docs/superpowers/specs/2026-10-04-mize-notion-ideas.md)
- [Đặc tả giao diện (UI Spec)](./docs/superpowers/specs/2026-10-04-ui-spec.md)

---

## Giấy phép

Phát hành theo [MIT License](./LICENSE).
