"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { usePages } from "@/store/usePages";
import { treeChildren } from "@/lib/pages/selectors";
import type { IndexShape, PageMeta, TrashEntry } from "@/lib/pages/types";

// Left navigation tree. Store-driven (reads usePages, fetches via refresh);
// onSelect is an optional extra callback on top of store.select().
// Pure hierarchy helpers come from lib/pages/selectors (client-safe).

interface TreeProps {
  onSelect?: (id: string) => void;
}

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

export function Tree({ onSelect }: TreeProps = {}) {
  const { pages, trash, currentId, loading, error, refresh, select } = usePages();
  const [q, setQ] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [menuOpen, setMenuOpen] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [trashOpen, setTrashOpen] = useState(false);
  const [opError, setOpError] = useState<string | null>(null);
  const [emptyTarget, setEmptyTarget] = useState<TrashEntry | null>(null);
  const [understood, setUnderstood] = useState(false);
  const firstQ = useRef(true);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q), 300);
    return () => clearTimeout(t);
  }, [q]);

  // R-T9-t5minors: single fetch on mount — the mount effect above covers the
  // initial load; the debounced search effect skips its first run.
  useEffect(() => {
    if (firstQ.current) {
      firstQ.current = false;
      return;
    }
    void refresh(debouncedQ);
  }, [debouncedQ, refresh]);

  const idx: IndexShape = useMemo(
    () => ({ version: 1, updatedAt: "", pages, trash }),
    [pages, trash]
  );
  const searching = debouncedQ.trim().length > 0;

  const roots = useMemo(() => treeChildren(idx, "root"), [idx]);
  const orphans = useMemo(
    () =>
      Object.values(pages)
        .filter((p) => p.parentId !== "root" && !pages[p.parentId])
        .sort((a, b) => a.title.localeCompare(b.title, "vi")),
    [pages]
  );
  const flatResults = useMemo(
    () =>
      [...Object.values(pages)].sort((a, b) => a.title.localeCompare(b.title, "vi")),
    [pages]
  );

  const toggle = (id: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const pick = (id: string) => {
    select(id);
    setMenuOpen(null);
    onSelect?.(id);
  };

  const createChild = async (parentId: string) => {
    setOpError(null);
    setMenuOpen(null);
    try {
      const meta = await api<PageMeta>("/api/pages", {
        method: "POST",
        body: JSON.stringify({ title: "Trang mới", parentId }),
      });
      await refresh(debouncedQ);
      pick(meta.id);
      setDraft(meta.title);
      setRenaming(meta.id);
    } catch (e) {
      setOpError((e as Error).message);
    }
  };

  const commitRename = async (id: string) => {
    const title = draft.trim();
    setRenaming(null);
    if (!title || title === pages[id]?.title) return;
    setOpError(null);
    try {
      await api<PageMeta>(`/api/pages/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ title }),
      });
      await refresh(debouncedQ);
    } catch (e) {
      setOpError((e as Error).message);
    }
  };

  const removePage = async (page: PageMeta) => {
    setMenuOpen(null);
    if (!window.confirm(`Xóa "${page.title}" vào thùng rác?`)) return;
    setOpError(null);
    try {
      await api(`/api/pages/${page.id}`, { method: "DELETE" });
      if (currentId === page.id) select(null);
      await refresh(debouncedQ);
    } catch (e) {
      setOpError((e as Error).message);
    }
  };

  // R-T9-apis: restore one trash entry (missing parent -> root + Orphan).
  const restoreEntry = async (id: string) => {
    setOpError(null);
    try {
      const meta = await api<PageMeta>(`/api/pages/${id}/restore`, { method: "POST" });
      await refresh(debouncedQ);
      pick(meta.id);
    } catch (e) {
      setOpError((e as Error).message);
    }
  };

  const openEmpty = (t: TrashEntry) => {
    setUnderstood(false);
    setEmptyTarget(t);
  };

  // R-T9-empty-confirm: per-entry permanent delete, only after the 2-step
  // dialog (name + affected descendants + "Tôi hiểu" checkbox).
  const confirmEmpty = async () => {
    if (!emptyTarget || !understood) return;
    const id = emptyTarget.id;
    setEmptyTarget(null);
    setUnderstood(false);
    setOpError(null);
    try {
      await api(`/api/pages/${id}?permanent=true`, { method: "DELETE" });
      await refresh(debouncedQ);
    } catch (e) {
      setOpError((e as Error).message);
    }
  };

  const focusRow = (el: HTMLElement | null, dir: 1 | -1) => {
    if (!el) return;
    const rows = Array.from(document.querySelectorAll<HTMLElement>("[data-tree-row]"));
    const i = rows.indexOf(el);
    rows[i + dir]?.focus();
  };

  const rowKey = (el: HTMLElement | null, e: React.KeyboardEvent, page: PageMeta, hasKids: boolean) => {
    if (e.key === "Enter") pick(page.id);
    else if (e.key === "ArrowDown") {
      e.preventDefault();
      focusRow(el, 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      focusRow(el, -1);
    } else if (e.key === "ArrowRight" && hasKids && collapsed.has(page.id)) toggle(page.id);
    else if (e.key === "ArrowLeft" && hasKids && !collapsed.has(page.id)) toggle(page.id);
  };

  const renderRow = (page: PageMeta, depth: number) => {
    // R-T9-t5minors: search-mode rows are leaves — no re-expand of kids.
    const kids = searching ? [] : treeChildren(idx, page.id);
    const isCollapsed = collapsed.has(page.id);
    const selected = currentId === page.id;
    return (
      <div key={page.id}>
        <div
          data-tree-row
          tabIndex={0}
          role="treeitem"
          aria-selected={selected}
          aria-expanded={kids.length > 0 ? !isCollapsed : undefined}
          onClick={() => pick(page.id)}
          onKeyDown={(e) => rowKey(e.currentTarget, e, page, kids.length > 0)}
          className={`group flex w-full items-center gap-1 rounded-lg px-1.5 py-1 text-sm outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-indigo-200 ${
            selected
              ? "bg-indigo-50 font-medium text-indigo-950 ring-1 ring-inset ring-indigo-100 dark:bg-indigo-950/40 dark:text-indigo-100 dark:ring-indigo-900"
              : "hover:bg-stone-100 dark:hover:bg-neutral-800/70"
          }`}
          style={{ paddingLeft: `${depth * 16 + 4}px` }}
        >
          <button
            type="button"
            aria-label={isCollapsed ? "Mở rộng" : "Thu gọn"}
            onClick={(e) => {
              e.stopPropagation();
              toggle(page.id);
            }}
            className={`w-4 shrink-0 text-neutral-400 transition-transform duration-200 ${kids.length === 0 ? "invisible" : ""} ${
              isCollapsed ? "" : "rotate-90"
            }`}
          >
            ▸
          </button>
          <span aria-hidden className="shrink-0">
            📄
          </span>
          {renaming === page.id ? (
            <input
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Enter") void commitRename(page.id);
                else if (e.key === "Escape") setRenaming(null);
              }}
              onBlur={() => void commitRename(page.id)}
              className="min-w-0 flex-1 rounded border px-1 text-sm"
            />
          ) : (
            <span className="min-w-0 flex-1 truncate" title={page.title}>
              {page.title}
            </span>
          )}
          <button
            type="button"
            aria-label={`Tạo trang con của ${page.title}`}
            title="Tạo trang con"
            onClick={(e) => {
              e.stopPropagation();
              void createChild(page.id);
            }}
            className="shrink-0 rounded-lg px-1 text-neutral-500 transition hover:bg-stone-200 active:scale-95 dark:hover:bg-neutral-700"
          >
            +
          </button>
          <button
            type="button"
            aria-label={`Tùy chọn cho ${page.title}`}
            aria-haspopup="menu"
            aria-expanded={menuOpen === page.id}
            title="Tùy chọn"
            onClick={(e) => {
              e.stopPropagation();
              setMenuOpen((m) => (m === page.id ? null : page.id));
            }}
            className="shrink-0 rounded-lg px-1 text-neutral-500 transition hover:bg-stone-200 active:scale-95 dark:hover:bg-neutral-700"
          >
            …
          </button>
        </div>
        {menuOpen === page.id && (
          <>
            <div className="fixed inset-0 z-10" onClick={() => setMenuOpen(null)} />
            <div
              role="menu"
              className="absolute z-20 ml-8 animate-pop-in overflow-hidden rounded-xl border border-neutral-200/80 bg-white shadow-lift dark:border-neutral-700 dark:bg-neutral-900"
              style={{ marginTop: -4 }}
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => void createChild(page.id)}
                className="block w-full px-3 py-1.5 text-left text-sm transition-colors hover:bg-stone-100 dark:hover:bg-neutral-800"
              >
                Tạo trang con
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(null);
                  setDraft(page.title);
                  setRenaming(page.id);
                }}
                className="block w-full px-3 py-1.5 text-left text-sm transition-colors hover:bg-stone-100 dark:hover:bg-neutral-800"
              >
                Đổi tên
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => void removePage(page)}
                className="block w-full px-3 py-1.5 text-left text-sm text-red-600 transition-colors hover:bg-red-50 dark:hover:bg-red-950/50"
              >
                Xóa
              </button>
            </div>
          </>
        )}
        {!isCollapsed && kids.map((k) => renderRow(k, depth + 1))}
      </div>
    );
  };

  const banner = error ?? opError;

  return (
    <div className="flex h-full flex-col" role="tree" aria-label="Cây trang">
      <div className="flex items-center gap-1 px-2 pb-1">
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Tìm kiếm…"
          aria-label="Tìm kiếm trang"
          className="min-w-0 flex-1 rounded-xl border border-neutral-200 bg-white/80 px-2.5 py-1.5 text-sm outline-none transition placeholder:text-neutral-400 focus:border-indigo-300 focus:ring-2 focus:ring-indigo-100 dark:border-neutral-700 dark:bg-neutral-900"
        />
        <button
          type="button"
          aria-label="Tạo trang gốc"
          title="Tạo trang gốc"
          onClick={() => void createChild("root")}
          className="shrink-0 rounded-xl border border-neutral-200 bg-white/70 px-2 py-1 text-sm shadow-sm transition hover:shadow active:scale-95 dark:border-neutral-700 dark:bg-neutral-800"
        >
          +
        </button>
      </div>
      {banner && (
        <div role="alert" className="mx-2 mb-1 rounded-xl border border-red-200 bg-red-50/80 px-2.5 py-1.5 text-xs text-red-700 shadow-soft">
          {banner}{" "}
          <button type="button" className="underline" onClick={() => void refresh(debouncedQ)}>
            Thử lại
          </button>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto px-1 pb-2">
        {loading && Object.keys(pages).length === 0 ? (
          <div aria-label="Đang tải" className="space-y-1.5 px-2 pt-1">
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-6 animate-pulse rounded-lg bg-neutral-200/70 dark:bg-neutral-800" />
            ))}
          </div>
        ) : searching ? (
          flatResults.length === 0 ? (
            <p className="px-2 pt-1 text-sm text-neutral-500">Không tìm thấy trang nào.</p>
          ) : (
            flatResults.map((p) => renderRow(p, 0))
          )
        ) : roots.length === 0 && orphans.length === 0 ? (
          <p className="px-2 pt-1 text-sm text-neutral-500">Chưa có trang nào. Nhấn + để tạo trang đầu tiên.</p>
        ) : (
          <>
            {roots.map((p) => renderRow(p, 0))}
            {orphans.length > 0 && (
              <div className="mt-2">
                <div className="flex items-center gap-1 px-2 text-xs font-semibold uppercase text-amber-600">
                  Orphan
                  <span
                    className="rounded-full bg-amber-100 px-1.5 text-[11px] font-bold text-amber-800 dark:bg-amber-900 dark:text-amber-200"
                    aria-label={`${orphans.length} trang mồ côi`}
                  >
                    {orphans.length}
                  </span>
                </div>
                {orphans.map((p) => renderRow(p, 1))}
              </div>
            )}
          </>
        )}
        {!searching && (
          <div className="mt-2 border-t pt-1">
            <button
              type="button"
              onClick={() => setTrashOpen((v) => !v)}
              aria-expanded={trashOpen}
              className="flex w-full items-center gap-1 px-2 py-1 text-left text-sm text-neutral-500"
            >
              <span className="w-4">{trashOpen ? "▾" : "▸"}</span>🗑 Thùng rác ({trash.length})
            </button>
            {trashOpen &&
              (trash.length === 0 ? (
                <p className="px-6 text-xs text-neutral-400">Thùng rác trống.</p>
              ) : (
                trash.map((t) => {
                  const title = t.title || t.id;
                  const from =
                    t.deletedFrom === "root" ? "gốc" : pages[t.deletedFrom]?.title ?? t.deletedFrom;
                  return (
                    <div key={t.id} className="flex items-center gap-1 px-6 py-0.5 text-xs text-neutral-500">
                      <span className="min-w-0 flex-1 truncate" title={`${title} (từ ${from})`}>
                        {title} <span className="text-neutral-400">· từ {from}</span>
                      </span>
                      <button
                        type="button"
                        aria-label={`Khôi phục ${title}`}
                        title="Khôi phục"
                        onClick={() => void restoreEntry(t.id)}
                        className="shrink-0 rounded-lg border border-neutral-200 bg-white/70 px-1.5 py-0.5 text-xs shadow-sm transition hover:shadow active:scale-95 dark:border-neutral-700 dark:bg-neutral-800"
                      >
                        <span aria-hidden>↩</span>
                      </button>
                      <button
                        type="button"
                        aria-label={`Xóa hẳn ${title}`}
                        title="Xóa hẳn khỏi đĩa"
                        onClick={() => openEmpty(t)}
                        className="shrink-0 rounded-lg border border-red-200 bg-white/70 px-1.5 py-0.5 text-xs text-red-600 shadow-sm transition hover:bg-red-50 hover:shadow active:scale-95 dark:border-red-900 dark:bg-neutral-800 dark:hover:bg-red-950/60"
                      >
                        <span aria-hidden>🗑</span>
                      </button>
                    </div>
                  );
                })
              ))}
          </div>
        )}
      </div>
      {emptyTarget && (
        <EmptyConfirm
          entry={emptyTarget}
          affected={countAffected(pages, emptyTarget.id)}
          understood={understood}
          onToggleUnderstood={setUnderstood}
          onCancel={() => setEmptyTarget(null)}
          onConfirm={() => void confirmEmpty()}
        />
      )}
    </div>
  );
}

// Number of live pages transitively parented under a trashed id (they stay
// as orphans at root when the entry is emptied).
function countAffected(pages: Record<string, PageMeta>, id: string): number {
  let n = 0;
  const stack = Object.values(pages).filter((p) => p.parentId === id);
  while (stack.length > 0) {
    const p = stack.pop()!;
    n++;
    for (const c of Object.values(pages)) if (c.parentId === p.id) stack.push(c);
  }
  return n;
}

// R-T9-empty-confirm: custom 2-step dialog (NOT window.confirm) — names the
// page, states affected descendants, requires the "Tôi hiểu" checkbox.
// Closes on Esc (ui-spec §7).
function EmptyConfirm({
  entry,
  affected,
  understood,
  onToggleUnderstood,
  onCancel,
  onConfirm,
}: {
  entry: TrashEntry;
  affected: number;
  understood: boolean;
  onToggleUnderstood: (v: boolean) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div className="fixed inset-0 z-30 flex items-center justify-center bg-black/30" onClick={onCancel}>
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={`Xóa hẳn ${entry.title || entry.id}`}
        aria-describedby="empty-trash-desc"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") onCancel();
        }}
        className="mx-4 w-full max-w-sm animate-pop-in rounded-2xl border border-neutral-200/80 bg-white p-5 shadow-lift dark:border-neutral-700 dark:bg-neutral-900"
      >
        <p className="text-sm font-semibold">Xóa hẳn “{entry.title || entry.id}”?</p>
        <p id="empty-trash-desc" className="mt-1 text-xs text-neutral-600 dark:text-neutral-400">
          Trang này sẽ bị xóa khỏi đĩa, không thể khôi phục.{" "}
          {affected > 0
            ? `${affected} trang con/cháu đang mồ côi dưới nó sẽ ở lại gốc.`
            : "Không có trang con/cháu nào bị ảnh hưởng."}
        </p>
        <label className="mt-3 flex cursor-pointer items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={understood}
            onChange={(e) => onToggleUnderstood(e.target.checked)}
            aria-label="Tôi hiểu, xóa hẳn khỏi đĩa"
          />
          Tôi hiểu, xóa hẳn khỏi đĩa
        </label>
        <div className="mt-3 flex justify-end gap-2">
          <button
            type="button"
            autoFocus
            onClick={onCancel}
            className="rounded-xl border border-neutral-200 px-3 py-1.5 text-sm shadow-sm transition hover:bg-stone-100 hover:shadow active:scale-95 dark:border-neutral-700 dark:hover:bg-neutral-800"
          >
            Hủy
          </button>
          <button
            type="button"
            disabled={!understood}
            onClick={onConfirm}
            aria-label={`Xác nhận xóa hẳn ${entry.id}`}
            className="rounded-xl border border-red-600 bg-red-500 px-3 py-1.5 text-sm font-medium text-white shadow-soft transition hover:bg-red-600 hover:shadow active:scale-95 disabled:opacity-40"
          >
            Xóa hẳn
          </button>
        </div>
      </div>
    </div>
  );
}
