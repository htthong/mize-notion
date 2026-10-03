import { NextResponse } from "next/server";
import { getService } from "@/lib/pages/server";

function isPageNotFound(e: unknown): boolean {
  return e instanceof Error && e.message.startsWith("page not found");
}

// PATCH /api/pages/[id] {title?, body?, renameFolder?} → 200 PageMeta;
// 404 unknown id. Title change does NOT rename the folder unless
// renameFolder === true. Empty patch → 400.
export async function PATCH(req: Request, { params }: { params: { id: string } }) {
  try {
    const body: unknown = await req.json().catch(() => null);
    const title = (body as { title?: unknown } | null)?.title;
    const text = (body as { body?: unknown } | null)?.body;
    const renameFolder = (body as { renameFolder?: unknown } | null)?.renameFolder;
    if (title === undefined && text === undefined) {
      return NextResponse.json({ error: "nothing to update: provide title and/or body" }, { status: 400 });
    }
    if (title !== undefined && (typeof title !== "string" || !title.trim())) {
      return NextResponse.json({ error: "title must be a non-empty string" }, { status: 400 });
    }
    if (text !== undefined && typeof text !== "string") {
      return NextResponse.json({ error: "body must be a string" }, { status: 400 });
    }
    const svc = getService();
    let meta = null;
    if (title !== undefined) meta = await svc.renamePage(params.id, title, renameFolder === true);
    if (text !== undefined) meta = await svc.updateBody(params.id, text);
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
