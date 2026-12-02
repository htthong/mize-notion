import { createElement } from "react";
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

import {
  AI_NOTIFICATION_CONTEXT_KEY,
  AI_NOTIFICATION_SESSION_ID,
  AiNotificationThread,
} from "../components/AiNotificationThread";
import { Chat } from "../components/Chat";
import { ChatMarkdown } from "../components/ChatMarkdown";
import { ContentDiffProposalCard } from "../components/ContentDiffProposalCard";
import { ContextPagePicker, filterContextPages } from "../components/ContextPagePicker";
import { Shell } from "../components/Shell";
import { ChatTaskCard } from "../components/tasks/ChatTaskCard";
import { TaskPlanProposalCard } from "../components/tasks/TaskPlanProposalCard";
import type { PageMeta } from "../lib/pages/types";
import { resetMizeClient } from "../src/client";
import type { ChatToolInvocation, ReminderItem, TaskItem } from "../src/client/MizeClient";
import { useChatRuntime } from "../store/useChatRuntime";
import { useNotifications } from "../store/useNotifications";
import { usePages } from "../store/usePages";
import { useTasks } from "../store/useTasks";
import { useWorkspaceView } from "../store/useWorkspaceView";

const FORBIDDEN_PLASTIC_PATTERNS = [
  "bg-indigo-",
  "dark:bg-indigo-",
  "text-indigo-",
  "dark:text-indigo-",
  "border-indigo-",
  "ring-indigo-",
  "from-indigo-",
  "via-violet-",
  "to-purple-",
  "shadow-soft",
  "backdrop-blur-xl",
  "rgba(99,102,241",
  "rgba(239,68,68",
];

function expectEditorialNoPlasticClasses(html: string) {
  for (const pattern of FORBIDDEN_PLASTIC_PATTERNS) {
    expect(html, `Unexpected class token ${pattern}`).not.toContain(pattern);
  }
}

function makePage(id: string, title: string, extra: Partial<PageMeta> = {}): PageMeta {
  return {
    id,
    title,
    parentId: "root",
    folder: `${id}_folder`,
    updated: "2026-12-01T10:00:00.000Z",
    linksOut: [],
    ...extra,
  };
}

function makeTask(id: string, title: string): TaskItem {
  return {
    id,
    fileName: `${id}.md`,
    title,
    status: "todo",
    notes: "",
    created: "2026-12-01T08:00:00.000Z",
    updated: "2026-12-01T08:00:00.000Z",
  };
}

function makeReminder(id: string): ReminderItem {
  return {
    id,
    title: `Nhắc ${id}`,
    fireAt: "2026-12-01T09:00:00.000Z",
    status: "fired",
    popupAcked: false,
    createdAt: "2026-12-01T08:00:00.000Z",
    updatedAt: "2026-12-01T09:00:00.000Z",
  };
}

