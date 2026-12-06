import {
  setMizeClient,
  setWebRuntimeBridge,
  type MizeClient,
  type WebRuntimeBridge,
} from "@/src/client";
import { registerWebServiceWorker } from "./pwa";
import { createWebClientBundle, type WebClientBundle } from "./webClient";

let singleton: WebClientBundle | null = null;

export async function initWebRuntime(): Promise<{
  client: MizeClient;
  bridge: WebRuntimeBridge;
}> {
  if (!singleton) {
    singleton = createWebClientBundle();
    setMizeClient(singleton.client);
    setWebRuntimeBridge(singleton.bridge);
    void singleton.bootstrap();
    registerWebServiceWorker();
  }
  return { client: singleton.client, bridge: singleton.bridge };
}

export { createWebClientBundle };
