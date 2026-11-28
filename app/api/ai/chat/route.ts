// app/api/ai/chat/route.ts — streaming AI chat.
//
// BYOK: OpenAI-compatible endpoint, configured in settings.json
// (ai.apiKey / ai.baseUrl / ai.model, edited in the Settings dialog).
// Without a key the route answers 503 and the Chat UI shows a guide banner.
// Wiring only: all page logic lives in lib/ai/tools.ts (pure, tested without
// any LLM call). Multi-step tool use via maxSteps.

import { NextResponse } from "next/server";
import { createOpenAI } from "@ai-sdk/openai";
import { streamText, tool, type UIMessage } from "ai";
import { z } from "zod";
import { resolveAi } from "@/lib/settings";
import { sanitizeMessagesAttachments } from "@/lib/ai/attachments";
import {
  buildContextBlock,
  buildOpenCodeHeaders,
  buildStaticSystemPrompt,
  buildTreeSnapshot,
  createAiTools,
  injectContextIntoMessages,
  toModelError,
  truncateBody,
} from "@/lib/ai/tools";
import { getIndexView, getPageDetail, getToolDeps } from "@/lib/pages/server";

export const dynamic = "force-dynamic";

const MAX_STEPS = 5;
const DEFAULT_MODEL = "gpt-4o-mini";

// Key status for the Chat UI banner (no LLM involved).
export async function GET() {
  return NextResponse.json({ hasKey: Boolean(resolveAi().apiKey) });
}

