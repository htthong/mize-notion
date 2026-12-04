"use client";

import { useEffect, useRef, useState } from "react";
import { SuggestionMenu } from "@blocknote/core/extensions";
import {
  Bold,
  Camera,
  CheckSquare,
  Heading2,
  ImagePlus,
  Italic,
  KeyboardOff,
  List,
  Redo2,
  Slash,
  Undo2,
} from "lucide-react";
import { prepareMobileImageFile } from "@/lib/mobile/imageCompress";
import { useKeyboardVisible } from "@/lib/mobile/useKeyboardVisible";
import { getPlatformCapabilities } from "@/src/client";
import type { EditorInstance } from "./PageCardBlock";
import { uploadEditorMediaFile } from "./useEditorActions";

function preventFocusSteal(e: React.PointerEvent<HTMLButtonElement>) {
  e.preventDefault();
}

export function MobileFormattingBar({
  editor,
  pageId,
  onError,
}: {
  editor: EditorInstance;
  pageId: string;
  onError: (message: string) => void;
}) {
  const caps = getPlatformCapabilities();
  const [narrowViewport, setNarrowViewport] = useState(false);
  const [editorFocused, setEditorFocused] = useState(false);
  const [uploading, setUploading] = useState(false);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(max-width: 767px)");
    const sync = () => setNarrowViewport(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const checkFocus = () => {
      const active = document.activeElement;
      const inEditor =
        active instanceof HTMLElement &&
        Boolean(active.closest(".mize-editor .bn-editor"));
      setEditorFocused(inEditor);
    };
    document.addEventListener("focusin", checkFocus);
    document.addEventListener("focusout", checkFocus);
    return () => {
      document.removeEventListener("focusin", checkFocus);
      document.removeEventListener("focusout", checkFocus);
    };
  }, []);

  const enabled = caps.isMobile || narrowViewport;
  const { keyboardOpen } = useKeyboardVisible(enabled);

  if (!enabled) {
    return null;
  }

  const showToolbar = keyboardOpen || editorFocused;

  const handleToggleBlock = (
    targetType: "heading" | "checkListItem" | "bulletListItem"
  ) => {
    try {
      const cursor = editor.getTextCursorPosition();
      const block = cursor.block;
      if (targetType === "heading") {
        const isH2 = block.type === "heading" && (block.props as { level?: number }).level === 2;
        editor.updateBlock(
          block,
          isH2 ? { type: "paragraph" } : { type: "heading", props: { level: 2 } }
        );
      } else {
        editor.updateBlock(
          block,
          block.type === targetType ? { type: "paragraph" } : { type: targetType }
        );
      }
    } catch (e) {
      onError(e instanceof Error ? e.message : "Không thể đổi định dạng dòng hiện tại.");
    }
  };

  const handleOpenSlash = () => {
    try {
      editor.focus();
      const menu = editor.getExtension(SuggestionMenu);
      menu?.openSuggestionMenu("/");
    } catch (e) {
      onError(e instanceof Error ? e.message : "Không thể mở menu lệnh nhanh.");
    }
  };

  const handleImagePick = async (file: File | undefined) => {
    if (!file || uploading) return;
    setUploading(true);
    try {
      const prepared = await prepareMobileImageFile(file);
      const url = await uploadEditorMediaFile(pageId, prepared, onError);
      const cursor = editor.getTextCursorPosition();
      editor.insertBlocks(
        [{ type: "image", props: { url, name: prepared.name } }],
        cursor.block,
        "after"
      );
    } catch (e) {
      onError(e instanceof Error && e.message ? e.message : "Không thể xử lý hoặc tải ảnh lên.");
    } finally {
      setUploading(false);
    }
  };

  const btnCls =
    "flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg text-zinc-700 transition hover:bg-zinc-100 active:bg-zinc-200 disabled:opacity-40 dark:text-zinc-200 dark:hover:bg-white/[0.08] dark:active:bg-white/[0.14] sm:min-h-[40px] sm:min-w-[40px]";

  return (
    <>
      <input
        ref={galleryInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          void handleImagePick(f);
        }}
      />
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          void handleImagePick(f);
        }}
      />
      {showToolbar && (
        <div
          role="toolbar"
          aria-label="Thanh định dạng nhanh"
          className={`sticky bottom-0 z-20 border-t border-zinc-200/80 bg-white/95 backdrop-blur-sm dark:border-white/[0.08] dark:bg-[#141416]/95 ${
            keyboardOpen ? "safe-pb" : ""
          }`}
        >
          <div className="flex items-center gap-0.5 overflow-x-auto px-2 py-1">

      <button
        type="button"
        onPointerDown={preventFocusSteal}
        onClick={() => editor.toggleStyles({ bold: true })}
        aria-label="In đậm"
        title="In đậm"
        className={btnCls}
      >
        <Bold className="h-4 w-4" strokeWidth={2} />
      </button>

      <button
        type="button"
        onPointerDown={preventFocusSteal}
        onClick={() => editor.toggleStyles({ italic: true })}
        aria-label="In nghiêng"
        title="In nghiêng"
        className={btnCls}
      >
        <Italic className="h-4 w-4" strokeWidth={2} />
      </button>

      <button
        type="button"
        onPointerDown={preventFocusSteal}
        onClick={() => handleToggleBlock("heading")}
        aria-label="Tiêu đề H2"
        title="Tiêu đề H2"
        className={btnCls}
      >
        <Heading2 className="h-4 w-4" strokeWidth={1.9} />
      </button>

      <button
        type="button"
        onPointerDown={preventFocusSteal}
        onClick={() => handleToggleBlock("checkListItem")}
        aria-label="Checklist"
        title="Checklist"
        className={btnCls}
      >
        <CheckSquare className="h-4 w-4" strokeWidth={1.85} />
      </button>

      <button
        type="button"
        onPointerDown={preventFocusSteal}
        onClick={() => handleToggleBlock("bulletListItem")}
        aria-label="Danh sách gạch đầu dòng"
        title="Danh sách"
        className={btnCls}
      >
        <List className="h-4 w-4" strokeWidth={1.85} />
      </button>

      <button
        type="button"
        onPointerDown={preventFocusSteal}
        onClick={handleOpenSlash}
        aria-label="Mở menu lệnh /"
        title="Lệnh nhanh /"
        className={btnCls}
      >
        <Slash className="h-4 w-4" strokeWidth={1.85} />
      </button>

      <button
        type="button"
        disabled={uploading}
        onPointerDown={preventFocusSteal}
        onClick={() => galleryInputRef.current?.click()}
        aria-label="Chèn ảnh từ thư viện"
        title="Chèn ảnh"
        className={btnCls}
      >
        <ImagePlus className="h-4 w-4" strokeWidth={1.85} />
      </button>

      <button
        type="button"
        disabled={uploading}
        onPointerDown={preventFocusSteal}
        onClick={() => cameraInputRef.current?.click()}
        aria-label="Chụp ảnh chèn vào ghi chú"
        title="Chụp ảnh"
        className={btnCls}
      >
        <Camera className="h-4 w-4" strokeWidth={1.85} />
      </button>

      <div className="mx-1 h-5 w-px shrink-0 bg-zinc-200 dark:bg-white/[0.1]" />

      <button
        type="button"
        onPointerDown={preventFocusSteal}
        onClick={() => editor.undo()}
        aria-label="Hoàn tác"
        title="Hoàn tác"
        className={btnCls}
      >
        <Undo2 className="h-4 w-4" strokeWidth={1.85} />
      </button>

      <button
        type="button"
        onPointerDown={preventFocusSteal}
        onClick={() => editor.redo()}
        aria-label="Làm lại"
        title="Làm lại"
        className={btnCls}
      >
        <Redo2 className="h-4 w-4" strokeWidth={1.85} />
      </button>

      <button
        type="button"
        onPointerDown={preventFocusSteal}
        onClick={() => editor.blur()}
        aria-label="Ẩn bàn phím"
        title="Ẩn bàn phím"
        className={`ml-auto ${btnCls}`}
      >
        <KeyboardOff className="h-4 w-4" strokeWidth={1.85} />
      </button>
    </div>
    </div>
      )}
    </>
  );
}
