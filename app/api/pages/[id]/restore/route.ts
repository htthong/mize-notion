import { NextResponse } from "next/server";
import { getService } from "@/lib/pages/server";

// R-T9-apis: POST /api/pages/[id]/restore → 200 PageMeta
// (service.restorePage; missing parent falls back to root); 404 when the
// trash entry or its data is missing (same 404 class as page-not-found,
// closing the T5 note).
export async function POST(_req: Request, { params }: { params: { id: string } }) {
  try {
    const meta = await getService().restorePage(params.id);
    return NextResponse.json(meta);
  } catch (e) {
    if (
      e instanceof Error &&
      (e.message.startsWith("page not found") ||
        e.message.startsWith("trash entry not found") ||
        e.message.startsWith("trash data missing"))
    ) {
      return NextResponse.json({ error: (e as Error).message }, { status: 404 });
    }
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