export async function POST(req: Request) {
  try {
    const { apiKey, baseUrl, model } = resolveAi();
    if (!apiKey) {
      return NextResponse.json(
        { error: "missing API key — thêm trong Cài đặt (⚙)" },
        { status: 503 }
      );
    }
    const body: unknown = await req.json().catch(() => null);
    const messages = (body as { messages?: unknown } | null)?.messages;
    if (!Array.isArray(messages) || messages.length === 0) {
      return NextResponse.json({ error: "messages are required" }, { status: 400 });
    }
    const rawPageId = (body as { pageId?: unknown } | null)?.pageId;
    const pageId = rawPageId === undefined || rawPageId === null ? null : String(rawPageId);
    const includeTree = (body as { includeTree?: unknown } | null)?.includeTree !== false;
    const sessionId = (body as { sessionId?: unknown } | null)?.sessionId;

    const detail = pageId ? await getPageDetail(pageId) : null;
    if (pageId && !detail) {
      return NextResponse.json({ error: `page not found: ${pageId}` }, { status: 404 });
    }
    const view = await getIndexView();
    const tree = buildTreeSnapshot(includeTree ? view.pages : []);
    const system = buildStaticSystemPrompt();
    const contextBlock = buildContextBlock({
      tree,
      current: detail
        ? { meta: detail.meta, body: truncateBody(detail.body) }
        : null,
      trashCount: view.trash.length,
    });
    const sanitizedMessages = sanitizeMessagesAttachments(messages as UIMessage[]);
    const promptMessages = injectContextIntoMessages(sanitizedMessages, contextBlock);

    const baseURL = baseUrl || undefined;
    const openCodeHeaders = buildOpenCodeHeaders(baseURL, sessionId, pageId);
    const provider = baseURL
      ? createOpenAI({ apiKey, baseURL, compatibility: "compatible", headers: openCodeHeaders })
      : createOpenAI({ apiKey });
    const modelName = model || DEFAULT_MODEL;
    const tools = createAiTools(getToolDeps());

    const result = streamText({
      model: provider(modelName),
      system,
      messages: promptMessages,
      maxSteps: MAX_STEPS,
      tools: {
        getPage: tool({
          description: "Đọc một trang: trả về {meta, body} (body là nội dung main.md). Dùng trước khi sửa trang.",
          parameters: z.object({ id: z.string().describe("ID trang cần đọc") }),
          execute: async (args) => {
            try {
              return await tools.getPage(args);
            } catch (e) {
              return toModelError(e);
            }
          },
        }),
        searchPages: tool({
          description: "Tìm trang theo tiêu đề (không phân biệt dấu/hoa-thường). Dùng thay vì đoán id.",
          parameters: z.object({ q: z.string().describe("Từ khóa tìm kiếm") }),
          execute: async (args) => {
            try {
              return await tools.searchPages(args);
            } catch (e) {
              return toModelError(e);
            }
          },
        }),
        searchContent: tool({
          description: "Tìm kiếm toàn văn trên cả tiêu đề và nội dung các trang (không phân biệt dấu), trả về đoạn trích snippet.",
          parameters: z.object({ q: z.string().describe("Từ khóa cần tìm trong nội dung") }),
          execute: async (args) => {
            try {
              return await tools.searchContent(args);
            } catch (e) {
              return toModelError(e);
            }
          },
        }),
        updateContent: tool({
          description:
            "Ghi toàn bộ nội dung mới cho trang. BẮT BUỘC giữ nguyên mọi dòng [[page:id|...]] đang có, trừ khi user yêu cầu gỡ rõ ràng (khi đó thêm allowDropCards:true). baseUpdated = EXACTLY giá trị updated trong ngữ cảnh; nếu lỗi stale, rebase lên currentBody rồi gọi lại.",
          parameters: z.object({
            pageId: z.string(),
            newBody: z.string().describe("Toàn bộ body mới (giữ nguyên các dòng [[page:]] trừ khi được phép gỡ)"),
            baseUpdated: z.string().describe("Giá trị updated của trang lúc đọc ngữ cảnh"),
            allowDropCards: z
              .boolean()
              .optional()
              .describe("Chỉ true khi user yêu cầu gỡ thẻ rõ ràng hoặc sau unlink/xóa cùng lượt"),
          }),
          execute: async (args) => {
            try {
              return await tools.updateContent(args);
            } catch (e) {
              return toModelError(e);
            }
          },
        }),
        createSubPage: tool({
          description:
            "Tạo trang con (folder + index). KHÔNG tự chèn dòng [[page:]] vào trang cha — client tự chèn sau khi tool 200.",
          parameters: z.object({
            parentId: z.string().describe('ID trang cha ("root" nếu tạo ở gốc)'),
            title: z.string().describe("Tiêu đề trang con"),
          }),
          execute: async (args) => {
            try {
              return await tools.createSubPage(args);
            } catch (e) {
              return toModelError(e);
            }
          },
        }),
        renamePage: tool({
          description:
            "Đổi tiêu đề trang (giữ folder). renameFolder=true đổi cả folder — destructive, lần đầu gọi KHÔNG kèm confirm để lấy preview, chờ user xác nhận rồi gọi lại với confirm:true.",
          parameters: z.object({
            id: z.string(),
            title: z.string().describe("Tiêu đề mới"),
            renameFolder: z.boolean().optional(),
            confirm: z.boolean().optional(),
          }),
          execute: async (args) => {
            try {
              return await tools.renamePage(args);
            } catch (e) {
              return toModelError(e);
            }
          },
        }),
        movePage: tool({
          description:
            "Di chuyển trang sang trang cha mới (hoặc \"root\"). Thay đổi cấu trúc — lần đầu gọi KHÔNG kèm confirm để lấy preview {needsConfirm:true}; chờ user xác nhận rồi gọi lại với confirm:true.",
          parameters: z.object({
            id: z.string().describe("ID trang cần di chuyển"),
            newParentId: z.string().describe('ID trang cha mới hoặc "root"'),
            confirm: z.boolean().optional(),
          }),
          execute: async (args) => {
            try {
              return await tools.movePage(args);
            } catch (e) {
              return toModelError(e);
            }
          },
        }),
        moveToTrash: tool({
          description:
            "Xóa trang vào thùng rác — destructive. Lần đầu gọi KHÔNG kèm confirm để lấy preview {needsConfirm:true}; trình bày cho user và CHỜ xác nhận; khi user xác nhận, gọi lại với confirm:true.",
          parameters: z.object({ id: z.string(), confirm: z.boolean().optional() }),
          execute: async (args) => {
            try {
              return await tools.moveToTrash(args);
            } catch (e) {
              return toModelError(e);
            }
          },
        }),
        restorePage: tool({
          description: "Khôi phục trang từ thùng rác (undo an toàn, không cần confirm).",
          parameters: z.object({ id: z.string() }),
          execute: async (args) => {
            try {
              return await tools.restorePage(args);
            } catch (e) {
              return toModelError(e);
            }
          },
        }),
      },
    });
    return result.toDataStreamResponse();
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "chat failed" }, { status: 500 });
  }
}
