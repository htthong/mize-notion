import { NextResponse } from "next/server";
import { getMediaMaintenance } from "@/lib/media/server";

export async function GET() {
  try {
    const items = await getMediaMaintenance().scanUnused();
    const totalBytes = items.reduce((sum, x) => sum + x.sizeBytes, 0);
    return NextResponse.json({ items, totalBytes });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "body phải là JSON" }, { status: 400 });
  }
  const items = (body as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) {
    return NextResponse.json({ error: "items must be an array" }, { status: 400 });
  }
  const clean = items.filter(
    (x): x is { pageId: string; fileName: string } =>
      Boolean(x) &&
      typeof x === "object" &&
      typeof (x as { pageId?: unknown }).pageId === "string" &&
      typeof (x as { fileName?: unknown }).fileName === "string"
  );
  try {
    const res = await getMediaMaintenance().deleteUnused(clean);
    return NextResponse.json(res);
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