afterEach(() => {
  resetMizeClient();
  useChatRuntime.getState().resetRuntimeForTests();
  useNotifications.setState({
    unread: [],
    missedPopup: [],
    scheduled: [],
    history: [],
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
  useTasks.setState({ tasks: [], loading: false, error: null });
  useWorkspaceView.setState({ view: "page", focusedTaskId: null });
});

describe("BL-34 editorial paper/ink AI UI contracts", () => {
  it("Shell floating AI launcher and preview bubble drop gradients, glows, and backdrop-blur while keeping badge contracts", () => {
    useNotifications.setState({
      unread: [makeReminder("r_ui")],
      aiPreviewDismissed: false,
    });

    const desktopHtml = renderToStaticMarkup(
      createElement(Shell, { initialViewport: "desktop" })
    );
    expect(desktopHtml).toContain('data-testid="ai-unread-badge"');
    expect(desktopHtml).toContain('aria-label="Ẩn xem trước thông báo"');
    expect(desktopHtml).toContain("bg-red-500");
    expect(desktopHtml).toContain(">1<");
    expect(desktopHtml).not.toContain("from-indigo-500");
    expect(desktopHtml).not.toContain("via-violet-500");
    expect(desktopHtml).not.toContain("to-purple-600");
    expect(desktopHtml).not.toContain("rgba(99,102,241");
    expect(desktopHtml).not.toContain("rgba(239,68,68");
    expect(desktopHtml).not.toContain("backdrop-blur-xl");

    // Extract the floating AI launcher wrapper and verify no backdrop-blur inside AI launcher controls
    const launcherIdx = desktopHtml.indexOf('aria-label="Ẩn xem trước thông báo"');
    expect(launcherIdx).toBeGreaterThan(-1);
    const launcherSlice = desktopHtml.slice(Math.max(0, launcherIdx - 500));
    expect(launcherSlice).not.toContain("backdrop-blur-md");
    expect(launcherSlice).not.toContain("backdrop-blur-xl");

    const mobileAiHtml = renderToStaticMarkup(
      createElement(Shell, { initialViewport: "mobile", initialMobileTab: "ai" })
    );
    expect(mobileAiHtml).not.toContain("text-indigo-600");
    expect(mobileAiHtml).not.toContain("dark:text-indigo-400");
  });

  it("ContextPagePicker renders follow (with/without current page), workspace, and pinned page labels", () => {
    const p1 = makePage("p1", "Sổ tay nghiên cứu");
    const p2 = makePage("p2", "Ghi chú cuộc họp");
    const tpl = makePage("tpl1", "Mẫu ẩn", { isTemplate: true });

    const followWithCurrent = renderToStaticMarkup(
      createElement(ContextPagePicker, {
        value: "follow",
        currentPage: p1,
        pages: [p1, p2, tpl],
        onChange: () => {},
      })
    );
    expect(followWithCurrent).toContain('aria-label="Trang ngữ cảnh"');
    expect(followWithCurrent).toContain('aria-haspopup="listbox"');
    expect(followWithCurrent).toContain('aria-expanded="false"');
    expect(followWithCurrent).toContain("Sổ tay nghiên cứu");
    expect(followWithCurrent).not.toContain("<select");

    const followNoCurrent = renderToStaticMarkup(
      createElement(ContextPagePicker, {
        value: "follow",
        currentPage: undefined,
        pages: [p1, p2],
        onChange: () => {},
      })
    );
    expect(followNoCurrent).toContain("Theo trang đang mở");

    const workspaceHtml = renderToStaticMarkup(
      createElement(ContextPagePicker, {
        value: "workspace",
        currentPage: p1,
        pages: [p1, p2],
        onChange: () => {},
      })
    );
    expect(workspaceHtml).toContain("Toàn workspace");

    const pinnedHtml = renderToStaticMarkup(
      createElement(ContextPagePicker, {
        value: "p2",
        currentPage: p1,
        pages: [p1, p2],
        onChange: () => {},
      })
    );
    expect(pinnedHtml).toContain("Ghi chú cuộc họp");
  });

  it("Chat renders editorial empty state, ContextPagePicker (no raw select), warm user turn, and bubbleless assistant prose with bottom copy button", () => {
    const p1 = makePage("p1", "Nghiên cứu BL-34");
    usePages.setState({ pages: { p1 }, currentId: "p1" });

    // Empty state
    const emptyHtml = renderToStaticMarkup(createElement(Chat));
    expect(emptyHtml).toContain("Mình có thể giúp gì?");
    expect(emptyHtml).toContain("Tóm tắt trang");
    expect(emptyHtml).toContain('aria-label="Trang ngữ cảnh"');
    expect(emptyHtml).toContain('aria-haspopup="listbox"');
    expect(emptyHtml).not.toContain("<select");
    expectEditorialNoPlasticClasses(emptyHtml);

    // Conversation turns
    useChatRuntime.getState().setActiveSession("s_edit", "p1");
    useChatRuntime.getState().ensureSession("s_edit", "p1", {
      hydrated: true,
      input: "",
      messages: [
        { id: "u1", role: "user", content: "Tóm tắt giúp mình trang này" },
        {
          id: "a1",
          role: "assistant",
          content: "Đây là tóm tắt với **Markdown**.",
          parts: [{ type: "text", text: "Đây là tóm tắt với **Markdown**." }],
        },
      ],
    });

    const convoHtml = renderToStaticMarkup(createElement(Chat));
    expect(convoHtml).toContain("bg-[#f4f3ef]");
    expect(convoHtml).not.toContain("rounded-2xl rounded-tl-sm");
    expect(convoHtml).not.toContain("rounded-br-sm");
    expect(convoHtml).toContain('aria-label="Sao chép"');
    expect(convoHtml).toContain(">Sao chép<");
    expect(convoHtml).toContain("Markdown</strong>");
    expectEditorialNoPlasticClasses(convoHtml);
  });

  it("Proposal cards, task cards, notification thread, and ChatMarkdown use zero indigo or soft-shadow plastic styling", () => {
    const pages = { p1: makePage("p1", "Trang đích") };

    const diffInv: ChatToolInvocation = {
      state: "result",
      step: 0,
      toolCallId: "cd_ui",
      toolName: "updateContent",
      args: {},
      result: {
        proposal: true,
        kind: "contentDiff",
        pageId: "p1",
        title: "Trang đích",
        baseUpdated: "2026-12-01T10:00:00.000Z",
        prevBody: "A",
        newBody: "B",
      },
    };
    const diffHtml = renderToStaticMarkup(
      createElement(ContentDiffProposalCard, {
        invocation: diffInv,
        pages,
        busy: false,
        onAccept: () => {},
        onReject: () => {},
        onUndo: () => {},
        onOpenPage: () => {},
      })
    );
    expectEditorialNoPlasticClasses(diffHtml);

    const taskInv: ChatToolInvocation = {
      state: "result",
      step: 0,
      toolCallId: "tk_ui",
      toolName: "updateTask",
      args: {},
      result: {
        action: "update",
        pageTitle: "Trang đích",
        task: makeTask("t_1", "Việc 1"),
        prevTask: makeTask("t_1", "Việc 1"),
      },
    };
    const taskHtml = renderToStaticMarkup(
      createElement(ChatTaskCard, {
        invocation: taskInv,
        pages,
        undone: false,
        busy: false,
        onOpenTask: () => {},
        onOpenPage: () => {},
        onUndo: () => {},
      })
    );
    expectEditorialNoPlasticClasses(taskHtml);

    const planInv: ChatToolInvocation = {
      state: "result",
      step: 0,
      toolCallId: "tp_ui",
      toolName: "proposeTaskPlan",
      args: {},
      result: {
        proposal: true,
        kind: "taskPlan",
        summary: "Kế hoạch chiều",
        suggestedFreeSlots: ["15:00"],
        items: [
          {
            itemId: "i1",
            op: "update",
            taskId: "t_1",
            title: "Việc 1",
            pageId: "p1",
          },
        ],
      },
    };
    const planHtml = renderToStaticMarkup(
      createElement(TaskPlanProposalCard, {
        invocation: planInv,
        pages,
        busy: false,
        onAccept: () => {},
        onReject: () => {},
        onUndo: () => {},
        onOpenTask: () => {},
        onOpenPage: () => {},
      })
    );
    expectEditorialNoPlasticClasses(planHtml);

    useNotifications.setState({ unread: [makeReminder("n_ui")] });
    useChatRuntime.getState().ensureSession(AI_NOTIFICATION_SESSION_ID, AI_NOTIFICATION_CONTEXT_KEY, {
      hydrated: true,
      input: "",
      messages: [
        { id: "nu", role: "user", content: "Nhắc lại lúc 15h" },
        { id: "na", role: "assistant", content: "Đã xử lý [[page:p1|Trang đích]]" },
      ],
    });
    const notifHtml = renderToStaticMarkup(
      createElement(AiNotificationThread, {
        onBackToChat: () => {},
        onClose: () => {},
        initialHasKey: true,
      })
    );
    expectEditorialNoPlasticClasses(notifHtml);
    expect(notifHtml).not.toContain("rounded-2xl rounded-tl-sm");

    const mdHtml = renderToStaticMarkup(
      createElement(ChatMarkdown, {
        text: "Xem [tài liệu](https://example.com) hoặc [[page:p1|Trang đích]]\n\n> Trích dẫn\n\n```ts\nconst x = 1;\n```",
        onOpenPage: () => {},
      })
    );
    expectEditorialNoPlasticClasses(mdHtml);
  });

  it("filterContextPages excludes templates and filters titles case-insensitively", () => {
    const pages = [
      makePage("p1", "Sổ tay nghiên cứu"),
      makePage("p2", "Kế hoạch Q4"),
      makePage("tpl", "Mẫu Báo Cáo", { isTemplate: true }),
    ];

    expect(filterContextPages(pages, "").map((p) => p.id)).toEqual(["p1", "p2"]);
    expect(filterContextPages(pages, "kế hoạch").map((p) => p.id)).toEqual(["p2"]);
    expect(filterContextPages(pages, "báo cáo")).toEqual([]);
  });
});
