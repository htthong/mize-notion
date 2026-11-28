import { NextResponse } from "next/server";
import { loadSettingsSync, saveSettings, toPublicSettings } from "@/lib/settings";

export const dynamic = "force-dynamic";

// settings.json lives at the repo root (process.cwd()), never inside dataDir.
// GET returns the client-safe view (key value never leaves the server).
export async function GET() {
  return NextResponse.json(toPublicSettings(loadSettingsSync(process.cwd())));
}

export async function PUT(req: Request) {
  let patch: unknown;
  try {
    patch = await req.json();
  } catch {
    return NextResponse.json({ error: "body phải là JSON" }, { status: 400 });
  }
  try {
    const saved = await saveSettings(process.cwd(), patch);
    return NextResponse.json(toPublicSettings(saved));
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "save failed" }, { status: 400 });
  }
}
