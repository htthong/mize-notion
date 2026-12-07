import { describe, expect, it } from "vitest";
import { QUICK_PROMPTS, SELECTION_QUOTE_ACTIONS } from "../components/chat/chatConstants";
import type { PageMeta } from "../lib/pages/types";
import type { PageDetail, TaskItem } from "../src/client/MizeClient";
import { ProgressLedger, buildCompactedContinuation } from "../src/client/web/ai/compaction";
import {
  BODY_CONTEXT_LIMIT,
  TREE_SNAPSHOT_LIMIT,
  buildActiveRemindersBlock,
  buildContextPrompt,
  buildPageBreadcrumb,
  buildStaticSystemPrompt,
  buildTaskSummaryBlock,
  buildTimeContextBlock,
  buildTreeSnapshot,
  extractPageImageRefs,
  resolveTimeContext,
  truncateBody,
} from "../src/client/web/ai/prompt";
import { WEB_AI_TOOL_DEFINITIONS } from "../src/client/web/ai/toolSchemas";
import { executeWebTool } from "../src/client/web/ai/tools";
import { BUILTIN_TEMPLATES } from "../src/client/web/domain/templates";
import { createWebMediaManager } from "../src/client/web/media";
import { createMemoryKVStore } from "../src/client/web/storage/idb";
import { createWorkspaceStore } from "../src/client/web/storage/workspaceStore";

function makePageMeta(
  id: string,
  title: string,
  parentId = "root",
  isTemplate = false
): PageMeta {
  return {
    id,
    title,
    parentId,
    folder: `f_${id}`,
    updated: "2026-12-07T00:00:00.000Z",
    linksOut: [],
    isTemplate,
  };
}

function makeTask(id: string, title: string, patch: Partial<TaskItem> = {}): TaskItem {
  return {
    id,
    fileName: `${id}.md`,
    title,
    status: "todo",
    notes: "",
    created: "2026-12-07T00:00:00.000Z",
    updated: "2026-12-07T00:00:00.000Z",
    ...patch,
  };
}

