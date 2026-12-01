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

import { Chat } from "../components/Chat";
import { computeRevertPlan } from "../lib/ai/chat-revert";
import {
  ContentDiffProposalCard,
  applyContentDiffProposal,
  executeContentDiffAccept,
  executeContentDiffUndo,
  undoContentDiffProposal,
  type ContentDiffProposal,
  type PageDiffApplyApi,
} from "../components/ContentDiffProposalCard";
import type { PageMeta } from "../lib/pages/types";
import { resetMizeClient, setMizeClient, tauriClient } from "../src/client";
import type { ChatToolInvocation, ChatUiMessage, PageDetail } from "../src/client/MizeClient";
import {
  loadPersistedToolDecisions,
  savePersistedToolDecisions,
  useChatRuntime,
} from "../store/useChatRuntime";
import { useNotifications } from "../store/useNotifications";
import { usePages } from "../store/usePages";
import { useWorkspaceView } from "../store/useWorkspaceView";

function makePageMeta(id: string, title: string, updated = "2026-12-01T10:00:00Z"): PageMeta {
  return {
    id,
    title,
    parentId: "root",
    folder: `${id}_folder`,
    updated,
    linksOut: [],
  };
}

function makeDetail(id: string, title: string, body: string, updated: string): PageDetail {
  return {
    meta: {
      id,
      title,
      parentId: "root",
      created: "2026-12-01T08:00:00Z",
      updated,
    },
    body,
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
  useWorkspaceView.setState({ view: "page", focusedTaskId: null });
});

