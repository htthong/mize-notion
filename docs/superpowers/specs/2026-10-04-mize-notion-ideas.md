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
- Thứ tự ưu tiên: env (`OPENAI_API_KEY/BASE_URL/MODEL`, `MIZE_ROOT`) > settings.json > mặc định.
- Key không bao giờ ra client (GET chỉ trả boolean); sửa bằng dialog ⚙ trong chat; đổi dataDir có hiệu lực ngay (server resolve mỗi request + client tự tải lại cây, không restart).
