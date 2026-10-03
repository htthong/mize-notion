// lib/pages/editor-sync.ts — pure, client-safe decision helpers for remote
// (AI/tool) applies into the open editor (R-T9-race / R-T9-title).
//
// Extracted pure so vitest can cover the decision table without pulling the
// BlockNote editor: Editor.tsx calls these, tests assert these.

export type BodyApplyMode = "apply" | "confirm";

// R-T9-race (confirm-when-dirty): a remote body must never silently replace
// the user's unsaved keystrokes. Dirty -> stash + confirm dialog; clean ->
// replace immediately.
export function decideBodyApply(isDirty: boolean): BodyApplyMode {
  return isDirty ? "confirm" : "apply";
}

export type TitleApplyMode = "set" | "banner";

// R-T9-title: the title is a 1-line input, so caret is trivially preserved by
// only setting while blurred. Focused -> banner with a reload action.
export function decideTitleApply(isTitleFocused: boolean): TitleApplyMode {
  return isTitleFocused ? "banner" : "set";
}
