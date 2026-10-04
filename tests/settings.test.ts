import { describe, expect, it, afterEach } from "vitest";
import os from "os";
import path from "path";
import { promises as fs } from "fs";
import {
  DEFAULT_SETTINGS,
  loadSettings,
  resolveAi,
  resolveRoot,
  saveSettings,
  toPublicSettings,
} from "../lib/settings";

const tmpRoots: string[] = [];
afterEach(async () => {
  delete process.env.MIZE_ROOT;
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_BASE_URL;
  delete process.env.OPENAI_MODEL;
  while (tmpRoots.length) await fs.rm(tmpRoots.pop()!, { recursive: true, force: true });
});

async function mkroot(files: Record<string, string> = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mize-settings-"));
  tmpRoots.push(root);
  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(path.join(root, name), content, "utf8");
  }
  return root;
}

describe("settings.json", () => {
  it("defaults when file is missing", async () => {
    const root = await mkroot();
    expect(await loadSettings(root)).toEqual(DEFAULT_SETTINGS);
  });

  it("loads + validates a full file, trims strings", async () => {
    const root = await mkroot({
      "settings.json": JSON.stringify({
        version: 1,
        ai: { baseUrl: " https://x.ai/api/v1 ", apiKey: "sk-1", model: " gpt-x " },
        dataDir: " /data ",
      }),
    });
    const s = await loadSettings(root);
    expect(s.ai.baseUrl).toBe("https://x.ai/api/v1");
    expect(s.ai.model).toBe("gpt-x");
    expect(s.dataDir).toBe("/data");
  });

  it("rejects bad shapes, falls back to defaults per-field", async () => {
    const root = await mkroot({
      "settings.json": JSON.stringify({ version: 99, ai: { model: 42 }, dataDir: 7 }),
    });
    const s = await loadSettings(root);
    expect(s).toEqual(DEFAULT_SETTINGS);
  });

  it("env wins over file (MIZE_ROOT + OPENAI_*)", async () => {
    const root = await mkroot({
      "settings.json": JSON.stringify({
        version: 1,
        ai: { baseUrl: "https://file", apiKey: "sk-file", model: "file-model" },
        dataDir: "/file-data",
      }),
    });
    process.env.MIZE_ROOT = "/env-data";
    process.env.OPENAI_API_KEY = "sk-env";
    process.env.OPENAI_BASE_URL = "https://env";
    process.env.OPENAI_MODEL = "env-model";
    expect(resolveRoot(root)).toBe("/env-data");
    expect(resolveAi(root)).toEqual({ apiKey: "sk-env", baseUrl: "https://env", model: "env-model" });
  });

  it("file values apply when env is absent", async () => {
    const root = await mkroot({
      "settings.json": JSON.stringify({
        version: 1,
        ai: { baseUrl: "", apiKey: "sk-file", model: "file-model" },
        dataDir: "/file-data",
      }),
    });
    expect(resolveRoot(root)).toBe("/file-data");
    expect(resolveAi(root)).toEqual({ apiKey: "sk-file", baseUrl: "", model: "file-model" });
  });

  it("resolveRoot picks up settings.json edits without restart", async () => {
    const root = await mkroot();
    expect(resolveRoot(root)).toBe(process.cwd());
    await saveSettings(root, { dataDir: "/elsewhere" });
    expect(resolveRoot(root)).toBe("/elsewhere");
    await saveSettings(root, { dataDir: "" });
    expect(resolveRoot(root)).toBe(process.cwd());
  });
  it("no file + no env → cwd root, empty key", async () => {
    const root = await mkroot();
    expect(resolveRoot(root)).toBe(process.cwd());
    expect(resolveAi(root).apiKey).toBe("");
  });

  it("saveSettings merges + roundtrips, public view never leaks the key", async () => {
    const root = await mkroot();
    await saveSettings(root, { ai: { apiKey: "sk-1", model: "m" } });
    const loaded = await loadSettings(root);
    expect(loaded.ai.apiKey).toBe("sk-1");
    expect(loaded.ai.model).toBe("m");
    const pub = toPublicSettings(loaded);
    expect(JSON.stringify(pub)).not.toContain("sk-1");
    expect(pub.aiKeyConfigured).toBe(true);
  });

  it("saveSettings rejects non-object input", async () => {
    const root = await mkroot();
    await expect(saveSettings(root, null as unknown as Record<string, unknown>)).rejects.toThrow();
    await expect(saveSettings(root, { ai: { model: 42 } } as unknown as Record<string, unknown>)).rejects.toThrow(
      /model/
    );
  });

  it("GET /api/settings never leaks the key", async () => {
    const { GET } = await import("../app/api/settings/route");
    const res = await GET();
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(JSON.stringify(body)).not.toContain("sk-");
    expect(body).toHaveProperty("aiKeyConfigured");
  });

  it("PUT /api/settings rejects malformed JSON", async () => {
    const { PUT } = await import("../app/api/settings/route");
    const res = await PUT(
      new Request("http://test/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: "{bad json",
      })
    );
    expect(res.status).toBe(400);
  });

  it("PUT /api/settings rejects wrong-typed fields without writing", async () => {
    const { PUT } = await import("../app/api/settings/route");
    const res = await PUT(
      new Request("http://test/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ai: { model: 42 } }),
      })
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "settings.ai.model must be a string" });
  });
});
