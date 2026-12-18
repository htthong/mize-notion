import type { GuestAiInfo, WebAuthMode } from "@/src/client";
import type { PublicSettings, SettingsPatch } from "@/src/client/MizeClient";

const WEB_AI_SETTINGS_KEY = "mize:web:ai-settings";
const WEB_GUEST_AI_SETTINGS_KEY = "mize:web:guest:ai-settings";
const WEB_SYNC_SETTINGS_KEY = "mize:web:sync-settings";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface WebAiConfig {
  baseUrl: string;
  model: string;
  apiKey: string;
}

export interface WebSyncConfig {
  enabled: boolean;
  repo: string;
  branch: string;
  autoSyncSec: number;
}

export interface WebSettingsStore {
  getSettings(): Promise<PublicSettings>;
  saveSettings(patch: SettingsPatch): Promise<PublicSettings>;
  getAiConfig(): WebAiConfig;
  getSyncConfig(): WebSyncConfig;
  setMode(mode: WebAuthMode, guestAi?: GuestAiInfo | null): void;
  setSelectedRepo(repo: string, branch?: string): void;
  clearGuestSettings(): void;
  clearAllWebSettings(): void;
}

function defaultStorage(): StorageLike {
  if (typeof window !== "undefined" && window.localStorage) {
    return window.localStorage;
  }
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function readJson<T>(storage: StorageLike, key: string, fallback: T): T {
  try {
    const raw = storage.getItem(key);
    if (!raw) return fallback;
    return { ...fallback, ...(JSON.parse(raw) as Partial<T>) };
  } catch {
    return fallback;
  }
}

export function createWebSettingsStore(
  storage: StorageLike = defaultStorage(),
  defaults?: { repo?: string; branch?: string }
): WebSettingsStore {
  const defaultAi: WebAiConfig = {
    baseUrl: "",
    model: "gpt-4o-mini",
    apiKey: "",
  };
  const defaultSync: WebSyncConfig = {
    enabled: true,
    repo: defaults?.repo?.trim() ?? "",
    branch: defaults?.branch?.trim() || "main",
    autoSyncSec: 15,
  };

  let mode: WebAuthMode = "github";
  let guestDefaultAi: WebAiConfig = {
    baseUrl: "https://opencode.ai/zen/go/v1",
    model: "deepseek-v4.1-flash",
    apiKey: "",
  };

  function getAiConfig(): WebAiConfig {
    if (mode === "guest") {
      return readJson(storage, WEB_GUEST_AI_SETTINGS_KEY, guestDefaultAi);
    }
    return readJson(storage, WEB_AI_SETTINGS_KEY, defaultAi);
  }

  function getSyncConfig(): WebSyncConfig {
    if (mode === "guest") {
      return {
        enabled: false,
        repo: "",
        branch: "main",
        autoSyncSec: 15,
      };
    }
    const cfg = readJson(storage, WEB_SYNC_SETTINGS_KEY, defaultSync);
    return {
      enabled: cfg.enabled !== false,
      repo: cfg.repo.trim() || defaultSync.repo,
      branch: cfg.branch.trim() || defaultSync.branch,
      autoSyncSec: Math.max(10, Number(cfg.autoSyncSec) || 15),
    };
  }

  function toPublic(): PublicSettings {
    const ai = getAiConfig();
    const sync = getSyncConfig();
    const isGuest = mode === "guest";
    return {
      version: 2,
      ai: { baseUrl: ai.baseUrl, model: ai.model },
      aiKeyConfigured: Boolean(ai.apiKey.trim()),
      dataDir: isGuest
        ? "guest://local"
        : sync.repo
          ? `github://${sync.repo}@${sync.branch}`
          : "github://",
      sync: {
        enabled: sync.enabled,
        repo: sync.repo,
        branch: sync.branch,
        autoSyncSec: sync.autoSyncSec,
      },
      githubTokenConfigured: !isGuest,
    };
  }

  return {
    async getSettings(): Promise<PublicSettings> {
      return toPublic();
    },

    async saveSettings(patch: SettingsPatch): Promise<PublicSettings> {
      if (patch.ai) {
        const cur = getAiConfig();
        const next: WebAiConfig = {
          baseUrl:
            typeof patch.ai.baseUrl === "string" ? patch.ai.baseUrl.trim() : cur.baseUrl,
          model: typeof patch.ai.model === "string" ? patch.ai.model.trim() : cur.model,
          apiKey:
            typeof patch.ai.apiKey === "string" ? patch.ai.apiKey.trim() : cur.apiKey,
        };
        const storageKey = mode === "guest" ? WEB_GUEST_AI_SETTINGS_KEY : WEB_AI_SETTINGS_KEY;
        try {
          storage.setItem(storageKey, JSON.stringify(next));
        } catch (err) {
          console.error("[WebSettings] Failed persisting AI settings:", err);
        }
      }
      if (patch.sync && mode !== "guest") {
        const cur = getSyncConfig();
        const next: WebSyncConfig = {
          enabled:
            typeof patch.sync.enabled === "boolean" ? patch.sync.enabled : cur.enabled,
          repo: typeof patch.sync.repo === "string" ? patch.sync.repo.trim() : cur.repo,
          branch:
            typeof patch.sync.branch === "string" && patch.sync.branch.trim()
              ? patch.sync.branch.trim()
              : cur.branch,
          autoSyncSec:
            typeof patch.sync.autoSyncSec === "number" && Number.isFinite(patch.sync.autoSyncSec)
              ? Math.max(10, Math.round(patch.sync.autoSyncSec))
              : cur.autoSyncSec,
        };
        try {
          storage.setItem(WEB_SYNC_SETTINGS_KEY, JSON.stringify(next));
        } catch (err) {
          console.error("[WebSettings] Failed persisting sync settings:", err);
        }
      }
      return toPublic();
    },

    getAiConfig,
    getSyncConfig,

    setMode(nextMode: WebAuthMode, guestAi?: GuestAiInfo | null): void {
      mode = nextMode;
      if (nextMode === "guest" && guestAi) {
        guestDefaultAi = {
          baseUrl: guestAi.defaultBaseUrl?.trim() || "https://opencode.ai/zen/go/v1",
          model: guestAi.defaultModel?.trim() || "deepseek-v4.1-flash",
          apiKey: "",
        };
      }
    },

    setSelectedRepo(repo: string, branch?: string): void {
      if (mode === "guest") return;
      const cur = getSyncConfig();
      const next: WebSyncConfig = {
        ...cur,
        repo: repo.trim(),
        branch: branch?.trim() || cur.branch || "main",
      };
      try {
        storage.setItem(WEB_SYNC_SETTINGS_KEY, JSON.stringify(next));
      } catch (err) {
        console.error("[WebSettings] Failed setting selected repo:", err);
      }
    },

    clearGuestSettings(): void {
      try {
        storage.removeItem(WEB_GUEST_AI_SETTINGS_KEY);
      } catch (err) {
        console.error("[WebSettings] Failed clearing guest settings:", err);
      }
    },

    clearAllWebSettings(): void {
      try {
        storage.removeItem(WEB_AI_SETTINGS_KEY);
        storage.removeItem(WEB_SYNC_SETTINGS_KEY);
      } catch (err) {
        console.error("[WebSettings] Failed clearing settings:", err);
      }
    },
  };
}
