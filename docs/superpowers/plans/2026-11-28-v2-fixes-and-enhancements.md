# Mize-Notion v2 Fixes & Enhancements Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Khắc phục toàn bộ lỗi nhỏ & phần còn thiếu so với Spec v1 (`ui-spec.md`), đồng thời triển khai đầy đủ 12 nhóm tính năng mở rộng v2 (`2026-10-04-mize-notion-ideas.md` §10 & `2026-10-04-ui-spec.md` §9) mà vẫn giữ nguyên kiến trúc local-first, flat folder và 117 tests hiện có xanh 100%.

**Architecture:** Giữ nguyên Ports & Adapters (DIP/ISP/SRP): mọi logic nghiệp vụ mới (tính tương thích reparent, backlinks, full-text search & snippet, TOC extraction, line-diff, theme resolution) đều viết dưới dạng hàm thuần không phụ thuộc `fs` trong `lib/pages/` hoặc `lib/`. Mọi thao tác đĩa mới (rebuild route, full-text scan, media maintenance) đi qua interfaces trong `ports.ts`, implement ở `fs-*.ts` và wire tại composition root (`lib/pages/server.ts`, `lib/media/server.ts`). Components và AI tools tuyệt đối không import `fs/path` trực tiếp.

**Tech Stack:** Next.js 14 App Router, React 18, TypeScript, Tailwind CSS 3 (`darkMode: "class"`), Zustand 5, BlockNote 0.55 (`@blocknote/core`, `@blocknote/react`, `@blocknote/mantine`), Vercel AI SDK v4, `gray-matter`, Vitest.

**Spec:**
- `docs/superpowers/specs/2026-10-04-mize-notion-ideas.md` (§1–§10)
- `docs/superpowers/specs/2026-10-04-ui-spec.md` (§1–§9)

## Global Constraints

- **Data format & Backwards compatibility:** `main.md` giữ format frontmatter hiện tại (`id, title, parentId, created, updated`); mọi trường mới như `icon?: string` phải là optional, không làm hỏng các file `main.md` hoặc `.mize/index.json` đang có.
- **DIP & ISP:** Không import `fs` hoặc `path` trong `components/`, `store/`, `lib/ai/tools.ts`, hoặc pure helpers. Port mới cho media cleanup tách thành `MediaMaintenance` riêng trong `lib/media/ports.ts`.
- **Windows-safe:** Đường dẫn media/data/rebuild luôn dùng `path.join` / `path.normalize` + kiểm tra boundary nghiêm ngặt, an toàn với lock `EPERM`/`EBUSY`.
- **TDD & Verify:** Mỗi task logic đều viết test failing trước, chạy `npx vitest run <file>`, implement tối thiểu cho pass, sau đó chạy full regression suite.

---

## Wave 1 — Khắc phục lỗi & điểm chưa đạt Spec v1 (Baseline & Polish)

### Task 1.1: Sửa metadata, lang và các chi tiết sót v1

**Files:**
- Modify: `app/layout.tsx`
- Modify: `components/Editor.tsx`
- Verify: `scripts/verify-seed.mjs`

**Interfaces:**
- Consumes: none
- Produces: metadata chuẩn (`title: "Mize — Local-first Notes"`, `<html lang="vi">`), bỏ chuỗi tạm `"Task 8"` ở tooltip nút AI trong `Editor.tsx`.

- [ ] **Step 1: Kiểm tra hiện trạng các chuỗi cần sửa**
  - Trong `app/layout.tsx`: đổi `title: "Create Next App"` → `"Mize — Local-first Notes"`, `description: "Ghi chú Markdown local-first theo cây thư mục"`, `<html lang="en">` → `<html lang="vi">`.
  - Trong `components/Editor.tsx`: sửa `title="Mở panel AI (Task 8)"` → `title="Mở panel AI (Ctrl/Cmd+J)"`.
- [ ] **Step 2: Kiểm tra dữ liệu mẫu sạch bằng `verify-seed.mjs`**
  - Run: `node scripts/verify-seed.mjs`
  - Expected: `SEED OK: ... consistent`
- [ ] **Step 3: Chạy build/lint kiểm tra không lỗi TypeScript**
  - Run: `npm run lint`
  - Expected: PASS

---

### Task 1.2: Đồng bộ `pageCard` live title + trạng thái trang đích + sửa `undoUnlink` trọn vẹn

