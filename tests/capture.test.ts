import { afterEach, describe, expect, it } from "vitest";
import {
  clampRect,
  computeCaptureScale,
  formatSelectionPrompt,
  makeCaptureFilename,
  MAX_SELECTION_CHARS,
  normalizeRect,
  rectIntersectionArea,
  unionRects,
} from "../lib/ai/capture";
import { base64ToUtf8 } from "../lib/ai/attachments";
import { createCaptureAttachment, prepareChatFileBundle } from "../lib/ai/client-files";
import {
  clampNormalizedCrop,
  computeAutoTrimBounds,
  detectScannedPdf,
  extractPdfTextFromItems,
} from "../lib/ai/pdf-renderer";
import { resetMizeClient, setMizeClient, tauriClient, type MizeClient } from "../src/client";
import { useAiCapture } from "../store/useAiCapture";

afterEach(() => {
  resetMizeClient();
  useAiCapture.setState({
    active: false,
    mode: "region",
    reopenChatOnFinish: false,
    queuedAttachments: [],
    pendingSelection: null,
  });
});

describe("capture geometry & naming helpers", () => {
  it("normalizes inverted drag coordinates and clamps to container bounds", () => {
    const raw = normalizeRect(300, 220, 80, 40);
    expect(raw).toEqual({ left: 80, top: 40, width: 220, height: 180 });

    const clamped = clampRect(
      { left: -20, top: 10, width: 500, height: 300 },
      { left: 0, top: 20, width: 400, height: 200 }
    );
    expect(clamped).toEqual({ left: 0, top: 20, width: 400, height: 200 });
  });

  it("computes high-DPI capture scale bounded by maxDim", () => {
    expect(computeCaptureScale(400, 300, 1536, 2)).toBe(2);
    expect(computeCaptureScale(1000, 500, 1536, 2)).toBeCloseTo(1.536);
    expect(computeCaptureScale(3072, 1024, 1536, 2)).toBe(0.5);
    expect(computeCaptureScale(0, 0, 1536, 2)).toBe(1);
  });

  it("computes intersection area and union rects accurately", () => {
    const a = { left: 10, top: 10, width: 100, height: 100 };
    const b = { left: 60, top: 60, width: 100, height: 100 };
    expect(rectIntersectionArea(a, b)).toBe(2500);
    expect(rectIntersectionArea(a, { left: 200, top: 200, width: 20, height: 20 })).toBe(0);

    expect(unionRects([])).toBeNull();
    expect(unionRects([a, b])).toEqual({ left: 10, top: 10, width: 150, height: 150 });
  });

  it("formats Vietnamese page titles into safe capture filenames", () => {
    const d = new Date(2026, 10, 30, 9, 5, 7);
    expect(makeCaptureFilename("Kế hoạch ĐẦU TƯ Q4!", d)).toBe("capture-ke-hoach-dau-tu-q4-090507.webp");
    expect(makeCaptureFilename("", d)).toBe("capture-trang-090507.webp");
  });
});

