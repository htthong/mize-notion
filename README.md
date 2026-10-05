# Mize-Notion

Quản lý ghi chú Markdown kiểu Notion, local-first: mỗi **page** là một folder chứa `main.md`,
cây page phẳng (flat), editor block, và AI chat chỉnh sửa trực tiếp. Không backend remote,
không database ngoài file — toàn bộ dữ liệu nằm trong thư mục bạn chọn.

## Chạy nhanh

```bash
npm install
npm run dev      # mở http://localhost:3000
```

```bash
npx vitest run          # 117 tests
node scripts/verify-seed.mjs   # kiểm tra data mẫu
npm run build && npm start     # chạy production
```

Yêu cầu: Node 20+ (khuyến nghị Node 22 do cảnh báo engine của dependency).

## Tính năng

- **Cây page 3 cấp hiển thị**: left (cây + tìm kiếm không dấu + thùng rác), main (title + editor),
  right (AI chat thu gọn được).
- **Editor kiểu Notion** (BlockNote): heading, list, todo, toggle, table, code, ảnh…;
  gõ `/page Tên` để tạo trang con (sinh folder + `main.md` con, chèn card liên kết).
- **Xóa an toàn**: xóa page → vào Thùng rác (khôi phục / xóa hẳn, có confirm 2 bước);
  xóa dòng liên kết chỉ gỡ liên kết (trang con thành mồ côi ở gốc, có Undo).
- **Media theo trang**: paste/drag-drop ảnh vào editor → lưu `assets/` cạnh `main.md`,
  đi theo trang khi xóa/khôi phục.
- **AI chat** (BYOK, OpenAI-compatible): đọc/sửa nội dung, tạo/đổi tên/xóa/khôi phục trang
  bằng tool gọi; thao tác phá hủy luôn hỏi xác nhận, AI không bao giờ làm mất liên kết con.
- **Cài đặt** (nút ⚙ góc trái): base URL, model, API key (lưu `settings.json`, không commit),
  thư mục data (đổi là dùng ngay, có trình duyệt thư mục + tạo mới).

## Dữ liệu lưu thế nào

```
pages/<slug>_<shortId>/main.md   # 1 page: frontmatter id/title/parentId/created/updated + body
pages/<slug>_<shortId>/assets/   # ảnh/file của trang đó
.mize/index.json                 # read-model: cây + tìm kiếm + thùng rác (rebuild được)
.trash/<id>_<timestamp>/          # trang đã xóa (khôi phục được)
settings.json                    # cấu hình (gitignored — chứa API key)
```

- Folder tạo 1 lần, giữ `shortId` ổn định; đổi title không rename folder (trừ khi chọn explicit).
- Liên kết con lưu dạng `[[page:id|Tiêu đề]]` trong body của trang cha.
- Kỹ thuật chi tiết: `docs/superpowers/specs/2026-10-04-mize-notion-ideas.md` (kiến trúc,
  SOLID ports-and-adapters) và `docs/superpowers/specs/2026-10-04-ui-spec.md` (UI).

## Cấu trúc code

```
app/api/pages|media|ai|settings  # Route Handlers (composition root duy nhất chạm fs)
lib/pages|media|ai                # ports → FS adapters → PageService/MediaStore/tools
components/Tree|Editor|Chat|Shell|SettingsDialog.tsx
store/usePages.ts                 # state zustand (cây + trang đang mở)
tests/                            # vitest, contract test chạy cả memory-fake lẫn FS thật
scripts/verify-seed.mjs           # kiểm tra nhất quán data (zero-deps)
```

Quy ước: UI/AI/tools chỉ phụ thuộc interfaces (`ports.ts`), không import `fs` trực tiếp.

## Ghi chú

- AI cần key: nhập trong dialog Cài đặt, hoặc trỏ base URL về gateway tương thích
  (OpenRouter…). Không key thì các tính năng còn lại vẫn chạy.
- Windows: project enforce xuống dòng LF (`.gitattributes`); xóa trang có ảnh khi dev
  server đang chạy đã có fallback chống lỗi khóa file.