**Files:**
- Modify: `lib/pages/pagecard.ts`
- Modify: `components/Editor.tsx`
- Modify: `tests/pagecard.test.ts`

**Interfaces:**
- Consumes: `usePages` (`pages`, `trash`), `PATCH /api/pages/[id] { parentId }`, `POST /api/pages/[id]/restore`.
- Produces:
  - Pure helper `resolveCardDisplay(pageId, fallbackTitle, pages, trash) => { title: string; icon?: string; status: "live" | "trashed" | "missing" }` trong `lib/pages/pagecard.ts`.
  - `PageCardView` đọc trạng thái live: hiện title & icon mới nhất nếu `live`, badge cam `"Trong thùng rác"` + nút `Khôi phục` nếu `trashed`, badge đỏ `"Không tồn tại"` + nút `Gỡ thẻ` nếu `missing`.
  - `undoUnlink` trong `Editor.tsx` ngoài chèn lại block `pageCard` còn gọi `PATCH /api/pages/${childId}` với `{ parentId: pageIdRef.current }` rồi `refresh()` để khôi phục đúng quan hệ cha-con.

- [ ] **Step 1: Write the failing test**
  - Trong `tests/pagecard.test.ts`, thêm test cho `resolveCardDisplay` với 3 trường hợp: trang live có title mới hơn snapshot; trang nằm trong `trash`; trang bị xóa hẳn (`missing`).
- [ ] **Step 2: Run test to verify it fails**
  - Run: `npx vitest run tests/pagecard.test.ts`
  - Expected: FAIL (`resolveCardDisplay` chưa tồn tại).
- [ ] **Step 3: Implement `resolveCardDisplay` và cập nhật `PageCardView` + `undoUnlink` trong `components/Editor.tsx`**
- [ ] **Step 4: Run test to verify it passes**
  - Run: `npx vitest run tests/pagecard.test.ts`
  - Expected: PASS

---

### Task 1.3: Dark / Light / System Theme Toggle & đồng bộ `<BlockNoteView>`

**Files:**
- Modify: `tailwind.config.ts`
- Create: `lib/theme.ts`
- Modify: `app/layout.tsx`
- Modify: `app/globals.css`
- Modify: `components/Shell.tsx`
- Modify: `components/Editor.tsx`
- Modify: `components/SettingsDialog.tsx`
- Create: `tests/theme.test.ts`

**Interfaces:**
- Consumes: `window.localStorage` (`mize:theme` = `"system" | "light" | "dark"`), `window.matchMedia("(prefers-color-scheme: dark)")`.
- Produces:
  - Pure helper `resolveEffectiveTheme(pref, systemDark): "light" | "dark"` trong `lib/theme.ts`.
  - Hook/subscription đồng bộ class `dark` trên `document.documentElement` và prop `theme={effectiveTheme}` trên `<BlockNoteView>`.
  - Inline script nhỏ trong `app/layout.tsx` đọc `mize:theme` trước hydration để không chớp nền trắng khi ở dark mode.
  - Bộ chọn 3 nút `Hệ thống / Sáng / Tối` trong `SettingsDialog.tsx` (và nút toggle nhanh ở footer sidebar `Shell.tsx`).

- [ ] **Step 1: Write the failing test (`tests/theme.test.ts`)**
  - Test `resolveEffectiveTheme` cho cả 3 chế độ `"system"`, `"light"`, `"dark"`.
- [ ] **Step 2: Run test to verify it fails**
  - Run: `npx vitest run tests/theme.test.ts`
  - Expected: FAIL
- [ ] **Step 3: Implement `tailwind.config.ts` (`darkMode: "class"`), `lib/theme.ts`, `app/layout.tsx`, `Shell.tsx`, `Editor.tsx`, `SettingsDialog.tsx`**
- [ ] **Step 4: Run test to verify it passes**
  - Run: `npx vitest run tests/theme.test.ts`
  - Expected: PASS

---

### Task 1.4: Layout Responsive & Resize 2 chiều

**Files:**
- Modify: `components/Shell.tsx`
- Create: `lib/layout.ts`
- Create: `tests/layout.test.ts`

