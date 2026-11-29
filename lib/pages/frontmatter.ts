import matter from "gray-matter";
export function extractLinks(body: string) {
  const out: { id: string; title: string }[] = [];
  const re = /\[\[page:([A-Za-z0-9]+)\|([^\]]+)\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) out.push({ id: m[1], title: m[2] });
  return out;
}
export interface MainFrontmatter {
  id: string;
  title: string;
  parentId: string;
  created: string;
  updated: string;
  icon?: string;
  noSync?: boolean;
}

export function parseMain(raw: string): { meta: MainFrontmatter; body: string } {
  const f = matter(raw);
  const icon = typeof f.data.icon === "string" && f.data.icon.trim() ? f.data.icon.trim() : undefined;
  const noSync = f.data.noSync === true || (typeof f.data.noSync === "string" && f.data.noSync.trim().toLowerCase() === "true");
  return {
    meta: {
      id: String(f.data.id),
      title: String(f.data.title),
      parentId: String(f.data.parentId ?? "root"),
      created: String(f.data.created),
      updated: String(f.data.updated),
      ...(icon ? { icon } : {}),
      ...(noSync ? { noSync: true } : {}),
    },
    body: f.content,
  };
}

export function stringifyMain(meta: MainFrontmatter, body: string) {
  const icon = typeof meta.icon === "string" && meta.icon.trim() ? meta.icon.trim() : undefined;
  const fm: Record<string, string | boolean> = {
    id: meta.id,
    title: meta.title,
    parentId: meta.parentId,
    created: meta.created,
    updated: meta.updated,
  };
  if (icon) fm.icon = icon;
  if (meta.noSync) fm.noSync = true;
  return matter.stringify(body, fm);
}
