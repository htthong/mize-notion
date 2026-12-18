import type { WebAuthMeResponse } from "./auth";

export type GuestLoginPostResult =
  | { ok: true; data: WebAuthMeResponse }
  | { ok: false; code?: string; error: string };

export async function postGuestLogin(
  fetchFn: typeof fetch,
  rawCode: string
): Promise<GuestLoginPostResult> {
  const code = rawCode.trim();
  if (!code) {
    return { ok: false, error: "Vui lòng nhập mã xác nhận." };
  }
  let res: Response;
  try {
    res = await fetchFn("/api/auth/guest", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        "X-Mize-Web": "1",
        Accept: "application/json",
      },
      body: JSON.stringify({ code }),
    });
  } catch {
    return { ok: false, error: "Không kết nối được máy chủ. Vui lòng thử lại." };
  }

  let parsed: Record<string, unknown> | null = null;
  try {
    const raw = (await res.json()) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      parsed = raw as Record<string, unknown>;
    }
  } catch {
    // Non-JSON response falls through to status-based error text.
  }

  if (!res.ok) {
    const code = typeof parsed?.code === "string" ? parsed.code : undefined;
    const errMsg =
      typeof parsed?.error === "string" && parsed.error.trim()
        ? parsed.error
        : res.status === 401
          ? "Mã xác nhận không đúng."
          : res.status === 403
            ? "Chế độ Guest hiện chưa được bật."
            : `Đăng nhập Guest thất bại (HTTP ${res.status}).`;
    return { ok: false, ...(code ? { code } : {}), error: errMsg };
  }

  if (!parsed || parsed.authenticated !== true) {
    return { ok: false, error: "Phản hồi đăng nhập Guest không hợp lệ." };
  }
  return { ok: true, data: parsed as unknown as WebAuthMeResponse };
}
