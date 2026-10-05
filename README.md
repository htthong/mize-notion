# Mize-Notion

Ghi chú kiểu Notion, nhưng file của bạn vẫn là file của bạn.

Mize-Notion là app quản lý ghi chú local-first: viết thoải mái như Notion —
block, todo, bảng, ảnh, trang lồng trang — còn bên dưới tất cả chỉ là
thư mục Markdown gọn gàng trên máy bạn. Mở bằng VS Code, commit lên git,
copy đi đâu cũng được. Không tài khoản, không cloud, không bị khóa dữ liệu.

## Có gì hay

- **Viết như Notion** — gõ `/` là chèn block: tiêu đề, checklist, toggle,
  bảng, code, ảnh. Gõ `/page` là đẻ ra một trang con thật.
- **Trang là thư mục** — mỗi trang là một folder `main.md` + ảnh riêng.
  Đổi tên, di chuyển không bao giờ gãy liên kết vì mỗi trang có ID ổn định.
- **Xóa không sợ mất** — trang bị xóa vào Thùng rác, khôi phục một chạm;
  gỡ liên kết thì trang con chỉ thành mồ côi chứ không mất.
- **AI cùng viết** — panel chat bên phải đọc trang hiện tại, sửa nội dung,
  tạo trang con, dọn thùng rác giùm bạn. Việc nguy hiểm (xóa, đổi folder)
  luôn hỏi xác nhận trước. Dùng key của bạn, model nào cũng được
  (OpenAI, OpenRouter, gateway tương thích…).
- **Dữ liệu ở máy bạn** — chọn thư mục data tùy ý, đổi là dùng ngay.
  Ảnh paste vào editor tự nằm gọn trong trang đó.

## Chạy thử trong 2 phút

```bash
npm install
npm run dev
```

Mở http://localhost:3000 — đã có sẵn dữ liệu mẫu (Kế hoạch Q4, Marketing,
Tuyển dụng…) để bạn vọc ngay: thử gõ `/page`, xóa rồi khôi phục, paste một cái ảnh.

Muốn dùng AI chat: bấm nút **⚙ Cài đặt** ở góc trái bên dưới, nhập API key
(lưu vào `settings.json` trên máy bạn, không bao giờ commit).

## Dữ liệu trông như thế nào

```
pages/ke-hoach-q4_a1b2/main.md      ← trang "Kế hoạch Q4"
pages/tuyen-dung_t5r6/main.md       ← trang con "Tuyển dụng"
pages/tuyen-dung_t5r6/assets/       ← ảnh của trang đó
.trash/                             ← trang đã xóa, khôi phục được
.mize/index.json                    ← file tăng tốc tìm kiếm (tự rebuild)
```

Sạch, đọc được bằng mắt thường, sống khỏe không cần app.

## Muốn tìm hiểu sâu

- Kiến trúc và quyết định thiết kế:
  `docs/superpowers/specs/2026-10-04-mize-notion-ideas.md`
- Đặc tả giao diện: `docs/superpowers/specs/2026-10-04-ui-spec.md`
- Chạy kiểm thử: `npx vitest run` · kiểm tra data: `node scripts/verify-seed.mjs`

## Dự định

App desktop đóng gói (Electron), giao diện mobile, đồng bộ nhiều máy —
mời bạn mở issue hoặc góp ý hướng đi tiếp theo.
