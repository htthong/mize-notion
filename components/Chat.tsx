"use client";

// Real AI chat for the Shell right slot (R-T8-chat-ui). Keeps the T5
// collapse/expand + localStorage behavior (owned by Shell); this component is
// the panel content: context bar, threaded messages, confirm cards,
// streaming + stop, error + retry with draft kept.
//
// Threads are per-pageId in memory (Map, survives page switches, NOT reload
// in v1). AI writes already happened server-side via PageService (same path
// as the autosave PATCH); on tool success the client only converges the open
// editor through the T6 editorRemote.setBody caret-preserve hook (+ refresh).

import { useEffect, useRef, useState } from "react";
import { useChat } from "@ai-sdk/react";
import type { UIMessage } from "ai";
import { usePages } from "@/store/usePages";
import { formatPageLinkLine } from "@/lib/pages/pagecard";
import { SettingsDialog } from "./SettingsDialog";

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(data?.error ?? `${init?.method ?? "GET"} ${url} failed: ${res.status}`);
  }
  return (await res.json()) as T;
}

type ToolResult = Record<string, unknown>;

function asResult(v: unknown): ToolResult | null {
  return v && typeof v === "object" ? (v as ToolResult) : null;
}

function messageText(m: UIMessage): string {
  if (m.content) return m.content;
  return (m.parts ?? [])
    .filter((p) => p.type === "text")
    .map((p) => (p.type === "text" ? p.text : ""))
    .join("");
}