describe("ContentDiffProposalCard & BL-06 helpers", () => {
  it("applyContentDiffProposal checks baseUpdated for staleness, writes newBody, and undoContentDiffProposal restores prevBody", async () => {
    const proposal: ContentDiffProposal = {
      pageId: "pg1",
      title: "Ghi chú nghiên cứu",
      baseUpdated: "2026-12-01T10:00:00Z",
      prevBody: "Dòng 1\nDòng cũ",
      newBody: "Dòng 1\nDòng mới",
    };

    const staleApi: PageDiffApplyApi = {
      getPage: vi.fn(async () =>
        makeDetail("pg1", "Ghi chú nghiên cứu", "Ai đó đã sửa", "2026-12-01T10:05:00Z")
      ),
      updatePage: vi.fn(async () => makePageMeta("pg1", "Ghi chú nghiên cứu")),
      syncEditor: vi.fn(),
    };
    await expect(applyContentDiffProposal(proposal, staleApi)).rejects.toThrow(
      /đã được sửa/
    );
    expect(staleApi.updatePage).not.toHaveBeenCalled();

    let okBody = proposal.prevBody;
    let okUpdated = proposal.baseUpdated;
    const syncEditor = vi.fn();
    const okApi: PageDiffApplyApi = {
      getPage: vi.fn(async () =>
        makeDetail("pg1", "Ghi chú nghiên cứu", okBody, okUpdated)
      ),
      updatePage: vi.fn(async (_id, patch) => {
        okBody = patch.body;
        okUpdated = "2026-12-01T10:01:00Z";
        return makePageMeta("pg1", "Ghi chú nghiên cứu", okUpdated);
      }),
      syncEditor,
    };

    const appliedRes = await applyContentDiffProposal(proposal, okApi);
    expect(appliedRes.updated).toBe("2026-12-01T10:01:00Z");
    expect(okApi.updatePage).toHaveBeenCalledWith("pg1", { body: proposal.newBody });
    expect(syncEditor).toHaveBeenCalledWith("pg1", proposal.newBody);

    await undoContentDiffProposal(proposal, okApi, { appliedUpdated: appliedRes.updated });
    expect(okApi.updatePage).toHaveBeenCalledWith("pg1", { body: proposal.prevBody });
    expect(syncEditor).toHaveBeenCalledWith("pg1", proposal.prevBody);

    // Dirty editor blocks apply and undo
    await expect(
      applyContentDiffProposal(proposal, { ...okApi, isEditorDirty: () => true })
    ).rejects.toThrow(/chưa lưu/);
    await expect(
      undoContentDiffProposal(proposal, { ...okApi, isEditorDirty: () => true })
    ).rejects.toThrow(/chưa lưu/);

    // Page modified after accept blocks auto-undo
    await expect(
      undoContentDiffProposal(
        proposal,
        {
          ...okApi,
          getPage: vi.fn(async () =>
            makeDetail("pg1", "Ghi chú nghiên cứu", "Người dùng đã sửa thêm", "2026-12-01T10:09:00Z")
          ),
        },
        { appliedUpdated: "2026-12-01T10:01:00Z" }
      )
    ).rejects.toThrow(/đã bị sửa sau khi chấp nhận/);
  });

  it("executeContentDiffAccept and executeContentDiffUndo update proposalDecisions cleanly", async () => {
    const proposal: ContentDiffProposal = {
      pageId: "pg_rt",
      title: "Spec BL-06",
      baseUpdated: "2026-12-01T10:00:00Z",
      prevBody: "Cũ",
      newBody: "Mới",
    };
    let curBody = "Cũ";
    let curUpdated = proposal.baseUpdated;
    const updatePage = vi.fn(async (_id: string, patch: { body: string }) => {
      curBody = patch.body;
      curUpdated = curUpdated === proposal.baseUpdated ? "2026-12-01T10:02:00Z" : "2026-12-01T10:03:00Z";
      return makePageMeta("pg_rt", "Spec BL-06", curUpdated);
    });
    const listPages = vi.fn(async () => ({ pages: [makePageMeta("pg_rt", "Spec BL-06")], trash: [] }));
    const getPage = vi.fn(async () => makeDetail("pg_rt", "Spec BL-06", curBody, curUpdated));

    setMizeClient({
      ...tauriClient,
      getPage,
      updatePage,
      listPages,
    });

    const res = await executeContentDiffAccept("tc_diff_1", proposal);
    expect(res).toEqual({ ok: true });
    expect(useChatRuntime.getState().proposalDecisions["tc_diff_1"]?.status).toBe("accepted");
    expect(useChatRuntime.getState().proposalDecisions["tc_diff_1"]?.appliedUpdated).toBe(
      "2026-12-01T10:02:00Z"
    );
    expect("appliedBody" in (useChatRuntime.getState().proposalDecisions["tc_diff_1"] ?? {})).toBe(
      false
    );

    const undoRes = await executeContentDiffUndo("tc_diff_1", proposal);
    expect(undoRes).toEqual({ ok: true });
    expect(useChatRuntime.getState().proposalDecisions["tc_diff_1"]?.status).toBe("undone");
    expect("appliedBody" in (useChatRuntime.getState().proposalDecisions["tc_diff_1"] ?? {})).toBe(
      false
    );
  });

  it("savePersistedToolDecisions persists lightweight metadata without appliedBody note text", () => {
    let savedRaw = "";
    const fakeStorage = {
      setItem: (_key: string, value: string) => {
        savedRaw = value;
      },
      getItem: () => savedRaw || null,
    };

    savePersistedToolDecisions(
      {
        undoneToolCallIds: {},
        proposalDecisions: {
          tc_heavy: {
            status: "accepted",
            appliedUpdated: "2026-12-01T10:02:00Z",
            // Simulate legacy/extra property at runtime
            ...({ appliedBody: "PRIVATE_FULL_MARKDOWN_NOTE_BODY_SHOULD_NOT_BE_SAVED" } as Record<
              string,
              unknown
            >),
          },
        },
      },
      fakeStorage
    );

    expect(savedRaw).toContain("accepted");
    expect(savedRaw).toContain("2026-12-01T10:02:00Z");
    expect(savedRaw).not.toContain("appliedBody");
    expect(savedRaw).not.toContain("PRIVATE_FULL_MARKDOWN_NOTE_BODY_SHOULD_NOT_BE_SAVED");
    const restored = loadPersistedToolDecisions(fakeStorage);
    expect(restored.proposalDecisions.tc_heavy).toEqual({
      status: "accepted",
      appliedUpdated: "2026-12-01T10:02:00Z",
    });
  });

  it("ContentDiffProposalCard renders diff stats, Accept/Reject, Accepted+Undo, Rejected, and Undone states", () => {
    const pages = { pg1: makePageMeta("pg1", "Tài liệu thiết kế") };
    const inv: ChatToolInvocation = {
      state: "result",
      step: 0,
      toolCallId: "cd1",
      toolName: "updateContent",
      args: { pageId: "pg1" },
      result: {
        proposal: true,
        kind: "contentDiff",
        pageId: "pg1",
        title: "Tài liệu thiết kế",
        baseUpdated: "2026-12-01T10:00:00Z",
        prevBody: "Mục tiêu cũ\nGiữ nguyên",
        newBody: "Mục tiêu mới\nGiữ nguyên\nBổ sung chi tiết",
        allowDropCards: true,
      },
    };

    const pendingHtml = renderToStaticMarkup(
      createElement(ContentDiffProposalCard, {
        invocation: inv,
        pages,
        busy: false,
        onAccept: () => {},
        onReject: () => {},
        onUndo: () => {},
        onOpenPage: () => {},
      })
    );
    expect(pendingHtml).toContain("Đề xuất sửa trang");
    expect(pendingHtml).toContain("Có gỡ thẻ trang con");
    expect(pendingHtml).toContain("Tài liệu thiết kế");
    expect(pendingHtml).toContain("+2");
    expect(pendingHtml).toContain("-1");
    expect(pendingHtml).toContain("+ Mục tiêu mới");
    expect(pendingHtml).toContain("- Mục tiêu cũ");
    expect(pendingHtml).toContain("Chấp nhận");
    expect(pendingHtml).toContain("Từ chối");

    const acceptedHtml = renderToStaticMarkup(
      createElement(ContentDiffProposalCard, {
        invocation: inv,
        pages,
        decision: { status: "accepted", appliedUpdated: "2026-12-01T10:02:00Z" },
        busy: false,
        onAccept: () => {},
        onReject: () => {},
        onUndo: () => {},
        onOpenPage: () => {},
      })
    );
    expect(acceptedHtml).toContain("Đã áp dụng");
    expect(acceptedHtml).toContain("Hoàn tác");
    expect(acceptedHtml).not.toContain(">Chấp nhận<");

    const rejectedHtml = renderToStaticMarkup(
      createElement(ContentDiffProposalCard, {
        invocation: inv,
        pages,
        decision: { status: "rejected" },
        busy: false,
        onAccept: () => {},
        onReject: () => {},
        onUndo: () => {},
        onOpenPage: () => {},
      })
    );
    expect(rejectedHtml).toContain("Đã từ chối đề xuất");

    const undoneHtml = renderToStaticMarkup(
      createElement(ContentDiffProposalCard, {
        invocation: inv,
        pages,
        decision: { status: "undone" },
        busy: false,
        onAccept: () => {},
        onReject: () => {},
        onUndo: () => {},
        onOpenPage: () => {},
      })
    );
    expect(undoneHtml).toContain("Đã hoàn tác chỉnh sửa");
  });

  it("Chat renders Duyệt sửa toggle button and syncs reviewEditsBeforeApply to runtime", async () => {
    const chatHtml = renderToStaticMarkup(createElement(Chat));
    expect(chatHtml).toContain("Duyệt sửa");
    expect(chatHtml).toContain('aria-pressed="false"');

    const capturedReqs: Array<Record<string, unknown>> = [];
    setMizeClient({
      ...tauriClient,
      hasAiKey: vi.fn(async () => true),
      listChatSessions: vi.fn(async () => []),
      saveChatSession: vi.fn(async () => null),
      startAiChat: vi.fn(async (req, onEvent) => {
        capturedReqs.push(req as unknown as Record<string, unknown>);
        onEvent({ type: "done", messageId: "m1" });
        return { abort: () => {}, done: Promise.resolve() };
      }),
    });

    await useChatRuntime.getState().sendMessage({
      sessionId: "s_review",
      contextKey: "pg1",
      content: "Sửa giúp ghi chú",
      body: {
        pageId: "pg1",
        reviewEditsBeforeApply: true,
      },
    });
    expect(capturedReqs).toHaveLength(1);
    expect(capturedReqs[0].reviewEditsBeforeApply).toBe(true);
  });

  it("computeRevertPlan excludes pending, rejected, and undone contentDiff proposals and includes only accepted ones", () => {
    const msgs: ChatUiMessage[] = [
      { id: "u0", role: "user", content: "Đề xuất sửa" },
      {
        id: "a0",
        role: "assistant",
        content: "",
        parts: [
          {
            type: "tool-invocation",
            toolInvocation: {
              state: "result",
              step: 0,
              toolCallId: "cd_pending",
              toolName: "updateContent",
              args: { pageId: "pg1" },
              result: {
                proposal: true,
                kind: "contentDiff",
                pageId: "pg1",
                title: "Trang 1",
                baseUpdated: "2026-12-01T10:00:00Z",
                prevBody: "Gốc 1",
                newBody: "Sửa 1",
              },
            },
          },
          {
            type: "tool-invocation",
            toolInvocation: {
              state: "result",
              step: 1,
              toolCallId: "cd_rejected",
              toolName: "updateContent",
              args: { pageId: "pg2" },
              result: {
                proposal: true,
                kind: "contentDiff",
                pageId: "pg2",
                title: "Trang 2",
                baseUpdated: "2026-12-01T10:00:00Z",
                prevBody: "Gốc 2",
                newBody: "Sửa 2",
              },
            },
          },
          {
            type: "tool-invocation",
            toolInvocation: {
              state: "result",
              step: 2,
              toolCallId: "cd_undone",
              toolName: "updateContent",
              args: { pageId: "pg3" },
              result: {
                proposal: true,
                kind: "contentDiff",
                pageId: "pg3",
                title: "Trang 3",
                baseUpdated: "2026-12-01T10:00:00Z",
                prevBody: "Gốc 3",
                newBody: "Sửa 3",
              },
            },
          },
          {
            type: "tool-invocation",
            toolInvocation: {
              state: "result",
              step: 3,
              toolCallId: "cd_accepted",
              toolName: "saveDocumentImageToPage",
              args: { targetPageId: "pg4" },
              result: {
                proposal: true,
                kind: "contentDiff",
                pageId: "pg4",
                title: "Trang 4",
                baseUpdated: "2026-12-01T10:00:00Z",
                prevBody: "Gốc 4",
                newBody: "Gốc 4\n\n![img](./assets/a.webp)\n",
              },
            },
          },
        ],
      },
    ];

    const plan = computeRevertPlan(msgs, 0, undefined, {
      cd_rejected: { status: "rejected" },
      cd_undone: { status: "undone" },
      cd_accepted: { status: "accepted" },
    });
    expect(plan?.pageRestores).toEqual([
      {
        pageId: "pg4",
        pageTitle: "Trang 4",
        prevBody: "Gốc 4",
        toolCallIds: ["cd_accepted"],
      },
    ]);

    const afterUndone = computeRevertPlan(msgs, 0, new Set(["cd_accepted"]), {
      cd_accepted: { status: "accepted" },
    });
    expect(afterUndone?.pageRestores).toEqual([]);
  });
});
