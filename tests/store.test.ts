import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { PageService, randomIds, systemClock } from "../lib/pages/service";
import { createFsPages } from "../lib/pages/fs-pages";
import { createFsIndexStore, createIndexTrashStore } from "../lib/pages/fs-index";
import { pagesContract } from "./pages-contract.test";

pagesContract("fs", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mize-t4-"));
  const pages = createFsPages(tmp);
  const index = createFsIndexStore(tmp);
  const trash = createIndexTrashStore(index);
  const deps = { pages, index, trash, clock: systemClock(), ids: randomIds() };
  return {
    svc: new PageService(deps),
    deps,
    cleanup: async () => {
      await fs.rm(tmp, { recursive: true, force: true });
    },
  };
});
