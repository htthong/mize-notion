export interface MizePagesEnv {
  GITHUB_APP_CLIENT_ID: string;
  GITHUB_APP_CLIENT_SECRET: string;
  ALLOWED_GITHUB_USER: string;
  SESSION_SECRET: string;
  DEFAULT_GITHUB_REPO?: string;
  DEFAULT_GITHUB_BRANCH?: string;
  GITHUB_APP_INSTALL_URL?: string;
  GUEST_ACCESS_CODE?: string;
  GUEST_OPENCODE_API_KEY?: string;
  GUEST_OPENCODE_BASE_URL?: string;
  GUEST_OPENCODE_MODEL?: string;
  GUEST_SESSION_TTL_HOURS?: string;
}

export interface PagesEventContext<
  Params extends Record<string, string | string[]> = Record<string, string | string[]>,
> {
  request: Request;
  env: MizePagesEnv;
  params: Params;
  waitUntil?: (promise: Promise<unknown>) => void;
  next?: () => Promise<Response>;
  data?: Record<string, unknown>;
}

export type PagesHandler<
  Params extends Record<string, string | string[]> = Record<string, string | string[]>,
> = (context: PagesEventContext<Params>) => Promise<Response> | Response;