describe("client-files capture & document bundle preparation", () => {
  it("creates PreparedAttachment from captured image payload", () => {
    const dataUrl = "data:image/webp;base64,AAAA";
    const att = createCaptureAttachment({
      dataUrl,
      contentType: "image/webp",
      width: 640,
      height: 360,
      name: "capture-demo.webp",
    });
    expect(att.kind).toBe("image");
    expect(att.name).toBe("capture-demo.webp");
    expect(att.label).toBe("640×360");
    expect(att.previewUrl).toBe(dataUrl);
    expect(att.attachment.contentType).toBe("image/webp");
  });

  it("bundles extracted document text and embedded images together", async () => {
    const fakeClient: MizeClient = {
      ...tauriClient,
      cacheChatDocument: undefined,
      extractDocument: async () => ({
        name: "deck.pptx",
        label: "PowerPoint · 2 slide",
        text: "### Slide 1\nDoanh thu Q4",
        truncated: false,
        sizeBytes: 2048,
        pageCount: 2,
        images: [
          {
            name: "chart1.png",
            mime: "image/png",
            dataUrl: "data:image/png;base64,AAAA",
            width: 800,
            height: 600,
            sizeBytes: 1200,
            sourceLabel: "Slide 1",
          },
        ],
        totalImagesFound: 1,
      }),
    };
    setMizeClient(fakeClient);

    const file = new File([new Uint8Array([1, 2, 3])], "deck.pptx", {
      type: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    });
    const bundle = await prepareChatFileBundle(file, { extractImages: true });
    expect(bundle).toHaveLength(2);
    expect(bundle[0].kind).toBe("pptx");
    expect(bundle[0].label).toContain("1 ảnh");
    expect(bundle[1].kind).toBe("image");
    expect(bundle[1].name).toBe("deck.pptx · Slide 1");
    expect(bundle[1].previewUrl).toBe("data:image/png;base64,AAAA");
  });

  it("omits synthetic placeholder text for image-only scanned PDFs and returns images", async () => {
    const fakeClient: MizeClient = {
      ...tauriClient,
      cacheChatDocument: undefined,
      extractDocument: async () => ({
        name: "scan.pdf",
        label: "PDF · 1 trang",
        text: "[Tài liệu PDF · 1 trang không có lớp văn bản (dạng ảnh/scan) — đã trích xuất 1 hình ảnh từ tài liệu để AI quan sát trực quan.]",
        truncated: false,
        sizeBytes: 4096,
        pageCount: 1,
        images: [
          {
            name: "page-1-img-1.jpg",
            mime: "image/jpeg",
            dataUrl: "data:image/jpeg;base64,AAAA",
            width: 1000,
            height: 1400,
            sizeBytes: 3000,
            sourceLabel: "Trang 1",
          },
        ],
        totalImagesFound: 1,
      }),
    };
    setMizeClient(fakeClient);

    const file = new File([new Uint8Array([1, 2, 3])], "scan.pdf", { type: "application/pdf" });
    const bundle = await prepareChatFileBundle(file, { extractImages: true });
    expect(bundle).toHaveLength(1);
    expect(bundle[0].kind).toBe("image");
    expect(bundle[0].name).toBe("scan.pdf · Trang 1");
  });

  it("queues and consumes captured attachments in useAiCapture store", () => {
    useAiCapture.getState().startCapture("block", true);
    expect(useAiCapture.getState().active).toBe(true);
    expect(useAiCapture.getState().mode).toBe("block");

    const att = createCaptureAttachment({
      dataUrl: "data:image/webp;base64,BBBB",
      contentType: "image/webp",
      width: 300,
      height: 200,
    });
    useAiCapture.getState().enqueueAttachment(att);
    expect(useAiCapture.getState().active).toBe(false);
    expect(useAiCapture.getState().reopenChatOnFinish).toBe(false);

    const consumed = useAiCapture.getState().consumeQueuedAttachments();
    expect(consumed).toHaveLength(1);
    expect(consumed[0].id).toBe(att.id);
    expect(useAiCapture.getState().consumeQueuedAttachments()).toEqual([]);

    useAiCapture.getState().startCapture("region", true);
    expect(useAiCapture.getState().cancelCapture()).toBe(true);
    expect(useAiCapture.getState().active).toBe(false);
  });

  it("caches documents into a single clean chip when cacheChatDocument is available", async () => {
    const fakeClient: MizeClient = {
      ...tauriClient,
      cacheChatDocument: async (input) => ({
        meta: {
          fileId: "cf_unit6abc123",
          fileName: input.filename,
          kind: "pptx",
          mime: input.mimeType ?? "application/octet-stream",
          sizeBytes: input.bytes.byteLength,
          totalPages: 55,
          isScanned: false,
          createdAt: "2026-11-30T00:00:00Z",
          lastAccessedAt: "2026-11-30T00:00:00Z",
        },
        manifest: "[Tài liệu đính kèm đã lưu cache: unit6.pptx | fileId: cf_unit6abc123 | 55 slide]",
      }),
    };
    setMizeClient(fakeClient);

    const file = new File([new Uint8Array([1, 2, 3, 4])], "unit6.pptx", {
      type: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    });
    const bundle = await prepareChatFileBundle(file);
    expect(bundle).toHaveLength(1);
    expect(bundle[0].kind).toBe("pptx");
    expect(bundle[0].label).toBe("PPTX · 55 slide");
    expect(bundle[0].previewUrl).toBeUndefined();
    expect(bundle[0].attachment.contentType).toBe("text/plain");
    const decoded = base64ToUtf8(bundle[0].attachment.url.split(",")[1] ?? "");
    expect(decoded).toContain("cf_unit6abc123");
  });
});

