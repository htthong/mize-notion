export interface EditorSetBodyOptions {
  force?: boolean;
}

export const editorRemote: {
  setBody: null | ((body: string, opts?: EditorSetBodyOptions) => void);
  setTitle: null | ((title: string) => void);
} = { setBody: null, setTitle: null };
