import { computeLineDiff, diffStats } from "@/lib/pages/diff";
import type {
  DocumentRenderRequest,
  DocumentRenderResponse,
  NormalizedCrop,
  TaskItem,
  TaskRepeat,
  TaskStatus,
} from "@/src/client/MizeClient";
import { extractLinks, foldVi } from "../domain/text";
import type { WebMediaManager } from "../media";
import type { WorkspaceStore } from "../storage/workspaceStore";
import { extractPageImageRefs } from "./prompt";
import { WEB_AI_TOOL_DEFINITIONS } from "./toolSchemas";
import { optimizeImageForVision, VISION_DOC_MAX_DIM, VISION_MAX_DIM } from "./vision";

export { WEB_AI_TOOL_DEFINITIONS };

export interface WebToolContext {
  store: WorkspaceStore;
  media: WebMediaManager;
  reviewEditsBeforeApply: boolean;
  requestPdfRender?: (req: DocumentRenderRequest) => Promise<DocumentRenderResponse>;
}

export interface WebToolOutput {
  result: unknown;
  injectedImages?: Array<{ label: string; dataUrl: string }>;
}

function asStr(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function asBool(v: unknown): boolean {
  return v === true;
}

function isConfirmed(args: Record<string, unknown>): boolean {
  return args.confirm === true || args.confirmed === true;
}

function asNum(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function asCrop(v: unknown): NormalizedCrop | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  if (
    typeof o.x === "number" &&
    typeof o.y === "number" &&
    typeof o.width === "number" &&
    typeof o.height === "number"
  ) {
    return { x: o.x, y: o.y, width: o.width, height: o.height };
  }
  return undefined;
}

function localTodayYmd(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

async function resolvePageTitle(store: WorkspaceStore, pageId?: string | null): Promise<string | undefined> {
  if (!pageId || pageId === "root") return undefined;
  try {
    const idx = await store.listPages();
    return idx.pages.find((p) => p.id === pageId)?.title;
  } catch {
    return undefined;
  }
}

function extractAssetBasename(relPath: string, fallback: string): string {
  const cleaned = relPath.replace(/\\/g, "/");
  const last = cleaned.split("/").pop();
  return last && last.trim() ? last.trim() : fallback;
}

export async function executeWebTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: WebToolContext
): Promise<WebToolOutput> {
  try {
    switch (toolName) {
      case "getPage": {
        const id = asStr(args.id);
        return { result: await ctx.store.getPage(id) };
      }
      case "searchPages": {
        const q = asStr(args.q);
        const res = await ctx.store.listPages(q);
        return { result: { pages: res.pages.slice(0, 30) } };
      }
      case "searchContent": {
        return { result: await ctx.store.searchContent(asStr(args.q)) };
      }
      case "updateContent": {
        const pageId = asStr(args.pageId);
        if (!pageId) {
          return { result: { error: "updateContent: pageId is required" } };
        }
        const hasBody = typeof args.newBody === "string" || typeof args.content === "string";
        if (!hasBody) {
          return { result: { error: "updateContent: newBody must be a string" } };
        }
        const newBody = typeof args.newBody === "string" ? args.newBody : (args.content as string);
        const baseUpdated = asStr(args.baseUpdated);
        if (!baseUpdated) {
          return {
            result: {
              error: "updateContent: baseUpdated is required (pass the page updated from context)",
            },
          };
        }
        const allowDropCards = asBool(args.allowDropCards);
        const allowDropAssets = asBool(args.allowDropAssets);

        const cur = await ctx.store.getPage(pageId);
        if (baseUpdated !== cur.meta.updated) {
          return {
            result: {
              error: "stale",
              message:
                "Trang đã thay đổi sau lần đọc trước (stale baseUpdated). Hãy rebase lên currentBody rồi gọi lại.",
              currentUpdated: cur.meta.updated,
              currentBody: cur.body,
            },
          };
        }

        if (!allowDropCards) {
          const prevCards = extractLinks(cur.body);
          const nextIds = new Set(extractLinks(newBody).map((l) => l.id));
          const dropped = prevCards.filter((c) => !nextIds.has(c.id));
          if (dropped.length > 0) {
            return {
              result: {
                error: `Nội dung mới làm mất thẻ trang con [[page:${dropped[0].id}|${dropped[0].title}]]. Giữ nguyên thẻ hoặc đặt allowDropCards=true nếu người dùng yêu cầu gỡ.`,
                missingCards: dropped,
              },
            };
          }
        }

        if (!allowDropAssets) {
          const prevAssets = extractPageImageRefs(cur.body);
          const nextAssetNames = new Set(extractPageImageRefs(newBody).map((a) => a.fileName));
          const droppedAssets = prevAssets
            .filter((a) => !nextAssetNames.has(a.fileName))
            .map((a) => a.relPath);
          if (droppedAssets.length > 0) {
            return {
              result: {
                error: "would drop page assets",
                droppedAssets,
                message: `Nội dung mới làm mất ảnh nhúng (${droppedAssets.join(", ")}). Giữ nguyên ảnh ./assets/... hoặc đặt allowDropAssets=true nếu người dùng yêu cầu gỡ/xóa ảnh.`,
              },
            };
          }
        }

        if (ctx.reviewEditsBeforeApply) {
          const diff = computeLineDiff(cur.body, newBody);
          return {
            result: {
              proposal: true,
              kind: "contentDiff",
              pageId,
              title: cur.meta.title,
              baseUpdated: cur.meta.updated,
              prevBody: cur.body,
              newBody,
              allowDropCards,
              allowDropAssets,
              diff,
              stats: diffStats(diff),
            },
          };
        }

        const meta = await ctx.store.updatePage(pageId, { body: newBody });
        return {
          result: {
            meta,
            pageId,
            title: meta.title,
            body: newBody,
            prevBody: cur.body,
          },
        };
      }
      case "createSubPage": {
        const title = asStr(args.title);
        if (!title) {
          return { result: { error: "createSubPage: title is required" } };
        }
        const parentId = asStr(args.parentId) || "root";
        if (parentId !== "root") {
          const idx = await ctx.store.listPages();
          const parent = idx.pages.find((p) => p.id === parentId);
          if (!parent) {
            return { result: { error: `parent not found: ${parentId}` } };
          }
          if (parent.isTemplate) {
            return { result: { error: `cannot nest page under template: ${parentId}` } };
          }
        }
        const body = typeof args.body === "string" ? args.body : "";
        const created = await ctx.store.createPage(title, parentId);
        const meta = body ? await ctx.store.updatePage(created.id, { body }) : created;
        return { result: meta };
      }
      case "renamePage": {
        const id = asStr(args.id);
        const title = asStr(args.title);
        const renameFolder = asBool(args.renameFolder);
        const cur = await ctx.store.getPage(id);
        const curFolder = ctx.store.getPageFolderSync(id);
        if (renameFolder && !isConfirmed(args)) {
          return {
            result: {
              needsConfirm: true,
              preview: {
                id,
                title: cur.meta.title,
                newTitle: title,
                folder: curFolder,
                renameFolder: true,
              },
            },
          };
        }
        const meta = await ctx.store.updatePage(id, {
          title,
          renameFolder,
        });
        return {
          result: {
            ...meta,
            prevTitle: cur.meta.title,
            ...(curFolder ? { prevFolder: curFolder } : {}),
            renameFolder,
          },
        };
      }
      case "movePage": {
        const id = asStr(args.id);
        const newParentId = asStr(args.newParentId) || asStr(args.parentId) || "root";
        const cur = await ctx.store.getPage(id);
        const toParentTitle =
          newParentId === "root"
            ? "Gốc"
            : (await resolvePageTitle(ctx.store, newParentId)) ?? newParentId;
        if (!isConfirmed(args)) {
          return {
            result: {
              needsConfirm: true,
              preview: {
                id,
                title: cur.meta.title,
                fromParentId: cur.meta.parentId,
                toParentId: newParentId,
                toParentTitle,
              },
            },
          };
        }
        const meta = await ctx.store.updatePage(id, { parentId: newParentId });
        return {
          result: {
            ...meta,
            prevParentId: cur.meta.parentId,
          },
        };
      }
      case "moveToTrash": {
        const id = asStr(args.id);
        if (!isConfirmed(args)) {
          const cur = await ctx.store.getPage(id);
          return {
            result: {
              needsConfirm: true,
              preview: {
                id,
                title: cur.meta.title,
                parentId: cur.meta.parentId,
              },
            },
          };
        }
        return { result: await ctx.store.deletePage(id, false) };
      }
      case "restorePage": {
        return { result: await ctx.store.restorePage(asStr(args.id)) };
      }
      case "listTemplates": {
        const includeBody = asBool(args.includeBody);
        const rawBuiltins = await ctx.store.listTemplates();
        const builtin = rawBuiltins.map((t) => ({
          kind: "builtin" as const,
          id: t.id,
          name: t.name,
          tagline: t.tagline,
          defaultTitle: t.defaultTitle,
          icon: t.icon,
          ...(includeBody ? { body: t.body } : {}),
        }));
        const idx = await ctx.store.listPages();
        const customPages = idx.pages
          .filter((p) => p.isTemplate)
          .sort((a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase()));
        const custom = await Promise.all(
          customPages.map(async (p) => {
            let body: string | undefined;
            if (includeBody) {
              try {
                body = (await ctx.store.getPage(p.id)).body;
              } catch {
                body = "";
              }
            }
            return {
              kind: "custom" as const,
              id: p.id,
              title: p.title,
              icon: p.icon,
              updated: p.updated,
              ...(includeBody ? { body: body ?? "" } : {}),
            };
          })
        );
        return {
          result: {
            builtin,
            custom,
            total: builtin.length + custom.length,
            builtinCount: builtin.length,
            customCount: custom.length,
          },
        };
      }
      case "createPageFromTemplate": {
        const templateId = asStr(args.templateId);
        if (!templateId) {
          return { result: { error: "createPageFromTemplate: templateId is required" } };
        }
        const rawKind = typeof args.kind === "string" ? args.kind.trim() : "";
        let kind: "builtin" | "custom";
        if (!rawKind) {
          const builtins = await ctx.store.listTemplates();
          kind = builtins.some((t) => t.id === templateId) ? "builtin" : "custom";
        } else if (rawKind === "builtin" || rawKind === "custom") {
          kind = rawKind;
        } else {
          return {
            result: {
              error: `createPageFromTemplate: invalid kind '${rawKind}' (expected 'builtin' or 'custom')`,
            },
          };
        }
        const parentId = asStr(args.parentId) || "root";
        if (parentId !== "root") {
          const idx = await ctx.store.listPages();
          const parent = idx.pages.find((p) => p.id === parentId);
          if (!parent) {
            return { result: { error: `parent not found: ${parentId}` } };
          }
          if (parent.isTemplate) {
            return { result: { error: `cannot nest page under template: ${parentId}` } };
          }
        }
        const meta = await ctx.store.createPageFromTemplate({
          kind,
          templateId,
          parentId,
          title: asStr(args.title) || undefined,
          localDate: localTodayYmd(),
        });
        return { result: meta };
      }
      case "savePageAsTemplate": {
        return { result: await ctx.store.savePageAsTemplate(asStr(args.pageId)) };
      }
      case "listPageImages": {
        const pageId = asStr(args.pageId);
        const images = await ctx.media.listPageAssets(pageId);
        return { result: { pageId, count: images.length, images } };
      }
      case "readPageImage": {
        const pageId = asStr(args.pageId);
        const assetName = asStr(args.assetName) || asStr(args.fileName);
        const asset = await ctx.media.readAssetBytes(pageId, assetName);
        if (!asset) return { result: { error: `Không tìm thấy ảnh ${assetName}` } };
        const dataUrl = await optimizeImageForVision(asset.bytes, asset.mime, VISION_MAX_DIM);
        if (!dataUrl) return { result: { error: "Không xử lý được ảnh cho vision." } };
        return {
          result: { pageId, fileName: assetName, mime: asset.mime, sizeBytes: asset.bytes.byteLength },
          injectedImages: [{ label: `Ảnh ${assetName}`, dataUrl }],
        };
      }
      case "searchDocument": {
        const fileId = asStr(args.fileId);
        const needle = foldVi(asStr(args.query));
        const rec = await ctx.store.getCachedDocumentRecord(fileId);
        if (!rec) return { result: { error: `Không tìm thấy tài liệu cache: ${fileId}` } };
        const matches = rec.pages
          .filter((p) => foldVi(p.text).includes(needle))
          .slice(0, 15)
          .map((p) => ({ page: p.page, label: p.label, excerpt: p.text.slice(0, 260) }));
        return { result: { fileId, fileName: rec.meta.fileName, matches } };
      }
      case "readDocumentPages": {
        const fileId = asStr(args.fileId);
        const from = Math.max(1, Math.floor(asNum(args.fromPage) ?? 1));
        const to = Math.max(from, Math.floor(asNum(args.toPage) ?? from + 2));
        const rec = await ctx.store.getCachedDocumentRecord(fileId);
        if (!rec) return { result: { error: `Không tìm thấy tài liệu cache: ${fileId}` } };
        const pages = rec.pages.filter((p) => p.page >= from && p.page <= to);
        return { result: { fileId, fileName: rec.meta.fileName, totalPages: rec.meta.totalPages, pages } };
      }
      case "renderDocumentPage": {
        const fileId = asStr(args.fileId);
        const page = Math.max(1, Math.floor(asNum(args.page) ?? 1));
        const rec = await ctx.store.getCachedDocumentRecord(fileId);
        if (!rec) return { result: { error: `Không tìm thấy tài liệu cache: ${fileId}` } };
        if (!ctx.requestPdfRender) {
          return { result: { error: "Trình render PDF chưa sẵn sàng." } };
        }
        const crop = asCrop(args.crop);
        const rendered = await ctx.requestPdfRender({
          requestId: `web_pdf_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          fileId,
          page,
          crop,
          showGrid: asBool(args.showGrid),
          autoTrim: asBool(args.autoTrim),
        });
        if (!rendered.ok || !rendered.bytesBase64) {
          return { result: { error: rendered.error || "Render trang PDF thất bại." } };
        }
        const mime = rendered.mime || "image/png";
        const rawBytes = Uint8Array.from(atob(rendered.bytesBase64), (c) => c.charCodeAt(0));
        const dataUrl =
          (await optimizeImageForVision(rawBytes, mime, VISION_DOC_MAX_DIM)) ??
          `data:${mime};base64,${rendered.bytesBase64}`;
        return {
          result: {
            fileId,
            fileName: rec.meta.fileName,
            page: rendered.page ?? page,
            totalPages: rendered.totalPages ?? rec.meta.totalPages,
            cropped: Boolean(crop),
            width: rendered.width,
            height: rendered.height,
          },
          injectedImages: [{ label: `${rec.meta.fileName} — trang ${page}`, dataUrl }],
        };
      }
      case "saveDocumentImageToPage": {
        const fileId = asStr(args.fileId);
        const page = Math.max(1, Math.floor(asNum(args.page) ?? 1));
        const targetPageId = asStr(args.targetPageId);
        if (!ctx.requestPdfRender) {
          return { result: { error: "Trình render PDF chưa sẵn sàng." } };
        }
        const rendered = await ctx.requestPdfRender({
          requestId: `web_save_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          fileId,
          page,
          crop: asCrop(args.crop),
          showGrid: false,
          autoTrim: args.autoTrim !== false,
        });
        if (!rendered.ok || !rendered.bytesBase64) {
          return { result: { error: rendered.error || "Không cắt được ảnh từ tài liệu." } };
        }
        const mime = rendered.mime || "image/png";
        const requestedName = asStr(args.fileName) || asStr(args.filename) || `doc-p${page}.png`;
        const saved = await ctx.media.saveMedia({
          pageId: targetPageId,
          filename: requestedName,
          mime,
          base64: rendered.bytesBase64,
        });
        const savedFileName = extractAssetBasename(saved.path, requestedName);
        const append = args.appendToPage !== false && args.appendToBody !== false;
        const alt = asStr(args.alt) || asStr(args.caption) || `Trang ${page}`;
        const cur = await ctx.store.getPage(targetPageId);
        const trimmedPrev = cur.body.replace(/\s+$/, "");
        const nextBody = trimmedPrev
          ? `${trimmedPrev}\n\n![${alt}](${saved.path})\n`
          : `![${alt}](${saved.path})\n`;
        if (append && ctx.reviewEditsBeforeApply) {
          const diff = computeLineDiff(cur.body, nextBody);
          return {
            result: {
              proposal: true,
              kind: "contentDiff",
              pageId: targetPageId,
              title: cur.meta.title,
              baseUpdated: cur.meta.updated,
              prevBody: cur.body,
              newBody: nextBody,
              fileName: savedFileName,
              relPath: saved.path,
              sourcePage: page,
              appended: false,
              width: rendered.width,
              height: rendered.height,
              diff,
              stats: diffStats(diff),
            },
          };
        }
        const meta = append ? await ctx.store.updatePage(targetPageId, { body: nextBody }) : cur.meta;
        return {
          result: {
            meta,
            pageId: targetPageId,
            title: meta.title,
            fileName: savedFileName,
            relPath: saved.path,
            sourcePage: page,
            appended: append,
            width: rendered.width,
            height: rendered.height,
            ...(append ? { body: nextBody, prevBody: cur.body } : {}),
          },
        };
      }
      case "listTasks": {
        const status = args.status === "todo" || args.status === "done" ? args.status : undefined;
        const tasks = await ctx.store.listTasks({
          status,
          pageId: asStr(args.pageId) || undefined,
          fromDate: asStr(args.fromDate) || undefined,
          toDate: asStr(args.toDate) || undefined,
        });
        return {
          result: {
            tasks,
            total: tasks.length,
            today: localTodayYmd(),
          },
        };
      }
      case "createTask": {
        const repeat =
          args.repeat === "daily" || args.repeat === "weekdays" || args.repeat === "weekly"
            ? (args.repeat as TaskRepeat)
            : undefined;
        const task = await ctx.store.createTask({
          title: asStr(args.title),
          dueDate: asStr(args.dueDate) || undefined,
          dueTime: asStr(args.dueTime) || undefined,
          reminderAt: asStr(args.reminderAt) || undefined,
          repeat,
          pageId: asStr(args.pageId) || undefined,
          notes: typeof args.notes === "string" ? args.notes : undefined,
        });
        const pageTitle = await resolvePageTitle(ctx.store, task.pageId);
        return {
          result: {
            action: "create",
            task,
            ...(pageTitle ? { pageTitle } : {}),
          },
        };
      }
      case "updateTask": {
        const id = asStr(args.id);
        const prevTask = await ctx.store.getTask(id);
        if (!prevTask) return { result: { error: `Không tìm thấy công việc: ${id}` } };
        const status =
          args.status === "todo" || args.status === "done" ? (args.status as TaskStatus) : undefined;
        const repeat =
          args.repeat === null
            ? null
            : args.repeat === "daily" || args.repeat === "weekdays" || args.repeat === "weekly"
              ? (args.repeat as TaskRepeat)
              : undefined;
        const task = await ctx.store.updateTask(id, {
          ...(args.title !== undefined ? { title: asStr(args.title) } : {}),
          ...(args.dueDate !== undefined ? { dueDate: args.dueDate === null ? null : asStr(args.dueDate) } : {}),
          ...(args.dueTime !== undefined ? { dueTime: args.dueTime === null ? null : asStr(args.dueTime) } : {}),
          ...(args.reminderAt !== undefined
            ? { reminderAt: args.reminderAt === null ? null : asStr(args.reminderAt) }
            : {}),
          ...(repeat !== undefined ? { repeat } : {}),
          ...(args.pageId !== undefined ? { pageId: args.pageId === null ? null : asStr(args.pageId) } : {}),
          ...(typeof args.notes === "string" ? { notes: args.notes } : {}),
          ...(status ? { status } : {}),
        });
        const pageTitle = await resolvePageTitle(ctx.store, task.pageId);
        return {
          result: {
            action: "update",
            task,
            prevTask,
            ...(pageTitle ? { pageTitle } : {}),
          },
        };
      }
      case "completeTask": {
        const id = asStr(args.id);
        const prevTask = await ctx.store.getTask(id);
        if (!prevTask) return { result: { error: `Không tìm thấy công việc: ${id}` } };
        const done = args.done !== false;
        const beforeIds =
          done && prevTask.status !== "done" && prevTask.repeat && prevTask.dueDate
            ? new Set((await ctx.store.listTasks()).map((t) => t.id))
            : null;
        const task = await ctx.store.toggleTask(id, done);
        let spawnedTask: TaskItem | undefined;
        if (beforeIds) {
          const after = await ctx.store.listTasks();
          spawnedTask = after.find((t) => !beforeIds.has(t.id));
        }
        const pageTitle = await resolvePageTitle(ctx.store, task.pageId);
        return {
          result: {
            action: "complete",
            done,
            task,
            prevTask,
            ...(spawnedTask ? { spawnedTask } : {}),
            ...(pageTitle ? { pageTitle } : {}),
          },
        };
      }
      case "rescheduleTasks": {
        const targetDate = asStr(args.targetDate) || asStr(args.dueDate);
        const targetTime = asStr(args.targetTime) || undefined;
        const mode =
          args.mode === "overdue" || args.mode === "today" || args.mode === "selected"
            ? args.mode
            : "selected";
        const rawIds = Array.isArray(args.taskIds)
          ? args.taskIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          : [];

        let prevTasks: TaskItem[] = [];
        if (rawIds.length > 0) {
          for (const tid of rawIds) {
            const t = await ctx.store.getTask(tid);
            if (t) prevTasks.push(t);
          }
        } else if (mode === "overdue" || mode === "today") {
          const today = localTodayYmd();
          const todos = await ctx.store.listTasks({ status: "todo" });
          prevTasks = todos.filter((t) =>
            mode === "overdue" ? Boolean(t.dueDate && t.dueDate < today) : t.dueDate === today
          );
        }

        if (!isConfirmed(args)) {
          return {
            result: {
              needsConfirm: true,
              preview: {
                mode,
                count: prevTasks.length,
                targetDate,
                ...(targetTime ? { targetTime } : {}),
                tasks: prevTasks.map((t) => ({
                  id: t.id,
                  title: t.title,
                  fromDate: t.dueDate ?? null,
                  toDate: targetDate,
                })),
              },
            },
          };
        }

        const updated: TaskItem[] = [];
        for (const t of prevTasks) {
          updated.push(
            await ctx.store.updateTask(t.id, {
              dueDate: targetDate,
              ...(targetTime !== undefined ? { dueTime: targetTime } : {}),
            })
          );
        }
        return {
          result: {
            action: "reschedule",
            count: updated.length,
            targetDate,
            ...(targetTime ? { targetTime } : {}),
            updated,
            prevTasks,
          },
        };
      }
      case "deleteTask": {
        const id = asStr(args.id);
        const cur = await ctx.store.getTask(id);
        if (!cur) return { result: { error: `Không tìm thấy công việc: ${id}` } };
        const pageTitle = await resolvePageTitle(ctx.store, cur.pageId);
        if (!isConfirmed(args)) {
          return {
            result: {
              needsConfirm: true,
              preview: {
                id: cur.id,
                title: cur.title,
                dueDate: cur.dueDate,
                dueTime: cur.dueTime,
                status: cur.status,
                pageId: cur.pageId,
                ...(pageTitle ? { pageTitle } : {}),
              },
            },
          };
        }
        const deleted = await ctx.store.deleteTask(id);
        return {
          result: {
            action: "delete",
            deleted,
            id,
            prevTask: cur,
            ...(pageTitle ? { pageTitle } : {}),
          },
        };
      }
      case "proposeTaskPlan": {
        const rawItems = Array.isArray(args.items)
          ? args.items
          : Array.isArray(args.tasks)
            ? args.tasks
            : [];
        const summary = asStr(args.summary) || asStr(args.title) || "Kế hoạch công việc đề xuất";
        const items: Array<Record<string, unknown>> = [];
        for (let i = 0; i < rawItems.length; i += 1) {
          const entry = rawItems[i];
          if (!entry || typeof entry !== "object") continue;
          const rec = entry as Record<string, unknown>;
          const op =
            rec.op === "create" || rec.op === "update" || rec.op === "complete" || rec.op === "delete"
              ? rec.op
              : "create";
          const taskId = asStr(rec.taskId) || undefined;
          const prevTask = taskId ? (await ctx.store.getTask(taskId)) ?? undefined : undefined;
          const pageId = typeof rec.pageId === "string" ? rec.pageId : prevTask?.pageId;
          const pageTitle =
            typeof rec.pageTitle === "string"
              ? rec.pageTitle
              : await resolvePageTitle(ctx.store, pageId);
          items.push({
            ...rec,
            itemId: asStr(rec.itemId) || `p_${i}`,
            op,
            ...(taskId ? { taskId } : {}),
            ...(prevTask ? { prevTask } : {}),
            ...(pageTitle ? { pageTitle } : {}),
          });
        }
        return {
          result: {
            proposal: true,
            kind: "taskPlan",
            summary,
            items,
          },
        };
      }
      default:
        return { result: { error: `Không hỗ trợ công cụ: ${toolName}` } };
    }
  } catch (err) {
    return { result: { error: err instanceof Error ? err.message : "Lỗi thực thi công cụ" } };
  }
}
