import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("zustand", async () => {
  const actual = await vi.importActual<typeof import("zustand")>("zustand");
  const attach = <T,>(store: {
    getState: () => T;
    setState: unknown;
    subscribe: unknown;
    getInitialState: () => T;
  }) => {
    const hook = (selector?: (s: T) => unknown) =>
      selector ? selector(store.getState()) : store.getState();
    return Object.assign(hook, store);
  };
  const wrappedCreate = ((createState?: unknown) => {
    const createImpl = actual.create as unknown as (fn: unknown) => {
      getState: () => unknown;
      setState: unknown;
      subscribe: unknown;
      getInitialState: () => unknown;
    };
    if (!createState) {
      return (fn: unknown) => attach(createImpl(fn));
    }
    return attach(createImpl(createState));
  }) as unknown as typeof actual.create;
  return {
    ...actual,
    create: wrappedCreate,
  };
});

import { CommandPalette } from "../components/CommandPalette";
import { Shell } from "../components/Shell";
import { Tree, type TreeProps } from "../components/Tree";
import { recentPageContextLabel, recentPages } from "../lib/pages/selectors";
import type { PageMeta } from "../lib/pages/types";
import { resetMizeClient } from "../src/client";
import { useNotifications } from "../store/useNotifications";
import { usePages } from "../store/usePages";
import { useTasks } from "../store/useTasks";
import { useWorkspaceView } from "../store/useWorkspaceView";

function makePage(id: string, title: string, overrides: Partial<PageMeta> = {}): PageMeta {
  return {
    id,
    title,
    folder: `${id}_folder`,
    parentId: "root",
    updated: "2026-12-01T08:00:00.000Z",
    linksOut: [],
    ...overrides,
  };
}

function resetStores() {
  resetMizeClient();
  useNotifications.setState({
    unread: [],
    missedPopup: [],
    scheduled: [],
    aiThreadOpen: false,
    aiPreviewDismissed: false,
    soundEnabled: true,
    loading: false,
    error: null,
  });
  usePages.setState({
    pages: {},
    trash: [],
    currentId: null,
    loading: false,
    error: null,
  });
  useTasks.setState({
    tasks: [],
    loading: false,
    error: null,
  });
  useWorkspaceView.setState({ view: "page", focusedTaskId: null });
}

afterEach(() => {
  resetStores();
});

describe("recentPages & recentPageContextLabel selectors", () => {
  it("sorts descending by updated, caps at limit, excludes templates by default, and tie-breaks deterministically", () => {
    const pages: Record<string, PageMeta> = {
      p_old: makePage("p_old", "Cũ nhất", { updated: "2026-11-28T08:00:00.000Z" }),
      p_b: makePage("p_b", "Bình minh", { updated: "2026-12-01T10:00:00.000Z" }),
      p_a2: makePage("p_a2", "An bình", { updated: "2026-12-01T10:00:00.000Z" }),
      p_a1: makePage("p_a1", "An bình", { updated: "2026-12-01T10:00:00.000Z" }),
      tpl_newest: makePage("tpl_newest", "Mẫu mới nhất", {
        updated: "2026-12-02T11:00:00.000Z",
        isTemplate: true,
      }),
      p_newest: makePage("p_newest", "Mới nhất", { updated: "2026-12-02T09:00:00.000Z" }),
    };

    expect(recentPages(pages, 0)).toEqual([]);
    expect(recentPages(pages, -3)).toEqual([]);

    expect(recentPages(pages, 4).map((p) => p.id)).toEqual([
      "p_newest",
      "p_a1",
      "p_a2",
      "p_b",
    ]);

    expect(
      recentPages(pages, 3, { includeTemplates: true }).map((p) => p.id)
    ).toEqual(["tpl_newest", "p_newest", "p_a1"]);
  });

  it("resolves context labels for root, empty parentId, parent title, orphan, and template", () => {
    const parent = makePage("parent1", "Dự án Q4");
    const rootPage = makePage("p_root", "Trang gốc", { parentId: "root" });
    const emptyParentPage = makePage("p_empty", "Trang gốc rỗng", { parentId: "" });
    const childPage = makePage("p_child", "Trang con", { parentId: "parent1" });
    const orphanPage = makePage("p_orphan", "Trang mồ côi", { parentId: "deleted_99" });
    const tplPage = makePage("p_tpl", "Mẫu riêng", {
      parentId: "deleted_99",
      isTemplate: true,
    });

    const pages: Record<string, PageMeta> = {
      parent1: parent,
      p_root: rootPage,
      p_empty: emptyParentPage,
      p_child: childPage,
      p_orphan: orphanPage,
      p_tpl: tplPage,
    };

    expect(recentPageContextLabel(rootPage, pages)).toBe("Gốc");
    expect(recentPageContextLabel(emptyParentPage, pages)).toBe("Gốc");
    expect(recentPageContextLabel(childPage, pages)).toBe("Dự án Q4");
    expect(recentPageContextLabel(orphanPage, pages)).toBe("Orphan");
    expect(recentPageContextLabel(tplPage, pages)).toBe("Mẫu của tôi");
  });

  it("keeps CommandPalette recent section ordered via recentPages with templates included", () => {
    usePages.setState({
      pages: {
        old1: makePage("old1", "Trang cũ", { updated: "2026-11-01T00:00:00.000Z" }),
        tpl1: makePage("tpl1", "Mẫu ưu tiên", {
          updated: "2026-12-02T10:00:00.000Z",
          isTemplate: true,
        }),
        new1: makePage("new1", "Trang mới nhất", { updated: "2026-12-01T12:00:00.000Z" }),
      },
    });

    const CommandPaletteComp = CommandPalette as ComponentType<
      React.ComponentProps<typeof CommandPalette>
    >;
    const html = renderToStaticMarkup(
      createElement(CommandPaletteComp, {
        onClose: () => {},
        onSelectPage: () => {},
        onCreatePage: () => {},
        onOpenSettings: () => {},
        onToggleAI: () => {},
        onCycleTheme: () => {},
      })
    );

    const tplIdx = html.indexOf("Mẫu ưu tiên");
    const newIdx = html.indexOf("Trang mới nhất");
    const oldIdx = html.indexOf("Trang cũ");
    expect(tplIdx).toBeGreaterThan(-1);
    expect(newIdx).toBeGreaterThan(tplIdx);
    expect(oldIdx).toBeGreaterThan(newIdx);
    expect(html).toContain(">Mẫu<");
  });
});

