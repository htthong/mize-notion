# Mize-Notion — Ý tưởng chốt (2026-10-04)

App local-first quản lý folder markdowns theo đơn vị `page`, UI 3 cột, editor kiểu Notion, AI chat hỗ trợ chỉnh sửa.

## 1. Kiến trúc lưu trữ: flat
- 1 page = 1 folder `pages/<slug>_<shortId>/main.md`.
- Folder tạo 1 lần, giữ `shortId` ổn định. Đổi title chỉ đổi frontmatter, không rename folder trừ khi user chọn Rename explicit.
- Xóa page = move folder vào `.trash/<id>_<timestamp>/` kèm `deletedFrom, deletedAt`. Xóa link trong cha chỉ unlink thành orphan ở root, không xóa folder.

## 2. Định dạng `main.md`
```md
---
id: t5r6
title: "Tuyển dụng"
parentId: a1b2
created: 2026-10-02T03:00:00Z
updated: 2026-10-04T01:00:00Z
---

Cần tuyển designer gấp:

[[page:j7k8|Designer]]
```
- Block `/page` lưu dạng `[[page:id|title]]`, render thành card/link trong editor.
- Tạo block = tạo folder con + `main.md` con có `parentId` trỏ về cha.

## 3. Ví dụ page trong page
```
pages/
  ke-hoach-q4_a1b2/main.md        # parentId=root, linksOut=[m3n4,t5r6]
  marketing_m3n4/main.md          # parentId=a1b2
  tuyen-dung_t5r6/main.md         # parentId=a1b2, linksOut=[j7k8]
  designer_j7k8/main.md           # parentId=t5r6
.trash/
  event-cu_x9y0_20261004-103000/main.md
```
Left UI dựng từ `parentId`:
```
Kế hoạch Q4
  Marketing
  Tuyển dụng
    Designer
Trash (1)
```

## 4. File liên kết `.mize/index.json`
```json
{
  "version": 1,
  "updatedAt": "2026-10-04T02:00:00Z",
  "pages": {
    "a1b2": { "id": "a1b2", "title": "Kế hoạch Q4", "folder": "ke-hoach-q4_a1b2", "parentId": "root", "updated": "...", "linksOut": ["m3n4", "t5r6"] }
  },
  "trash": [{ "id": "x9y0", "deletedFrom": "a1b2", "deletedAt": "..." }]
}
```
- Cây left + backlink + search (không dấu) đọc từ index trong memory.
- Thiếu/corrupt thì scan frontmatter rebuild. Mọi CRUD qua `PageService` (qua ports, xem §8) rồi atomic-write (tmp + rename).

## 5. Media `assets/` theo page
```
pages/tuyen-dung_t5r6/
  main.md
  assets/20261004-abc-banner.png
```
- Paste/drag-drop = copy vào `assets/`, tên `{timestamp}-{rand}-{slug}.ext` ASCII.
- Reference tương đối `![banner](./assets/....png)`, serve qua `GET /api/media/[pageId]/...`, giới hạn ~20MB/file.
- Xóa page move cả `assets/` vào trash. Ảnh bị xóa khỏi content dọn trễ sau N ngày.

## 6. UI 3 cột (Next.js + React)
- Left: cây từ index, cùng cấp cùng indent, expand/collapse, menu tạo con/rename/xóa, group Trash + Orphan riêng, ô search.
- Main: ô title riêng + BlockNote editor (heading, list, todo, toggle, table, code, quote, image, divider), slash-menu có `/page`, autosave ~800ms.
- Right: collapse AI chat, context = `main.md` hiện tại + cây thu gọn, tools `getPage, searchPages, updateContent, createSubPage, renamePage, moveToTrash, restorePage`, destructive cần confirm + preview.

## 7. Stack
Local-first, Next.js + React, BlockNote, `fs/promises`, zustand, Vercel AI SDK BYOK (OpenAI/Anthropic/OpenRouter), vitest + playwright.

## 8. Kiến trúc code (SOLID, ports-and-adapters)- `lib/pages/ports.ts`: interfaces `PageReader, PageWriter, IndexStore, TrashStore, Clock, IdGenerator`.
- `lib/pages/fs-pages.ts` + `lib/pages/fs-index.ts`: adapter FS duy nhất được chạm `fs/path`.
- `lib/pages/service.ts`: `PageService` chứa business rules, nhận deps qua constructor, không import `fs` trực tiếp. Boundary duy nhất UI/AI/API được gọi.
- `lib/media/ports.ts` + `lib/media/fs-media.ts`: tương tự cho `assets/`.
- Route handlers là composition root (wiring adapter + service). Components/AI tools chỉ depend ports.
- SOLID: S — mỗi file một lý do đổi; O — thêm backend (SQLite) = thêm adapter, không sửa service/UI/AI; L — mọi impl pass cùng contract test; I — Reader/Writer/Index/Trash tách nhỏ; D — depend interfaces, không depend `fs` cụ thể.

## 9. Cấu hình `settings.json` (gitignored, ở repo root)
- `{version: 1, ai: {baseUrl, apiKey, model}, dataDir}` — base URL OpenAI-compatible, key, model, thư mục data.
- Cấu hình duy nhất là `settings.json` (không đọc biến môi trường).
- Key không bao giờ ra client (GET chỉ trả boolean); sửa bằng dialog ⚙ trong chat; đổi dataDir có hiệu lực ngay (server resolve mỗi request + client tự tải lại cây, không restart).