**Interfaces:**
- Consumes: `localStorage` (`mize:leftW`, `mize:rightW`, `mize:rightOpen`).
- Produces:
  - Pure clamp helpers `clampLeftWidth(w)` (`200–480`, mặc định `264`) và `clampRightWidth(w)` (`280–480`, mặc định `320`) trong `lib/layout.ts`.
  - Cột phải có divider kéo resize khi mở + double-click divider trái/phải để reset về mặc định.
  - Breakpoint responsive:
    - Desktop (`lg+`): 3 cột đầy đủ.
    - Tablet (`md` đến `<lg`): cột trái thành drawer trượt (mở bằng nút hamburger ở topbar), AI panel phủ overlay bên phải.
    - Mobile (`<md`): 1 cột toàn màn hình, thanh tab bar ở đáy (`Cây` / `Trang` / `AI`) chuyển vùng không tràn ngang.

- [ ] **Step 1: Write the failing test (`tests/layout.test.ts`)**
  - Test `clampLeftWidth` và `clampRightWidth` ở biên min/max/NaN.
- [ ] **Step 2: Run test to verify it fails**
  - Run: `npx vitest run tests/layout.test.ts`
  - Expected: FAIL
- [ ] **Step 3: Implement `lib/layout.ts` và nâng cấp `components/Shell.tsx`**
- [ ] **Step 4: Run test to verify it passes**
  - Run: `npx vitest run tests/layout.test.ts`
  - Expected: PASS

---

### Task 1.5: Hoàn thiện Tree & Phím tắt theo `ui-spec.md`

**Files:**
- Modify: `components/Tree.tsx`
- Modify: `components/Shell.tsx`
- Modify: `components/Editor.tsx`

**Interfaces:**
- Consumes: `PATCH /api/pages/[id]`, `DELETE /api/pages/[id]`, `usePages`.
- Produces:
  - Menu `…` trên mỗi dòng cây thêm: *"Đổi tên kèm folder"* (`PATCH { title, renameFolder: true }`) và *"Copy ID"* (clipboard + toast xác nhận).
  - Thay `window.confirm` khi xóa mềm trang (ở `Tree.tsx` và `deleteCard` ở `Editor.tsx`) bằng modal xác nhận tùy biến (hiển thị tên trang + số trang con sẽ thành mồ côi).
  - Phím tắt trên dòng đang focus của cây: `a` (tạo con), `r` (đổi tên), `Delete` (mở modal xóa mềm).
  - Phím tắt toàn cục trong `Shell.tsx`: `Ctrl/Cmd+B` (toggle cây trái), `Ctrl/Cmd+J` (toggle panel AI), `Ctrl/Cmd+S` (trigger lưu ngay trong `Editor` qua custom event `mize:save-now`).
  - Trong `Editor.tsx`: `Enter` ở input Tiêu đề focus xuống Editor; trạng thái lưu hiển thị kèm giờ `Đã lưu ✓ HH:MM`.

- [ ] **Step 1: Cập nhật `components/Tree.tsx`, `components/Shell.tsx`, `components/Editor.tsx`**
- [ ] **Step 2: Verify typecheck & lint**
  - Run: `npm run lint`
  - Expected: PASS

---

## Wave 2 — Cấu trúc & Liên kết tri thức (High-ROI)

### Task 2.1: Di chuyển trang (Move modal + Drag-and-Drop) dùng `PageService.reparent()`

**Files:**
- Modify: `lib/pages/selectors.ts`
- Modify: `components/Tree.tsx`
- Modify: `tests/indexFile.test.ts`

**Interfaces:**
- Consumes: `IndexShape`, `PageMeta`, `PATCH /api/pages/[id] { parentId }`.
- Produces:
  - Pure helper `canReparent(pages: Record<string, PageMeta>, id: string, targetParentId: string): boolean` (trả `false` nếu `targetParentId === id`, hoặc `targetParentId` là con/cháu của `id`, hoặc `targetParentId` không phải `"root"` và không tồn tại).
  - Pure helper `validParentCandidates(pages: Record<string, PageMeta>, id: string): PageMeta[]` (dùng chung cho cả `Tree` và orphan banner trong `Editor`).
  - Drag-and-drop trên dòng cây (`draggable`, highlight drop target hợp lệ, vùng drop *"Gốc (Root)"* khi đang kéo) + mục *"Di chuyển tới…"* trong menu `…` mở modal chọn cha.

