import type { TaskRepeat, TaskStatus } from "@/src/client/MizeClient";

export interface MainFrontmatter {
  id: string;
  title: string;
  parentId: string;
  created: string;
  updated: string;
  icon?: string;
  noSync: boolean;
  isTemplate: boolean;
}

export interface TaskFrontmatter {
  id: string;
  title: string;
  status: TaskStatus;
  dueDate?: string;
  dueTime?: string;
  reminderAt?: string;
  repeat?: TaskRepeat;
  pageId?: string;
  completedAt?: string;
  created: string;
  updated: string;
}

const YAML_NEEDS_QUOTE_RE =
  /^$|^\s|\s$|^[-?]|^(?:---|\.\.\.)|[:#\[\]{}&*!|>'"%@`,?]|^(?:true|false|yes|no|on|off|null|~|undefined|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)$/i;

function formatYamlScalar(value: string): string {
  if (value.includes("\n") || value.includes("\r") || YAML_NEEDS_QUOTE_RE.test(value)) {
    return JSON.stringify(value);
  }
  return value;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === "string" ? parsed : String(parsed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function parseSimpleYamlMapping(yamlText: string): Record<string, string> {
  const map: Record<string, string> = {};
  const lines = yamlText.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (/^\s+/.test(rawLine)) continue;
    const colonIdx = rawLine.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = rawLine.slice(0, colonIdx).trim();
    const valRaw = rawLine.slice(colonIdx + 1).trim();
    if (!key) continue;

    if (valRaw === ">" || valRaw === ">-" || valRaw === "|" || valRaw === "|-") {
      const isLiteral = valRaw.startsWith("|");
      const blockLines: string[] = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || lines[i + 1].trim() === "")) {
        i += 1;
        blockLines.push(lines[i].replace(/^\s+/, ""));
      }
      while (blockLines.length > 0 && blockLines[blockLines.length - 1] === "") {
        blockLines.pop();
      }
      map[key] = isLiteral ? blockLines.join("\n") : blockLines.join(" ").trim();
      continue;
    }

    let combined = valRaw;
    while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) {
      i += 1;
      combined = combined ? `${combined} ${lines[i].trim()}` : lines[i].trim();
    }
    map[key] = unquoteYamlScalar(combined);
  }
  return map;
}

function splitFrontmatter(raw: string): { yaml: string; body: string } {
  const strippedBom = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const normalized = strippedBom.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    throw new Error("missing YAML frontmatter");
  }
  const rest = normalized.slice(4);
  const sepIdx = rest.indexOf("\n---\n");
  if (sepIdx >= 0) {
    return { yaml: rest.slice(0, sepIdx), body: rest.slice(sepIdx + 5) };
  }
  if (rest.endsWith("\n---")) {
    return { yaml: rest.slice(0, -4), body: "" };
  }
  if (rest === "---" || rest === "---\n") {
    return { yaml: "", body: "" };
  }
  throw new Error("unterminated YAML frontmatter");
}

function cleanOptional(val: string | undefined): string | undefined {
  if (val === undefined) return undefined;
  const trimmed = val.trim();
  if (!trimmed || trimmed.toLowerCase() === "undefined" || trimmed.toLowerCase() === "null") {
    return undefined;
  }
  return trimmed;
}

function parseBoolFlag(val: string | undefined): boolean {
  return val?.trim().toLowerCase() === "true";
}

export function parseMain(raw: string): { meta: MainFrontmatter; body: string } {
  const { yaml, body } = splitFrontmatter(raw);
  const map = parseSimpleYamlMapping(yaml);

  const id = map.id?.trim() ?? "";
  const title = map.title ?? "";
  const parentId = cleanOptional(map.parentId) ?? "root";
  const created = map.created?.trim() ?? "";
  const updated = map.updated?.trim() ?? "";

  for (const [field, value] of [
    ["id", id],
    ["title", title],
    ["created", created],
    ["updated", updated],
  ] as const) {
    if (!value || value === "undefined") {
      throw new Error(`missing or invalid frontmatter field: ${field}`);
    }
  }

  const icon = cleanOptional(map.icon);
  const noSync = parseBoolFlag(map.noSync);
  const isTemplate = parseBoolFlag(map.isTemplate);

  return {
    meta: {
      id,
      title,
      parentId,
      created,
      updated,
      ...(icon ? { icon } : {}),
      noSync,
      isTemplate,
    },
    body,
  };
}

