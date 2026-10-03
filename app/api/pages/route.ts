import { NextResponse } from "next/server";
import { searchPages } from "@/lib/pages/selectors";
import { getIndexView, getService } from "@/lib/pages/server";
import type { IndexShape } from "@/lib/pages/types";

// GET /api/pages?q= → 200 {pages, trash}.
// q empty = all pages; q set = searchPages filter (trash always complete).
export async function GET(req: Request) {
  try {
    const q = new URL(req.url).searchParams.get("q") ?? "";
    const view = await getIndexView();
    if (!q.trim()) return NextResponse.json(view);
    const idx: IndexShape = {
      version: 1,
      updatedAt: "",
      pages: Object.fromEntries(view.pages.map((p) => [p.id, p])),
      trash: view.trash,
    };
    return NextResponse.json({ pages: searchPages(idx, q), trash: view.trash });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

// POST /api/pages {title, parentId} → 201 PageMeta;
// 400 when title/parentId missing or parentId unknown (except "root").
export async function POST(req: Request) {
  try {
    const body: unknown = await req.json().catch(() => null);
    const title = (body as { title?: unknown } | null)?.title;
    const parentId = (body as { parentId?: unknown } | null)?.parentId;
    if (typeof title !== "string" || !title.trim() || typeof parentId !== "string" || !parentId) {
      return NextResponse.json({ error: "title and parentId are required" }, { status: 400 });
    }
    if (parentId !== "root") {
      const view = await getIndexView();
      if (!view.pages.some((p) => p.id === parentId)) {
        return NextResponse.json({ error: `parent not found: ${parentId}` }, { status: 400 });
      }
    }
    const meta = await getService().createPage(title, parentId);
    return NextResponse.json(meta, { status: 201 });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
