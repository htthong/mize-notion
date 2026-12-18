"use client";

import { useState } from "react";
import { RefreshCw, ShieldCheck, Sparkles } from "lucide-react";
import { isOpencodeBaseUrl } from "@/lib/ai/opencode-url";
import { getMizeClient, getPlatformCapabilities, getWebRuntimeBridge } from "@/src/client";

const AI_PRESETS = [
  { label: "OpenAI", baseUrl: "", model: "gpt-4o-mini" },
  { label: "OpenCode Go", baseUrl: "https://opencode.ai/zen/go/v1", model: "deepseek-v4.1-flash" },
  { label: "OpenCode Zen", baseUrl: "https://opencode.ai/zen/v1", model: "big-pickle" },
  { label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", model: "anthropic/claude-sonnet-4" },
  {
    label: "Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/",
    model: "gemini-2.5-flash",
  },
];

interface AiSettingsTabProps {
  baseUrl: string;
  setBaseUrl: (v: string) => void;
  model: string;
  setModel: (v: string) => void;
  apiKey: string;
  setApiKey: (v: string) => void;
  keyConfigured: boolean;
  onDeleteKey: () => void;
  saving: boolean;
  inputCls: string;
}

export function AiSettingsTab({
  baseUrl,
  setBaseUrl,
  model,
  setModel,
  apiKey,
  setApiKey,
  keyConfigured,
  onDeleteKey,
  saving,
  inputCls,
}: AiSettingsTabProps) {
  const [loadingModels, setLoadingModels] = useState(false);
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [modelsMsg, setModelsMsg] = useState<string | null>(null);
  const webSnap = getWebRuntimeBridge()?.getSnapshot() ?? null;
  const isGuest = webSnap?.authMode === "guest";
  const guestAiConfigured = Boolean(isGuest && webSnap?.guestAi?.configured);
  const onOpenCodeUrl = isOpencodeBaseUrl(baseUrl);
  const usingServerOpenCodeKey = guestAiConfigured && onOpenCodeUrl && !keyConfigured;

  async function loadModelsList() {
    setLoadingModels(true);
    setModelsMsg(null);
    try {
      const list = await getMizeClient().listModels({
        baseUrl,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      });
      setAvailableModels(list);
      setModelsMsg(
        list.length > 0 ? `✓ Đã tải ${list.length} model` : "Endpoint không trả về model nào"
      );
    } catch (e) {
      setModelsMsg(`⚠ ${e instanceof Error ? e.message : "không tải được model"}`);
    } finally {
      setLoadingModels(false);
    }
  }

  return (
    <div className="space-y-3 text-sm">
      <div className="flex items-center gap-1.5">
        <Sparkles className="h-3.5 w-3.5 text-zinc-700 dark:text-zinc-200" strokeWidth={1.75} />
        <p className="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
          Nhà cung cấp AI (OpenAI-compatible)
        </p>
      </div>

      <div className="flex flex-wrap gap-1">
        {AI_PRESETS.map((p) => {
          const active = baseUrl.trim() === p.baseUrl;
          return (
            <button
              key={p.label}
              type="button"
              onClick={() => {
                setBaseUrl(p.baseUrl);
                setModel(p.model);
                setAvailableModels([]);
                setModelsMsg(null);
              }}
              className={`rounded-md border px-2 py-0.5 text-[11.5px] font-medium transition ${
                active
                  ? "border-zinc-400 bg-zinc-200/70 text-zinc-900 dark:border-white/25 dark:bg-white/[0.12] dark:text-zinc-100"
                  : "border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50 dark:border-white/[0.08] dark:bg-white/[0.03] dark:text-zinc-300 dark:hover:bg-white/[0.07]"
              }`}
            >
              {p.label}
            </button>
          );
        })}
      </div>

      <label className="flex flex-col gap-1">
        <span className="text-xs text-zinc-500 dark:text-zinc-400">
          Base URL (trống = api.openai.com)
        </span>
        <input
          value={baseUrl}
          onChange={(e) => setBaseUrl(e.target.value)}
          placeholder="https://api.openai.com/v1"
          className={inputCls}
        />
      </label>

      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-zinc-500 dark:text-zinc-400">Model</span>
          <button
            type="button"
            disabled={loadingModels}
            onClick={() => void loadModelsList()}
            className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 py-0.5 text-[11.5px] font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
          >
            <RefreshCw className={`h-3 w-3 ${loadingModels ? "animate-spin" : ""}`} />
            {loadingModels ? "Đang tải…" : "Tải danh sách"}
          </button>
        </div>
        <input
          list="mize-ai-models"
          value={model}
          onChange={(e) => setModel(e.target.value)}
          placeholder="gpt-4o-mini"
          className={inputCls}
        />
        <datalist id="mize-ai-models">
          {availableModels.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
        {availableModels.length > 0 && (
          <select
            aria-label="Chọn nhanh từ danh sách model đã tải"
            value={availableModels.includes(model) ? model : ""}
            onChange={(e) => {
              if (e.target.value) setModel(e.target.value);
            }}
            className={inputCls}
          >
            <option value="">Chọn từ {availableModels.length} model đã tải…</option>
            {availableModels.map((m) => (
              <option key={m} value={m} className="dark:bg-zinc-900">
                {m}
              </option>
            ))}
          </select>
        )}
        {modelsMsg && <span className="text-xs text-zinc-500 dark:text-zinc-400">{modelsMsg}</span>}
      </div>

      {usingServerOpenCodeKey && !apiKey.trim() && (
        <div className="flex items-start gap-2 rounded-lg border border-zinc-200/90 bg-[#f7f7f5] px-2.5 py-2 text-[11.5px] leading-relaxed text-zinc-600 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-300">
          <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-zinc-700 dark:text-zinc-200" strokeWidth={1.75} />
          <span>
            Đang dùng OpenCode API key do máy chủ cung cấp (ẩn — không hiển thị trên trình duyệt). Bạn có thể tự do chọn mọi model OpenCode hoặc nhập key riêng bên dưới để ghi đè.
          </span>
        </div>
      )}

      {guestAiConfigured && onOpenCodeUrl && keyConfigured && (
        <p className="rounded-lg border border-amber-200/80 bg-amber-50/70 px-2.5 py-2 text-[11.5px] leading-relaxed text-amber-900 dark:border-amber-500/20 dark:bg-amber-500/10 dark:text-amber-200">
          Bạn đang dùng API key riêng lưu trên trình duyệt để ghi đè key OpenCode của máy chủ. Bấm “Xóa key” để quay lại dùng key máy chủ.
        </p>
      )}

      {guestAiConfigured && !onOpenCodeUrl && !keyConfigured && (
        <p className="rounded-lg border border-amber-200/80 bg-amber-50/70 px-2.5 py-2 text-[11.5px] leading-relaxed text-amber-900 dark:border-amber-500/20 dark:bg-amber-500/10 dark:text-amber-200">
          Provider ngoài OpenCode cần bạn tự nhập API key riêng (BYOK), hoặc chọn lại preset OpenCode Go / OpenCode Zen để dùng key máy chủ.
        </p>
      )}

      <label className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-zinc-500 dark:text-zinc-400">
            API key{" "}
            {keyConfigured
              ? getPlatformCapabilities().isWeb
                ? "(đã lưu trên trình duyệt — để trống để giữ nguyên)"
                : "(đã lưu — để trống để giữ nguyên)"
              : usingServerOpenCodeKey
                ? "(tùy chọn — đang dùng key máy chủ OpenCode)"
                : "(chưa có)"}
          </span>
          {keyConfigured && (
            <button
              type="button"
              disabled={saving}
              onClick={onDeleteKey}
              className="text-[11px] text-rose-600 hover:underline disabled:opacity-50 dark:text-rose-400"
            >
              Xóa key
            </button>
          )}
        </div>
        <input
          type="password"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder={
            keyConfigured
              ? "••••••••"
              : usingServerOpenCodeKey
                ? "Để trống để dùng key máy chủ OpenCode"
                : "sk-…"
          }
          autoComplete="off"
          className={inputCls}
        />
      </label>

      {getPlatformCapabilities().isWeb && (
        <p className="rounded-lg border border-zinc-200/80 bg-[#f7f7f5]/80 px-2.5 py-2 text-[11.5px] leading-relaxed text-zinc-500 dark:border-white/[0.08] dark:bg-white/[0.03] dark:text-zinc-400">
          {guestAiConfigured
            ? "Key OpenCode mặc định được giữ ẩn ở máy chủ Cloudflare; nếu bạn nhập thêm key riêng (BYOK), key đó chỉ lưu cục bộ trên trình duyệt này và tự xóa khi thoát Guest."
            : isGuest
              ? "Chế độ Guest chưa cấu hình key máy chủ — bạn có thể tự nhập API key riêng (BYOK), key chỉ lưu cục bộ trên trình duyệt này và tự xóa khi thoát Guest."
              : "API key chỉ lưu trên trình duyệt này (BYOK), không lưu trên máy chủ Cloudflare và sẽ tự xóa khi bạn đăng xuất."}
        </p>
      )}
    </div>
  );
}
