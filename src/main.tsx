import React, { Suspense, lazy } from "react";
import ReactDOM from "react-dom/client";
import "@blocknote/mantine/style.css";
import "./fonts.css";
import "./globals.css";
import { installExternalFileDropGuard } from "@/lib/drag-drop";
import { Shell } from "@/components/Shell";
import { isTauriRuntime } from "@/src/client";

installExternalFileDropGuard(window);

const LazyWebAppHost = lazy(() =>
  import("@/components/shell/WebAppHost").then((m) => ({ default: m.WebAppHost }))
);

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {isTauriRuntime() ? (
      <Shell />
    ) : (
      <Suspense fallback={null}>
        <LazyWebAppHost />
      </Suspense>
    )}
  </React.StrictMode>
);
