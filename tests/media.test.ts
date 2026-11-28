import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET as getMedia } from "../app/api/media/[pageId]/[...path]/route";
import { POST as postMedia } from "../app/api/media/route";
import { createFsMediaStore } from "../lib/media/fs-media";
import { createFsIndexStore } from "../lib/pages/fs-index";
import { getService } from "../lib/pages/server";

// T7 RED: per-page media assets. Unicode filename must become a safe,
// ASCII-only asset name; serve must return the right content-type.

const PNG_1PX_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const pngBytes = () => new Uint8Array(Buffer.from(PNG_1PX_B64, "base64"));

function req(url: string, method: string, payload?: unknown): Request {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
}

describe("per-page media assets (T7)", () => {
  let tmp = "";
  let prevCwd = "";

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mize-t7-"));
    // Route handlers resolve the root from process.cwd(): run them inside tmp.
    // (vitest isolates files in worker processes, so chdir is file-local.)
    prevCwd = process.cwd();
    process.chdir(tmp);
  });

  afterEach(async () => {
    process.chdir(prevCwd);
    await fs.rm(tmp, { recursive: true, force: true });
  });

  async function seedPage() {
    return getService(tmp).createPage("Anh test", "root");
  }

  function store() {
    return createFsMediaStore(tmp, createFsIndexStore(tmp));
  }

  it("unicode filename becomes a safe asset name", async () => {
    const meta = await seedPage();
    const { path: rel } = await store().save(meta.id, {
      name: "Kế hoạch Q4 🌅.png",
      mime: "image/png",
      data: pngBytes(),
    });
    expect(rel).toMatch(/^\.\/assets\/\d{8}-\d{6}-[a-z0-9]{4}-ke-hoach-q4\.png$/);
    const file = rel.replace("./assets/", "");
    expect(file).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(file).not.toMatch(/[<>:"/\\|?*]/);
    const onDisk = await fs.readFile(path.join(tmp, "pages", meta.folder, "assets", file));
    expect(new Uint8Array(onDisk)).toEqual(pngBytes());
  });

  it("rejects unsupported types, allows mixed-case whitelisted ext", async () => {
    const meta = await seedPage();
    await expect(store().save(meta.id, { name: "evil.exe", mime: "x", data: pngBytes() })).rejects.toThrow(
      /unsupported media type/
    );
    await expect(store().save(meta.id, { name: "noext", mime: "x", data: pngBytes() })).rejects.toThrow(
      /unsupported media type/
    );
    const ok = await store().save(meta.id, { name: "MiXeD.JpG", mime: "image/jpeg", data: pngBytes() });
    expect(ok.path).toMatch(/\.jpg$/);
  });

  it("rejects oversize payloads", async () => {
    const meta = await seedPage();
    const big = new Uint8Array(20 * 1024 * 1024 + 1);
    await expect(store().save(meta.id, { name: "big.png", mime: "image/png", data: big })).rejects.toThrow(
      /media too large/
    );
  });

  it("rejects unknown pageId", async () => {
    await expect(
      store().save("nope01", { name: "a.png", mime: "image/png", data: pngBytes() })
    ).rejects.toThrow(/page not found: nope01/);
  });

  it("upload POST then serve GET roundtrip with content-type", async () => {
    const meta = await seedPage();
    const posted = await postMedia(
      req("http://test/api/media", "POST", {
        pageId: meta.id,
        filename: "Ke hoach Q4.png",
        mime: "image/png",
        base64: PNG_1PX_B64,
      })
    );
    expect(posted.status).toBe(200);
    const { path: rel } = (await posted.json()) as { path: string };
    expect(rel.startsWith("./assets/")).toBe(true);

    const segs = ["assets", rel.replace("./assets/", "")];
    const got = await getMedia(req(`http://test/api/media/${meta.id}/${segs.join("/")}`, "GET"), {
      params: { pageId: meta.id, path: segs },
    });
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(pngBytes());
  });

  it("serves pdf content-type, 404s missing/unknown", async () => {
    const meta = await seedPage();
    const { path: rel } = await store().save(meta.id, {
      name: "doc.PDF",
      mime: "application/pdf",
      data: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
    });
    const segs = ["assets", rel.replace("./assets/", "")];
    const got = await getMedia(req("http://test/api/media/x", "GET"), {
      params: { pageId: meta.id, path: segs },
    });
    expect(got.headers.get("content-type")).toBe("application/pdf");

    const missing = await getMedia(req("http://test/api/media/x", "GET"), {
      params: { pageId: meta.id, path: ["assets", "nope.png"] },
    });
    expect(missing.status).toBe(404);
    const unknown = await getMedia(req("http://test/api/media/x", "GET"), {
      params: { pageId: "nope01", path: ["assets", "a.png"] },
    });
    expect(unknown.status).toBe(404);
  });

  it("blocks traversal outside assets/", async () => {
    const meta = await seedPage();
    await store().save(meta.id, { name: "a.png", mime: "image/png", data: pngBytes() });
    for (const segs of [
      ["assets", "..", "main.md"],
      ["..", "..", ".mize", "index.json"],
      ["..", "main.md"],
    ]) {
      const res = await getMedia(req("http://test/api/media/x", "GET"), {
        params: { pageId: meta.id, path: segs },
      });
      expect(res.status).toBe(404);
    }
  });

  it("upload route validates payload", async () => {
    const meta = await seedPage();
    const badB64 = await postMedia(
      req("http://test/api/media", "POST", { pageId: meta.id, filename: "a.png", mime: "image/png", base64: "!!!nope!!!" })
    );
    expect(badB64.status).toBe(400);
    const badExt = await postMedia(
      req("http://test/api/media", "POST", { pageId: meta.id, filename: "a.exe", mime: "x", base64: PNG_1PX_B64 })
    );
    expect(badExt.status).toBe(400);
    const unknown = await postMedia(
      req("http://test/api/media", "POST", { pageId: "nope01", filename: "a.png", mime: "image/png", base64: PNG_1PX_B64 })
    );
    expect(unknown.status).toBe(400);
    const empty = await postMedia(req("http://test/api/media", "POST", {}));
    expect(empty.status).toBe(400);
  });

  it("trash move carries assets/ along", async () => {
    const svc = getService(tmp);
    const meta = await svc.createPage("Trash assets", "root");
    const { path: rel } = await store().save(meta.id, {
      name: "pic.png",
      mime: "image/png",
      data: pngBytes(),
    });
    const file = rel.replace("./assets/", "");
    await svc.moveToTrash(meta.id);
    await expect(fs.stat(path.join(tmp, "pages", meta.folder))).rejects.toThrow();
    const trashNames = await fs.readdir(path.join(tmp, ".trash"));
    expect(trashNames.length).toBe(1);
    const carried = await fs.readFile(path.join(tmp, ".trash", trashNames[0], "assets", file));
    expect(new Uint8Array(carried)).toEqual(pngBytes());
  });

  it("cleanup scans and deletes only unreferenced assets, keeping live and trashed assets", async () => {
    const svc = getService(tmp);
    const live = await svc.createPage("Live Media", "root");
    const used = await store().save(live.id, { name: "used.png", mime: "image/png", data: pngBytes() });
    const orphan = await store().save(live.id, { name: "orphan.png", mime: "image/png", data: pngBytes() });
    await svc.updateBody(live.id, `![ok](${used.path})`);

    const trashed = await svc.createPage("Trashed Media", "root");
    await store().save(trashed.id, { name: "keep-in-trash.png", mime: "image/png", data: pngBytes() });
    await svc.moveToTrash(trashed.id);

    const { GET: scanCleanup, POST: runCleanup } = await import("../app/api/media/cleanup/route");
    const scanRes = await scanCleanup();
    expect(scanRes.status).toBe(200);
    const scanned = (await scanRes.json()) as {
      items: { pageId: string; fileName: string; sizeBytes: number }[];
      totalBytes: number;
    };
    const orphanFile = orphan.path.replace("./assets/", "");
    const usedFile = used.path.replace("./assets/", "");
    expect(scanned.items).toHaveLength(1);
    expect(scanned.items[0]).toMatchObject({ pageId: live.id, fileName: orphanFile });
    expect(scanned.totalBytes).toBe(pngBytes().byteLength);

    const delRes = await runCleanup(
      req("http://test/api/media/cleanup", "POST", {
        items: [
          { pageId: live.id, fileName: orphanFile },
          { pageId: live.id, fileName: "../main.md" },
        ],
      })
    );
    expect(delRes.status).toBe(200);
    const delBody = (await delRes.json()) as { deletedCount: number; freedBytes: number };
    expect(delBody.deletedCount).toBe(1);
    expect(delBody.freedBytes).toBe(pngBytes().byteLength);

    await expect(fs.stat(path.join(tmp, "pages", live.folder, "assets", orphanFile))).rejects.toThrow();
    await expect(fs.stat(path.join(tmp, "pages", live.folder, "assets", usedFile))).resolves.toBeDefined();
    await expect(fs.stat(path.join(tmp, "pages", live.folder, "main.md"))).resolves.toBeDefined();
  });
});