describe("BL-38 Web/PWA prompt, context, tree, and breadcrumb parity", () => {
  it("matches Desktop limits and static system prompt rules for notes, BlockNote, templates, and concise tone", () => {
    expect(BODY_CONTEXT_LIMIT).toBe(8_000);
    expect(TREE_SNAPSHOT_LIMIT).toBe(100);

    const sys = buildStaticSystemPrompt();
    expect(sys).toContain("PHONG CÁCH TRẢ LỜI");
    expect(sys).toContain("KHÔNG chào hỏi");
    expect(sys).toContain("KHÔNG tự giới thiệu");
    expect(sys).toContain("KHÔNG thêm câu kết gợi mở");
    expect(sys).toContain("TUYỆT ĐỐI không tự ý nhắc");
    expect(sys).toContain("giữ nguyên ngôn ngữ gốc của trang");

    expect(sys).toContain("Phân định Hỏi/Đề xuất vs Ghi/Sửa trang");
    expect(sys).toContain("Surgical edit");
    expect(sys).toContain("- [x]");
    expect(sys).toContain("8.000 ký tự");
    expect(sys).toContain("getPage(id)");
    expect(sys).toContain("allowDropAssets:true");
    expect(sys).toContain("KHÔNG lặp tiêu đề trang bằng `#`");
    expect(sys).toContain("PageCardBlock");
    expect(sys).toContain("Checklist Markdown `- [ ]`");
    expect(sys).toContain("`createSubPage` hoặc `createPageFromTemplate`");
    expect(sys).toContain("Quy trình 3 bước");
    expect(sys).toContain("`searchContent`");
    for (const tplId of [
      "paper-reading",
      "experiment-log",
      "meeting-notes",
      "weekly-plan",
      "tech-spec",
      "project-hub",
    ]) {
      expect(sys).toContain(tplId);
    }
  });

  it("truncates long body at 8,000 Unicode chars with mandatory getPage(id) warning", () => {
    const body = "a".repeat(BODY_CONTEXT_LIMIT + 321);
    const snap = truncateBody(body);
    expect(snap.truncated).toBe(true);
    expect(snap.text).toContain("còn 321 ký tự");
    expect(snap.text).toContain("getPage(id)");
    expect(snap.text).toContain("updateContent");
  });

  it("prioritizes active branch over 100-page limit, respects limit=0, and handles orphans/cycles safely", () => {
    const pages: PageMeta[] = Array.from({ length: 120 }, (_, i) =>
      makePageMeta(`a${String(i).padStart(3, "0")}`, `Alpha ${String(i).padStart(3, "0")}`)
    );
    pages.push(
      makePageMeta("z_root", "Zebra Hub", "root"),
      makePageMeta("z_sub", "Zebra Sub", "z_root"),
      makePageMeta("z_cur", "Zebra Active", "z_sub"),
      makePageMeta("z_sib", "Zebra Sibling", "z_sub"),
      makePageMeta("z_child", "Zebra Child", "z_cur")
    );

    const focused = buildTreeSnapshot(pages, TREE_SNAPSHOT_LIMIT, "z_cur");
    expect(focused.truncated).toBe(true);
    expect(focused.entries).toHaveLength(100);
    expect(focused.text).toContain("- [z_root] Zebra Hub");
    expect(focused.text).toContain("  - [z_sub] Zebra Sub");
    expect(focused.text).toContain("    - [z_cur] Zebra Active [đang mở]");
    expect(focused.text).toContain("      - [z_child] Zebra Child");
    expect(focused.text).toContain("    - [z_sib] Zebra Sibling");
    expect(focused.text).toContain("còn 25 trang khác");

    const zero = buildTreeSnapshot(pages, 0, "z_cur");
    expect(zero.entries).toHaveLength(0);
    expect(zero.truncated).toBe(true);
    expect(zero.text).toContain("còn 125 trang khác");

    const cyclic = [
      makePageMeta("cyc_a", "Cycle A", "cyc_b"),
      makePageMeta("cyc_b", "Cycle B", "cyc_a"),
      makePageMeta("orphan_1", "Orphan", "missing_parent"),
      makePageMeta("self_1", "Self Loop", "self_1"),
    ];
    const cycSnap = buildTreeSnapshot(cyclic, 10, "cyc_a");
    expect(cycSnap.entries).toHaveLength(4);
    expect(cycSnap.text).toContain("[cyc_a] Cycle A [đang mở]");
    expect(cycSnap.text).toContain("[orphan_1] Orphan");
    expect(cycSnap.text).toContain("[self_1] Self Loop");

    // Self-parent breadcrumb must never emit "Self Loop [self_1] > Self Loop"
    expect(
      buildPageBreadcrumb(cyclic, { id: "self_1", title: "Self Loop", parentId: "self_1" })
    ).toBeNull();
  });

  it("gates tree and breadcrumb when includeTree=false, validates optional clientTime, and renders reminders/tasks/assets", () => {
    const pages = [
      makePageMeta("p_root", "Dự án Mize", "root"),
      makePageMeta("p_secret", "Trang Bí Mật", "root"),
      makePageMeta("p_cur", "Ghi chú dài", "p_root"),
      makePageMeta("tpl_1", "Mẫu Riêng", "root", true),
    ];
    const currentPage: PageDetail = {
      meta: {
        id: "p_cur",
        title: "Ghi chú dài",
        parentId: "p_root",
        created: "2026-12-01T00:00:00.000Z",
        updated: "2026-12-07T02:00:00.000Z",
        isTemplate: false,
      },
      body: `![Sơ đồ 1](<./assets/my diagram.png>)\n${"b".repeat(BODY_CONTEXT_LIMIT + 50)}`,
    };
    const tasks = [
      makeTask("t_over", "Việc trễ", { dueDate: "2026-12-05" }),
      makeTask("t_today", "Việc hôm nay", { dueDate: "2026-12-07", dueTime: "14:00", pageId: "p_cur" }),
    ];

    // 1. includeTree=true shows tree, breadcrumb, 7-day time anchor, reminders (TZ-independent), tasks, truncation, assets
    const fullCtx = buildContextPrompt({
      req: {
        pageId: "p_cur",
        includeTree: true,
        clientTime: {
          localDate: "2026-12-07",
          localTime: "09:30",
          utcOffsetMinutes: 420,
          timeZone: "Asia/Ho_Chi_Minh",
        },
        activeReminders: [
          {
            id: "rem_1",
            title: "Họp sáng",
            fireAt: "2026-12-07T02:30:00.000Z",
            targetKind: "task",
            targetId: "t_today",
          },
        ],
        messages: [],
      },
      currentPage,
      allPages: pages,
      tasks,
    });
    expect(fullCtx).toContain("[THỜI GIAN HIỆN TẠI]");
    expect(fullCtx).toContain("Thứ 2 2026-12-07 09:30 (UTC+07:00 (Asia/Ho_Chi_Minh))");
    expect(fullCtx).toContain("Hôm nay: Thứ 2 (2026-12-07)");
    expect(fullCtx).toContain("[NHẮC HẸN ĐANG ĐƯỢC NHẮC]");
    expect(fullCtx).toContain("giờ nhắc: 2026-12-07 09:30, taskId=t_today");
    expect(fullCtx).toContain("KHÔNG tự nhắc nếu user không hỏi");
    expect(fullCtx).toContain("- [tpl_1] Mẫu Riêng [template]");
    expect(fullCtx).toContain("vị trí (breadcrumb): Dự án Mize [p_root] > Ghi chú dài");
    expect(fullCtx).toContain("isTemplate: false");
    expect(fullCtx).toContain("CẢNH BÁO CẮT NỘI DUNG");
    expect(fullCtx).toContain('getPage("p_cur")');
    expect(fullCtx).toContain("my diagram.png (./assets/my diagram.png) — alt: Sơ đồ 1");

    // 2. includeTree=false leaks ZERO workspace page titles in tree OR breadcrumb
    const hiddenCtx = buildContextPrompt({
      req: {
        pageId: "p_cur",
        includeTree: false,
        messages: [],
      },
      currentPage,
      allPages: pages,
      tasks: [],
    });
    expect(hiddenCtx).not.toContain("Trang Bí Mật");
    expect(hiddenCtx).not.toContain("Dự án Mize");
    expect(hiddenCtx).not.toContain("vị trí (breadcrumb):");
    expect(hiddenCtx).toContain("tổng 0 trang");

    // 3. resolveTimeContext rejects invalid dates/times/offsets and falls back cleanly
    const valid = resolveTimeContext({
      localDate: "2026-12-07",
      localTime: "08:05",
      utcOffsetMinutes: 420,
      timeZone: "  Asia/Ho_Chi_Minh  ",
    });
    expect(valid.timeZone).toBe("Asia/Ho_Chi_Minh");

    const invalidDate = resolveTimeContext({
      localDate: "2026-02-30",
      localTime: "08:05",
      utcOffsetMinutes: 420,
    });
    expect(invalidDate.localDate).not.toBe("2026-02-30");

    const invalidOffset = resolveTimeContext({
      localDate: "2026-12-07",
      localTime: "08:05",
      utcOffsetMinutes: 999,
    });
    expect(invalidOffset.utcOffsetMinutes).not.toBe(999);

    expect(buildTimeContextBlock(valid)).toContain("Ngày mai: Thứ 3 (2026-12-08)");
    expect(buildActiveRemindersBlock([], valid)).toBe("");
    expect(buildTaskSummaryBlock(tasks, "2026-12-07", "p_cur")).toContain("quá hạn: 1 | hôm nay: 1");
  });

  it("normalizes Markdown, angle-bracket, percent-encoded, and HTML embedded assets consistently", () => {
    const refs = extractPageImageRefs(
      [
        '![Ảnh 1](./assets/my%20fig.png "title")',
        "![Ảnh 1 trùng](<./assets/my fig.png>)",
        "<img src='./assets/chart.webp?v=2#top' alt='Biểu đồ'>",
        "![Bad](./assets/../secret.png)",
      ].join("\n")
    );
    expect(refs).toEqual([
      { fileName: "my fig.png", relPath: "./assets/my fig.png", alt: "Ảnh 1" },
      { fileName: "chart.webp", relPath: "./assets/chart.webp", alt: "Biểu đồ" },
    ]);
  });
});

