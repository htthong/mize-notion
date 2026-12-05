import type { PagesHandler } from "../_lib/cfTypes";
import {
  assertMutationCsrf,
  buildClearSessionCookie,
  isHttpsRequest,
  jsonResponse,
} from "../_lib/session";

export const onRequestPost: PagesHandler = async ({ request }) => {
  const csrfErr = assertMutationCsrf(request);
  if (csrfErr) return csrfErr;

  return jsonResponse({ ok: true }, 200, {
    "Set-Cookie": buildClearSessionCookie(isHttpsRequest(request)),
  });
};