describe("Tree Gần đây sidebar section", () => {
  it("omits tree-recent when workspace has no pages or only custom templates", () => {
    const TreeComp = Tree as ComponentType<TreeProps>;

    usePages.setState({ pages: {}, currentId: null });
    const emptyHtml = renderToStaticMarkup(createElement(TreeComp));
    expect(emptyHtml).not.toContain('data-testid="tree-recent"');

    usePages.setState({
      pages: {
        tpl1: makePage("tpl1", "Mẫu chỉ đọc", {
          isTemplate: true,
          updated: "2026-12-02T11:00:00.000Z",
        }),
      },
      currentId: null,
    });
    const templatesOnlyHtml = renderToStaticMarkup(createElement(TreeComp));
    expect(templatesOnlyHtml).not.toContain('data-testid="tree-recent"');
  });

  it("renders up to 5 recent non-template items in descending updated order, marks active page, and omits data-tree-row", () => {
    const TreeComp = Tree as ComponentType<TreeProps>;
    usePages.setState({
      pages: {
        p1: makePage("p1", "Trang 01", { updated: "2026-12-01T01:00:00.000Z" }),
        p2: makePage("p2", "Trang 02", { updated: "2026-12-01T02:00:00.000Z" }),
        p3: makePage("p3", "Trang 03", { updated: "2026-12-01T03:00:00.000Z" }),
        p4: makePage("p4", "Trang 04", { updated: "2026-12-01T04:00:00.000Z" }),
        p5: makePage("p5", "Trang 05", { updated: "2026-12-01T05:00:00.000Z" }),
        p6: makePage("p6", "Trang 06", { updated: "2026-12-01T06:00:00.000Z" }),
        tpl1: makePage("tpl1", "Mẫu mới nhất", {
          isTemplate: true,
          updated: "2026-12-02T09:00:00.000Z",
        }),
      },
      currentId: "p5",
    });
    useWorkspaceView.setState({ view: "page" });

    const html = renderToStaticMarkup(createElement(TreeComp));
    expect(html).toContain('data-testid="tree-recent"');

    const recentSectionMatch = html.match(
      /<div data-testid="tree-recent"[\s\S]*?(?=<div class="space-y-0\.5">)/
    );
    expect(recentSectionMatch).toBeTruthy();
    const recentHtml = recentSectionMatch![0];

    const recentButtons = recentHtml.match(/<button[^>]*data-testid="tree-recent-item"[^>]*>/g) ?? [];
    expect(recentButtons).toHaveLength(5);
    for (const btnTag of recentButtons) {
      expect(btnTag).not.toContain("data-tree-row");
    }

    expect(recentHtml).not.toContain("Mẫu mới nhất");
    expect(recentHtml).not.toContain("Trang 01");

    const idx6 = recentHtml.indexOf("Trang 06");
    const idx5 = recentHtml.indexOf("Trang 05");
    const idx4 = recentHtml.indexOf("Trang 04");
    const idx3 = recentHtml.indexOf("Trang 03");
    const idx2 = recentHtml.indexOf("Trang 02");
    expect(idx6).toBeGreaterThan(-1);
    expect(idx5).toBeGreaterThan(idx6);
    expect(idx4).toBeGreaterThan(idx5);
    expect(idx3).toBeGreaterThan(idx4);
    expect(idx2).toBeGreaterThan(idx3);

    const activeBtnMatch = recentHtml.match(
      /<button[^>]*data-testid="tree-recent-item"[^>]*aria-current="page"[^>]*>[\s\S]*?<\/button>/
    );
    expect(activeBtnMatch).toBeTruthy();
    expect(activeBtnMatch![0]).toContain("Trang 05");
  });
});