describe("BL-38 Web/PWA tool schemas, asset guard, template tools, and compaction parity", () => {
  it("keeps 25 tool definitions with allowDropAssets, baseUpdated required, and template schema parity", () => {
    expect(WEB_AI_TOOL_DEFINITIONS).toHaveLength(25);
    const upd = WEB_AI_TOOL_DEFINITIONS.find((d) => d.function.name === "updateContent");
    expect(upd).toBeDefined();
    expect(upd?.function.description).toContain("8.000 ký tự");
    expect(upd?.function.description).toContain("allowDropAssets:true");
    const updParams = upd?.function.parameters as {
      required?: string[];
      properties?: Record<string, unknown>;
    };
    expect(updParams.required).toEqual(["pageId", "newBody", "baseUpdated"]);
    expect(updParams.properties?.allowDropAssets).toBeDefined();

    const tpl = WEB_AI_TOOL_DEFINITIONS.find((d) => d.function.name === "createPageFromTemplate");
    expect(tpl?.function.description).toContain("client tự chèn thẻ [[page:]]");
    expect((tpl?.function.parameters as { required?: string[] }).required).toEqual(["templateId"]);
  });

  it("enforces updateContent asset guard (including percent-encoding equivalence), stale error, and template/subpage guards", async () => {
    const kv = createMemoryKVStore();
    const store = createWorkspaceStore(kv, "htthong/mize-notes@main");
    const media = createWebMediaManager({
      store,
      getRepoRef: () => ({ owner: "htthong", repo: "mize-notes", branch: "main" }),
    });

    const page = await store.createPage("Bài có ảnh", "root");
    await store.updatePage(page.id, {
      body: "## Sơ đồ\n\n![Ảnh gốc](./assets/my%20fig.png)\n",
    });
    const detail = await store.getPage(page.id);

    // Missing baseUpdated rejected
    const noBase = await executeWebTool(
      "updateContent",
      { pageId: page.id, newBody: detail.body },
      { store, media, reviewEditsBeforeApply: false }
    );
    expect((noBase.result as { error?: string }).error).toContain("baseUpdated");

    // Stale baseUpdated returns error: "stale"
    const stale = await executeWebTool(
      "updateContent",
      { pageId: page.id, newBody: detail.body, baseUpdated: "1999-01-01T00:00:00.000Z" },
      { store, media, reviewEditsBeforeApply: false }
    );
    expect((stale.result as { error?: string }).error).toBe("stale");

    // Dropping ./assets/my fig.png blocked in both direct & review modes
    const dropDirect = await executeWebTool(
      "updateContent",
      { pageId: page.id, newBody: "## Sơ đồ\n\nMất ảnh.", baseUpdated: detail.meta.updated },
      { store, media, reviewEditsBeforeApply: false }
    );
    expect((dropDirect.result as { error?: string }).error).toBe("would drop page assets");
    expect((dropDirect.result as { droppedAssets?: string[] }).droppedAssets).toEqual([
      "./assets/my fig.png",
    ]);

    const dropReview = await executeWebTool(
      "updateContent",
      { pageId: page.id, newBody: "## Sơ đồ\n\nMất ảnh.", baseUpdated: detail.meta.updated },
      { store, media, reviewEditsBeforeApply: true }
    );
    expect((dropReview.result as { error?: string }).error).toBe("would drop page assets");

    // Equivalent angle-bracket path + alt edit passes without false positive
    const altEdit = await executeWebTool(
      "updateContent",
      {
        pageId: page.id,
        newBody: "## Sơ đồ\n\n![Ảnh đổi alt](<./assets/my fig.png>)\n",
        baseUpdated: detail.meta.updated,
      },
      { store, media, reviewEditsBeforeApply: false }
    );
    expect((altEdit.result as { error?: string }).error).toBeUndefined();

    // Explicit allowDropAssets=true succeeds
    const afterAlt = await store.getPage(page.id);
    const allowedDrop = await executeWebTool(
      "updateContent",
      {
        pageId: page.id,
        newBody: "## Sơ đồ\n\nĐã xóa ảnh theo yêu cầu.",
        baseUpdated: afterAlt.meta.updated,
        allowDropAssets: true,
      },
      { store, media, reviewEditsBeforeApply: false }
    );
    expect((allowedDrop.result as { error?: string }).error).toBeUndefined();

    // listTemplates respects includeBody without mutating BUILTIN_TEMPLATES
    const tplMeta = await store.savePageAsTemplate(page.id);
    const listCompact = await executeWebTool(
      "listTemplates",
      {},
      { store, media, reviewEditsBeforeApply: false }
    );
    const listCompactRes = listCompact.result as {
      builtin: Array<{ id: string; kind: string; body?: string }>;
      custom: Array<{ id: string; kind: string; body?: string }>;
    };
    expect(listCompactRes.builtin[0].kind).toBe("builtin");
    expect(listCompactRes.builtin[0].body).toBeUndefined();
    expect(listCompactRes.custom[0].kind).toBe("custom");
    expect(listCompactRes.custom[0].body).toBeUndefined();
    expect(BUILTIN_TEMPLATES[0].body.length).toBeGreaterThan(20);

    const listFull = await executeWebTool(
      "listTemplates",
      { includeBody: true },
      { store, media, reviewEditsBeforeApply: false }
    );
    const listFullRes = listFull.result as {
      builtin: Array<{ body?: string }>;
      custom: Array<{ body?: string }>;
    };
    expect(listFullRes.builtin[0].body).toBeTruthy();
    expect(listFullRes.custom[0].body).toContain("Đã xóa ảnh theo yêu cầu");

    // createSubPage & createPageFromTemplate validate parentId and kind
    const missingParentSub = await executeWebTool(
      "createSubPage",
      { parentId: "nope", title: "Con lỗi" },
      { store, media, reviewEditsBeforeApply: false }
    );
    expect((missingParentSub.result as { error?: string }).error).toContain("parent not found");

    const underTplSub = await executeWebTool(
      "createSubPage",
      { parentId: tplMeta.id, title: "Con dưới mẫu" },
      { store, media, reviewEditsBeforeApply: false }
    );
    expect((underTplSub.result as { error?: string }).error).toContain("cannot nest page under template");

    const badKind = await executeWebTool(
      "createPageFromTemplate",
      { templateId: "paper-reading", kind: "invalid" },
      { store, media, reviewEditsBeforeApply: false }
    );
    expect((badKind.result as { error?: string }).error).toContain("invalid kind");

    const underTpl = await executeWebTool(
      "createPageFromTemplate",
      { templateId: "paper-reading", parentId: tplMeta.id },
      { store, media, reviewEditsBeforeApply: false }
    );
    expect((underTpl.result as { error?: string }).error).toContain("cannot nest page under template");

    // Auto-infers custom kind when omitted and expands {{date}} for builtin
    const fromCustom = await executeWebTool(
      "createPageFromTemplate",
      { templateId: tplMeta.id, parentId: page.id, title: "Trang từ mẫu tự tạo" },
      { store, media, reviewEditsBeforeApply: false }
    );
    expect((fromCustom.result as { parentId?: string; title?: string }).parentId).toBe(page.id);
    expect((fromCustom.result as { title?: string }).title).toBe("Trang từ mẫu tự tạo");

    const fromBuiltin = await executeWebTool(
      "createPageFromTemplate",
      { templateId: "meeting-notes" },
      { store, media, reviewEditsBeforeApply: false }
    );
    expect((fromBuiltin.result as { title?: string }).title).toMatch(/^Họp — \d{4}-\d{2}-\d{2}$/);
  });

  it("tracks template/proposal mutations and generalizes compaction without stale uninserted-image reminders", () => {
    // 1. General note run
    const noteLedger = new ProgressLedger();
    noteLedger.recordRound("Đã tạo trang từ mẫu.", [
      { name: "createPageFromTemplate", args: {}, result: { id: "p1", title: "Spec mới" } },
      { name: "savePageAsTemplate", args: {}, result: { id: "t1", title: "Mẫu Spec" } },
    ]);
    const noteSummary = buildCompactedContinuation(noteLedger, "Lập spec kỹ thuật");
    expect(noteSummary).toContain("createPageFromTemplate: Spec mới");
    expect(noteSummary).toContain("savePageAsTemplate: Mẫu Spec");
    expect(noteSummary).toContain("gọi getPage trước nếu nội dung trang bị cắt");
    expect(noteSummary).not.toContain("vẫn còn ảnh trong assets/ chưa chèn");

    // 2. proposeTaskPlan uses exact Rust prefix & triggers task-plan guidance
    const taskLedger = new ProgressLedger();
    taskLedger.recordRound("", [
      {
        name: "proposeTaskPlan",
        args: {},
        result: { proposal: true, kind: "taskPlan", summary: "Lịch chiều", items: [{ op: "create" }] },
      },
    ]);
    expect(taskLedger.mutations[0]).toBe("proposeTaskPlan (1 mục): Lịch chiều");
    const taskSummary = buildCompactedContinuation(taskLedger, "Xếp lịch hôm nay");
    expect(taskSummary).toContain("KHÔNG tạo/sửa trùng các việc đó");

    // 3. contentDiff proposal from updateContent & saveDocumentImageToPage
    const diffLedger = new ProgressLedger();
    diffLedger.recordRound("", [
      {
        name: "saveDocumentImageToPage",
        args: { targetPageId: "p1" },
        result: {
          proposal: true,
          kind: "contentDiff",
          pageId: "p1",
          sourcePage: 2,
          relPath: "./assets/fig2.png",
          appended: false,
        },
      },
    ]);
    expect(diffLedger.mutations[0]).toBe("propose(contentDiff): trang p1");
    expect(buildCompactedContinuation(diffLedger, "Chèn ảnh")).toContain(
      "KHÔNG gọi lại updateContent"
    );

    // 4. Pending uninserted image reminds until updateContent inserts it, then clears cleanly
    const imgLedger = new ProgressLedger();
    imgLedger.recordRound("", [
      {
        name: "saveDocumentImageToPage",
        args: { targetPageId: "p1" },
        result: {
          sourcePage: 5,
          relPath: "./assets/fig5.png",
          appended: false,
        },
      },
    ]);
    expect(buildCompactedContinuation(imgLedger, "Chèn hình 5")).toContain(
      "chưa chèn vào main.md"
    );
    imgLedger.recordRound("", [
      {
        name: "updateContent",
        args: { pageId: "p1", newBody: "## Hình\n\n![Hình 5](./assets/fig5.png)" },
        result: { meta: { id: "p1" }, body: "## Hình\n\n![Hình 5](./assets/fig5.png)" },
      },
    ]);
    expect(buildCompactedContinuation(imgLedger, "Chèn hình 5")).not.toContain(
      "vẫn còn ảnh trong assets/ chưa chèn vào main.md"
    );
  });
});

