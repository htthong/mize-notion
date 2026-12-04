"use client";

import { CheckSquare, Sparkles } from "lucide-react";
import {
  FormattingToolbar,
  getFormattingToolbarItems,
  useBlockNoteEditor,
  useComponentsContext,
} from "@blocknote/react";
import { useAiCapture } from "@/store/useAiCapture";
import { usePages } from "@/store/usePages";

function AskAiToolbarButton() {
  const editor = useBlockNoteEditor();
  const Components = useComponentsContext();
  if (!Components) return null;

  const handleAsk = () => {
    const selText = (
      editor.getSelectedText() ||
      (typeof window !== "undefined" ? window.getSelection()?.toString() ?? "" : "")
    ).trim();
    if (!selText) return;
    useAiCapture.getState().enqueueSelection({
      text: selText,
      pageId: usePages.getState().currentId,
    });
    window.dispatchEvent(new Event("mize:open-ai"));
  };

  return (
    <Components.FormattingToolbar.Button
      mainTooltip="Hỏi AI về đoạn đã chọn"
      icon={<Sparkles className="h-3.5 w-3.5 text-zinc-700 dark:text-zinc-200" strokeWidth={2} />}
      onClick={handleAsk}
    >
      Hỏi AI
    </Components.FormattingToolbar.Button>
  );
}

function ExtractTaskToolbarButton() {
  const editor = useBlockNoteEditor();
  const Components = useComponentsContext();
  if (!Components) return null;

  const handleExtract = () => {
    const selText = (
      editor.getSelectedText() ||
      (typeof window !== "undefined" ? window.getSelection()?.toString() ?? "" : "")
    ).trim();
    if (!selText) return;
    useAiCapture.getState().enqueueSelection({
      text: selText,
      pageId: usePages.getState().currentId,
      intent: "extract_tasks",
    });
    window.dispatchEvent(new Event("mize:open-ai"));
  };

  return (
    <Components.FormattingToolbar.Button
      mainTooltip="Tách đoạn đã chọn thành công việc"
      icon={<CheckSquare className="h-3.5 w-3.5 text-emerald-600" strokeWidth={2} />}
      onClick={handleExtract}
    >
      Tạo việc
    </Components.FormattingToolbar.Button>
  );
}

export function EditorFormattingToolbar() {
  return (
    <FormattingToolbar>
      <AskAiToolbarButton key="ask-ai-button" />
      <ExtractTaskToolbarButton key="extract-task-button" />
      <span
        key="ask-ai-sep"
        aria-hidden="true"
        className="mx-0.5 h-4 w-px self-center bg-zinc-200 dark:bg-white/[0.12]"
      />
      {getFormattingToolbarItems()}
    </FormattingToolbar>
  );
}

export { MobileFormattingBar } from "./MobileFormattingBar";