describe("Shell welcome screen Gần đây grid", () => {
  it("omits welcome-recent when workspace has no pages or only custom templates", () => {
    useWorkspaceView.setState({ view: "page" });

    usePages.setState({ pages: {}, currentId: null });
    const emptyHtml = renderToStaticMarkup(
      createElement(Shell, { initialViewport: "desktop", initialLeftOpen: false })
    );
    expect(emptyHtml).not.toContain('data-testid="welcome-recent"');

    usePages.setState({
      pages: {
        tpl1: makePage("tpl1", "Mẫu chỉ đọc", {
          isTemplate: true,
          updated: "2026-12-02T11:00:00.000Z",
        }),
      },
      currentId: null,
    });
    const templatesOnlyHtml = renderToStaticMarkup(
      createElement(Shell, { initialViewport: "desktop", initialLeftOpen: false })
    );
    expect(templatesOnlyHtml).not.toContain('data-testid="welcome-recent"');
  });

  it("renders up to 6 recent cards sorted by updated desc, excludes templates, shows context labels, and omits dangling separator when updated is invalid", () => {
    const nowIso = new Date().toISOString();
    useWorkspaceView.setState({ view: "page" });
    usePages.setState({
      pages: {
        p_parent: makePage("p_parent", "Dự án A", {
          updated: "2026-12-01T07:00:00.000Z",
        }),
        p_newest: makePage("p_newest", "Trang mới nhất", {
          parentId: "root",
          updated: nowIso,
        }),
        p_child: makePage("p_child", "Trang con hợp lệ", {
          parentId: "p_parent",
          updated: "2026-12-01T09:00:00.000Z",
        }),
        p_four: makePage("p_four", "Trang thứ tư", {
          parentId: "root",
          updated: "2026-12-01T08:00:00.000Z",
        }),
        p_five: makePage("p_five", "Trang thứ năm", {
          parentId: "root",
          updated: "2026-12-01T06:00:00.000Z",
        }),
        p_orphan_bad: makePage("p_orphan_bad", "Trang mồ côi không ngày", {
          parentId: "missing_parent",
          updated: "000-invalid-date",
        }),
        p_empty_date: makePage("p_empty_date", "Trang thiếu ngày", {
          parentId: "p_parent",
          updated: "",
        }),
        tpl_top: makePage("tpl_top", "Mẫu bị loại", {
          isTemplate: true,
          updated: "2099-01-01T00:00:00.000Z",
        }),
      },
      currentId: null,
    });

    const html = renderToStaticMarkup(
      createElement(Shell, { initialViewport: "desktop", initialLeftOpen: true })
    );

    const mainMatch = html.match(/<main[^>]*>([\s\S]*?)<\/main>/);
    expect(mainMatch).toBeTruthy();
    const mainHtml = mainMatch![1];

    expect(mainHtml).toContain('data-testid="welcome-recent"');
    const cards =
      mainHtml.match(/<button[^>]*data-testid="welcome-recent-item"[\s\S]*?<\/button>/g) ?? [];
    expect(cards).toHaveLength(6);

    expect(mainHtml).not.toContain("Mẫu bị loại");
    expect(mainHtml).not.toContain("Trang thiếu ngày");

    expect(cards[0]).toContain("Trang mới nhất");
    expect(cards[0]).toContain("Gốc · Vừa xong");

    expect(cards[1]).toContain("Trang con hợp lệ");
    expect(cards[1]).toContain("Dự án A · ");

    expect(cards[5]).toContain("Trang mồ côi không ngày");
    expect(cards[5]).toContain(">Orphan<");
    expect(cards[5]).not.toContain("Orphan ·");
  });
});
