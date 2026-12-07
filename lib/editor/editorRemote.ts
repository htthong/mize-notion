export interface EditorSetBodyOptions {
  force?: boolean;
}

export const editorRemote: {
  setBody: null | ((body: string, opts?: EditorSetBodyOptions) => void);
  setTitle: null | ((title: string) => void);
  isDirty: null | ((pageId: string) => boolean);
  flushSave: null | (() => Promise<void>);
  cancelSaveForDelete: null | ((pageId: string) => Promise<void>);
} = {
  setBody: null,
  setTitle: null,
  isDirty: null,
  flushSave: null,
  cancelSaveForDelete: null,
};