export function Chat() {
  const { pages, currentId, refresh, select } = usePages();
  const [includeTree, setIncludeTree] = useState(true);
  const [hasKey, setHasKey] = useState<boolean | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);

  function refreshHasKey() {
    fetch("/api/ai/chat")
      .then((r) => r.json())
      .then((d) => setHasKey(Boolean((d as { hasKey?: boolean }).hasKey)))
      .catch(() => setHasKey(null));
  }
  const [opError, setOpError] = useState<string | null>(null);
  const [undone, setUndone] = useState<Set<string>>(new Set());
  const listRef = useRef<HTMLDivElement | null>(null);

  // Ref mirrors for use inside stable callbacks (onFinish / thread switch).
  const currentIdRef = useRef(currentId);
  currentIdRef.current = currentId;
  const pagesRef = useRef(pages);
  pagesRef.current = pages;
  const includeTreeRef = useRef(includeTree);
  includeTreeRef.current = includeTree;

  const chatBody = () => ({ pageId: currentIdRef.current, includeTree: includeTreeRef.current });

  const {
    messages,
    input,
    setInput,
    handleInputChange,
    handleSubmit,
    append,
    reload,
    stop,
    status,
    error,
    setMessages,
  } = useChat({
    api: "/api/ai/chat",
    onFinish: (msg) => {
      void (async () => {
        try {
          for (const part of msg.parts ?? []) {
            if (part.type !== "tool-invocation") continue;
            const inv = part.toolInvocation;
            if (inv.state !== "result") continue;
            const r = asResult(inv.result);
            if (!r || typeof r.error === "string" || r.needsConfirm === true) continue;
            if (inv.toolName === "updateContent" && typeof r.body === "string") {
              const meta = asResult(r.meta);
              if (meta && meta.id === currentIdRef.current) {
                const { editorRemote } = await import("./Editor");
                editorRemote.setBody?.(r.body);
              }
            } else if (
              inv.toolName === "createSubPage" &&
              typeof r.id === "string" &&
              typeof r.parentId === "string" &&
              typeof r.title === "string"
            ) {
              await insertCardLine(r.parentId, r.id, r.title);
            } else if (inv.toolName === "moveToTrash" && typeof r.id === "string" && "deletedFrom" in r) {
              if (r.id === currentIdRef.current) {
                const df = typeof r.deletedFrom === "string" ? r.deletedFrom : "root";
                select(df !== "root" && pagesRef.current[df] ? df : null);
              }
            } else if (
              inv.toolName === "renamePage" &&
              typeof r.id === "string" &&
              typeof r.title === "string" &&
              r.id === currentIdRef.current
            ) {
              // R-T9-title: AI rename of the open page converges the header
              // input through setTitleRemote (banner when focused).
              const { editorRemote } = await import("./Editor");
              editorRemote.setTitle?.(r.title);
            }
          }
        } catch (e) {
          setOpError((e as Error).message);
        }
        try {
          await refresh();
        } catch (e) {
          setOpError((e as Error).message);
        }
      })();
    },
  });

  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const inputRef = useRef(input);
  inputRef.current = input;
  const statusRef = useRef(status);
  statusRef.current = status;
  const stopRef = useRef(stop);
  stopRef.current = stop;

  // Per-pageId threads (in-memory Map; switching pages keeps each thread).
  const threadsRef = useRef(new Map<string, { messages: UIMessage[]; input: string }>());
  const curKeyRef = useRef<string>("__none__");
  const threadKey = currentId ?? "__none__";
  useEffect(() => {
    const prev = curKeyRef.current;
    if (prev === threadKey) return;
    if (statusRef.current === "streaming" || statusRef.current === "submitted") stopRef.current();
    threadsRef.current.set(prev, { messages: messagesRef.current, input: inputRef.current });
    const t = threadsRef.current.get(threadKey);
    setMessages(t?.messages ?? []);
    setInput(t?.input ?? "");
    curKeyRef.current = threadKey;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadKey]);

  useEffect(() => {
    refreshHasKey();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (Object.keys(pages).length === 0) void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, status]);

  useEffect(() => {
    if (!opError) return;
    const t = setTimeout(() => setOpError(null), 5000);
    return () => clearTimeout(t);
  }, [opError]);

  // R-T8-merge: after createSubPage 200 the CLIENT inserts the [[page:]] card
  // line into the parent (same as the T6 slash-create flow). No-op when the
  // line is already there (e.g. the model added it itself via updateContent).
  async function insertCardLine(parentId: string, childId: string, childTitle: string) {
    const detail = await api<{ body: string }>(`/api/pages/${parentId}`);
    if (detail.body.includes(`[[page:${childId}|`)) return;
    const linkLine = formatPageLinkLine(childId, childTitle);
    const base = detail.body.replace(/\s+$/, "");
    const newBody = base ? `${base}\n\n${linkLine}\n` : `${linkLine}\n`;
    await api(`/api/pages/${parentId}`, { method: "PATCH", body: JSON.stringify({ body: newBody }) });
    if (parentId === currentIdRef.current) {
      const { editorRemote } = await import("./Editor");
      editorRemote.setBody?.(newBody);
    }
  }

  async function undoUpdate(pageId: string, prevBody: string, toolCallId: string) {
    try {
      await api(`/api/pages/${pageId}`, { method: "PATCH", body: JSON.stringify({ body: prevBody }) });
      if (pageId === currentIdRef.current) {
        const { editorRemote } = await import("./Editor");
        editorRemote.setBody?.(prevBody);
      }
      setUndone((prev) => new Set(prev).add(toolCallId));
      await refresh();
    } catch (e) {
      setOpError((e as Error).message);
    }
  }

  const busy = status === "streaming" || status === "submitted";
  const sortedPages = Object.values(pages).sort((a, b) => a.title.localeCompare(b.title, "vi"));
  const current = currentId ? pages[currentId] : undefined;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {hasKey === false && (
        <div role="alert" className="rounded-xl border border-amber-200 bg-amber-50/80 px-2.5 py-1.5 text-xs text-amber-800 shadow-soft">
          Chưa cấu hình API key cho AI. Bấm <code>⚙</code> bên dưới để nhập key
          (lưu vào <code>settings.json</code>, không commit), hoặc dùng biến môi trường{" "}
          <code>OPENAI_API_KEY</code>.
        </div>
      )}

      <div className="flex items-center gap-1.5 text-xs" aria-label="Ngữ cảnh chat">
        <select
          value={currentId ?? ""}
          onChange={(e) => select(e.target.value || null)}
          aria-label="Trang ngữ cảnh"
          title="Trang ngữ cảnh"
          className="min-w-0 flex-1 rounded border bg-transparent px-1 py-1"
        >
          <option value="">(không có trang)</option>
          {sortedPages.map((p) => (
            <option key={p.id} value={p.id}>
              {p.title}
            </option>
          ))}
        </select>
        <label className="flex shrink-0 items-center gap-1 text-neutral-500" title="Kèm cây trang thu gọn trong prompt">
          <input type="checkbox" checked={includeTree} onChange={(e) => setIncludeTree(e.target.checked)} />
          cây
        </label>
        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          aria-label="Cài đặt"
          title="Cài đặt AI và thư mục data"
          className="shrink-0 rounded-lg px-1.5 py-1 text-neutral-500 transition hover:bg-stone-100 active:scale-95 dark:hover:bg-neutral-800"
        >
          ⚙
        </button>
      </div>
      {settingsOpen && <SettingsDialog onClose={() => setSettingsOpen(false)} onSaved={refreshHasKey} />}

      <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto text-sm" aria-live="polite" aria-label="Hội thoại">
        {messages.length === 0 && (
          <div className="text-xs text-neutral-500">
            <p>{current ? `Hỏi về “${current.title}”, hoặc nhờ tạo/sửa/xóa trang.` : "Mở một trang để chat có ngữ cảnh."}</p>
            <p className="mt-0.5">Lịch sử chat chỉ giữ trong phiên này.</p>
          </div>
        )}
        {messages.map((m) => (
          <div key={m.id} className="mb-2.5 animate-fade-in">
            <div className="mb-0.5 text-[11px] font-semibold text-neutral-500">{m.role === "user" ? "Bạn" : "AI"}</div>
            {m.role === "user" ? (
              <p className="whitespace-pre-wrap rounded-2xl rounded-br-md border border-indigo-100 bg-indigo-50/70 px-3 py-1.5 shadow-soft dark:border-indigo-900 dark:bg-indigo-950/40">{messageText(m)}</p>
            ) : (
              <div className="flex flex-col gap-1">
                {(m.parts ?? []).map((part, i) => {
                  if (part.type === "text") {
                    return (
                      <p key={i} className="whitespace-pre-wrap rounded-2xl rounded-bl-md border border-neutral-200/70 bg-white px-3 py-1.5 shadow-soft dark:border-neutral-700 dark:bg-neutral-900">
                        {part.text}
                      </p>
                    );
                  }
                  if (part.type !== "tool-invocation") return null;
                  const inv = part.toolInvocation;
                  if (inv.state === "partial-call" || inv.state === "call") {
                    return (
                      <p key={i} className="text-xs text-neutral-500">
                        🔧 {inv.toolName}…
                      </p>
                    );
                  }
                  const r = asResult(inv.result);
                  if (!r) return null;
                  if (typeof r.error === "string") {
                    return (
                      <p key={i} className="rounded-xl border border-red-200 bg-red-50/80 px-2 py-1 text-xs text-red-700 shadow-soft">
                        Lỗi {inv.toolName}: {String(r.error)}
                        {typeof r.currentBody === "string" ? " (đã rebase — model sẽ thử lại)" : ""}
                      </p>
                    );
                  }
                  if (r.needsConfirm === true) {
                    const preview = asResult(r.preview) ?? {};
                    const summary =
                      inv.toolName === "moveToTrash"
                        ? `xóa trang “${String(preview.title ?? preview.id)}”`
                        : `đổi tên “${String(preview.id)}” kèm folder`;
                    return (
                      <div
                        key={i}
                        className="rounded-xl border border-amber-200 bg-amber-50/70 px-2 py-1 text-xs shadow-soft"
                        role="group"
                        aria-label="Xác nhận thao tác"
                      >
                        <p className="font-semibold text-amber-800">Cần xác nhận: {summary}</p>
                        <ul className="mt-0.5 text-neutral-600">
                          {Object.entries(preview).map(([k, v]) => (
                            <li key={k}>
                              {k}: {String(v)}
                            </li>
                          ))}
                        </ul>
                        <div className="mt-1 flex gap-1">
                          <button
                            type="button"
                            onClick={() =>
                              void append(
                                { role: "user", content: `Xác nhận thực hiện: ${summary}.` },
                                { body: chatBody() },
                              )
                            }
                            className="rounded-lg border border-amber-400 px-2 py-0.5 font-medium shadow-sm transition hover:bg-amber-100 hover:shadow active:scale-95"
                          >
                            Xác nhận
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              void append(
                                { role: "user", content: "Hủy bỏ, không thực hiện thao tác đó." },
                                { body: chatBody() },
                              )
                            }
                            className="rounded-lg border border-neutral-200 px-2 py-0.5 transition hover:bg-white hover:shadow active:scale-95 dark:border-neutral-700"
                          >
                            Hủy
                          </button>
                        </div>
                      </div>
                    );
                  }
                  if (inv.toolName === "updateContent" && typeof r.body === "string") {
                    const meta = asResult(r.meta);
                    const metaId = meta?.id;
                    if (typeof metaId !== "string") return null;
                    const title = typeof meta?.title === "string" ? meta.title : metaId;
                    const undoneKey = inv.toolCallId;
                    return (
                      <div key={i} className="rounded-xl border border-neutral-200/70 bg-white px-2 py-1 text-xs shadow-soft" role="group" aria-label="Kết quả cập nhật">
                        <p>
                          Đã cập nhật nội dung “{title}”.
                          {!undone.has(undoneKey) && typeof r.prevBody === "string" && (
                            <button
                              type="button"
                              onClick={() => void undoUpdate(metaId, r.prevBody as string, undoneKey)}
                              className="ml-1 underline hover:text-neutral-600"
                            >
                              Hoàn tác
                            </button>
                          )}
                        </p>
                      </div>
                    );
                  }
                  if (inv.toolName === "createSubPage" && typeof r.title === "string") {
                    return (
                      <p key={i} className="text-xs text-neutral-600">
                        Đã tạo trang con “{r.title}” (đã chèn thẻ vào trang cha).
                      </p>
                    );
                  }
                  if (inv.toolName === "moveToTrash" && typeof r.id === "string") {
                    return (
                      <p key={i} className="text-xs text-neutral-600">
                        Đã xóa trang {r.id} vào thùng rác.
                      </p>
                    );
                  }
                  return (
                    <p key={i} className="text-xs text-neutral-600">
                      {inv.toolName}: xong.
                    </p>
                  );
                })}
              </div>
            )}
          </div>
        ))}
        {busy && <p className="text-xs text-neutral-500">AI đang trả lời…</p>}
      </div>

      {opError && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50/80 px-2.5 py-1.5 text-xs text-red-700 shadow-soft">
          {opError}
        </div>
      )}
      {error && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50/80 px-2.5 py-1.5 text-xs text-red-700 shadow-soft">
          Lỗi chat: {error.message}{" "}
          <button
            type="button"
            onClick={() => void reload({ body: chatBody() })}
            className="ml-1 font-medium underline"
          >
            Thử lại
          </button>
        </div>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          handleSubmit(e, { body: chatBody() });
        }}
        className="flex gap-1"
      >
        <input
          value={input}
          onChange={handleInputChange}
          placeholder="Nhắn cho AI…"
          aria-label="Nhắn cho AI"
          className="min-w-0 flex-1 rounded-xl border border-neutral-200 bg-white/80 px-2.5 py-1.5 text-sm outline-none transition placeholder:text-neutral-400 focus:border-indigo-300 focus:ring-2 focus:ring-indigo-100 dark:border-neutral-700 dark:bg-neutral-900"
        />
        {busy ? (
          <button
            type="button"
            onClick={() => stop()}
            className="shrink-0 rounded-xl border border-neutral-200 px-2.5 py-1.5 text-sm shadow-sm transition hover:shadow active:scale-95 dark:border-neutral-700"
          >
            Dừng
          </button>
        ) : (
          <button
            type="submit"
            disabled={!input.trim()}
            className="shrink-0 rounded-xl border border-neutral-200 bg-white/70 px-2.5 py-1.5 text-sm shadow-sm transition hover:shadow active:scale-95 disabled:opacity-50 dark:border-neutral-700 dark:bg-neutral-800"
          >
            Gửi
          </button>
        )}
      </form>
    </div>
  );
}
