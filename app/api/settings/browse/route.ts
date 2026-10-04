import { NextResponse } from "next/server";
import { promises as fs } from "fs";
import path from "path";

export interface BrowseEntry {
  name: string;
  hasPages: boolean;
  hasIndex: boolean;
}

async function listDrives(): Promise<string[]> {
  if (process.platform !== "win32") return ["/"];
  const found = await Promise.all(
    Array.from({ length: 26 }, (_, i) => {
      const d = `${String.fromCharCode(65 + i)}:\\`;
      return fs
        .stat(d)
        .then((s) => (s.isDirectory() ? d : null))
        .catch(() => null);
    })
  );
  const drives = found.filter((d): d is string => d !== null);
  return drives.length ? drives : ["C:\\"];
}

function badName(name: string): boolean {
  return !name || name === "." || name === ".." || /[<>:"/\\|?*\u0000-\u001f]/.test(name);
}

async function describeDir(dir: string): Promise<BrowseEntry[]> {
  let dirents;
  try {
    dirents = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    throw new Error("không mở được thư mục");
  }
  const out: BrowseEntry[] = [];
  for (const d of dirents) {
    if (!d.isDirectory()) continue;
    if (d.name.startsWith(".") && d.name !== ".mize") continue;
    const full = path.join(dir, d.name);
    const [pages, index] = await Promise.all([
      fs.stat(path.join(full, "pages")).then((s) => s.isDirectory()).catch(() => false),
      fs.stat(path.join(full, ".mize", "index.json")).then((s) => s.isFile()).catch(() => false),
    ]);
    out.push({ name: d.name, hasPages: pages, hasIndex: index });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

// GET /api/settings/browse?path=<abs> → { path, parent, entries, drives }
// path rỗng → liệt kê ổ đĩa (Windows) hoặc ["/"].
export async function GET(req: Request) {
  try {
    const q = new URL(req.url).searchParams.get("path")?.trim() ?? "";
    if (!q) {
      return NextResponse.json({ path: "", parent: null, entries: [], drives: await listDrives() });
    }
    if (!path.isAbsolute(q)) {
      return NextResponse.json({ error: "đường dẫn phải là tuyệt đối" }, { status: 400 });
    }
    const dir = path.normalize(q);
    const st = await fs.stat(dir).catch(() => null);
    if (!st?.isDirectory()) {
      return NextResponse.json({ error: "thư mục không tồn tại" }, { status: 404 });
    }
    const parent = path.dirname(dir);
    return NextResponse.json({
      path: dir,
      parent: parent === dir ? null : parent,
      entries: await describeDir(dir),
      drives: [],
    });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "browse failed" }, { status: 500 });
  }
}

// POST /api/settings/browse { action: "mkdir", path, name } → { path }
export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "body phải là JSON" }, { status: 400 });
  }
  const b = body as { action?: unknown; path?: unknown; name?: unknown };
  if (b.action !== "mkdir") return NextResponse.json({ error: "action không hỗ trợ" }, { status: 400 });
  if (typeof b.path !== "string" || !path.isAbsolute(b.path)) {
    return NextResponse.json({ error: "đường dẫn phải là tuyệt đối" }, { status: 400 });
  }
  if (typeof b.name !== "string" || badName(b.name.trim())) {
    return NextResponse.json({ error: "tên thư mục không hợp lệ" }, { status: 400 });
  }
  const dir = path.join(path.normalize(b.path), b.name.trim());
  try {
    await fs.mkdir(dir, { recursive: false });
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "EEXIST") return NextResponse.json({ error: "thư mục đã tồn tại" }, { status: 400 });
    return NextResponse.json({ error: e instanceof Error ? e.message : "mkdir failed" }, { status: 500 });
  }
  return NextResponse.json({ path: dir });
}
