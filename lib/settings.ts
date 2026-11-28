import { promises as fs } from "fs";
import { readFileSync } from "fs";
import path from "path";

// settings.json (repo root, gitignored — holds secrets).
// The ONLY configuration source: no environment variables are read.
//   settings.dataDir (empty = process.cwd()) is the data root.
//   settings.ai.* (baseUrl, apiKey, model) configures the AI provider.
// Reads are sync (tiny local file, keeps composition roots simple).
export interface AppSettings {
  version: 1;
  ai: { baseUrl: string; apiKey: string; model: string };
  dataDir: string;
}

export const DEFAULT_MODEL = "gpt-4o-mini";

export const DEFAULT_SETTINGS: AppSettings = {
  version: 1,
  ai: { baseUrl: "", apiKey: "", model: DEFAULT_MODEL },
  dataDir: "",
};

const SETTINGS_FILE = "settings.json";

function cleanString(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function cleanAi(v: unknown): AppSettings["ai"] {
  const o = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  return {
    baseUrl: cleanString(o.baseUrl) ?? "",
    apiKey: typeof o.apiKey === "string" ? o.apiKey : "",
    model: cleanString(o.model) ?? DEFAULT_MODEL,
  };
}

function normalizeRaw(data: unknown): AppSettings {
  if (typeof data !== "object" || data === null) return structuredClone(DEFAULT_SETTINGS);
  const o = data as Record<string, unknown>;
  return {
    version: 1,
    ai: cleanAi(o.ai),
    dataDir: cleanString(o.dataDir) ?? "",
  };
}

// Lenient load: missing/corrupt file → defaults; bad fields → per-field
// defaults. Never throws on read (a broken settings file must not take the
// app down).
export function loadSettingsSync(root: string): AppSettings {
  let raw: string;
  try {
    raw = readFileSync(path.join(root, SETTINGS_FILE), "utf8");
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
  try {
    return normalizeRaw(JSON.parse(raw));
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
}

export async function loadSettings(root: string): Promise<AppSettings> {
  return loadSettingsSync(root);
}

export interface SettingsPatch {
  ai?: { baseUrl?: unknown; apiKey?: unknown; model?: unknown };
  dataDir?: unknown;
  sync?: {
    enabled?: unknown;
    repo?: unknown;
    branch?: unknown;
    autoSyncSec?: unknown;
    oauthClientId?: unknown;
    githubToken?: unknown;
  };
}

// Strict save: rejects non-object input and wrong-typed fields instead of
// silently coercing (a typo'd model: 42 should fail loudly, not vanish).
export async function saveSettings(root: string, patch: unknown): Promise<AppSettings> {
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
    throw new Error("settings patch must be an object");
  }
  const p = patch as Record<string, unknown>;
  for (const k of Object.keys(p)) {
    if (k !== "ai" && k !== "dataDir") throw new Error(`unknown settings key: ${k}`);
  }
  if (p.ai !== undefined) {
    if (typeof p.ai !== "object" || p.ai === null || Array.isArray(p.ai)) {
      throw new Error("settings.ai must be an object");
    }
    const ai = p.ai as Record<string, unknown>;
    for (const k of Object.keys(ai)) {
      if (k !== "baseUrl" && k !== "apiKey" && k !== "model") throw new Error(`unknown settings key: ai.${k}`);
      if (ai[k] !== undefined && typeof ai[k] !== "string") throw new Error(`settings.ai.${k} must be a string`);
    }
  }
  if (p.dataDir !== undefined && typeof p.dataDir !== "string") {
    throw new Error("settings.dataDir must be a string");
  }
  const current = loadSettingsSync(root);
  const ai = (p.ai ?? {}) as Record<string, unknown>;
  const next: AppSettings = {
    version: 1,
    ai: {
      baseUrl: ("baseUrl" in ai ? ai.baseUrl : current.ai.baseUrl) as string,
      apiKey: ("apiKey" in ai ? ai.apiKey : current.ai.apiKey) as string,
      model: ("model" in ai ? ai.model : current.ai.model) as string,
    },
    dataDir: (p.dataDir !== undefined ? p.dataDir : current.dataDir) as string,
  };
  // Normalize trimmables; empty dataDir means "repo root".
  next.ai.baseUrl = next.ai.baseUrl.trim();
  next.ai.model = next.ai.model.trim() || DEFAULT_MODEL;
  next.dataDir = next.dataDir.trim();
  const tmp = path.join(root, `${SETTINGS_FILE}.tmp-${Date.now()}`);
  await fs.writeFile(tmp, JSON.stringify(next, null, 2), "utf8");
  await fs.rename(tmp, path.join(root, SETTINGS_FILE));
  return next;
}

export function resolveRoot(root: string = process.cwd()): string {
  const dataDir = loadSettingsSync(root).dataDir;
  if (!dataDir) return process.cwd();
  return path.isAbsolute(dataDir) ? dataDir : path.resolve(root, dataDir);
}

export interface ResolvedAi {
  apiKey: string;
  baseUrl: string;
  model: string;
}

export function resolveAi(root: string = process.cwd()): ResolvedAi {
  const s = loadSettingsSync(root);
  return {
    apiKey: s.ai.apiKey,
    baseUrl: s.ai.baseUrl.trim(),
    model: s.ai.model.trim() || DEFAULT_MODEL,
  };
}

export interface PublicSyncSettings {
  enabled: boolean;
  repo: string;
  branch: string;
  autoSyncSec: number;
  oauthClientId?: string;
}

export interface PublicSettings {
  version: 1 | 2;
  ai: { baseUrl: string; model: string };
  aiKeyConfigured: boolean;
  dataDir: string;
  sync?: PublicSyncSettings;
  githubTokenConfigured?: boolean;
}

// Client-safe view: the key value NEVER leaves the server (only a boolean).
export function toPublicSettings(s: AppSettings): PublicSettings {
  return {
    version: 1,
    ai: { baseUrl: s.ai.baseUrl, model: s.ai.model },
    aiKeyConfigured: s.ai.apiKey.length > 0,
    dataDir: s.dataDir,
  };
}
