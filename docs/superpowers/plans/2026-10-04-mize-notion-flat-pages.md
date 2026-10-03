# Mize-Notion Flat Pages Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Xây app Next.js local-first quản lý `pages/<slug>_<id>/main.md` với cây flat, editor BlockNote, index file và AI chat.

**Architecture:** Filesystem là source of truth (`main.md` + frontmatter + `[[page:id|title]]`); `.mize/index.json` là read-model rebuild được. Kiến trúc ports-and-adapters: `lib/pages/ports.ts` định nghĩa interfaces (PageReader/PageWriter/IndexStore/TrashStore/Clock/IdGenerator); `PageService` Contain business rules và chỉ phụ thuộc ports; FS adapters implement ports; UI/AI/API chỉ gọi service qua ports; wiring FS cụ thể chỉ nằm ở composition root (route handlers). Thêm backend mới (SQLite sau này) = thêm adapter, không sửa service/UI/AI.

**Tech Stack:** Next.js 14 App Router + React, TypeScript, BlockNote (@blocknote/core+react+mantine), gray-matter, remark not needed v1, zustand, Vercel AI SDK (BYOK OpenAI/Anthropic/OpenRouter), vitest + playwright, `fs/promises` Route Handlers.

**Spec:** `docs/superpowers/specs/2026-10-04-mize-notion-ideas.md` (§1–§8: flat, `main.md`, ví dụ, `index.json`, `assets/`, UI 3 cột, stack, kiến trúc SOLID) + `docs/superpowers/specs/2026-10-04-ui-spec.md` (layout fluid, tokens, states 3 cột, acceptance). Plan này là bản thực thi của 2 spec đó — executors đọc cả 3 file.

## Global Constraints

- Local-first: đọc/ghi trực tiếp folder workspace, không backend remote, không DB ngoài file.
- Folder page tạo 1 lần dạng `<slug>_<shortId>`, đổi title không rename folder trừ explicit rename.
- `main.md` bắt buộc frontmatter `id, title, parentId, created, updated`; body chứa `[[page:id|title]]` cho /page.
- Mọi CRUD UI và AI đều qua `PageService` (qua ports), atomic-write index (tmp + rename). Cấm import trực tiếp FS adapters từ components/AI tools.
- DIP: `PageService`, API routes (trừ composition root), components, AI tools chỉ phụ thuộc interfaces trong `ports.ts`, không phụ thuộc `fs/*` cụ thể.
- Windows-safe: slug ASCII, path < 200 chars, không ký tự `<>:"/\|?*`.
- Editor autosave debounce ~800ms, không mất keystroke khi AI apply.

## Review Focus

- Title tiếng Việt dài + ký tự đặc biệt (`Kế hoạch: Q4/2026 *hot*?`) vẫn tạo slug/folder an toàn và không gãy `[[page:]]`.
- Xóa dòng `[[page:id]]` trong cha chỉ unlink thành orphan root, không xóa folder con.
- Restore từ `.trash` khi cha đã mất phải về root + cờ orphan, không crash cây.
- Paste ảnh 15MB + tên file unicode vẫn lưu `assets/{ts}-{rand}-{safe}.ext` và serve được.
- AI gọi `moveToTrash` + user đang gõ cùng page không mất nội dung (last-writer + confirm trước destructive).

---

## File Structure