- [ ] **Step 1: Write the failing test**
  - Thêm test trong `tests/indexFile.test.ts` kiểm tra `canReparent` (chặn tự gán vào mình, chặn gán vào con/cháu sâu 3 cấp, cho phép chuyển sang `"root"` hoặc nhánh anh em).
- [ ] **Step 2: Run test to verify it fails**
  - Run: `npx vitest run tests/indexFile.test.ts`
  - Expected: FAIL
- [ ] **Step 3: Implement helpers trong `lib/pages/selectors.ts`, dùng lại ở `Tree.tsx` & `Editor.tsx`**
- [ ] **Step 4: Run test to verify it passes**
  - Run: `npx vitest run tests/indexFile.test.ts`
  - Expected: PASS

---

### Task 2.2: Backlinks (Liên kết ngược)

**Files:**
- Modify: `lib/pages/selectors.ts`
- Modify: `components/Editor.tsx`
- Modify: `tests/indexFile.test.ts`

**Interfaces:**
- Consumes: `IndexShape` (`pages[*].linksOut`).
- Produces:
  - Pure selector `backlinksOf(idx: IndexShape, pageId: string): PageMeta[]` trả về các trang có `linksOut.includes(pageId)` (loại trừ chính nó, sắp xếp theo `title` locale `"vi"`).
  - Khu vực thu gọn *"Được liên kết từ (N)"* ở cuối trang trong `Editor.tsx` (chỉ render khi `N > 0`, click mở trang nguồn).

- [ ] **Step 1: Write the failing test**
  - Thêm test `backlinksOf` trong `tests/indexFile.test.ts`.
- [ ] **Step 2: Run test to verify it fails**
  - Run: `npx vitest run tests/indexFile.test.ts`
  - Expected: FAIL
- [ ] **Step 3: Implement `backlinksOf` trong `lib/pages/selectors.ts` và UI trong `components/Editor.tsx`**
- [ ] **Step 4: Run test to verify it passes**
  - Run: `npx vitest run tests/indexFile.test.ts`
  - Expected: PASS

---

### Task 2.3: Chèn liên kết tới trang đã có (`/link` và `[[`)

**Files:**
- Modify: `components/Editor.tsx`

**Interfaces:**
- Consumes: `pages` từ `usePages`, `searchPages` từ `lib/pages/selectors.ts`, `SuggestionMenuController`.
- Produces:
  - Khi gõ `/link <từ khóa>` trong Slash Menu: trả về danh sách tối đa 8 trang khớp từ khóa (loại trừ trang hiện tại), chọn mục nào sẽ chèn block `pageCard` trỏ tới `pageId` đó (chỉ cập nhật body qua autosave, không gọi `POST /api/pages` và không đổi `parentId` trang đích).
  - Thêm `<SuggestionMenuController triggerCharacter="[[" ... />` (hoặc trigger `[` kiểm tra chuỗi `[[` / menu chọn trang nhanh) để người dùng quen kiểu Notion/Obsidian gõ `[[` là chèn được ngay thẻ trang có sẵn.

- [ ] **Step 1: Implement `/link` trong `getSlashItems` và menu gợi ý `[[` trong `components/Editor.tsx`**
- [ ] **Step 2: Verify lint & existing tests**
  - Run: `npm run lint && npx vitest run`
  - Expected: PASS

---

### Task 2.4: Page Icon (Emoji tùy chọn)

**Files:**
- Modify: `lib/pages/types.ts`
- Modify: `lib/pages/frontmatter.ts`
- Modify: `lib/pages/fs-index.ts`
- Modify: `lib/pages/service.ts`
- Modify: `app/api/pages/[id]/route.ts`
- Modify: `tests/fakes/memory-adapters.ts`
- Modify: `components/Tree.tsx`
- Modify: `components/Editor.tsx`
- Modify: `tests/frontmatter.test.ts`
- Modify: `tests/store.test.ts`

**Interfaces:**
- Consumes: frontmatter `icon?: string` trong `main.md`.
- Produces:
  - `PageMeta.icon?: string` (chỉ có mặt khi được đặt; không có thì mặc định UI dùng `"📄"`).
  - `parseMain` đọc `icon` nếu là chuỗi khác rỗng; `stringifyMain` chỉ ghi `icon` khi có giá trị (giữ nguyên file cũ không bị thêm field thừa).
  - `PageService.setIcon(id: string, icon: string | null): Promise<PageMeta>` + hỗ trợ `PATCH /api/pages/[id] { icon }` (`""` hoặc `null` để xóa icon).
  - Bộ chọn emoji gọn (20–30 emoji ghi chú phổ biến + nhập emoji tùy ý + nút Xóa icon) cạnh input Tiêu đề trong `Editor.tsx`; hiển thị icon ở `Tree.tsx` và `PageCardView`.

