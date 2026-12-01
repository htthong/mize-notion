import type { BuiltinTemplate, MizeClient } from "@/src/client/MizeClient";

export interface TemplateDateContext {
  localDate: string;
  weekLabel: string;
}

const templateListCache = new WeakMap<object, Promise<BuiltinTemplate[]>>();

/**
 * Fetches built-in templates lazily and caches per client instance.
 */
export function loadBuiltinTemplates(client: MizeClient): Promise<BuiltinTemplate[]> {
  if (!client.listTemplates) {
    return Promise.resolve([]);
  }
  const existing = templateListCache.get(client);
  if (existing) return existing;
  const promise = client.listTemplates().catch((err) => {
    templateListCache.delete(client);
    throw err;
  });
  templateListCache.set(client, promise);
  return promise;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * Formats local YYYY-MM-DD and ISO week range (`W49 · 30/11–06/12`) consistently
 * with `crates/mize-domain/src/templates.rs`.
 */
export function getLocalTemplateDateContext(now: Date = new Date()): TemplateDateContext {
  const year = now.getFullYear();
  const monthIdx = now.getMonth();
  const dateNum = now.getDate();
  const localDate = `${year}-${pad2(monthIdx + 1)}-${pad2(dateNum)}`;

  const utcDay = new Date(Date.UTC(year, monthIdx, dateNum));
  const dayNum = utcDay.getUTCDay() || 7; // 1 (Mon) .. 7 (Sun)
  const monday = new Date(Date.UTC(year, monthIdx, dateNum - (dayNum - 1)));
  const sunday = new Date(
    Date.UTC(
      monday.getUTCFullYear(),
      monday.getUTCMonth(),
      monday.getUTCDate() + 6
    )
  );

  const thursday = new Date(Date.UTC(year, monthIdx, dateNum + (4 - dayNum)));
  const yearStartMs = Date.UTC(thursday.getUTCFullYear(), 0, 1);
  const diffDays = Math.round((thursday.getTime() - yearStartMs) / 86400000);
  const weekNo = Math.floor(diffDays / 7) + 1;

  const weekLabel = `W${pad2(weekNo)} · ${pad2(monday.getUTCDate())}/${pad2(monday.getUTCMonth() + 1)}–${pad2(sunday.getUTCDate())}/${pad2(sunday.getUTCMonth() + 1)}`;
  return { localDate, weekLabel };
}

/**
 * Expands `{{date}}`, `{{week}}`, and `{{title}}` placeholders for previews and client fallbacks.
 */
export function resolveTemplateVars(
  text: string,
  ctx: TemplateDateContext,
  title: string
): string {
  const cleanTitle = title.trim() || "Trang mới";
  return text
    .replace(/\{\{date\}\}/g, () => ctx.localDate)
    .replace(/\{\{week\}\}/g, () => ctx.weekLabel)
    .replace(/\{\{title\}\}/g, () => cleanTitle);
}
