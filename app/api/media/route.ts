import { NextResponse } from "next/server";
import { getMediaStore } from "@/lib/media/server";

// POST /api/media {pageId, filename, mime, base64} -> 200 {path} (R-T7-upload-route).
// JSON base64 keeps the local paste flow simple. 400 on unknown-page,
// unsupported type, oversize, or bad base64; 500 otherwise.
export async function POST(req: Request) {
  try {
    const body: unknown = await req.json().catch(() => null);
    const o = (body ?? {}) as Record<string, unknown>;
    const { pageId, filename, mime, base64 } = o;
    if (
      typeof pageId !== "string" ||
      !pageId ||
      typeof filename !== "string" ||
      !filename ||
      typeof mime !== "string" ||
      typeof base64 !== "string" ||
      !base64
    ) {
      return NextResponse.json(
        { error: "invalid media upload: pageId, filename, mime, base64 are required" },
        { status: 400 }
      );
    }
    if (!/^[A-Za-z0-9+/=\s]+$/.test(base64)) {
      return NextResponse.json({ error: "invalid base64 media data" }, { status: 400 });
    }
    const data = Buffer.from(base64.replace(/\s+/g, ""), "base64");
    if (data.length === 0) {
      return NextResponse.json({ error: "invalid base64 media data" }, { status: 400 });
    }
    const saved = await getMediaStore().save(pageId, { name: filename, mime, data });
    return NextResponse.json(saved);
  } catch (e) {
    const msg = (e as Error).message;
    if (msg.startsWith("page not found") || msg.startsWith("unsupported media type") || msg.startsWith("media too large")) {
      return NextResponse.json({ error: msg }, { status: 400 });
    }
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
