import matter from "gray-matter";
export function extractLinks(body: string) {
  const out: { id: string; title: string }[] = [];
  const re = /\[\[page:([A-Za-z0-9]+)\|([^\]]+)\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) out.push({ id: m[1], title: m[2] });
  return out;
}
export function parseMain(raw: string) {
  const f = matter(raw);
  return { meta: { id: String(f.data.id), title: String(f.data.title), parentId: String(f.data.parentId ?? "root"), created: String(f.data.created), updated: String(f.data.updated) }, body: f.content };
}
export function stringifyMain(meta: any, body: string) {
  return matter.stringify(body, { id: meta.id, title: meta.title, parentId: meta.parentId, created: meta.created, updated: meta.updated });
}
