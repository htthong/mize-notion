import { NextResponse } from "next/server";
import { searchFullText } from "@/lib/pages/server";

export async function GET(req: Request) {
  try {
    const q = new URL(req.url).searchParams.get("q") ?? "";
    if (!q.trim()) return NextResponse.json({ hits: [] });
    const hits = await searchFullText(q);
    return NextResponse.json({ hits });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
