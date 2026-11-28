import { NextResponse } from "next/server";
import { CLIENT_USER_AGENT } from "@/lib/ai/tools";
import { resolveAi } from "@/lib/settings";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  let body: unknown = {};
  try {
    body = await req.json();
  } catch {
    /* allow empty body */
  }
  const b = (body ?? {}) as { baseUrl?: unknown; apiKey?: unknown };
  const stored = resolveAi();
  const effectiveKey = typeof b.apiKey === "string" && b.apiKey.trim() ? b.apiKey.trim() : stored.apiKey;
  if (!effectiveKey) {
    return NextResponse.json({ error: "Vui lòng nhập API key trước" }, { status: 400 });
  }
  const rawBase =
    typeof b.baseUrl === "string" ? b.baseUrl.trim() || "https://api.openai.com/v1" : stored.baseUrl || "https://api.openai.com/v1";
  const base = rawBase.replace(/\/+$/, "");

  try {
    const res = await fetch(`${base}/models`, {
      headers: {
        Authorization: `Bearer ${effectiveKey}`,
        "User-Agent": CLIENT_USER_AGENT,
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return NextResponse.json({ error: `Không tải được model (HTTP ${res.status})` }, { status: 502 });
    }
    const json = (await res.json()) as { data?: unknown };
    const list = Array.isArray(json?.data)
      ? json.data
          .map((item) => (item && typeof item === "object" ? (item as { id?: unknown }).id : null))
          .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
          .sort((a, b2) => a.localeCompare(b2))
      : [];
    return NextResponse.json({ models: list });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Không kết nối được tới endpoint /models" },
      { status: 502 }
    );
  }
}