- [ ] **Step 1: Write the failing test**
  - Thêm test roundtrip `icon` trong `tests/frontmatter.test.ts` (có `icon` và không có `icon`).
  - Thêm test `PageService.setIcon` trong `tests/store.test.ts`.
- [ ] **Step 2: Run tests to verify they fail**
  - Run: `npx vitest run tests/frontmatter.test.ts tests/store.test.ts`
  - Expected: FAIL
- [ ] **Step 3: Implement `types.ts`, `frontmatter.ts`, `fs-index.ts`, `service.ts`, `memory-adapters.ts`, `app/api/pages/[id]/route.ts`, `Tree.tsx`, `Editor.tsx`**
- [ ] **Step 4: Run tests to verify they pass**
  - Run: `npx vitest run tests/frontmatter.test.ts tests/store.test.ts tests/pages-contract.test.ts`
  - Expected: PASS

---

## Wave 3 — Tìm kiếm toàn văn & Trải nghiệm viết sâu

### Task 3.1: Full-text Search Backend (Title + Body Snippet)

**Files:**
- Create: `lib/pages/search.ts`
- Modify: `lib/pages/server.ts`
- Create: `app/api/pages/search/route.ts`
- Create: `tests/search.test.ts`

**Interfaces:**
- Consumes: `PageReader`, `IndexStore` (qua ports), `parseMain`.
- Produces:
  - Pure helpers trong `lib/pages/search.ts`:
    - `makeSnippet(body: string, q: string, radius?: number): { snippet: string; matched: boolean }` (loại bỏ syntax markdown/frontmatter thô, khớp không dấu tiếng Việt, cắt gọn ~120 ký tự quanh vị trí khớp đầu tiên).
    - `searchFullTextWithDeps(deps: { pages: PageReader; index: IndexStore }, q: string, limit?: number): Promise<FullTextHit[]>` với `FullTextHit = { id: string; title: string; icon?: string; parentId: string; updated: string; matchIn: "title" | "body" | "both"; snippet: string }`.
  - Composition root `searchFullText(q: string)` trong `lib/pages/server.ts`.
  - Route `GET /api/pages/search?q=...` trả về `{ hits: FullTextHit[] }`.

- [ ] **Step 1: Write the failing test (`tests/search.test.ts`)**
  - Dùng `memoryAdapters()` test tìm không dấu khớp trong body khi title không khớp, ưu tiên match ở title lên trước, và trả đúng snippet.
- [ ] **Step 2: Run test to verify it fails**
  - Run: `npx vitest run tests/search.test.ts`
  - Expected: FAIL
- [ ] **Step 3: Implement `lib/pages/search.ts`, `lib/pages/server.ts`, `app/api/pages/search/route.ts`**
- [ ] **Step 4: Run test to verify it passes**
  - Run: `npx vitest run tests/search.test.ts`
  - Expected: PASS

---

### Task 3.2: Command Palette (`Ctrl/Cmd+K`)

**Files:**
- Create: `components/CommandPalette.tsx`
- Modify: `components/Shell.tsx`

**Interfaces:**
- Consumes: `GET /api/pages/search?q=...`, `POST /api/pages`, `usePages`, `theme` state.
- Produces:
  - Modal Command Palette mở bằng `Ctrl/Cmd+K` (hoặc nút `⌘K` nhỏ ở top sidebar).
  - Khi input trống: hiện các trang gần đây (sort theo `updated` desc) + hành động nhanh (*Tạo trang mới*, *Mở Cài đặt*, *Đổi giao diện Sáng/Tối*).
  - Khi gõ từ khóa: debounce 200ms gọi `/api/pages/search`, hiển thị tiêu đề + snippet + đường dẫn trang cha, highlight từ khóa khớp, điều hướng `↑`/`↓`/`Enter`/`Esc`.

