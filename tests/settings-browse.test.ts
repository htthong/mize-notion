import { describe, expect, it, afterEach } from "vitest";
import os from "os";
import path from "path";
import { promises as fs } from "fs";

const tmpRoots: string[] = [];
afterEach(async () => {
  while (tmpRoots.length) await fs.rm(tmpRoots.pop()!, { recursive: true, force: true });
});

async function post(body: unknown) {
  const { POST } = await import("../app/api/settings/browse/route");
  return POST(
    new Request("http://test/api/settings/browse", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

async function get(q: string) {
  const { GET } = await import("../app/api/settings/browse/route");
  return GET(new Request(`http://test/api/settings/browse?path=${encodeURIComponent(q)}`));
}

describe("settings browse", () => {
  it("lists only directories with pages/index flags, skips files + hidden", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "mize-browse-"));
    tmpRoots.push(root);
    await fs.mkdir(path.join(root, "data", "pages"), { recursive: true });
    await fs.mkdir(path.join(root, "empty"), { recursive: true });
    await fs.mkdir(path.join(root, ".hidden"), { recursive: true });
    await fs.writeFile(path.join(root, "note.txt"), "x", "utf8");
    const res = await get(root);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      path: string;
      parent: string;
      entries: { name: string; hasPages: boolean; hasIndex: boolean }[];
    };
    expect(body.entries.map((e) => e.name)).toEqual(["data", "empty"]);
    expect(body.entries.find((e) => e.name === "data")).toMatchObject({ hasPages: true, hasIndex: false });
  });

  it("rejects relative paths, 404s missing dirs, lists drives on empty", async () => {
    expect((await get("relative/path")).status).toBe(400);
    const missing = path.join(os.tmpdir(), "mize-nope-xyz");
    expect((await get(missing)).status).toBe(404);
    const { GET } = await import("../app/api/settings/browse/route");
    const res = await GET(new Request("http://test/api/settings/browse"));
    const body = (await res.json()) as { drives: unknown[] };
    expect(Array.isArray(body.drives)).toBe(true);
    expect(body.drives.length).toBeGreaterThan(0);
  });

  it("mkdir creates, rejects bad names and existing dirs", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "mize-mkdir-"));
    tmpRoots.push(root);
    const ok = await post({ action: "mkdir", path: root, name: "my-data" });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { path: string }).path).toBe(path.join(root, "my-data"));
    expect((await post({ action: "mkdir", path: root, name: ".." })).status).toBe(400);
    expect((await post({ action: "mkdir", path: root, name: "a/b" })).status).toBe(400);
    expect((await post({ action: "mkdir", path: root, name: "my-data" })).status).toBe(400);
    expect((await post({ action: "mkdir", path: "relative", name: "x" })).status).toBe(400);
    expect((await post({ action: "nope", path: root, name: "x" })).status).toBe(400);
  });
});
