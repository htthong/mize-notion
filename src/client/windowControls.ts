import { getCurrentWindow } from "@tauri-apps/api/window";

export interface WindowControlActions {
  isMaximized: () => Promise<boolean>;
  minimize: () => Promise<void>;
  toggleMaximize: () => Promise<void>;
  close: () => Promise<void>;
  onResized: (cb: () => void) => Promise<() => void>;
}

export function createTauriWindowActions(): WindowControlActions {
  return {
    isMaximized: () => getCurrentWindow().isMaximized(),
    minimize: () => getCurrentWindow().minimize(),
    toggleMaximize: () => getCurrentWindow().toggleMaximize(),
    close: () => getCurrentWindow().close(),
    onResized: (cb) => getCurrentWindow().onResized(() => cb()),
  };
}
