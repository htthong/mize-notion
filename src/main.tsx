import React from "react";
import ReactDOM from "react-dom/client";
import "@blocknote/mantine/style.css";
import "./fonts.css";
import "../app/globals.css";
import { Shell } from "@/components/Shell";
import { createTauriClient, isTauriRuntime, setMizeClient } from "@/src/client";

if (isTauriRuntime()) {
  setMizeClient(createTauriClient());
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Shell />
  </React.StrictMode>
);
