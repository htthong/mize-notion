"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Copy, LayoutTemplate, Search, X } from "lucide-react";
import {
  BACK_PRIORITY,
  ESCAPE_PRIORITY,
  registerBackHandler,
  registerEscapeHandler,
} from "@/lib/mobile/backStack";
import type { PageMeta } from "@/lib/pages/types";
import { templatePages } from "@/lib/pages/selectors";
import {
  getLocalTemplateDateContext,
  loadBuiltinTemplates,
  resolveTemplateVars,
} from "@/lib/templates/vars";
import {
  getMizeClient,
  getPlatformCapabilities,
  type BuiltinTemplate,
  type PageDetail,
  type TemplateSourceKind,
} from "@/src/client";
import { usePages } from "@/store/usePages";
import { ChatMarkdown } from "./ChatMarkdown";
import { PageIcon } from "./PageIcon";

export interface TemplatePickerRequest {
  targetParentId?: string;
  applyToPageId?: string | null;
  initialSelectedKey?: string | null;
  currentTitle?: string;
}

function foldVietnamese(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase();
}

interface TemplatePickerModalProps {
  request: TemplatePickerRequest;
  onClose: () => void;
  onCreated: (meta: PageMeta) => void | Promise<void>;
  onApplied: (detail: PageDetail) => void | Promise<void>;
}

interface PickerTemplateEntry {
  key: string;
  kind: TemplateSourceKind;
  id: string;
  name: string;
  tagline: string;
  icon: string;
  defaultTitle: string;
  body: string | null;
}

