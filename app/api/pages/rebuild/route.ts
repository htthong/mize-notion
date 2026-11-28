import { NextResponse } from "next/server";
import { rebuildIndexView } from "@/lib/pages/server";

export async function POST() {
  try {
    const view = await rebuildIndexView();
    return NextResponse.json({
      count: view.pages.length,
      trashCount: view.trash.length,
      rebuiltAt: view.rebuiltAt,
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
