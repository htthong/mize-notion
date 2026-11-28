// lib/ai/tools.ts — pure AI tool functions (R-T8-tools).
//
// No LLM calls, no `fs/*` imports: read tools depend only on the ports
// interfaces (PageReader + IndexStore, ISP split via createReadTools);
// write tools additionally depend on the full PageService (same service the
// PATCH autosave route uses, so AI updates travel the same persistence path).
// The streaming route only wires these through AI SDK `tool()` wrappers.
//
// Guard semantics (binding rulings):
// - R-T8-merge: updateContent refuses to silently drop page-card ids
//   (compared via extractLinks) → 409 {error:"would drop page cards",
//   dropped} unless allowDropCards:true (explicit user intent, or after an
//   unlink/delete of the same turn — the system prompt teaches this).
// - R-T8-conflict: updateContent requires baseUpdated to match the live
//   index; mismatch → 409 {error:"stale", currentBody} so the model rebases.
// - R-T8-confirm: moveToTrash (+ renamePage with renameFolder:true) require
//   confirm:true; otherwise NO-OP returning {needsConfirm:true, preview} for
//   the UI confirm card. restorePage is a safe undo → no confirm.

import { extractLinks, parseMain } from "@/lib/pages/frontmatter";
import { canReparent, searchPages as searchSelector } from "@/lib/pages/selectors";
import { searchFullTextWithDeps, type FullTextHit } from "@/lib/pages/search";
import { pageFolder } from "@/lib/pages/types";
import type { IndexStore, PageReader } from "@/lib/pages/ports";
import type { PageMeta, TrashEntry } from "@/lib/pages/types";
import type { PageService } from "@/lib/pages/service";

// Exact tool set (R-T8-tools + v2 extensions).
export const TOOL_NAMES = [
  "getPage",
  "searchPages",
  "searchContent",
  "updateContent",
  "createSubPage",
  "renamePage",
  "movePage",
  "moveToTrash",
  "restorePage",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

// Guard rejection: the route wrapper converts these to model-visible
// `{error, ...payload}` JSON (status is for tests/logs, not the model).
export class ToolError extends Error {
  readonly status: number;
  readonly payload: Record<string, unknown>;

  constructor(status: number, payload: Record<string, unknown>) {
    super(String(payload.error ?? "tool error"));
    this.name = "ToolError";
    this.status = status;
    this.payload = payload;
  }
}

export function isToolError(e: unknown): e is ToolError {
  return e instanceof ToolError;
}

// Model-visible error shape for an AI SDK `tool()` execute wrapper.
export function toModelError(e: unknown): Record<string, unknown> {
  if (isToolError(e)) return { error: e.payload.error, ...e.payload };
  return { error: e instanceof Error ? e.message : "tool failed" };
}

export interface ReadToolDeps {
  pages: PageReader;
  index: IndexStore;
}

export interface WriteToolDeps extends ReadToolDeps {
  service: PageService;
}

export interface PageDetail {
  meta: { id: string; title: string; parentId: string; created: string; updated: string };
  body: string;
}

export interface NeedsConfirm {
  needsConfirm: true;
  preview: Record<string, unknown>;
}

export interface UpdateContentResult {
  meta: PageMeta;
  body: string;
  // Pre-write body so the chat client can offer Hoàn tác without
  // another read (the model also sees it; bodies are small in v1).
  prevBody: string;
}

function badArg(message: string): ToolError {
  return new ToolError(400, { error: message });
}

function notFound(e: unknown): boolean {
  return (
    e instanceof Error &&
    /^(page not found|trash entry not found|trash data missing|page file missing|folder not found|trash not found)/.test(
      e.message,
    )
  );
}

async function guard<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (isToolError(e)) throw e;
    if (notFound(e)) throw new ToolError(404, { error: (e as Error).message });
    throw new ToolError(500, { error: e instanceof Error ? e.message : "tool failed" });
  }
}

async function loadIdx(index: IndexStore) {
  return (await index.load()) ?? (await index.rebuild());
}