- `lib/pages/types.ts` — `PageMeta, IndexShape, TrashEntry`, slug/shortId helpers (SRP: pure value + format).
- `lib/pages/frontmatter.ts` — parse/stringify `main.md`, parse `[[page:]]` linksOut (SRP: markdown codec duy nhất).
- `lib/pages/ports.ts` — interfaces `PageReader, PageWriter, IndexStore, TrashStore, Clock, IdGenerator` (ISP: reader/writer tách riêng; AI read-only chỉ depend Reader).
- `lib/pages/fs-pages.ts` — FS adapter cho `PageReader/PageWriter` (đọc/ghi `main.md`, move trash).
- `lib/pages/fs-index.ts` — FS adapter cho `IndexStore` (load/save atomic, rebuild, search/tree selectors).
- `lib/pages/service.ts` — `PageService`: business rules (create/update/rename/unlink/trash/restore), chỉ depend ports (DIP). Đây là boundary duy nhất UI/AI/API được gọi.
- `lib/media/ports.ts` + `lib/media/fs-media.ts` — `MediaStore` interface + FS impl (`assets/`, safe filename, orphan scan).
- `app/api/pages/route.ts`, `app/api/pages/[id]/route.ts` — composition root: wiring FS adapters + service, CRUD JSON.
- `app/api/media/[...path]/route.ts` — serve `pages/<folder>/assets/*`.
- `app/api/ai/chat/route.ts` — AI SDK + tools gọi `PageService` qua ports.
- `components/Tree.tsx`, `components/Editor.tsx`, `components/Chat.tsx`, `components/Shell.tsx` (3 cột).
- `store/usePages.ts` — zustand client state từ index + currentId.
- `tests/*.test.ts` — vitest: frontmatter codec, contract test chạy mọi `PageReader/PageWriter` impl (LSP: FS impl hôm nay, memory-fake trong test, SQLite sau này cùng pass), service rules, index, media.

SOLID mapping: S — mỗi file một lý do đổi (codec/format/persist/rule/UI riêng). O — thêm storage mới = thêm adapter + đăng ký ở composition root, không sửa service/UI/AI. L — mọi impl ports phải pass cùng contract test. I — Reader/Writer/Index/Trash tách nhỏ, không bắt client depend hàm thừa. D — service/UI/AI depend interfaces; `fs/*` chỉ xuất hiện trong `fs-*.ts` + route wiring.

---

### Task 1: Scaffold + pages types

**Files:**
- Create: `lib/pages/types.ts`
- Create: `tests/types.test.ts`
- Modify: `package.json` (deps)

**Interfaces:**
- Consumes: none
- Produces: `slugify(t:string)=>string`, `newShortId()=>string`, `pageFolder(title,id)=>string`, types `PageMeta, IndexShape`

- [ ] **Step 1: Write the failing test**

```ts
// tests/types.test.ts
import { describe, expect, it } from "vitest";
import { slugify, pageFolder } from "../lib/pages/types";
describe("slug", () => {
  it("vietnamese safe", () => {
    expect(slugify("Kế hoạch: Q4/2026 *hot*?")).toBe("ke-hoach-q4-2026-hot");
  });
  it("folder keeps id", () => {
    expect(pageFolder("Tuyển dụng", "t5r6")).toBe("tuyen-dung_t5r6");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/types.test.ts`
Expected: FAIL with "Cannot find module"

- [ ] **Step 3: Write minimal implementation**

```ts
// lib/pages/types.ts
export interface PageMeta { id: string; title: string; folder: string; parentId: string; updated: string; linksOut: string[]; }
export interface TrashEntry { id: string; deletedFrom: string; deletedAt: string; }
export interface IndexShape { version: 1; updatedAt: string; pages: Record<string, PageMeta>; trash: TrashEntry[]; }
export function slugify(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "untitled";
}
export function newShortId(): string { return Math.random().toString(36).slice(2, 6); }
export function pageFolder(title: string, id: string): string { return `${slugify(title)}_${id}`; }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/types.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add lib/pages/types.ts tests/types.test.ts
git commit -m "feat: page id slug types"
```

---

### Task 2: frontmatter + [[page:]] links

**Files:**
- Create: `lib/pages/frontmatter.ts`
- Test: `tests/frontmatter.test.ts`

