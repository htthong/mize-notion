import { afterEach, describe, expect, it } from "vitest";
import { applyAiStreamEvent, type AssistantDraft } from "../src/hooks/useMizeChat";
import {
  createTauriClient,
  getMizeClient,
  isTauriRuntime,
  resetMizeClient,
  setMizeClient,
  tauriClient,
  type MizeClient,
} from "../src/client";

afterEach(() => {
  resetMizeClient();
});

describe("active client registry", () => {
  it("defaults to tauriClient and supports setMizeClient / resetMizeClient", () => {
    expect(getMizeClient()).toBe(tauriClient);
    const fake = { ...tauriClient, mediaUrl: (id, name) => `custom://${id}/${name}` } satisfies MizeClient;
    setMizeClient(fake);
    expect(getMizeClient().mediaUrl("a1b2", "img.png")).toBe("custom://a1b2/img.png");
    resetMizeClient();
    expect(getMizeClient()).toBe(tauriClient);
  });
});

describe("tauri client helpers", () => {
  it("reports non-tauri runtime in Node and rewrites mize-media URLs", () => {
    expect(isTauriRuntime()).toBe(false);
    const client = createTauriClient();
    expect(client.mediaUrl("a1b2", "pic.webp")).toBe("http://mize-media.localhost/a1b2/assets/pic.webp");
    expect(client.toDisplayBody("![x](./assets/pic.webp)", "a1b2")).toBe(
      "![x](http://mize-media.localhost/a1b2/assets/pic.webp)"
    );
    expect(client.toStoredBody("![x](http://mize-media.localhost/a1b2/assets/pic.webp)", "a1b2")).toBe(
      "![x](./assets/pic.webp)"
    );
  });

  it("uses convertFileSrc origin when running inside Linux/macOS Tauri webview", () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      __TAURI_INTERNALS__: {
        convertFileSrc: (filePath: string, protocol = "asset") => `${protocol}://localhost/${filePath}`,
      },
    };
    try {
      expect(isTauriRuntime()).toBe(true);
      const client = createTauriClient();
      expect(client.mediaUrl("a1b2", "pic.webp")).toBe("mize-media://localhost/a1b2/assets/pic.webp");
      expect(client.toDisplayBody("![x](./assets/pic.webp)", "a1b2")).toBe(
        "![x](mize-media://localhost/a1b2/assets/pic.webp)"
      );
      expect(client.toStoredBody("![x](mize-media://localhost/a1b2/assets/pic.webp)", "a1b2")).toBe(
        "![x](./assets/pic.webp)"
      );
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });

  it("accumulates AiStreamEvent text and tool parts cleanly", () => {
    let draft: AssistantDraft = { id: "draft-1", content: "", parts: [] };
    draft = applyAiStreamEvent(draft, { type: "text-delta", delta: "Xin " });
    draft = applyAiStreamEvent(draft, { type: "text-delta", delta: "chào" });
    draft = applyAiStreamEvent(draft, {
      type: "tool-call",
      toolCallId: "tc1",
      toolName: "updateContent",
      args: { _streaming: true, _streamingBytes: 512 },
    });
    draft = applyAiStreamEvent(draft, {
      type: "tool-call",
      toolCallId: "tc1",
      toolName: "updateContent",
      args: { pageId: "a1b2" },
    });
    draft = applyAiStreamEvent(draft, {
      type: "tool-result",
      toolCallId: "tc1",
      toolName: "updateContent",
      result: { body: "mới", prevBody: "cũ" },
    });
    draft = applyAiStreamEvent(draft, { type: "done", messageId: "msg-final" });

    expect(draft.id).toBe("msg-final");
    expect(draft.content).toBe("Xin chào");
    expect(draft.parts).toHaveLength(2);
    expect(draft.parts[0]).toEqual({ type: "text", text: "Xin chào" });
    expect(draft.parts[1]).toMatchObject({
      type: "tool-invocation",
      toolInvocation: {
        state: "result",
        toolCallId: "tc1",
        toolName: "updateContent",
        result: { body: "mới", prevBody: "cũ" },
      },
    });
  });

  it("does not overwrite a completed tool result when another tool-call reuses the same toolCallId", () => {
    let draft: AssistantDraft = { id: "m2", content: "", parts: [] };
    draft = applyAiStreamEvent(draft, {
      type: "tool-call",
      toolCallId: "tc-dup",
      toolName: "updateContent",
      args: { pageId: "p1" },
    });
    draft = applyAiStreamEvent(draft, {
      type: "tool-result",
      toolCallId: "tc-dup",
      toolName: "updateContent",
      result: { body: "first" },
    });
    draft = applyAiStreamEvent(draft, {
      type: "tool-call",
      toolCallId: "tc-dup",
      toolName: "updateContent",
      args: { pageId: "p1", second: true },
    });
    draft = applyAiStreamEvent(draft, {
      type: "tool-result",
      toolCallId: "tc-dup",
      toolName: "updateContent",
      result: { body: "second" },
    });

    expect(draft.parts).toHaveLength(2);
    expect(draft.parts[0]).toMatchObject({
      type: "tool-invocation",
      toolInvocation: { state: "result", toolCallId: "tc-dup", result: { body: "first" } },
    });
    expect(draft.parts[1]).toMatchObject({
      type: "tool-invocation",
      toolInvocation: { state: "result", toolCallId: "tc-dup", result: { body: "second" } },
    });
  });
});