async function currentBody(pages: PageReader, meta: PageMeta): Promise<string> {
  const raw = await pages.read(meta.folder);
  if (raw === null) throw new ToolError(404, { error: `page file missing: ${meta.folder}` });
  return parseMain(raw).body;
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

export function createReadTools(deps: ReadToolDeps) {
  return {
    async getPage(params: { id: string }): Promise<PageDetail> {
      if (!nonEmptyString(params?.id)) throw badArg("getPage: id is required");
      const idx = await loadIdx(deps.index);
      const meta = idx.pages[params.id];
      if (!meta) throw new ToolError(404, { error: `page not found: ${params.id}` });
      const raw = await deps.pages.read(meta.folder);
      if (raw === null) throw new ToolError(404, { error: `page file missing: ${meta.folder}` });
      const { meta: fm, body } = parseMain(raw);
      return {
        meta: { id: fm.id, title: fm.title, parentId: fm.parentId, created: fm.created, updated: fm.updated },
        body,
      };
    },

    async searchPages(params: { q: string }): Promise<PageMeta[]> {
      const idx = await loadIdx(deps.index);
      return searchSelector(idx, typeof params?.q === "string" ? params.q : "");
    },

    async searchContent(params: { q: string }): Promise<FullTextHit[]> {
      const q = typeof params?.q === "string" ? params.q : "";
      if (!q.trim()) return [];
      return searchFullTextWithDeps(deps, q, 20);
    },
  };
}

export function createWriteTools(deps: WriteToolDeps) {
  return {
    async updateContent(params: {
      pageId: string;
      newBody: string;
      baseUpdated: string;
      allowDropCards?: boolean;
    }): Promise<UpdateContentResult> {
      if (!nonEmptyString(params?.pageId)) throw badArg("updateContent: pageId is required");
      if (typeof params?.newBody !== "string") throw badArg("updateContent: newBody must be a string");
      if (typeof params?.baseUpdated !== "string" || !params.baseUpdated) {
        throw badArg("updateContent: baseUpdated is required (pass the page updated from context)");
      }
      const idx = await loadIdx(deps.index);
      const meta = idx.pages[params.pageId];
      if (!meta) throw new ToolError(404, { error: `page not found: ${params.pageId}` });
      const prevBody = await currentBody(deps.pages, meta);
      // R-T8-conflict: never clobber a concurrent autosave — rebase instead.
      if (meta.updated !== params.baseUpdated) {
        throw new ToolError(409, { error: "stale", currentBody: prevBody });
      }
      // R-T8-merge: never silently drop page cards.
      const idsOf = (b: string) => extractLinks(b).map((l) => l.id);
      const next = new Set(idsOf(params.newBody));
      const dropped = Array.from(new Set(idsOf(prevBody).filter((id) => !next.has(id))));
      if (dropped.length > 0 && params.allowDropCards !== true) {
        throw new ToolError(409, { error: "would drop page cards", dropped });
      }
      const nextMeta = await guard(deps.service.updateBody(params.pageId, params.newBody));
      return { meta: nextMeta, body: params.newBody, prevBody };
    },

    // NOTE (R-T8-merge): creates folder+index ONLY. The [[page:]] card line
    // in the parent is inserted by the chat client after tool 200 (same as
    // the T6 slash-create flow) — never hand-write it here or via
    // updateContent in the same turn.
    async createSubPage(params: { parentId: string; title: string }): Promise<PageMeta> {
      if (typeof params?.parentId !== "string" || !params.parentId) throw badArg("createSubPage: parentId is required");
      if (!nonEmptyString(params?.title)) throw badArg("createSubPage: title is required");
      if (params.parentId !== "root") {
        const idx = await loadIdx(deps.index);
        if (!idx.pages[params.parentId]) {
          throw new ToolError(400, { error: `parent not found: ${params.parentId}` });
        }
      }
      return guard(deps.service.createPage(params.title.trim(), params.parentId));
    },

    async renamePage(params: {
      id: string;
      title: string;
      renameFolder?: boolean;
      confirm?: boolean;
    }): Promise<PageMeta | NeedsConfirm> {
      if (!nonEmptyString(params?.id)) throw badArg("renamePage: id is required");
      if (!nonEmptyString(params?.title)) throw badArg("renamePage: title must be a non-empty string");
      const idx = await loadIdx(deps.index);
      const meta = idx.pages[params.id];
      if (!meta) throw new ToolError(404, { error: `page not found: ${params.id}` });
      const title = params.title.trim();
      // R-T8-confirm: folder renames are destructive-ish (path change) —
      // title-only renames run immediately.
      if (params.renameFolder === true && params.confirm !== true) {
        return {
          needsConfirm: true,
          preview: {
            id: params.id,
            title,
            renameFolder: true,
            currentFolder: meta.folder,
            nextFolder: pageFolder(title, params.id),
          },
        };
      }
      return guard(deps.service.renamePage(params.id, title, params.renameFolder === true));
    },

    async movePage(params: {
      id: string;
      newParentId: string;
      confirm?: boolean;
    }): Promise<PageMeta | NeedsConfirm> {
      if (!nonEmptyString(params?.id)) throw badArg("movePage: id is required");
      if (!nonEmptyString(params?.newParentId)) throw badArg("movePage: newParentId is required");
      const idx = await loadIdx(deps.index);
      const meta = idx.pages[params.id];
      if (!meta) throw new ToolError(404, { error: `page not found: ${params.id}` });
      if (params.newParentId !== "root" && !idx.pages[params.newParentId]) {
        throw new ToolError(404, { error: `parent not found: ${params.newParentId}` });
      }
      if (!canReparent(idx.pages, params.id, params.newParentId)) {
        throw badArg(`invalid parent: cannot move ${params.id} under ${params.newParentId}`);
      }
      if (params.confirm !== true) {
        return {
          needsConfirm: true,
          preview: {
            id: params.id,
            title: meta.title,
            fromParentId: meta.parentId,
            toParentId: params.newParentId,
            toParentTitle: params.newParentId === "root" ? "root" : idx.pages[params.newParentId].title,
          },
        };
      }
      return guard(deps.service.reparent(params.id, params.newParentId));
    },

    async moveToTrash(params: { id: string; confirm?: boolean }): Promise<TrashEntry | NeedsConfirm> {
      if (!nonEmptyString(params?.id)) throw badArg("moveToTrash: id is required");
      const idx = await loadIdx(deps.index);
      const meta = idx.pages[params.id];
      if (!meta) throw new ToolError(404, { error: `page not found: ${params.id}` });
      // R-T8-confirm: destructive — return a preview card, do NOT execute.
      if (params.confirm !== true) {
        return {
          needsConfirm: true,
          preview: { id: params.id, title: meta.title, parentId: meta.parentId },
        };
      }
      return guard(deps.service.moveToTrash(params.id));
    },

    // Safe undo (restores from trash) → non-destructive, runs immediately.
    async restorePage(params: { id: string }): Promise<PageMeta> {
      if (!nonEmptyString(params?.id)) throw badArg("restorePage: id is required");
      return guard(deps.service.restorePage(params.id));
    },
  };
}

export function createAiTools(deps: WriteToolDeps) {
  return { ...createReadTools(deps), ...createWriteTools(deps) };
}

export type AiTools = ReturnType<typeof createAiTools>;

// ---------------------------------------------------------------------------
// Prompt context builders (R-T8-prompt + R-T8-budget, pure).
// ---------------------------------------------------------------------------

export const TREE_SNAPSHOT_LIMIT = 100;
export const BODY_CONTEXT_LIMIT = 8000;

export interface TreeSnapshot {
  text: string;
  entries: { id: string; title: string; parentId: string }[];
  total: number;
  truncated: boolean;
}

export function buildTreeSnapshot(pages: PageMeta[], limit: number = TREE_SNAPSHOT_LIMIT): TreeSnapshot {
  const sorted = [...pages].sort((a, b) => a.title.localeCompare(b.title, "vi"));
  const all = sorted.map((p) => ({ id: p.id, title: p.title, parentId: p.parentId }));
  const truncated = all.length > limit;
  const entries = truncated ? all.slice(0, limit) : all;
  const text =
    JSON.stringify(entries) + (truncated ? `\n…(còn ${all.length - limit} trang khác chưa liệt kê)` : "");
  return { text, entries, total: all.length, truncated };
}

export interface BodySnapshot {
  text: string;
  truncated: boolean;
}

export function truncateBody(body: string, limit: number = BODY_CONTEXT_LIMIT): BodySnapshot {
  if (body.length <= limit) return { text: body, truncated: false };
  return {
    text: body.slice(0, limit) + `\n…(nội dung dài, đã cắt ở ${limit} ký tự, còn ${body.length - limit} ký tự)`,
    truncated: true,
  };
}

export interface PromptCurrent {
  meta: { id: string; title: string; parentId: string; created: string; updated: string };
  body: BodySnapshot;
}

export function buildStaticSystemPrompt(): string {
  return `Bạn là trợ lý AI của Mize (tiếng Việt), giúp quản lý trang ghi chú dạng cây thư mục local-first.

QUY TẮC BẮT BUỘC:
1. Thao tác phá hủy/thay đổi cấu trúc cần xác nhận: moveToTrash, movePage, và renamePage khi renameFolder=true, CHỈ gọi với confirm:true sau khi user đồng ý tường minh. Lần gọi đầu (thiếu confirm) sẽ trả về {needsConfirm:true, preview} — hãy trình bày preview cho user và CHỜ họ xác nhận (user bấm "Xác nhận" trong UI rồi nhắn tiếp). Khi user nhắn xác nhận, gọi lại tool với confirm:true.
2. KHÔNG bao giờ làm mất thẻ trang con: updateContent với newBody thiếu các [[page:id|...]] đang có sẽ bị từ chối (would drop page cards). Chỉ truyền allowDropCards:true khi user yêu cầu rõ ràng việc gỡ/xóa thẻ, hoặc sau khi đã unlink/xóa trang con đó trong cùng lượt.
3. Chống đè autosave: updateContent yêu cầu baseUpdated khớp updated hiện tại. Nếu bị lỗi stale, hãy đọc currentBody trả về, rebase chỉnh sửa của bạn lên đó rồi gọi lại với baseUpdated mới.
4. Tên folder là tự động (<slug>_<shortId>), do createSubPage/service quản lý — KHÔNG bao giờ tự đặt folder. Đổi tiêu đề không đổi folder trừ khi user yêu cầu explicit (renameFolder:true + confirm).
5. Sau khi createSubPage thành công, KHÔNG tự chèn dòng [[page:id|title]] vào trang cha (client tự chèn). Chỉ thông báo kết quả.
6. Khi trả lời về nội dung đã đọc, hãy trích dẫn trang (tiêu đề + id) để user kiểm chứng.
7. Không bao giờ bịa id trang — chỉ dùng id có trong cây hoặc do tool trả về. Tìm trang bằng searchPages hoặc searchContent trước khi đoán.
8. Khi user đính kèm tệp ([TỆP ĐÍNH KÈM: ...]) hoặc hình ảnh, hãy phân tích chính xác nội dung tệp đó và nêu rõ tên tệp khi trả lời hoặc khi ghi nội dung vào trang.`;
}

export function buildContextBlock(args: {
  tree: TreeSnapshot;
  current: PromptCurrent | null;
  trashCount: number;
}): string {
  const { tree, current, trashCount } = args;
  const currentBlock = current
    ? `Trang hiện tại (ngữ cảnh chính):
- id: ${current.meta.id} | tiêu đề: ${current.meta.title} | parentId: ${current.meta.parentId}
- created: ${current.meta.created} | updated: ${current.meta.updated} (dùng EXACTLY giá trị này cho baseUpdated khi gọi updateContent)
- nội dung main.md:
${current.body.text}`
    : `Không có trang hiện tại nào được mở (chỉ dùng cây trang bên dưới).`;
  return `NGỮ CẢNH:
Cây trang thu gọn [{id,title,parentId}] (tối đa ${TREE_SNAPSHOT_LIMIT}${tree.truncated ? `, đã cắt bớt` : ``}, tổng ${tree.total} trang):
${tree.text}

${currentBlock}

Số trang trong thùng rác: ${trashCount}.`;
}

export function buildSystemPrompt(args: {
  tree: TreeSnapshot;
  current: PromptCurrent | null;
  trashCount: number;
}): string {
  return `${buildStaticSystemPrompt()}\n\n${buildContextBlock(args)}`;
}

// Keep system prompt + earlier turns immutable for prefix caching by injecting
// the live workspace/page context only into the latest user message.
export function injectContextIntoMessages<T extends { role: string; content?: unknown; parts?: unknown }>(
  messages: readonly T[],
  contextBlock: string
): T[] {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx < 0) return [...messages];

  const prefix = `[NGỮ CẢNH HIỆN TẠI]\n${contextBlock}\n[/NGỮ CẢNH HIỆN TẠI]\n\n`;
  return messages.map((m, idx) => {
    if (idx !== lastUserIdx) return m;
    const next: Record<string, unknown> = { ...m };
    if (typeof m.content === "string") {
      next.content = `${prefix}${m.content}`;
    }
    if (Array.isArray(m.parts)) {
      let prepended = false;
      const parts = m.parts.map((part) => {
        if (
          !prepended &&
          part &&
          typeof part === "object" &&
          (part as { type?: unknown }).type === "text" &&
          typeof (part as { text?: unknown }).text === "string"
        ) {
          prepended = true;
          return { ...part, text: `${prefix}${(part as { text: string }).text}` };
        }
        return part;
      });
      if (!prepended) parts.unshift({ type: "text", text: prefix.trimEnd() });
      next.parts = parts;
    }
    return next as T;
  });
}

export const CLIENT_USER_AGENT = "Mize-Notion/0.1.0";

export function isOpenCodeBaseUrl(baseUrl: string): boolean {
  return /(?:^|\/\/|\.)opencode\.ai(?:\/|:|$)/i.test(baseUrl.trim());
}

export function resolveSessionHeader(sessionId: unknown, pageId: string | null): string {
  if (typeof sessionId === "string" && sessionId.trim()) return sessionId.trim().slice(0, 128);
  return `mize-${pageId && pageId.trim() ? pageId.trim() : "global"}`;
}

export function buildOpenCodeHeaders(
  baseUrl: string | undefined,
  sessionId: unknown,
  pageId: string | null
): Record<string, string> | undefined {
  if (!baseUrl || !isOpenCodeBaseUrl(baseUrl)) return undefined;
  return {
    "x-opencode-session": resolveSessionHeader(sessionId, pageId),
    "User-Agent": CLIENT_USER_AGENT,
  };
}