export function TemplatePickerModal({
  request,
  onClose,
  onCreated,
  onApplied,
}: TemplatePickerModalProps) {
  const { pages } = usePages();
  const [builtins, setBuiltins] = useState<BuiltinTemplate[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [customBodies, setCustomBodies] = useState<Record<string, string>>({});
  const [loadingBodyId, setLoadingBodyId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState<string>(
    request.initialSelectedKey || ""
  );
  const initialCustomTitle = useMemo(() => {
    if (!request.applyToPageId) return "";
    const trimmed = (request.currentTitle ?? "").trim();
    return trimmed && trimmed !== "Trang mới" ? trimmed : "";
  }, [request.applyToPageId, request.currentTitle]);
  const [titleDraft, setTitleDraft] = useState(initialCustomTitle);
  const [titleTouched, setTitleTouched] = useState(Boolean(initialCustomTitle));
  const [previewRaw, setPreviewRaw] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dateCtx = useMemo(() => getLocalTemplateDateContext(), []);

  useEffect(() => {
    let cancelled = false;
    setLoadingList(true);
    void loadBuiltinTemplates(getMizeClient())
      .then((list) => {
        if (!cancelled) {
          setBuiltins(list);
          setLoadingList(false);
        }
      })
      .catch((e) => {
        if (!cancelled) {
          setError((e as Error).message);
          setLoadingList(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const customList = useMemo(() => templatePages(pages), [pages]);

  const entries = useMemo(() => {
    const builtinEntries: PickerTemplateEntry[] = builtins.map((t) => ({
      key: `builtin:${t.id}`,
      kind: "builtin",
      id: t.id,
      name: t.name,
      tagline: t.tagline,
      icon: t.icon,
      defaultTitle: t.defaultTitle,
      body: t.body,
    }));

    const customEntries: PickerTemplateEntry[] = customList.map((p) => ({
      key: `custom:${p.id}`,
      kind: "custom",
      id: p.id,
      name: p.title || "Mẫu không tên",
      tagline: "Mẫu tự tạo trong workspace",
      icon: p.icon ?? "",
      defaultTitle: `${p.title || "Trang mới"} — {{date}}`,
      body: customBodies[p.id] ?? null,
    }));

    return {
      builtinEntries,
      customEntries,
      all: [...builtinEntries, ...customEntries],
    };
  }, [builtins, customList, customBodies]);

  const foldedQuery = foldVietnamese(query.trim());
  const filteredBuiltins = useMemo(
    () =>
      entries.builtinEntries.filter(
        (t) =>
          !foldedQuery ||
          foldVietnamese(t.name).includes(foldedQuery) ||
          foldVietnamese(t.tagline).includes(foldedQuery)
      ),
    [entries.builtinEntries, foldedQuery]
  );

  const filteredCustoms = useMemo(
    () =>
      entries.customEntries.filter(
        (t) =>
          !foldedQuery ||
          foldVietnamese(t.name).includes(foldedQuery) ||
          foldVietnamese(t.tagline).includes(foldedQuery)
      ),
    [entries.customEntries, foldedQuery]
  );

  const visibleEntries = useMemo(
    () => [...filteredBuiltins, ...filteredCustoms],
    [filteredBuiltins, filteredCustoms]
  );

  // Keep selection aligned with visible filtered entries so submit never acts on a hidden entry.
  useEffect(() => {
    if (visibleEntries.length === 0) return;
    if (selectedKey && visibleEntries.some((e) => e.key === selectedKey)) return;
    const preferred =
      (!foldedQuery &&
        request.initialSelectedKey &&
        visibleEntries.find((e) => e.key === request.initialSelectedKey)) ||
      visibleEntries[0];
    if (preferred) {
      setSelectedKey(preferred.key);
    }
  }, [visibleEntries, foldedQuery, request.initialSelectedKey, selectedKey]);

  const selected = useMemo(
    () => visibleEntries.find((e) => e.key === selectedKey) ?? visibleEntries[0] ?? null,
    [visibleEntries, selectedKey]
  );

  // Sync default title when switching template unless user typed/kept a custom title.
  useEffect(() => {
    if (!selected || titleTouched) return;
    setTitleDraft(resolveTemplateVars(selected.defaultTitle, dateCtx, selected.name));
  }, [selected, titleTouched, dateCtx]);

  // Lazily load body for custom templates on selection.
  useEffect(() => {
    if (!selected || selected.kind !== "custom") return;
    if (customBodies[selected.id] !== undefined) return;
    let cancelled = false;
    setLoadingBodyId(selected.id);
    void getMizeClient()
      .getPage(selected.id)
      .then((detail) => {
        if (!cancelled) {
          setCustomBodies((prev) => ({ ...prev, [selected.id]: detail.body }));
          setLoadingBodyId(null);
        }
      })
      .catch((e) => {
        if (!cancelled) {
          setError((e as Error).message);
          setLoadingBodyId(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selected, customBodies]);

  const targetParentId = request.targetParentId || "root";
  const targetLabel = request.applyToPageId
    ? "Áp dụng vào trang hiện tại"
    : targetParentId === "root"
      ? "Tạo ở: Gốc"
      : `Tạo trong: ${pages[targetParentId]?.title ?? targetParentId}`;

  const handleSelectEntry = (entry: PickerTemplateEntry) => {
    setError(null);
    setSelectedKey(entry.key);
    if (!titleTouched) {
      setTitleDraft(resolveTemplateVars(entry.defaultTitle, dateCtx, entry.name));
    }
  };

  const requestClose = () => {
    if (!busy) onClose();
  };
  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;

  useEffect(() => {
    const unregEsc = registerEscapeHandler(ESCAPE_PRIORITY.HIGH_MODAL, () => {
      requestCloseRef.current();
      return true;
    });
    const unregBack = registerBackHandler(BACK_PRIORITY.HIGH_MODAL, () => {
      requestCloseRef.current();
      return true;
    });
    return () => {
      unregEsc();
      unregBack();
    };
  }, []);

  const handleSubmit = async () => {
    if (!selected || busy) return;
    const client = getMizeClient();
    setBusy(true);
    setError(null);
    try {
      const cleanTitle = titleDraft.trim() || undefined;
      if (request.applyToPageId) {
        if (!client.applyTemplateToPage) {
          throw new Error("Client hiện tại chưa hỗ trợ áp dụng mẫu trang.");
        }
        window.dispatchEvent(
          new CustomEvent("mize:page-template-applying", {
            detail: { pageId: request.applyToPageId },
          })
        );
        const detail = await client.applyTemplateToPage({
          pageId: request.applyToPageId,
          kind: selected.kind,
          templateId: selected.id,
          ...(cleanTitle ? { title: cleanTitle } : {}),
          localDate: dateCtx.localDate,
          weekLabel: dateCtx.weekLabel,
        });
        await onApplied(detail);
      } else {
        if (!client.createPageFromTemplate) {
          throw new Error("Client hiện tại chưa hỗ trợ tạo trang từ mẫu.");
        }
        const meta = await client.createPageFromTemplate({
          kind: selected.kind,
          templateId: selected.id,
          parentId: targetParentId,
          ...(cleanTitle ? { title: cleanTitle } : {}),
          localDate: dateCtx.localDate,
          weekLabel: dateCtx.weekLabel,
        });
        await onCreated(meta);
      }
      onClose();
    } catch (e) {
      if (request.applyToPageId) {
        window.dispatchEvent(
          new CustomEvent("mize:page-template-apply-failed", {
            detail: { pageId: request.applyToPageId },
          })
        );
      }
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleCustomizeBuiltin = async () => {
    if (!selected || selected.kind !== "builtin" || busy) return;
    const cloneFn = getMizeClient().cloneBuiltinTemplate;
    if (!cloneFn) return;
    setBusy(true);
    setError(null);
    try {
      const meta = await cloneFn(selected.id);
      await onCreated(meta);
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const previewBody = useMemo(() => {
    if (!selected || selected.body === null) return "";
    if (previewRaw) return selected.body;
    return resolveTemplateVars(selected.body, dateCtx, titleDraft || selected.name);
  }, [selected, previewRaw, dateCtx, titleDraft]);

  return (
    <div
      className="safe-pt safe-pb safe-px fixed inset-0 z-40 bg-black/40 backdrop-blur-[2px]"
      onClick={requestClose}
    >
      <div className="flex h-full w-full items-center justify-center p-0 sm:p-4">
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Chọn mẫu trang"
          onClick={(e) => e.stopPropagation()}
          className="flex h-full w-full max-w-4xl animate-pop-in flex-col overflow-hidden rounded-none border border-zinc-200/90 bg-white shadow-popover dark:border-white/[0.1] dark:bg-[#18181b] sm:h-[82dvh] sm:max-h-[680px] sm:rounded-2xl"
        >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-zinc-200/70 px-4 py-2.5 dark:border-white/[0.08] sm:px-5 sm:py-3.5">
          <div className="flex items-center gap-2.5">
            <LayoutTemplate className="h-4 w-4 text-zinc-500 dark:text-zinc-400" strokeWidth={1.75} />
            <div>
              <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                {request.applyToPageId ? "Áp dụng mẫu trang" : "Tạo trang từ mẫu"}
              </h2>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">{targetLabel}</p>
            </div>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={requestClose}
            aria-label="Đóng Template Picker"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-50 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-zinc-100"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        {/* Split Body */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
          {/* Left Template List */}
          <div className="flex min-h-0 max-h-[34%] w-full flex-col overflow-hidden border-b border-zinc-200/70 bg-[#f7f7f5] dark:border-white/[0.08] dark:bg-[#121215] md:max-h-none md:w-72 md:shrink-0 md:border-b-0 md:border-r">
            <div className="border-b border-zinc-200/60 p-3 dark:border-white/[0.06]">
              <div className="relative flex items-center">
                <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
                <input
                  autoFocus={
                    !getPlatformCapabilities().isMobile &&
                    typeof window !== "undefined" &&
                    window.innerWidth >= 768
                  }
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Tìm mẫu…"
                  aria-label="Tìm mẫu"
                  className="h-8 w-full rounded-lg border border-zinc-200/90 bg-white pl-8 pr-3 text-xs text-zinc-900 outline-none placeholder:text-zinc-400 focus:border-zinc-400 focus:ring-2 focus:ring-zinc-900/10 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:border-white/30"
                />
              </div>
            </div>

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-2.5">
              <div>
                <div className="px-2 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400 dark:text-zinc-500">
                  Mẫu dựng sẵn ({entries.builtinEntries.length})
                </div>
                {loadingList ? (
                  <div className="space-y-1.5 px-2">
                    {[0, 1, 2].map((i) => (
                      <div key={i} className="h-10 animate-pulse rounded-lg bg-zinc-200/70 dark:bg-white/[0.06]" />
                    ))}
                  </div>
                ) : filteredBuiltins.length === 0 ? (
                  <p className="px-2 py-1 text-xs text-zinc-400">Không có mẫu dựng sẵn khớp.</p>
                ) : (
                  <div className="space-y-1">
                    {filteredBuiltins.map((item) => {
                      const active = selected?.key === item.key;
                      return (
                        <button
                          key={item.key}
                          type="button"
                          onClick={() => handleSelectEntry(item)}
                          className={`flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition ${
                            active
                              ? "bg-white text-zinc-900 ring-1 ring-zinc-300 dark:bg-white/[0.09] dark:text-zinc-50 dark:ring-white/25"
                              : "text-zinc-700 hover:bg-black/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.05]"
                          }`}
                        >
                          <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
                            <PageIcon
                              icon={item.icon}
                              className={`h-4 w-4 ${active ? "text-zinc-900 dark:text-zinc-100" : "text-zinc-400 dark:text-zinc-500"}`}
                            />
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-xs font-semibold">{item.name}</div>
                            <div className="mt-0.5 truncate text-[11.5px] text-zinc-500 dark:text-zinc-400">
                              {item.tagline}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="border-t border-zinc-200/70 pt-2.5 dark:border-white/[0.06]">
                <div className="px-2 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400 dark:text-zinc-500">
                  Mẫu của tôi ({entries.customEntries.length})
                </div>
                {entries.customEntries.length === 0 ? (
                  <p className="px-2 py-1 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
                    Chưa có mẫu riêng. Dùng menu <strong>⋯ → Lưu thành mẫu</strong> hoặc bấm{" "}
                    <strong>Tùy biến thành mẫu riêng</strong>.
                  </p>
                ) : filteredCustoms.length === 0 ? (
                  <p className="px-2 py-1 text-xs text-zinc-400">Không khớp mẫu của tôi.</p>
                ) : (
                  <div className="space-y-1">
                    {filteredCustoms.map((item) => {
                      const active = selected?.key === item.key;
                      return (
                        <button
                          key={item.key}
                          type="button"
                          onClick={() => handleSelectEntry(item)}
                          className={`flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition ${
                            active
                              ? "bg-white text-zinc-900 ring-1 ring-zinc-300 dark:bg-white/[0.09] dark:text-zinc-50 dark:ring-white/25"
                              : "text-zinc-700 hover:bg-black/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.05]"
                          }`}
                        >
                          <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
                            <PageIcon
                              icon={item.icon}
                              className={`h-4 w-4 ${active ? "text-zinc-900 dark:text-zinc-100" : "text-zinc-400 dark:text-zinc-500"}`}
                            />
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-xs font-semibold">{item.name}</div>
                            <div className="mt-0.5 truncate text-[11.5px] text-zinc-500 dark:text-zinc-400">
                              {item.tagline}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Right Preview Pane */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto bg-white dark:bg-[#141416] md:overflow-hidden">
            {selected ? (
              <>
                <div className="space-y-3 border-b border-zinc-200/70 px-4 py-3 dark:border-white/[0.07] sm:px-5 sm:py-3.5 md:shrink-0">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-zinc-200/80 bg-zinc-50 dark:border-white/[0.08] dark:bg-white/[0.04]">
                        <PageIcon
                          icon={selected.icon}
                          className="h-4 w-4 text-zinc-700 dark:text-zinc-200"
                          emojiClassName="text-base leading-none"
                        />
                      </span>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                            {selected.name}
                          </h3>
                          <span className="rounded-full border border-zinc-200/80 bg-zinc-100 px-2 py-0.5 text-[11px] font-medium text-zinc-600 dark:border-white/[0.08] dark:bg-white/[0.06] dark:text-zinc-300">
                            {selected.kind === "builtin" ? "Dựng sẵn" : "Mẫu của tôi"}
                          </span>
                        </div>
                        <p className="mt-0.5 truncate text-xs text-zinc-500 dark:text-zinc-400">
                          {selected.tagline}
                        </p>
                      </div>
                    </div>

                    <div className="inline-flex rounded-lg border border-zinc-200/80 bg-zinc-50 p-0.5 dark:border-white/[0.08] dark:bg-white/[0.04]">
                      <button
                        type="button"
                        onClick={() => setPreviewRaw(false)}
                        className={`rounded-md px-2 py-1 text-xs font-medium transition ${
                          !previewRaw
                            ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                            : "text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
                        }`}
                      >
                        Xem trước
                      </button>
                      <button
                        type="button"
                        onClick={() => setPreviewRaw(true)}
                        className={`rounded-md px-2 py-1 text-xs font-medium transition ${
                          previewRaw
                            ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                            : "text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
                        }`}
                      >
                        {"Biến {{…}}"}
                      </button>
                    </div>
                  </div>

                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <label
                      htmlFor="template-picker-title-input"
                      className="shrink-0 text-xs font-medium text-zinc-500 dark:text-zinc-400"
                    >
                      {request.applyToPageId ? "Tiêu đề trang:" : "Tiêu đề trang mới:"}
                    </label>
                    <input
                      id="template-picker-title-input"
                      value={titleDraft}
                      onChange={(e) => {
                        setTitleTouched(true);
                        setTitleDraft(e.target.value);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void handleSubmit();
                        }
                      }}
                      className="h-8 min-w-0 flex-1 rounded-lg border border-zinc-200/90 bg-zinc-50/70 px-3 text-xs font-medium text-zinc-900 outline-none focus:border-zinc-400 focus:bg-white focus:ring-2 focus:ring-zinc-900/10 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-100 dark:focus:border-white/30"
                    />
                  </div>
                </div>

                <div className="px-4 py-3 sm:px-5 sm:py-4 md:min-h-0 md:flex-1 md:overflow-y-auto">
                  {error && (
                    <div
                      role="alert"
                      className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
                    >
                      {error}
                    </div>
                  )}
                  {selected.kind === "custom" && loadingBodyId === selected.id && selected.body === null ? (
                    <p className="text-xs text-zinc-400">Đang tải nội dung mẫu…</p>
                  ) : previewRaw ? (
                    <pre className="overflow-x-auto rounded-xl border border-zinc-200/80 bg-zinc-50 p-3.5 font-mono text-xs leading-relaxed text-zinc-800 dark:border-white/[0.08] dark:bg-white/[0.03] dark:text-zinc-200">
                      <code>{previewBody}</code>
                    </pre>
                  ) : previewBody.trim() ? (
                    <ChatMarkdown text={previewBody} className="text-[13.5px] text-zinc-700 dark:text-zinc-200" />
                  ) : (
                    <p className="text-xs text-zinc-400">Mẫu này chưa có nội dung.</p>
                  )}
                </div>

                {/* Footer */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-200/70 bg-zinc-50/80 px-4 py-2.5 dark:border-white/[0.07] dark:bg-white/[0.02] sm:px-5 sm:py-3 md:shrink-0">
                  <div>
                    {selected.kind === "builtin" && getMizeClient().cloneBuiltinTemplate && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleCustomizeBuiltin()}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200/90 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
                      >
                        <Copy className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.75} />
                        Tùy biến thành mẫu riêng
                      </button>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={requestClose}
                      className="rounded-lg border border-zinc-200/90 bg-white px-3.5 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-white/[0.08]"
                    >
                      Hủy
                    </button>
                    <button
                      type="button"
                      disabled={busy || !selected}
                      onClick={() => void handleSubmit()}
                      className="rounded-lg bg-zinc-900 px-4 py-1.5 text-xs font-semibold text-white transition hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
                    >
                      {busy ? "Đang xử lý…" : request.applyToPageId ? "Áp dụng mẫu" : "Tạo trang"}
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <div className="flex flex-1 items-center justify-center p-6 text-xs text-zinc-400">
                {loadingList
                  ? "Đang tải danh sách mẫu…"
                  : foldedQuery
                    ? "Không tìm thấy mẫu phù hợp."
                    : "Chưa có mẫu nào."}
              </div>
            )}
          </div>
        </div>
      </div>
      </div>
    </div>
  );
}