- [ ] **Step 1: Implement `components/CommandPalette.tsx` và nối shortcut `Ctrl/Cmd+K` trong `components/Shell.tsx`**
- [ ] **Step 2: Verify lint & build**
  - Run: `npm run lint`
  - Expected: PASS

---

### Task 3.3: Mục lục tự động (Table of Contents)

**Files:**
- Create: `lib/pages/toc.ts`
- Modify: `components/Editor.tsx`
- Create: `tests/toc.test.ts`

**Interfaces:**
- Consumes: mảng blocks từ `editor.document`.
- Produces:
  - Pure helper `extractToc(blocks: ReadonlyArray<{ id?: string; type: string; props?: { level?: number }; content?: unknown }>): TocItem[]` (`{ id, text, level: 1 | 2 | 3 }`).
  - Panel/popover **Mục lục** gọn ở góc trên bên phải vùng Editor (hiện khi có ≥ 2 heading), click item cuộn mượt tới block heading tương ứng (`[data-id="..."]` trong DOM BlockNote).

- [ ] **Step 1: Write the failing test (`tests/toc.test.ts`)**
  - Test `extractToc` lọc đúng heading level 1–3, bỏ qua heading rỗng và các block khác.
- [ ] **Step 2: Run test to verify it fails**
  - Run: `npx vitest run tests/toc.test.ts`
  - Expected: FAIL
- [ ] **Step 3: Implement `lib/pages/toc.ts` và tích hợp vào `components/Editor.tsx`**
- [ ] **Step 4: Run test to verify it passes**
  - Run: `npx vitest run tests/toc.test.ts`
  - Expected: PASS

---

## Wave 4 — Nâng tầm AI Assistant

### Task 4.1: Diff Viewer cho `updateContent`

**Files:**
- Create: `lib/pages/diff.ts`
- Modify: `components/Chat.tsx`
- Create: `tests/diff.test.ts`

**Interfaces:**
- Consumes: `prevBody` và `body` từ kết quả tool `updateContent`.
- Produces:
  - Pure LCS line-diff helper `computeLineDiff(oldText: string, newText: string): DiffLine[]` (`{ kind: "same" | "add" | "del"; text: string }`) + `diffStats(lines)` (`{ added, removed }`).
  - Trong `Chat.tsx`: card kết quả `updateContent` hiện badge `+X / -Y dòng` và nút *"Xem diff"* bung khung diff xanh/đỏ gọn; giữ nguyên nút *"Hoàn tác"* khôi phục `prevBody`.

- [ ] **Step 1: Write the failing test (`tests/diff.test.ts`)**
  - Test `computeLineDiff` cho chuỗi thêm dòng, xóa dòng, sửa dòng và chuỗi giống nhau.
- [ ] **Step 2: Run test to verify it fails**
  - Run: `npx vitest run tests/diff.test.ts`
  - Expected: FAIL
- [ ] **Step 3: Implement `lib/pages/diff.ts` và card Diff trong `components/Chat.tsx`**
- [ ] **Step 4: Run test to verify it passes**
  - Run: `npx vitest run tests/diff.test.ts`
  - Expected: PASS

---

### Task 4.2: Lưu lịch sử chat bền vững & Quick Prompts

**Files:**
- Modify: `components/Chat.tsx`

**Interfaces:**
- Consumes: `localStorage` (`mize:chat:v1:<pageId>`), `useChat.append`.
- Produces:
  - Khôi phục `messages` theo `threadKey` từ `localStorage` khi đổi trang hoặc reload trình duyệt (giới hạn 50 messages gần nhất mỗi trang để nhẹ storage, chỉ lưu các message đã hoàn tất).
  - Nút *"Đoạn chat mới"* ở header panel chat (xóa hội thoại của `threadKey` hiện tại trong state + `localStorage`).
  - 4 chip Quick Prompts khi `messages.length === 0 && current`:
    1. *"Tóm tắt trang này"*
    2. *"Tạo checklist việc cần làm"*
    3. *"Chuẩn hóa câu chữ gọn rõ hơn"*
    4. *"Đề xuất tách thành các trang con"*

- [ ] **Step 1: Implement persistence `localStorage`, nút *"Đoạn chat mới"* và 4 Quick Prompt chips trong `components/Chat.tsx`**
- [ ] **Step 2: Verify lint & tests**
  - Run: `npm run lint`
  - Expected: PASS

---

