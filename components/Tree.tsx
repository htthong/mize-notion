"use client";

import { useEffect, useMemo, useState } from "react";
import { usePages } from "@/store/usePages";
import { treeChildren } from "@/lib/pages/selectors";
import type { IndexShape, PageMeta } from "@/lib/pages/types";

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

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q), 300);
    return () => clearTimeout(t);
  }, [q]);

  useEffect(() => {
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
    const kids = treeChildren(idx, page.id);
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
          className={`group flex w-full items-center gap-1 rounded px-1 py-1 text-sm outline-none focus:bg-neutral-200 dark:focus:bg-neutral-800 ${
            selected ? "bg-neutral-200 font-medium dark:bg-neutral-800" : "hover:bg-neutral-100 dark:hover:bg-neutral-900"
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
            className={`w-4 shrink-0 text-neutral-500 ${kids.length === 0 ? "invisible" : ""}`}
          >
            {isCollapsed ? "▸" : "▾"}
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
            className="shrink-0 rounded px-1 text-neutral-500 hover:bg-neutral-300 dark:hover:bg-neutral-700"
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
            className="shrink-0 rounded px-1 text-neutral-500 hover:bg-neutral-300 dark:hover:bg-neutral-700"
          >
            …
          </button>
        </div>
        {menuOpen === page.id && (
          <>
            <div className="fixed inset-0 z-10" onClick={() => setMenuOpen(null)} />
            <div
              role="menu"
              className="absolute z-20 ml-8 rounded border bg-white shadow-md dark:bg-neutral-900"
              style={{ marginTop: -4 }}
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => void createChild(page.id)}
                className="block w-full px-3 py-1.5 text-left text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800"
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
                className="block w-full px-3 py-1.5 text-left text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800"
              >
                Đổi tên
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => void removePage(page)}
                className="block w-full px-3 py-1.5 text-left text-sm text-red-600 hover:bg-neutral-100 dark:hover:bg-neutral-800"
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
          className="min-w-0 flex-1 rounded border px-2 py-1 text-sm"
        />
        <button
          type="button"
          aria-label="Tạo trang gốc"
          title="Tạo trang gốc"
          onClick={() => void createChild("root")}
          className="shrink-0 rounded border px-2 py-1 text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800"
        >
          +
        </button>
      </div>
      {banner && (
        <div role="alert" className="mx-2 mb-1 rounded border border-red-300 bg-red-50 px-2 py-1 text-xs text-red-700">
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
              <div key={i} className="h-6 animate-pulse rounded bg-neutral-200 dark:bg-neutral-800" />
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
                <div className="px-2 text-xs font-semibold uppercase text-amber-600">Orphan</div>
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
                trash.map((t) => (
                  <div key={t.id} className="truncate px-6 py-0.5 text-xs text-neutral-500" title={`${t.id} (từ ${t.deletedFrom})`}>
                    {t.id} <span className="text-neutral-400">· từ {t.deletedFrom}</span>
                  </div>
                ))
              ))}
          </div>
        )}
      </div>
    </div>
  );
}