## 10. Yêu cầu mở rộng v2 (2026-11-28)

Mọi tính năng mở rộng giữ nguyên các ràng buộc local-first, cấu trúc folder flat (`pages/<slug>_<shortId>/main.md`), và kiến trúc Ports & Adapters (SOLID: business logic nằm ở `lib/pages/` hoặc `lib/media/`, UI/API/AI không import `fs` trực tiếp).

### 10.1. Cấu trúc & Liên kết tri thức
- **Di chuyển trang (Move / Reparent):** Tận dụng `PageService.reparent(id, newParentId)` (đã có kiểm tra chống vòng lặp cha-con) để di chuyển bất kỳ trang nào (không giới hạn trang Orphan) sang `"root"` hoặc một trang cha hợp lệ khác qua menu và kéo-thả trên cây.
- **Backlinks (Liên kết ngược):** Tính trực tiếp từ `index.pages[*].linksOut` qua selector thuần `backlinksOf(idx, pageId)` — hiển thị các trang đang trỏ tới trang hiện tại mà không cần trường dữ liệu dư thừa trên đĩa.
- **Thẻ `pageCard` đồng bộ trực tiếp & Undo unlink trọn vẹn:** Thẻ `[[page:<id>|<title>]]` hiển thị tiêu đề mới nhất từ `index/store` theo `pageId` (fallback về snapshot trong Markdown khi trang không có trong danh sách sống), gắn cảnh báo nếu trang đích đang trong thùng rác hoặc không tồn tại. Hoàn tác Backspace-unlink khôi phục cả thẻ trong nội dung lẫn quan hệ `parentId` về trang cha qua `reparent`.
- **Liên kết tới trang đã có (`/link` hoặc `[[`):** Cho phép chèn thẻ `[[page:<id>|<title>]]` trỏ tới một trang đã tồn tại mà không tạo folder mới và không thay đổi `parentId` của trang đích.
- **Page Icon (Emoji tùy chọn):** Thêm field tùy chọn `icon?: string` trong frontmatter `main.md` và `PageMeta` (tương thích ngược tuyệt đối khi vắng mặt; mặc định hiển thị `📄`).

### 10.2. Tìm kiếm toàn văn & Trải nghiệm viết
- **Tìm kiếm toàn văn (Full-text search) + Command Palette (`Ctrl/Cmd+K`):** Tìm không dấu tiếng Việt trên cả `title` và nội dung `main.md` (trả về đoạn trích snippet có ngữ cảnh), cho phép mở nhanh trang, tạo trang mới hoặc bật/tắt các công cụ nhanh.
- **Mục lục tự động (Table of Contents):** Sinh tự động từ các heading H1–H3 của trang hiện tại, cho phép cuộn nhanh đến mục tương ứng.
- **Phím tắt chuẩn hóa:** `Ctrl/Cmd+K` (Command Palette), `Ctrl/Cmd+B` (ẩn/hiện cây), `Ctrl/Cmd+J` (mở/đóng AI), `Ctrl/Cmd+S` (lưu ngay), `Enter` ở ô Tiêu đề nhảy xuống dòng đầu Editor, `a`/`r`/`Del` trên dòng cây.

### 10.3. Nâng cấp AI Assistant
- **Preview Diff cho `updateContent`:** Hiển thị diff theo dòng (thêm/xóa) ngay trên khung chat để người dùng đối chiếu trước hoặc sau khi áp dụng, kèm nút Áp dụng / Hoàn tác.
- **Lịch sử chat bền vững & Quick Prompts:** Lưu lịch sử chat theo từng `pageId` qua lần reload (`localStorage`), có nút tạo cuộc trò chuyện mới và 4 chip prompt nhanh khi khung chat trống (Tóm tắt trang, Tạo checklist, Chuẩn hóa văn phong, Tách mục thành trang con).
- **Bổ sung AI Tools:** Thêm `movePage` (gọi `PageService.reparent`, bắt buộc `confirm: true` như thao tác cấu trúc quan trọng) và `searchContent` (tìm toàn văn để AI đọc chéo nhiều trang).

### 10.4. Local-first Hygiene & Cross-device
- **Đồng bộ sửa file bên ngoài (VS Code / Git) & Rebuild Index:** Thêm endpoint `POST /api/pages/rebuild` gọi `IndexStore.rebuild()`, nút đồng bộ thủ công trong UI và tự kiểm tra `updated` khi tab quay lại focus (`visibilitychange`) để hỏi tải lại nếu file bị sửa ngoài app.
- **Dọn ảnh mồ côi (Unused Assets Cleanup):** Bổ sung port tách biệt theo ISP (`MediaMaintenance`: `listAssets` / `deleteAsset`) và endpoint quét/dọn ảnh trong `pages/*/assets/` không còn được `main.md` tham chiếu, luôn preview danh sách + dung lượng trước khi xác nhận xóa.
- **Dark/Light/System Theme & Responsive:** Nút chuyển theme rõ ràng, đồng bộ `theme` của `<BlockNoteView>`, cho phép kéo resize cả cột phải AI và hỗ trợ responsive (drawer/tab bar) trên tablet & mobile.
