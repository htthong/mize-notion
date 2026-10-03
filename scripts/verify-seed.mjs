// scripts/verify-seed.mjs — zero deps
import { readFileSync, existsSync, readdirSync } from "fs";
import { join } from "path";

function parseMain(raw) {
  raw = raw.replace(/\r\n/g, "\n");
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) throw new Error("missing frontmatter");
  const data = {};
  for (const line of m[1].split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) data[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^"|"$/g, "");
  }
  for (const k of ["id", "title", "parentId", "created", "updated"]) {
    if (!data[k]) throw new Error("frontmatter missing " + k);
  }
  return { meta: data, body: m[2] ?? "" };
}

const pagesDir = "pages";
const folders = readdirSync(pagesDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
const byId = {};
for (const folder of folders) {
  const p = join(pagesDir, folder, "main.md");
  if (!existsSync(p)) throw new Error("missing " + p);
  const { meta, body } = parseMain(readFileSync(p, "utf8"));
  const links = [...body.matchAll(/\[\[page:([A-Za-z0-9]+)\|([^\]]+)\]\]/g)].map((x) => x[1]);
  byId[meta.id] = { folder, parentId: meta.parentId, links };
  if (!folder.endsWith("_" + meta.id)) throw new Error(`folder ${folder} must end with _${meta.id}`);
}
for (const [id, v] of Object.entries(byId)) {
  if (v.parentId !== "root" && !byId[v.parentId]) throw new Error(`page ${id} parent missing: ${v.parentId}`);
  for (const t of v.links) if (!byId[t]) throw new Error(`page ${id} links missing page: ${t}`);
}
const idx = JSON.parse(readFileSync(".mize/index.json", "utf8"));
for (const [id, v] of Object.entries(byId)) {
  const e = idx.pages[id];
  if (!e) throw new Error("index missing " + id);
  if (e.folder !== v.folder) throw new Error(`index folder mismatch ${id}`);
  if (e.parentId !== v.parentId) throw new Error(`index parent mismatch ${id}`);
}
if (!existsSync("pages/tuyen-dung_t5r6/assets/demo-banner.png")) throw new Error("missing demo asset");
console.log(`SEED OK: ${Object.keys(byId).length} pages, links + index + asset consistent`);
