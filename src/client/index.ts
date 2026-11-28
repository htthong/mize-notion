import type { MizeClient } from "./MizeClient";
import { createHttpClient, httpClient } from "./httpClient";

let activeClient: MizeClient = httpClient;

export function getMizeClient(): MizeClient {
  return activeClient;
}

export function setMizeClient(client: MizeClient): void {
  activeClient = client;
}

export function resetMizeClient(): void {
  activeClient = httpClient;
}

export { createHttpClient, httpClient };
export type {
  BrowseEntry,
  BrowseResponse,
  ExtractedDocumentResult,
  IndexView,
  MizeClient,
  PageDetail,
  PagePatch,
  RebuildResult,
} from "./MizeClient";
