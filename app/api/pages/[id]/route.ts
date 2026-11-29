import { NextResponse } from "next/server";
import { getIndexView, getPageDetail, getService } from "@/lib/pages/server";

function isPageNotFound(e: unknown): boolean {
  return e instanceof Error && e.message.startsWith("page not found");
}

function isTrashMissing(e: unknown): boolean {
  return (
    e instanceof Error &&
    (e.message.startsWith("trash entry not found") || e.message.startsWith("trash data missing"))
  );
}

function isParentNotFound(e: unknown): boolean {
  return e instanceof Error && e.message.startsWith("parent not found");
}

function isInvalidParent(e: unknown): boolean {
  return e instanceof Error && e.message.startsWith("invalid parent");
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

// PATCH /api/pages/[id] {title?, body?, parentId?, unlinkChildId?, renameFolder?}
// → 200 PageMeta (the page itself, or the parent after an unlink);
// 404 unknown id (or unknown parentId). Title change does NOT rename the
// folder unless renameFolder === true. Empty patch → 400.
//
// R-T6-unlink-api: {unlinkChildId} calls service.unlinkChild(parentId=id,
// childId) — the server strips the link line(s) and orphans the child to
// root. The client must NOT strip text itself (avoids racing linksOut).
// When body/title are sent together with unlinkChildId they are applied
// first, then the unlink, in a single request.
// R-T9-orphan-ui: {parentId} calls ONLY service.reparent — nothing else
// changes (body/linksOut untouched).
export async function PATCH(req: Request, { params }: { params: { id: string } }) {
  try {
    const body: unknown = await req.json().catch(() => null);
    const title = (body as { title?: unknown } | null)?.title;
    const text = (body as { body?: unknown } | null)?.body;
    const parentId = (body as { parentId?: unknown } | null)?.parentId;
    const unlinkChildId = (body as { unlinkChildId?: unknown } | null)?.unlinkChildId;
    const renameFolder = (body as { renameFolder?: unknown } | null)?.renameFolder;
    const icon = (body as { icon?: unknown } | null)?.icon;
    const noSync = (body as { noSync?: unknown } | null)?.noSync;
    if (
      title === undefined &&
      text === undefined &&
      parentId === undefined &&
      unlinkChildId === undefined &&
      icon === undefined &&
      noSync === undefined
    ) {
      return NextResponse.json(
        { error: "nothing to update: provide title, body, parentId, icon, noSync, and/or unlinkChildId" },
        { status: 400 }
      );
    }
    if (title !== undefined && (typeof title !== "string" || !title.trim())) {
      return NextResponse.json({ error: "title must be a non-empty string" }, { status: 400 });
    }
    if (text !== undefined && typeof text !== "string") {
      return NextResponse.json({ error: "body must be a string" }, { status: 400 });
    }
    if (parentId !== undefined && (typeof parentId !== "string" || !parentId)) {
      return NextResponse.json({ error: "parentId must be a non-empty string" }, { status: 400 });
    }
    if (unlinkChildId !== undefined && (typeof unlinkChildId !== "string" || !unlinkChildId)) {
      return NextResponse.json({ error: "unlinkChildId must be a non-empty string" }, { status: 400 });
    }
    if (icon !== undefined && icon !== null && typeof icon !== "string") {
      return NextResponse.json({ error: "icon must be a string or null" }, { status: 400 });
    }
    if (noSync !== undefined && typeof noSync !== "boolean") {
      return NextResponse.json({ error: "noSync must be a boolean" }, { status: 400 });
    }
    const svc = getService();
    let meta = null;
    if (title !== undefined) meta = await svc.renamePage(params.id, title, renameFolder === true);
    if (icon !== undefined) meta = await svc.setIcon(params.id, icon);
    if (noSync !== undefined) meta = await svc.setNoSync(params.id, noSync);
    if (text !== undefined) meta = await svc.updateBody(params.id, text);
    if (parentId !== undefined) meta = await svc.reparent(params.id, parentId);
    if (unlinkChildId !== undefined) {
      await svc.unlinkChild(params.id, unlinkChildId);
      const view = await getIndexView();
      meta = view.pages.find((p) => p.id === params.id) ?? null;
    }
    return NextResponse.json(meta);
  } catch (e) {
    if (isPageNotFound(e) || isParentNotFound(e))
      return NextResponse.json({ error: (e as Error).message }, { status: 404 });
    if (isInvalidParent(e)) return NextResponse.json({ error: (e as Error).message }, { status: 400 });
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

// DELETE /api/pages/[id] → 200 TrashEntry (moveToTrash); 404 unknown id.
// R-T9-apis: DELETE /api/pages/[id]?permanent=true → 200 {deleted: id}
// (deletes the trash folder from disk + removes the trash record, NEVER via
// moveToTrash); 404 when the trash entry/data is missing. No empty-trash
// route — the client DELETEs permanent per entry.
export async function DELETE(req: Request, { params }: { params: { id: string } }) {
  try {
    const permanent = new URL(req.url).searchParams.get("permanent") === "true";
    if (permanent) {
      const deleted = await getService().deletePermanently(params.id);
      return NextResponse.json({ deleted });
    }
    const entry = await getService().moveToTrash(params.id);
    return NextResponse.json(entry);
  } catch (e) {
    if (isPageNotFound(e) || isTrashMissing(e))
      return NextResponse.json({ error: (e as Error).message }, { status: 404 });
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
