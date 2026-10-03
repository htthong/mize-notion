import { NextResponse } from "next/server";
import { getMediaAsset } from "@/lib/media/server";

// GET /api/media/[pageId]/[...path] (R-T7-serve): pageId resolves to the
// page folder via the index; only files strictly under that page's assets/
// are served, with a content-type mapped from the ext. 404 on unknown page,
// missing file, directory, or traversal escape. No directory listing.
export async function GET(_req: Request, { params }: { params: { pageId: string; path: string[] } }) {
  try {
    const asset = await getMediaAsset(params.pageId, params.path ?? []);
    if (!asset) return NextResponse.json({ error: "media not found" }, { status: 404 });
    const bytes = new Uint8Array(asset.data);
    return new Response(bytes, {
      headers: {
        "content-type": asset.contentType,
        "content-length": String(asset.data.length),
        // R-T9-security-batch: never let a served asset sniff as executable.
        "x-content-type-options": "nosniff",
        "content-disposition": "inline",
      },
    });
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("page not found")) {
      return NextResponse.json({ error: e.message }, { status: 404 });
    }
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