describe("BL-38 Chat Quick Prompts & Selection Quote Actions contracts", () => {
  it("disambiguates chat-only suggestions vs updateContent edits and Markdown checklist vs tasks", () => {
    const byQuickLabel = Object.fromEntries(QUICK_PROMPTS.map((q) => [q.label, q.prompt]));
    expect(byQuickLabel["Tóm tắt trang"]).toContain("không chỉnh sửa trang");
    expect(byQuickLabel["Tạo checklist"]).toContain("- [ ]");
    expect(byQuickLabel["Tạo checklist"]).toContain("updateContent");
    expect(byQuickLabel["Chuẩn hóa văn phong"]).toContain("updateContent");
    expect(byQuickLabel["Chuẩn hóa văn phong"]).toContain("./assets/...");
    expect(byQuickLabel["Tách trang con"]).toContain("chưa tạo trang");

    const bySelLabel = Object.fromEntries(SELECTION_QUOTE_ACTIONS.map((a) => [a.label, a.prompt]));
    expect(bySelLabel["Giải thích"]).toContain("không sửa trang");
    expect(bySelLabel["Tóm tắt"]).toContain("không sửa trang");
    expect(bySelLabel["Viết lại"]).toContain("đề xuất bản viết lại trong chat");
    expect(bySelLabel["Viết lại"]).toContain("chưa tự gọi updateContent");
    expect(bySelLabel["Tách thành việc"]).toContain("proposeTaskPlan");
  });
});
