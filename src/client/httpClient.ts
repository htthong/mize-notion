import { mediaServeUrl, toDisplayBody, toStoredBody } from "@/lib/media/shared";
import type { UnusedAssetItem } from "@/lib/media/ports";
import type { FullTextHit } from "@/lib/pages/search";
import type { PageMeta, TrashEntry } from "@/lib/pages/types";
import type { PublicSettings, SettingsPatch } from "@/lib/settings";
import type {
  BrowseResponse,
  ExtractedDocumentResult,
  IndexView,
  MizeClient,
  PageDetail,
  PagePatch,
  RebuildResult,
} from "./MizeClient";

async function requestJson<T>(url: string, init?: RequestInit, fallbackError?: string): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok) {
    throw new Error(data?.error ?? fallbackError ?? `${init?.method ?? "GET"} ${url} failed: ${res.status}`);
  }
  return data as T;
}

export function createHttpClient(): MizeClient {
  return {
    listPages: (q = "") =>
      requestJson<IndexView>(`/api/pages${q.trim() ? `?q=${encodeURIComponent(q)}` : ""}`),

    createPage: (title, parentId) =>
      requestJson<PageMeta>("/api/pages", {
        method: "POST",
        body: JSON.stringify({ title, parentId }),
      }),

    getPage: (id) => requestJson<PageDetail>(`/api/pages/${id}`),

    updatePage: (id, patch: PagePatch) =>
      requestJson<PageMeta>(`/api/pages/${id}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),

    deletePage: (id, permanent = false) =>
      requestJson<TrashEntry | { deleted: string }>(
        `/api/pages/${id}${permanent ? "?permanent=true" : ""}`,
        { method: "DELETE" }
      ),

    restorePage: (id) =>
      requestJson<PageMeta>(`/api/pages/${id}/restore`, { method: "POST" }),

    rebuildIndex: () =>
      requestJson<RebuildResult>("/api/pages/rebuild", { method: "POST" }, "rebuild thất bại"),

    searchContent: async (q) => {
      const data = await requestJson<{ hits?: FullTextHit[] }>(
        `/api/pages/search?q=${encodeURIComponent(q)}`
      );
      return { hits: data.hits ?? [] };
    },

    saveMedia: (input) =>
      requestJson<{ path: string }>("/api/media", {
        method: "POST",
        body: JSON.stringify(input),
      }),

    scanUnusedMedia: () =>
      requestJson<{ items: UnusedAssetItem[]; totalBytes: number }>(
        "/api/media/cleanup",
        undefined,
        "quét thất bại"
      ),

    deleteUnusedMedia: (items) =>
      requestJson<{ deletedCount: number; freedBytes: number }>(
        "/api/media/cleanup",
        {
          method: "POST",
          body: JSON.stringify({ items }),
        },
        "xóa thất bại"
      ),

    mediaUrl: (pageId, assetName) => mediaServeUrl(pageId, assetName),
    toDisplayBody: (body, pageId) => toDisplayBody(body, pageId),
    toStoredBody: (body, pageId) => toStoredBody(body, pageId),

    getSettings: () =>
      requestJson<PublicSettings>("/api/settings", undefined, "không tải được cài đặt"),

    saveSettings: (patch: SettingsPatch) =>
      requestJson<PublicSettings>(
        "/api/settings",
        {
          method: "PUT",
          body: JSON.stringify(patch),
        },
        "lưu thất bại"
      ),

    browseDir: (p) =>
      requestJson<BrowseResponse>(
        `/api/settings/browse?path=${encodeURIComponent(p)}`,
        undefined,
        "không duyệt được"
      ),

    makeDir: (p, name) =>
      requestJson<{ path: string }>(
        "/api/settings/browse",
        {
          method: "POST",
          body: JSON.stringify({ action: "mkdir", path: p, name }),
        },
        "tạo thất bại"
      ),

    hasAiKey: async () => {
      const data = await requestJson<{ hasKey?: boolean }>("/api/ai/chat");
      return Boolean(data?.hasKey);
    },

    listModels: async (input) => {
      const data = await requestJson<{ models?: string[] }>(
        "/api/settings/models",
        {
          method: "POST",
          body: JSON.stringify({
            baseUrl: input?.baseUrl ?? "",
            ...(input?.apiKey?.trim() ? { apiKey: input.apiKey.trim() } : {}),
          }),
        },
        "không tải được model"
      );
      return data.models ?? [];
    },

    extractDocument: async (file) => {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch("/api/ai/extract", { method: "POST", body: form });
      const data = (await res.json().catch(() => null)) as
        | (ExtractedDocumentResult & { error?: string })
        | null;
      if (!res.ok || !data || typeof data.text !== "string") {
        throw new Error(data?.error ?? `Không đọc được tệp “${file.name}” (HTTP ${res.status}).`);
      }
      return data;
    },

    chatEndpoint: () => "/api/ai/chat",
  };
}

export const httpClient: MizeClient = createHttpClient();