export function stringifyMain(meta: MainFrontmatter, body: string): string {
  const lines = [
    "---",
    `id: ${formatYamlScalar(meta.id)}`,
    `title: ${formatYamlScalar(meta.title)}`,
    `parentId: ${formatYamlScalar(meta.parentId || "root")}`,
    `created: ${formatYamlScalar(meta.created)}`,
    `updated: ${formatYamlScalar(meta.updated)}`,
  ];
  if (meta.icon) {
    lines.push(`icon: ${formatYamlScalar(meta.icon)}`);
  }
  if (meta.noSync) {
    lines.push("noSync: true");
  }
  if (meta.isTemplate) {
    lines.push("isTemplate: true");
  }
  lines.push("---");
  const normalizedBody = body.replace(/\r\n/g, "\n");
  return `${lines.join("\n")}\n${normalizedBody}`;
}

export function parseTask(raw: string): { meta: TaskFrontmatter; notes: string } {
  const { yaml, body } = splitFrontmatter(raw);
  const map = parseSimpleYamlMapping(yaml);

  const id = cleanOptional(map.id);
  const title = cleanOptional(map.title);
  const created = cleanOptional(map.created);
  const updated = cleanOptional(map.updated);
  if (!id || !title || !created || !updated) {
    throw new Error("missing required task frontmatter field");
  }
  const statusRaw = map.status?.trim().toLowerCase();
  const status: TaskStatus = statusRaw === "done" ? "done" : "todo";
  const repeatRaw = cleanOptional(map.repeat);
  const repeat: TaskRepeat | undefined =
    repeatRaw === "daily" || repeatRaw === "weekdays" || repeatRaw === "weekly"
      ? repeatRaw
      : undefined;

  const dueDate = cleanOptional(map.dueDate);
  const dueTime = cleanOptional(map.dueTime);
  const reminderAt = cleanOptional(map.reminderAt);
  const pageId = cleanOptional(map.pageId);
  const completedAt = cleanOptional(map.completedAt);

  return {
    meta: {
      id,
      title,
      status,
      ...(dueDate ? { dueDate } : {}),
      ...(dueTime ? { dueTime } : {}),
      ...(reminderAt ? { reminderAt } : {}),
      ...(repeat ? { repeat } : {}),
      ...(pageId ? { pageId } : {}),
      ...(completedAt ? { completedAt } : {}),
      created,
      updated,
    },
    notes: body,
  };
}

export function stringifyTask(meta: TaskFrontmatter, notes: string): string {
  const lines = [
    "---",
    `id: ${formatYamlScalar(meta.id)}`,
    `title: ${formatYamlScalar(meta.title)}`,
    `status: ${meta.status}`,
  ];
  if (meta.dueDate) lines.push(`dueDate: ${formatYamlScalar(meta.dueDate)}`);
  if (meta.dueTime) lines.push(`dueTime: ${formatYamlScalar(meta.dueTime)}`);
  if (meta.reminderAt) lines.push(`reminderAt: ${formatYamlScalar(meta.reminderAt)}`);
  if (meta.repeat) lines.push(`repeat: ${meta.repeat}`);
  if (meta.pageId) lines.push(`pageId: ${formatYamlScalar(meta.pageId)}`);
  if (meta.completedAt) lines.push(`completedAt: ${formatYamlScalar(meta.completedAt)}`);
  lines.push(`created: ${formatYamlScalar(meta.created)}`);
  lines.push(`updated: ${formatYamlScalar(meta.updated)}`);
  lines.push("---");
  const normalizedNotes = notes.replace(/\r\n/g, "\n");
  return normalizedNotes ? `${lines.join("\n")}\n${normalizedNotes}` : `${lines.join("\n")}\n`;
}