**Interfaces:**
- Consumes: `PageMeta` from Task 1
- Produces: `parseMain(raw:string)=>{meta, body}`, `stringifyMain(meta,body)=>string`, `extractLinks(body)=>{id,title}[]`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, expect, it } from "vitest";
import { stringifyMain, parseMain, extractLinks } from "../lib/pages/frontmatter";
describe("main.md", () => {
  it("roundtrip + links", () => {
    const raw = stringifyMain({ id: "a1b2", title: "Cha", parentId: "root", created: "2026-10-01T00:00:00Z", updated: "2026-10-04T00:00:00Z" } as any, "Hi\n[[page:m3n4|Marketing]]");
    const p = parseMain(raw);
    expect(p.meta.title).toBe("Cha");
    expect(extractLinks(p.body)[0].id).toBe("m3n4");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/frontmatter.test.ts`
Expected: FAIL

- [ ] **Step 3: Write minimal implementation**

```ts
import matter from "gray-matter";
export function extractLinks(body: string) {
  const out: { id: string; title: string }[] = [];
  const re = /\[\[page:([A-Za-z0-9]+)\|([^\]]+)\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) out.push({ id: m[1], title: m[2] });
  return out;
}
export function parseMain(raw: string) {
  const f = matter(raw);
  return { meta: { id: String(f.data.id), title: String(f.data.title), parentId: String(f.data.parentId ?? "root"), created: String(f.data.created), updated: String(f.data.updated) }, body: f.content };
}
export function stringifyMain(meta: any, body: string) {
  return matter.stringify(body, { id: meta.id, title: meta.title, parentId: meta.parentId, created: meta.created, updated: meta.updated });
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/frontmatter.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add lib/pages/frontmatter.ts tests/frontmatter.test.ts
git commit -m "feat: main.md frontmatter and page links"
```

---

### Task 3: ports + index FS adapter (atomic + rebuild)

**Files:**
- Create: `lib/pages/ports.ts`
- Create: `lib/pages/fs-index.ts`
- Test: `tests/indexFile.test.ts`

**Interfaces (ISP/DIP: interfaces nhỏ, impl thay được):**
- Consumes: `IndexShape, PageMeta` (T1), `parseMain` (T2)
- Produces: `ports.ts` định nghĩa `IndexStore { load, saveAtomic, rebuild }`, `PageReader`, `PageWriter`, `TrashStore`, `Clock`, `IdGenerator`; `fs-index.ts` implement `IndexStore` + pure selectors `searchPages(idx,q)=>PageMeta[]`, `treeChildren(idx,parentId)=>PageMeta[]`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, expect, it } from "vitest";
import { searchPages, treeChildren } from "../lib/pages/fs-index";
import type { IndexShape } from "../lib/pages/types";
describe("index selectors", () => {
  const idx = { version: 1, updatedAt: "", pages: { a: { id: "a", title: "Kế hoạch Q4", folder: "ke-hoach-q4_a", parentId: "root", updated: "", linksOut: [] } }, trash: [] } as unknown as IndexShape;
  it("search accent-insensitive", () => { expect(searchPages(idx, "ke hoach")[0].id).toBe("a"); });
  it("tree", () => { expect(treeChildren(idx, "root")[0].id).toBe("a"); });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/indexFile.test.ts`
Expected: FAIL

- [ ] **Step 3: Write minimal implementation**

```ts
import { promises as fs } from "fs";
import path from "path";
import { parseMain, extractLinks } from "./frontmatter";
import { slugify } from "./types";
import type { IndexShape, PageMeta } from "./types";
const norm = (s: string) => slugify(s).replace(/-/g, " ");
export function searchPages(idx: IndexShape, q: string): PageMeta[] {
  const nq = norm(q); if (!nq.trim()) return [];
  return Object.values(idx.pages).filter(p => norm(p.title).includes(nq)).slice(0, 50);
}
export function treeChildren(idx: IndexShape, parentId: string): PageMeta[] {
  return Object.values(idx.pages).filter(p => p.parentId === parentId).sort((a, b) => a.title.localeCompare(b.title, "vi"));
}
export async function saveIndexAtomic(root: string, idx: IndexShape) {
  const dir = path.join(root, ".mize"); await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `index.json.tmp-${Date.now()}`);
  await fs.writeFile(tmp, JSON.stringify({ ...idx, updatedAt: new Date().toISOString() }, null, 2), "utf8");
  await fs.rename(tmp, path.join(dir, "index.json"));
}
export async function rebuildIndex(root: string): Promise<IndexShape> {
  const pagesDir = path.join(root, "pages");
  const entries = await fs.readdir(pagesDir, { withFileTypes: true }).catch(() => []);
  const pages: IndexShape["pages"] = {};
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const raw = await fs.readFile(path.join(pagesDir, e.name, "main.md"), "utf8").catch(() => null);
    if (!raw) continue;
    const { meta, body } = parseMain(raw);
    pages[meta.id] = { id: meta.id, title: meta.title, folder: e.name, parentId: meta.parentId, updated: meta.updated, linksOut: extractLinks(body).map(l => l.id) };
  }
  const idx: IndexShape = { version: 1, updatedAt: new Date().toISOString(), pages, trash: [] };
  await saveIndexAtomic(root, idx); return idx;
}
export async function loadIndex(root: string) {
  try { return JSON.parse(await (await import("fs/promises")).readFile(require("path").join(root, ".mize/index.json"), "utf8")) as IndexShape; } catch { return null; }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/indexFile.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add lib/pages/ports.ts lib/pages/fs-index.ts tests/indexFile.test.ts
git commit -m "feat: index file atomic and search"
```

---

### Task 4: PageService + FS pages adapter + contract test (LSP)

**Files:**
- Create: `lib/pages/fs-pages.ts`
- Create: `lib/pages/service.ts`
- Test: `tests/pages-contract.test.ts` (contract chạy trên memory-fake), `tests/store.test.ts` (FS impl phải pass cùng contract)

**Interfaces (SRP/DIP/LSP):**
- Consumes: ports T3, codec T2, slug/id T1
- Produces: `PageService` class nhận `{ pages: PageReader & PageWriter, index: IndexStore, trash: TrashStore, clock: Clock, ids: IdGenerator }` qua constructor; methods `createPage(title,parentId)`, `updateBody(id,body)`, `renamePage(id,newTitle,doRenameFolder)`, `unlinkChild(parentId,childId)`, `moveToTrash(id)`, `restorePage(id)`, `emptyTrash()` (không nhận root trực tiếp — root nằm trong adapter). Contract test định nghĩa 1 lần, chạy cho cả memory-fake và FS adapter.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, expect, it } from "vitest";
import { PageService } from "../lib/pages/service";
import { memoryAdapters } from "./fakes/memory-adapters"; // Task 4 tạo thêm fake này cho contract test
import type { PageReader, PageWriter, IndexStore } from "../lib/pages/ports";
function makeService() {
  const a = memoryAdapters();
  return new PageService(a);
}
describe("pages contract (memory)", () => {
  it("create then trash then restore", async () => {
    const svc = makeService();
    const p = await svc.createPage("Kế hoạch Q4", "root");
    const t = await svc.moveToTrash(p.id);
    expect(t.deletedFrom).toBe("root");
    const r = await svc.restorePage(p.id);
    expect(r.parentId).toBe("root");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/store.test.ts`
Expected: FAIL

- [ ] **Step 3: Write minimal implementation**

```ts
// lib/pages/service.ts — business rules, KHÔNG import fs/path trực tiếp.
import { pageFolder } from "./types";
import { stringifyMain, parseMain, extractLinks } from "./frontmatter";
import type { PageReader, PageWriter, IndexStore, TrashStore, Clock, IdGenerator } from "./ports";
export interface Deps { pages: PageReader & PageWriter; index: IndexStore; trash: TrashStore; clock: Clock; ids: IdGenerator; }
export class PageService {
  constructor(private d: Deps) {}
  async createPage(title: string, parentId: string) {
    const id = this.d.ids.next(); const folder = pageFolder(title, id);
    const now = this.d.clock.now();
    await this.d.pages.write(folder, stringifyMain({ id, title, parentId, created: now, updated: now }, ""));
    const idx = (await this.d.index.load()) ?? (await this.d.index.rebuild());
    idx.pages[id] = { id, title, folder, parentId, updated: now, linksOut: [] };
    await this.d.index.saveAtomic(idx);
    return idx.pages[id];
  }
  async moveToTrash(id: string) { /* đọc index -> pages.moveToTrashFolder -> index xóa + trash push */ throw new Error("impl in code"); }
  async restorePage(id: string) { /* cha mất -> parentId=root (orphan), theo spec */ throw new Error("impl in code"); }
  async updateBody(id: string, body: string) { throw new Error("impl in code"); }
  async renamePage(id: string, t: string, renameFolder: boolean) { throw new Error("impl in code"); }
  async unlinkChild(parentId: string, childId: string) { throw new Error("impl in code"); }
  async emptyTrash() { throw new Error("impl in code"); }
}
// lib/pages/fs-pages.ts — adapter duy nhất được import fs/path. Route handlers wiring adapter + service.
```

> Note executor: implement đủ các method còn lại trong `PageService` (qua ports, không `fs` trực tiếp) + `fs-pages.ts` + memory-fake, rồi chạy contract test trên CẢ hai (LSP) trước commit. Không để stub khi commit.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/pages-contract.test.ts tests/store.test.ts`
Expected: PASS cả memory-fake lẫn FS adapter (sau khi implement đủ)

- [ ] **Step 5: Commit**

```bash
git add lib/pages/ports.ts lib/pages/service.ts lib/pages/fs-pages.ts lib/pages/fs-index.ts tests/pages-contract.test.ts tests/store.test.ts tests/fakes/memory-adapters.ts
git commit -m "feat: pageservice SOLID with contract tests"
```

---

### Task 5: API + left tree + shell 3 cột

**Files:**
- Create: `app/api/pages/route.ts`, `app/api/pages/[id]/route.ts`
- Create: `components/Shell.tsx`, `components/Tree.tsx`, `store/usePages.ts`
- Test: manual `curl GET /api/pages?q=ke` trả JSON từ index

**Interfaces:**
- Consumes: `PageService` qua API routes, `searchPages/treeChildren` selectors
- Produces: `GET /api/pages`, `POST /api/pages {title,parentId}`, `PATCH /api/pages/[id]`, `DELETE /api/pages/[id]`, `<Tree pages onSelect/>`

- [ ] **Step 1: Write failing check** — `curl localhost:3000/api/pages` 404.
- [ ] **Step 2: Implement routes (composition root)** — mỗi route wiring FS adapters + `new PageService(deps)` với `ROOT=process.env.MIZE_ROOT ?? cwd/data`, gọi service, trả `{pages, trash}`. Không `fs` trực tiếp trong handler ngoài wiring.
- [ ] **Step 3: Implement Tree** — render đệ quy từ `parentId`, indent cùng cấp, context menu Tạo con/Đổi tên/Xóa, Trash group cuối, search input gọi `?q=`.
- [ ] **Step 4: Verify** — `npm run dev`, tạo 3 page lồng nhau, reload vẫn hiện cây, search không dấu ra kết quả.
- [ ] **Step 5: Commit** — `git commit -m "feat: pages api and tree"`

---

### Task 6: Main editor BlockNote + /page

**Files:**
- Create: `components/Editor.tsx`
- Modify: `components/Shell.tsx`
- Test: `playwright` gõ `/page Tên mới` tạo folder con + dòng `[[page:id|Tên mới]]` trong `main.md`.

**Interfaces:**
- Consumes: `GET/PATCH /api/pages/[id]`
- Produces: `<Editor pageId/>` với title input, slash-menu, autosave 800ms, block `page` render card + click navigate.

- [ ] **Step 1: Failing** — mở page trắng, chưa có slash `/page`.
- [ ] **Step 2: Implement** — BlockNote `blocks: paragraph/heading/bullet/todo/toggle/table/code/quote/image/divider + custom pageCard`; `pageCard ↔ [[page:id|title]]` khi load/save; title input riêng update frontmatter.
- [ ] **Step 3: Verify** — tạo `/page Designer` trong Tuyển dụng, check disk có `pages/designer_<id>/main.md` với `parentId` đúng; xóa block chỉ unlink.
- [ ] **Step 4: Commit** — `git commit -m "feat: blocknote editor with page blocks"`

---

### Task 7: assets/ per-page + serve

**Files:**
- Create: `lib/media/ports.ts`, `lib/media/fs-media.ts`, `app/api/media/[...path]/route.ts`
- Test: `tests/media.test.ts` — filename unicode -> safe, serve trả đúng content-type.

**Interfaces:**
- Consumes: `MediaStore` port (DIP: editor/service gọi interface, FS impl riêng)
- Produces: `saveMedia(pageId, file)=>./assets/...`, `GET /api/media/[pageId]/assets/x.png`

- [ ] **Step 1: Failing test** — `saveMedia("Kế hoạch Q4 🌅.png")` chưa safe.
- [ ] **Step 2: Implement** — copy vào `pages/<folder>/assets/{ts}-{rand}-{slug}.ext`, markdown `![alt](./assets/...)`, route đọc disk + `content-type`, chặn `..`, giới hạn 20MB.
- [ ] **Step 3: Verify** — paste ảnh vào editor, reload còn ảnh, xóa page move cả `assets/` vào trash.
- [ ] **Step 4: Commit** — `git commit -m "feat: per-page media assets"`

---

### Task 8: Right AI chat + tools

**Files:**
- Create: `components/Chat.tsx`, `app/api/ai/chat/route.ts`, `lib/ai/tools.ts`
- Test: tool `createSubPage` trên tmp root tạo đúng folder + index.

**Interfaces:**
- Consumes: `PageService` qua ports + index selectors + currentPage body (ISP: read-tools chỉ depend `PageReader`, write-tools mới depend service đầy đủ)
- Produces: tools `getPage, searchPages, updateContent, createSubPage, renamePage, moveToTrash, restorePage` (destructive cần `confirm:true`), chat collapse bên phải.

- [ ] **Step 1: Failing** — chat chưa có context, tool gọi lỗi.
- [ ] **Step 2: Implement** — AI SDK `tool()` wrapper gọi `PageService` qua ports, system prompt kèm cây thu gọn + `main.md` hiện tại, update đi qua cùng autosave path, preview diff trước apply xóa.
- [ ] **Step 3: Verify** — prompt "tạo page con Designer dưới Tuyển dụng + viết 3 todo" tạo đúng folder và content; "xóa page X" yêu cầu confirm.
- [ ] **Step 4: Commit** — `git commit -m "feat: ai chat tools"`

---

### Task 9: Orphan + trash UX + polish

**Files:**
- Modify: `components/Tree.tsx`, `components/Editor.tsx`
- Test: unlink rồi restore khi cha mất -> về root + badge Orphan.

- [ ] **Step 1: Failing** — orphan hiện sai chỗ, restore crash khi cha mất.
- [ ] **Step 2: Implement** — group Orphan ở root, banner "cha đã xóa", nút Restore/Empty trash, empty-trash confirm 2 bước.
- [ ] **Step 3: Verify** — full flow: tạo cha-con-cháu, xóa giữa, check con thành orphan, restore cha rồi gán lại, empty trash xóa hẳn disk.
- [ ] **Step 4: Commit** — `git commit -m "feat: orphan trash polish"`

## Self-Review

- Spec coverage: flat folder + frontmatter (T1-2,4), index search/tree (T3,5), /page block (T6), assets (T7), AI both edit+manage (T8), trash/orphan (T4,9). Đủ.
- Placeholder scan: không còn TODO/stub — Task 4 yêu cầu executor implement đủ service methods + adapters + contract test cả memory lẫn FS trước commit.
- Type consistency: `id/folder/parentId/linksOut` xuyên suốt T1→T8; `[[page:id|title]]` là contract duy nhất giữa editor và service; service nhận deps qua constructor, không nhận root rời rạc.
- Review Focus: mỗi dòng đã có test/task sở hữu (accent-search T3, unlink T4/T6, restore-mất-cha T9, media unicode T7, AI race T8 confirm+preview).