### Task 4.3: Mở rộng AI Tools (`movePage` + `searchContent`)

**Files:**
- Modify: `lib/ai/tools.ts`
- Modify: `app/api/ai/chat/route.ts`
- Modify: `components/Chat.tsx`
- Modify: `tests/ai-tools.test.ts`

**Interfaces:**
- Consumes: `PageService.reparent`, `searchFullTextWithDeps` (Task 3.1).
- Produces:
  - Cập nhật `TOOL_NAMES` thêm `"movePage"` và `"searchContent"`.
  - `searchContent({ q })`: tìm toàn văn trên cả `title` và `main.md`, trả về `{ id, title, parentId, matchIn, snippet }[]`.
  - `movePage({ id, newParentId, confirm? })`: kiểm tra hợp lệ trước (không self/cycle); nếu `confirm !== true` trả `{ needsConfirm: true, preview: { id, title, fromParentId, toParentId, toParentTitle } }` để Chat render Confirm Card; khi `confirm: true` gọi `service.reparent(id, newParentId)`.
  - Cập nhật system prompt trong `buildSystemPrompt` hướng dẫn dùng `searchContent` và xác nhận trước `movePage`; tăng `MAX_STEPS` nếu cần (giữ `5` hoặc `6`).

- [ ] **Step 1: Write the failing tests**
  - Mở rộng `tests/ai-tools.test.ts` test `searchContent` và `movePage` (thiếu `confirm` → `needsConfirm: true` + không đổi index; `confirm: true` → đổi `parentId`; cycle → `ToolError 400`).
- [ ] **Step 2: Run test to verify it fails**
  - Run: `npx vitest run tests/ai-tools.test.ts`
  - Expected: FAIL
- [ ] **Step 3: Implement trong `lib/ai/tools.ts`, `app/api/ai/chat/route.ts`, và hiển thị confirm/result card cho `movePage` trong `components/Chat.tsx`**
- [ ] **Step 4: Run test to verify it passes**
  - Run: `npx vitest run tests/ai-tools.test.ts`
  - Expected: PASS

---

## Wave 5 — Local-first Hygiene & Cross-device Sync

### Task 5.1: Rebuild Index API & Đồng bộ chỉnh sửa file ngoài app

**Files:**
- Modify: `lib/pages/server.ts`
- Create: `app/api/pages/rebuild/route.ts`
- Modify: `components/Tree.tsx`
- Modify: `components/Editor.tsx`
- Modify: `components/SettingsDialog.tsx`
- Modify: `tests/task9.test.ts`

**Interfaces:**
- Consumes: `IndexStore.rebuild()` qua `lib/pages/server.ts`, `GET /api/pages/[id]`.
- Produces:
  - `rebuildIndexView()` trong `lib/pages/server.ts` gọi `createFsIndexStore(root).rebuild()` và trả về `{ pages, trash, rebuiltAt }`.
  - Route `POST /api/pages/rebuild` trả về 200 `{ count, trashCount, rebuiltAt }`.
  - Nút *"Đồng bộ / Rebuild index"* trong `SettingsDialog.tsx` và trên banner lỗi của `Tree.tsx`.
  - Listener `visibilitychange` (và `focus`) trong `Editor.tsx`: khi tab hoạt động lại, gọi nhẹ `GET /api/pages/${pageId}`; nếu `detail.meta.updated !== lastSavedRef.current.updated` (lưu thêm `updated` vào `lastSavedRef`) và `body !== lastSavedRef.current.body`, hiện banner *"File đã thay đổi trên đĩa — Tải lại"* (áp dụng ngay nếu clean hoặc xác nhận nếu đang dirty).

- [ ] **Step 1: Write the failing test**
  - Thêm test trong `tests/task9.test.ts`: sửa trực tiếp `main.md` ngoài `PageService`, gọi `POST /api/pages/rebuild` và xác nhận index phản ánh nội dung mới.
- [ ] **Step 2: Run test to verify it fails**
  - Run: `npx vitest run tests/task9.test.ts`
  - Expected: FAIL
- [ ] **Step 3: Implement `rebuildIndexView`, `app/api/pages/rebuild/route.ts`, UI trong `SettingsDialog.tsx`, `Tree.tsx`, `Editor.tsx`**
- [ ] **Step 4: Run test to verify it passes**
  - Run: `npx vitest run tests/task9.test.ts`
  - Expected: PASS

