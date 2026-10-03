import { NextResponse } from "next/server";
import { getIndexView, getPageDetail, getService } from "@/lib/pages/server";

function isPageNotFound(e: unknown): boolean {
  return e instanceof Error && e.message.startsWith("page not found");
}

// R-T6-getbyid: GET /api/pages/[id] → 200 {meta, body}; 404 unknown id.
export async function GET(_req: Request, { params }: { params: { id: string } }) {
  try {
    const detail = await getPageDetail(params.id);
    if (!detail) return NextResponse.json({ error: `page not found: ${params.id}` }, { status: 404 });
    return NextResponse.json(detail);
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

// PATCH /api/pages/[id] {title?, body?, unlinkChildId?, renameFolder?}
// → 200 PageMeta (the page itself, or the parent after an unlink);
// 404 unknown id. Title change does NOT rename the folder unless
// renameFolder === true. Empty patch → 400.
//
// R-T6-unlink-api: {unlinkChildId} calls service.unlinkChild(parentId=id,
// childId) — the server strips the link line(s) and orphans the child to
// root. The client must NOT strip text itself (avoids racing linksOut).
// When body/title are sent together with unlinkChildId they are applied
// first, then the unlink, in a single request.
export async function PATCH(req: Request, { params }: { params: { id: string } }) {
  try {
    const body: unknown = await req.json().catch(() => null);
    const title = (body as { title?: unknown } | null)?.title;
    const text = (body as { body?: unknown } | null)?.body;
    const unlinkChildId = (body as { unlinkChildId?: unknown } | null)?.unlinkChildId;
    const renameFolder = (body as { renameFolder?: unknown } | null)?.renameFolder;
    if (title === undefined && text === undefined && unlinkChildId === undefined) {
      return NextResponse.json({ error: "nothing to update: provide title, body, and/or unlinkChildId" }, { status: 400 });
    }
    if (title !== undefined && (typeof title !== "string" || !title.trim())) {
      return NextResponse.json({ error: "title must be a non-empty string" }, { status: 400 });
    }
    if (text !== undefined && typeof text !== "string") {
      return NextResponse.json({ error: "body must be a string" }, { status: 400 });
    }
    if (unlinkChildId !== undefined && (typeof unlinkChildId !== "string" || !unlinkChildId)) {
      return NextResponse.json({ error: "unlinkChildId must be a non-empty string" }, { status: 400 });
    }
    const svc = getService();
    let meta = null;
    if (title !== undefined) meta = await svc.renamePage(params.id, title, renameFolder === true);
    if (text !== undefined) meta = await svc.updateBody(params.id, text);
    if (unlinkChildId !== undefined) {
      await svc.unlinkChild(params.id, unlinkChildId);
      const view = await getIndexView();
      meta = view.pages.find((p) => p.id === params.id) ?? null;
    }
    return NextResponse.json(meta);
  } catch (e) {
    if (isPageNotFound(e)) return NextResponse.json({ error: (e as Error).message }, { status: 404 });
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

// DELETE /api/pages/[id] → 200 TrashEntry (moveToTrash); 404 unknown id.
// No permanent delete, no restore in this task (T9).
export async function DELETE(_req: Request, { params }: { params: { id: string } }) {
  try {
    const entry = await getService().moveToTrash(params.id);
    return NextResponse.json(entry);
  } catch (e) {
    if (isPageNotFound(e)) return NextResponse.json({ error: (e as Error).message }, { status: 404 });
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
