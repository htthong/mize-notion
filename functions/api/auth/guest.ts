import type { PagesHandler } from "../_lib/cfTypes";
import {
  encryptSessionPayload,
  sha256Base64Url,
  timingSafeEqualStrings,
  type GuestSessionPayload,
} from "../_lib/crypto";
import {
  assertMutationCsrf,
  buildSessionSetCookie,
  isHttpsRequest,
  jsonResponse,
  MIN_SESSION_SECRET_LEN,
  readTrimmedAuthEnv,
  readTrimmedGuestEnv,
} from "../_lib/session";

const MAX_GUEST_CODE_LEN = 256;

export const onRequestPost: PagesHandler = async ({ request, env }) => {
  const csrfErr = assertMutationCsrf(request);
  if (csrfErr) return csrfErr;

  const authEnv = readTrimmedAuthEnv(env);
  if (authEnv.sessionSecret.length < MIN_SESSION_SECRET_LEN) {
    return jsonResponse(
      { code: "SERVER_MISCONFIGURED", error: "Server session configuration is incomplete" },
      500
    );
  }

  const guestEnv = readTrimmedGuestEnv(env);
  if (!guestEnv.accessCode) {
    return jsonResponse(
      { code: "GUEST_DISABLED", error: "Chế độ Guest hiện chưa được bật." },
      403
    );
  }

  let body: { code?: unknown };
  try {
    const parsed = (await request.json()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonResponse({ code: "INVALID_REQUEST", error: "Vui lòng nhập mã xác nhận." }, 400);
    }
    body = parsed as { code?: unknown };
  } catch {
    return jsonResponse({ code: "INVALID_REQUEST", error: "Dữ liệu không hợp lệ." }, 400);
  }

  const submittedCode = typeof body.code === "string" ? body.code.trim() : "";
  if (!submittedCode || submittedCode.length > MAX_GUEST_CODE_LEN) {
    return jsonResponse({ code: "INVALID_REQUEST", error: "Vui lòng nhập mã xác nhận." }, 400);
  }

  const valid = await timingSafeEqualStrings(submittedCode, guestEnv.accessCode);
  if (!valid) {
    return jsonResponse(
      { code: "INVALID_GUEST_CODE", error: "Mã xác nhận không đúng." },
      401
    );
  }

  const issuedAt = Date.now();
  const expiresAt = issuedAt + guestEnv.sessionTtlSec * 1000;
  const codeHash = await sha256Base64Url(guestEnv.accessCode);
  const payload: GuestSessionPayload = {
    v: 1,
    role: "guest",
    login: "guest",
    name: "Guest",
    codeHash,
    issuedAt,
    expiresAt,
  };

  const encoded = await encryptSessionPayload(payload, authEnv.sessionSecret);
  const isHttps = isHttpsRequest(request);

  return jsonResponse(
    {
      authenticated: true,
      authMode: "guest",
      guestEnabled: true,
      user: { login: "guest", name: "Guest" },
      expiresAt,
      issuedAt,
      canRefresh: false,
      guestAi: {
        configured: Boolean(guestEnv.opencodeApiKey),
        defaultBaseUrl: guestEnv.defaultBaseUrl,
        defaultModel: guestEnv.defaultModel,
      },
    },
    200,
    { "Set-Cookie": buildSessionSetCookie(encoded, isHttps, guestEnv.sessionTtlSec) }
  );
};
