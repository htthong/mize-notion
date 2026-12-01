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
import { PageIcon } from "../components/PageIcon";
import { TemplatePickerModal } from "../components/TemplatePickerModal";
import { Tree, type TreeProps } from "../components/Tree";
import { formatLucideIconValue, parseLucideIconKey } from "../lib/pages/icons";
import {
  canReparent,
  orphanRegularPages,
  regularTreeChildren,
  templatePages,
  validParentCandidates,
} from "../lib/pages/selectors";
import type { IndexShape, PageMeta } from "../lib/pages/types";
import { getLocalTemplateDateContext, resolveTemplateVars } from "../lib/templates/vars";
import { resetMizeClient } from "../src/client";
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
  useWorkspaceView.setState({ view: "page" });
}

afterEach(() => {
  resetStores();
});

describe("BL-19 Page Templates helpers & UI", () => {
  it("formats local ISO week label and resolves template variables consistently", () => {
    const dec1 = new Date(2026, 11, 1); // 2026-12-01 (Tuesday)
    const ctx = getLocalTemplateDateContext(dec1);
    expect(ctx.localDate).toBe("2026-12-01");
    expect(ctx.weekLabel).toBe("W49 · 30/11–06/12");

    // Year boundary: 2025-12-29 is Monday of 2026-W01
    const dec29 = new Date(2025, 11, 29);
    const boundaryCtx = getLocalTemplateDateContext(dec29);
    expect(boundaryCtx.localDate).toBe("2025-12-29");
    expect(boundaryCtx.weekLabel).toBe("W01 · 29/12–04/01");

    // 53-week ISO year boundary: 2020-12-31 and 2021-01-01 are in 2020-W53
    const ctx2020 = getLocalTemplateDateContext(new Date(2020, 11, 31));
    expect(ctx2020.localDate).toBe("2020-12-31");
    expect(ctx2020.weekLabel).toBe("W53 · 28/12–03/01");

    const ctx2021 = getLocalTemplateDateContext(new Date(2021, 0, 1));
    expect(ctx2021.localDate).toBe("2021-01-01");
    expect(ctx2021.weekLabel).toBe("W53 · 28/12–03/01");

    // 2024-12-30 is Monday of 2025-W01
    const ctx2024 = getLocalTemplateDateContext(new Date(2024, 11, 30));
    expect(ctx2024.localDate).toBe("2024-12-30");
    expect(ctx2024.weekLabel).toBe("W01 · 30/12–05/01");

    expect(
      resolveTemplateVars("# {{title}}\n{{date}} · {{week}}", ctx, "  Nghiên cứu  ")
    ).toBe("# Nghiên cứu\n2026-12-01 · W49 · 30/11–06/12");
    expect(resolveTemplateVars("{{title}}", ctx, "   ")).toBe("Trang mới");
    expect(resolveTemplateVars("# {{title}}", ctx, "Ngân sách $100 & $& + $$ + $1")).toBe(
      "# Ngân sách $100 & $& + $$ + $1"
    );
  });

  it("separates custom templates from regular page hierarchy and blocks reparenting onto templates", () => {
    const pages: Record<string, PageMeta> = {
      p1: makePage("p1", "Kế hoạch", { parentId: "root" }),
      p2: makePage("p2", "Con", { parentId: "p1" }),
      tpl1: makePage("tpl1", "Mẫu đọc sách", { parentId: "root", isTemplate: true }),
      orphan1: makePage("orphan1", "Mồ côi", { parentId: "tpl1" }),
    };
    const idx: IndexShape = { version: 1, updatedAt: "", pages, trash: [] };

    expect(regularTreeChildren(idx, "root").map((p) => p.id)).toEqual(["p1"]);
    expect(templatePages(pages).map((p) => p.id)).toEqual(["tpl1"]);
    expect(orphanRegularPages(pages).map((p) => p.id)).toEqual(["orphan1"]);
    expect(canReparent(pages, "p2", "tpl1")).toBe(false);
    expect(canReparent(pages, "tpl1", "p1")).toBe(false);
    expect(validParentCandidates(pages, "p2").map((p) => p.id)).toEqual(["p1", "orphan1"]);
  });

  it("parses Lucide monochrome icon keys and renders PageIcon with emoji/default fallbacks", () => {
    expect(formatLucideIconValue("book-open")).toBe("lucide:book-open");
    expect(parseLucideIconKey("lucide:flask-conical")).toBe("flask-conical");
    expect(parseLucideIconKey("lucide:unknown-icon")).toBeNull();
    expect(parseLucideIconKey("🎯")).toBeNull();

    const lucideHtml = renderToStaticMarkup(
      createElement(PageIcon, { icon: "lucide:book-open", className: "h-4 w-4" })
    );
    expect(lucideHtml).toContain("<svg");
    expect(lucideHtml).toContain("lucide-book-open");

    const emojiHtml = renderToStaticMarkup(
      createElement(PageIcon, { icon: "🎯" })
    );
    expect(emojiHtml).toContain("🎯");
    expect(emojiHtml).not.toContain("<svg");

    const defaultHtml = renderToStaticMarkup(createElement(PageIcon, { icon: undefined }));
    expect(defaultHtml).toContain("lucide-file-text");

    const unknownLucideHtml = renderToStaticMarkup(
      createElement(PageIcon, { icon: "lucide:unknown-icon" })
    );
    expect(unknownLucideHtml).toContain("lucide-file-text");
    expect(unknownLucideHtml).not.toContain("lucide:unknown-icon");
  });

  it("renders Mẫu của tôi in Tree only when custom templates exist and exposes + Từ mẫu", () => {
    usePages.setState({
      pages: {
        p1: makePage("p1", "Ghi chú"),
      },
    });
    const TreeComp = Tree as ComponentType<TreeProps>;
    const noTemplatesHtml = renderToStaticMarkup(
      createElement(TreeComp, { onOpenTemplatePicker: () => {} })
    );
    expect(noTemplatesHtml).toContain("+ Từ mẫu");
    expect(noTemplatesHtml).not.toContain("Mẫu của tôi");

    usePages.setState({
      pages: {
        p1: makePage("p1", "Ghi chú"),
        tpl1: makePage("tpl1", "Mẫu đọc sách", {
          isTemplate: true,
          icon: "lucide:book-marked",
        }),
      },
    });
    const withTemplatesHtml = renderToStaticMarkup(
      createElement(TreeComp, { onOpenTemplatePicker: () => {} })
    );
    expect(withTemplatesHtml).toContain("Mẫu của tôi (1)");
    expect(withTemplatesHtml).toContain("Mẫu đọc sách");
  });

  it("surfaces Tạo trang từ mẫu… and Mẫu badge in CommandPalette", () => {
    usePages.setState({
      pages: {
        p1: makePage("p1", "Trang thường"),
        tpl1: makePage("tpl1", "Mẫu thí nghiệm", {
          isTemplate: true,
          icon: "lucide:flask-conical",
        }),
      },
    });

    const html = renderToStaticMarkup(
      createElement(CommandPalette, {
        onClose: () => {},
        onSelectPage: () => {},
        onCreatePage: () => {},
        onOpenTemplates: () => {},
        onOpenSettings: () => {},
        onToggleAI: () => {},
        onCycleTheme: () => {},
      })
    );
    expect(html).toContain("Tạo trang từ mẫu…");
    expect(html).toContain("Mẫu thí nghiệm");
    expect(html).toContain(">Mẫu<");
  });

  it("renders TemplatePickerModal split-pane shell with target context and Mẫu của tôi count", () => {
    usePages.setState({
      pages: {
        parent1: makePage("parent1", "Dự án AI"),
        tpl1: makePage("tpl1", "Mẫu đọc sách", { isTemplate: true }),
      },
    });

    const rootModalHtml = renderToStaticMarkup(
      createElement(TemplatePickerModal, {
        request: { targetParentId: "parent1" },
        onClose: () => {},
        onCreated: () => {},
        onApplied: () => {},
      })
    );
    expect(rootModalHtml).toContain("Tạo trang từ mẫu");
    expect(rootModalHtml).toContain("Tạo trong: Dự án AI");
    expect(rootModalHtml).toContain("Mẫu của tôi (1)");

    const applyModalHtml = renderToStaticMarkup(
      createElement(TemplatePickerModal, {
        request: { applyToPageId: "parent1", currentTitle: "Nghiên cứu Transformer" },
        onClose: () => {},
        onCreated: () => {},
        onApplied: () => {},
      })
    );
    expect(applyModalHtml).toContain("Áp dụng mẫu trang");
    expect(applyModalHtml).toContain("Áp dụng vào trang hiện tại");
    expect(applyModalHtml).toContain("Tiêu đề trang:");
    expect(applyModalHtml).toContain("Nghiên cứu Transformer");
  });
});
