export interface PageMeta { id: string; title: string; folder: string; parentId: string; updated: string; linksOut: string[]; icon?: string; noSync?: boolean; isTemplate?: boolean; }
export interface TrashEntry { id: string; title: string; deletedFrom: string; deletedAt: string; }
export interface IndexShape { version: 1; updatedAt: string; pages: Record<string, PageMeta>; trash: TrashEntry[]; }
export function slugify(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "untitled";
}
export function newShortId(): string { return Math.random().toString(36).slice(2, 6); }
export function pageFolder(title: string, id: string): string { return `${slugify(title)}_${id}`; }