describe("pdf-renderer pure helpers", () => {
  it("clamps normalized crop bounds and enforces minimum 0.01 size", () => {
    expect(clampNormalizedCrop({ x: -0.2, y: 0.25, width: 2, height: 0.4 })).toEqual({
      x: 0,
      y: 0.25,
      width: 1,
      height: 0.4,
    });
    expect(clampNormalizedCrop({ x: 1.5, y: 0.99, width: 0, height: 0 })).toEqual({
      x: 0.99,
      y: 0.99,
      width: 0.01,
      height: 0.01,
    });
    expect(
      clampNormalizedCrop({ x: Number.NaN, y: Number.POSITIVE_INFINITY, width: 0.3, height: 0.2 })
    ).toEqual({
      x: 0,
      y: 0,
      width: 0.3,
      height: 0.2,
    });
  });

  it("computes tight auto-trim bounding box around non-white pixels", () => {
    const w = 20;
    const h = 16;
    const pixels = new Uint8ClampedArray(w * h * 4);
    pixels.fill(255);
    for (let y = 3; y <= 8; y++) {
      for (let x = 4; x <= 10; x++) {
        const idx = (y * w + x) * 4;
        pixels[idx] = 20;
        pixels[idx + 1] = 20;
        pixels[idx + 2] = 20;
        pixels[idx + 3] = 255;
      }
    }
    expect(computeAutoTrimBounds(pixels, w, h, 246, 1)).toEqual({
      x: 3,
      y: 2,
      width: 9,
      height: 8,
    });

    const blank = new Uint8ClampedArray(10 * 10 * 4).fill(255);
    expect(computeAutoTrimBounds(blank, 10, 10)).toEqual({
      x: 0,
      y: 0,
      width: 10,
      height: 10,
    });
  });

  it("detects scanned PDFs vs text-rich PDFs and reconstructs lines", () => {
    expect(detectScannedPdf([])).toBe(false);
    expect(detectScannedPdf([{ page: 1, label: "Trang 1", text: "" }])).toBe(true);
    expect(
      detectScannedPdf([
        { page: 1, label: "Trang 1", text: "1" },
        { page: 2, label: "Trang 2", text: "2" },
        { page: 3, label: "Trang 3", text: "Header" },
      ])
    ).toBe(true);
    expect(
      detectScannedPdf([
        { page: 1, label: "Trang 1", text: "Association analysis computes support and confidence." },
      ])
    ).toBe(false);

    expect(
      extractPdfTextFromItems([
        { str: "Hello", hasEOL: false },
        { str: "world", hasEOL: true },
        { str: "Line   2", hasEOL: false },
      ])
    ).toBe("Hello world\nLine 2");
  });
});

describe("text selection Ask AI helpers", () => {
  it("formats selected text into blockquote prompts with truncation and default question", () => {
    expect(formatSelectionPrompt("  Line A\nLine B  ")).toBe(
      "> Line A\n> Line B\n\nGiải thích ngắn gọn đoạn nội dung này."
    );
    expect(formatSelectionPrompt("FP-Growth", "So sánh với Apriori?")).toBe(
      "> FP-Growth\n\nSo sánh với Apriori?"
    );

    const longText = "x".repeat(MAX_SELECTION_CHARS + 50);
    const out = formatSelectionPrompt(longText, "Tóm tắt");
    expect(out.startsWith(`> ${"x".repeat(MAX_SELECTION_CHARS)}…\n\nTóm tắt`)).toBe(true);
  });

  it("queues and consumes highlighted text selection in useAiCapture store", () => {
    expect(useAiCapture.getState().consumePendingSelection()).toBeNull();
    useAiCapture.getState().enqueueSelection({ text: "Support vs Confidence", pageId: "p1" });
    const first = useAiCapture.getState().consumePendingSelection();
    expect(first).toEqual({ text: "Support vs Confidence", pageId: "p1" });
    expect(useAiCapture.getState().consumePendingSelection()).toBeNull();
  });
});