---

### Task 5.2: Quét & Dọn ảnh mồ côi (Unused Assets Cleanup)

**Files:**
- Modify: `lib/media/ports.ts`
- Modify: `lib/media/fs-media.ts`
- Modify: `lib/media/server.ts`
- Create: `app/api/media/cleanup/route.ts`
- Modify: `components/SettingsDialog.tsx`
- Modify: `tests/media.test.ts`

**Interfaces:**
- Consumes: `IndexStore`, `PageReader`, `MEDIA_EXTS`.
- Produces:
  - Interface tách biệt theo ISP trong `lib/media/ports.ts`:
    `UnusedAssetItem = { pageId: string; pageTitle: string; folder: string; fileName: string; sizeBytes: number }`
    `MediaMaintenance { scanUnused(): Promise<UnusedAssetItem[]>; deleteUnused(items: { pageId: string; fileName: string }[]): Promise<{ deletedCount: number; freedBytes: number }> }`.
  - Logic quét: duyệt từng trang trong index, đọc `main.md`, tìm mọi file trong `pages/<folder>/assets/` không xuất hiện dạng `./assets/<fileName>` trong `main.md`. Không bao giờ đụng tới `.trash/` (ảnh của trang trong thùng rác phải giữ nguyên để còn khôi phục).
  - Route `GET /api/media/cleanup` (preview danh sách + tổng dung lượng) và `POST /api/media/cleanup` (xóa các mục được gửi lên, kiểm tra path traversal tương tự `getMediaAsset`).
  - UI trong `SettingsDialog.tsx` mục *Bảo trì dữ liệu*: nút *"Quét ảnh không dùng"* → hiện số file & dung lượng → nút *"Xóa ảnh thừa"* có xác nhận.

- [ ] **Step 1: Write the failing test**
  - Thêm test trong `tests/media.test.ts` tạo 2 ảnh trong `assets/`, 1 ảnh được `main.md` tham chiếu và 1 ảnh không tham chiếu → `scanUnused` chỉ trả về ảnh thừa; `deleteUnused` xóa đúng file đó, giữ nguyên ảnh đang dùng và giữ nguyên `.trash/`.
- [ ] **Step 2: Run test to verify it fails**
  - Run: `npx vitest run tests/media.test.ts`
  - Expected: FAIL
- [ ] **Step 3: Implement `lib/media/ports.ts`, `fs-media.ts`, `server.ts`, `app/api/media/cleanup/route.ts`, `SettingsDialog.tsx`**
- [ ] **Step 4: Run test to verify it passes**
  - Run: `npx vitest run tests/media.test.ts`
  - Expected: PASS

---

## Final Verification & Risks

### Lệnh kiểm thử toàn dự án sau khi hoàn thành
```bash
npx vitest run
npm run lint
npm run build
node scripts/verify-seed.mjs
```

### Rủi ro & Điểm cần lưu ý khi thực thi
1. **Giữ sạch ranh giới DIP:** Không import `fs` hoặc `path` vào `components/`, `store/`, hay `lib/ai/tools.ts`. Mọi đường dẫn FS mới (`search.ts` dùng `PageReader`, `cleanup` dùng `MediaMaintenance`) phải đi qua ports và wire ở `lib/*/server.ts`.
2. **Tương thích ngược frontmatter & index:** Khi thêm `icon?: string`, file `main.md` cũ không có field `icon` vẫn phải parse sạch (không biến thành `"undefined"`) và không bắt buộc rebuild mới chạy được.
3. **BlockNote & SSR / Theme:** `BlockNoteView` chỉ mount ở client (`dynamic(..., { ssr: false })` trong `Shell.tsx`). Khi truyền `theme="light" | "dark"`, cần test cả `npm run build` để chắc chắn không lỗi prerender hay mismatch style.
4. **Windows file watching (`next.config.mjs`):** Các route mới ghi vào `.mize/` hoặc xóa trong `pages/*/assets/` vẫn được loại trừ khỏi HMR watcher bởi `next.config.mjs`, tránh lỗi `EPERM` khi chạy `next dev`.
5. **Không làm hồi quy test cũ:** Sau mỗi Wave, chạy `npx vitest run` để đảm bảo toàn bộ 117 test v1 + các test mới v2 đều pass.
