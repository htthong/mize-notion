import React from "react";
import ReactDOM from "react-dom/client";
import "@blocknote/mantine/style.css";
import "./fonts.css";
import "./globals.css";
import { installExternalFileDropGuard } from "@/lib/drag-drop";
import { Shell } from "@/components/Shell";

installExternalFileDropGuard(window);

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Shell />
  </React.StrictMode>
);
