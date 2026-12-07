import type { PageMeta } from "@/lib/pages/types";
import type {
  ActiveReminderContext,
  AiChatRequest,
  ClientTimeContext,
  PageDetail,
  TaskItem,
} from "@/src/client/MizeClient";

export const BODY_CONTEXT_LIMIT = 8_000;
export const TREE_SNAPSHOT_LIMIT = 100;

export interface BodySnapshot {
  text: string;
  truncated: boolean;
}

export interface TreeSnapshot {
  text: string;
  entries: PageMeta[];
  total: number;
  truncated: boolean;
}

export interface ExtractedPageImageRef {
  fileName: string;
  relPath: string;
  alt?: string;
}

const MD_ASSET_IMG_RE =
  /!\[([^\]]*)\]\(\s*(?:<(\.\/assets\/[^>\r\n]+)>|(\.\/assets\/[^)\r\n]+?))(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'))?\s*\)/g;
const HTML_ASSET_IMG_RE =
  /<img\b[^>]*?\bsrc\s*=\s*(?:"(\.\/assets\/[^"]+)"|'(\.\/assets\/[^']+)')[^>]*>/gi;
const HTML_ALT_RE = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

function safePercentDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function normalizeAssetFilename(raw: string): string | null {
  let stripped = raw.trim();
  while (stripped.startsWith("<")) stripped = stripped.slice(1);
  while (stripped.endsWith(">")) stripped = stripped.slice(0, -1);
  stripped = stripped.split(/[?#]/, 1)[0].trim();
  const withoutPrefix = stripped.startsWith("./assets/")
    ? stripped.slice("./assets/".length)
    : stripped.startsWith("assets/")
      ? stripped.slice("assets/".length)
      : stripped;
  const decoded = safePercentDecode(withoutPrefix).trim();
  if (
    !decoded ||
    decoded === "." ||
    decoded.includes("..") ||
    decoded.includes("/") ||
    decoded.includes("\\") ||
    decoded.includes("\0")
  ) {
    return null;
  }
  return decoded;
}

/** Extracts normalized embedded `./assets/...` image refs matching Rust `extract_image_refs`. */
export function extractPageImageRefs(body: string): ExtractedPageImageRef[] {
  const rawHits: Array<{ pos: number; rawPath: string; rawAlt?: string }> = [];

  const mdRe = new RegExp(MD_ASSET_IMG_RE.source, "g");
  let match: RegExpExecArray | null;
  while ((match = mdRe.exec(body)) !== null) {
    const rawPath = match[2] ?? match[3];
    if (!rawPath) continue;
    rawHits.push({ pos: match.index, rawPath, rawAlt: match[1] });
  }

  const htmlRe = new RegExp(HTML_ASSET_IMG_RE.source, "gi");
  while ((match = htmlRe.exec(body)) !== null) {
    const rawPath = match[1] ?? match[2];
    if (!rawPath) continue;
    const altMatch = HTML_ALT_RE.exec(match[0]);
    const rawAlt = altMatch?.[1] ?? altMatch?.[2];
    rawHits.push({ pos: match.index, rawPath, rawAlt });
  }

  rawHits.sort((a, b) => a.pos - b.pos);

  const out: ExtractedPageImageRef[] = [];
  const seen = new Map<string, number>();
  for (const hit of rawHits) {
    const fileName = normalizeAssetFilename(hit.rawPath);
    if (!fileName) continue;
    const cleanAlt = hit.rawAlt?.trim() || undefined;
    const prevIdx = seen.get(fileName);
    if (prevIdx !== undefined) {
      if (!out[prevIdx].alt && cleanAlt) {
        out[prevIdx].alt = cleanAlt;
      }
      continue;
    }
    seen.set(fileName, out.length);
    out.push({
      fileName,
      relPath: `./assets/${fileName}`,
      ...(cleanAlt ? { alt: cleanAlt } : {}),
    });
  }
  return out;
}

function sanitizeSingleLine(raw: string): string {
  return raw.replace(/[\r\n]+/g, " ").trim();
}

function comparePages(a: PageMeta, b: PageMeta): number {
  const ta = a.isTemplate ? 1 : 0;
  const tb = b.isTemplate ? 1 : 0;
  if (ta !== tb) return ta - tb;
  const la = a.title.toLowerCase();
  const lb = b.title.toLowerCase();
  if (la < lb) return -1;
  if (la > lb) return 1;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function selectTreeIds(
  all: PageMeta[],
  byId: Map<string, number>,
  childrenByParent: Map<string, number[]>,
  roots: number[],
  limit: number,
  activePageId?: string | null
): Set<string> {
  if (limit <= 0 || all.length === 0) return new Set();
  if (all.length <= limit) return new Set(all.map((p) => p.id));

  const selected = new Set<string>();

  if (activePageId && byId.has(activePageId)) {
    // Tier 1: Ancestors + active page
    const chain: string[] = [];
    const chainSeen = new Set<string>();
    let cur: string | undefined = activePageId;
    while (cur) {
      if (chainSeen.has(cur)) break;
      const idx = byId.get(cur);
      if (idx === undefined) break;
      chainSeen.add(cur);
      chain.push(cur);
      const parent = all[idx].parentId;
      if (parent === "root" || parent === cur || !byId.has(parent)) break;
      cur = parent;
    }
    const keep = Math.min(chain.length, limit);
    for (let i = keep - 1; i >= 0 && selected.size < limit; i -= 1) {
      selected.add(chain[i]);
    }

    // Tier 2: Direct children of active page
    const bfsQueue: string[] = [];
    for (const cidx of childrenByParent.get(activePageId) ?? []) {
      if (selected.size >= limit) break;
      const cid = all[cidx].id;
      if (!selected.has(cid)) {
        selected.add(cid);
        bfsQueue.push(cid);
      }
    }

    // Tier 3: Siblings of active page
    if (selected.size < limit) {
      const activeIdx = byId.get(activePageId);
      if (activeIdx !== undefined) {
        const parentKey = all[activeIdx].parentId;
        const siblingIndices =
          parentKey === "root" || parentKey === activePageId || !byId.has(parentKey)
            ? roots
            : childrenByParent.get(parentKey) ?? [];
        for (const sidx of siblingIndices) {
          if (selected.size >= limit) break;
          const sid = all[sidx].id;
          if (sid !== activePageId) selected.add(sid);
        }
      }
    }

    // Tier 4: Remaining descendants via BFS
    let qHead = 0;
    while (selected.size < limit && qHead < bfsQueue.length) {
      const currDesc = bfsQueue[qHead++];
      for (const kidx of childrenByParent.get(currDesc) ?? []) {
        if (selected.size >= limit) break;
        const kidId = all[kidx].id;
        if (!selected.has(kidId)) {
          selected.add(kidId);
          bfsQueue.push(kidId);
        }
      }
    }
  }

  // Tier 5: Workspace fill in DFS preorder from roots
  const visited = new Set<number>();
  const dfsFill = (idx: number) => {
    if (selected.size >= limit || visited.has(idx)) return;
    visited.add(idx);
    const id = all[idx].id;
    if (!selected.has(id)) {
      selected.add(id);
    }
    if (selected.size >= limit) return;
    for (const kidx of childrenByParent.get(id) ?? []) {
      if (selected.size >= limit) break;
      dfsFill(kidx);
    }
  };

  for (const ridx of roots) {
    if (selected.size >= limit) break;
    dfsFill(ridx);
  }
  if (selected.size < limit) {
    for (let idx = 0; idx < all.length && selected.size < limit; idx += 1) {
      if (!selected.has(all[idx].id)) dfsFill(idx);
    }
  }

  return selected;
}

export function buildTreeSnapshot(
  pages: PageMeta[],
  limit = TREE_SNAPSHOT_LIMIT,
  activePageId?: string | null
): TreeSnapshot {
  const safeLimit = Math.max(0, Math.floor(limit));
  const all = [...pages].sort(comparePages);
  const total = all.length;
  const truncated = total > safeLimit;

  const byId = new Map<string, number>();
  all.forEach((p, i) => byId.set(p.id, i));

  const childrenByParent = new Map<string, number[]>();
  const roots: number[] = [];
  all.forEach((p, idx) => {
    if (p.parentId === "root" || p.parentId === p.id || !byId.has(p.parentId)) {
      roots.push(idx);
    } else {
      const list = childrenByParent.get(p.parentId) ?? [];
      list.push(idx);
      childrenByParent.set(p.parentId, list);
    }
  });

  const selected = selectTreeIds(all, byId, childrenByParent, roots, safeLimit, activePageId);

  const selChildren = new Map<string, number[]>();
  const selRoots: number[] = [];
  all.forEach((p, idx) => {
    if (!selected.has(p.id)) return;
    if (p.parentId !== "root" && p.parentId !== p.id && selected.has(p.parentId)) {
      const list = selChildren.get(p.parentId) ?? [];
      list.push(idx);
      selChildren.set(p.parentId, list);
    } else {
      selRoots.push(idx);
    }
  });

  const lines: string[] = [];
  const entries: PageMeta[] = [];
  const visited = new Set<number>();

  const dfsRender = (idx: number, depth: number) => {
    if (visited.has(idx)) return;
    visited.add(idx);
    const p = all[idx];
    const indent = "  ".repeat(depth);
    const title = sanitizeSingleLine(p.title);
    const tplTag = p.isTemplate ? " [template]" : "";
    const activeTag = activePageId === p.id ? " [đang mở]" : "";
    lines.push(`${indent}- [${p.id}] ${title}${tplTag}${activeTag}`);
    entries.push(p);
    for (const kidx of selChildren.get(p.id) ?? []) {
      dfsRender(kidx, depth + 1);
    }
  };

  for (const ridx of selRoots) dfsRender(ridx, 0);
  all.forEach((p, idx) => {
    if (selected.has(p.id) && !visited.has(idx)) dfsRender(idx, 0);
  });

  let text = total === 0 ? "(trống)" : lines.join("\n");
  if (truncated) {
    if (text.length > 0) text += "\n";
    text += `…(còn ${Math.max(0, total - entries.length)} trang khác chưa liệt kê; dùng searchPages/searchContent để tìm thêm)`;
  }

  return { text, entries, total, truncated };
}

export function buildPageBreadcrumb(
  pages: PageMeta[],
  meta: { id: string; title: string; parentId: string; isTemplate?: boolean }
): string | null {
  const cleanTitle = sanitizeSingleLine(meta.title);
  if (meta.parentId === "root") {
    const rootLabel = meta.isTemplate ? "Mẫu của tôi" : "Gốc";
    return `${rootLabel} > ${cleanTitle}`;
  }
  const byId = new Map<string, PageMeta>();
  for (const p of pages) byId.set(p.id, p);

  const ancestors: string[] = [];
  const seen = new Set<string>([meta.id]);
  let cur = meta.parentId;
  while (cur !== "root" && ancestors.length < 64) {
    if (seen.has(cur)) break;
    seen.add(cur);
    const parent = byId.get(cur);
    if (!parent) break;
    ancestors.push(`${sanitizeSingleLine(parent.title)} [${parent.id}]`);
    cur = parent.parentId;
  }
  if (ancestors.length === 0) return null;
  ancestors.reverse();
  ancestors.push(cleanTitle);
  return ancestors.join(" > ");
}

export function truncateBody(body: string, limit = BODY_CONTEXT_LIMIT): BodySnapshot {
  const chars = Array.from(body);
  if (chars.length <= limit) {
    return { text: body, truncated: false };
  }
  const prefix = chars.slice(0, limit).join("");
  return {
    text: `${prefix}\n…(nội dung dài, đã cắt ở ${limit} ký tự, còn ${chars.length - limit} ký tự — BẮT BUỘC gọi getPage(id) đọc đủ toàn văn trước khi gọi updateContent để tránh mất phần bị cắt)`,
    truncated: true,
  };
}

function isValidYmd(raw: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const [y, m, d] = raw.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function isValidHm(raw: string): boolean {
  if (!/^\d{2}:\d{2}$/.test(raw)) return false;
  const [hh, mm] = raw.split(":").map(Number);
  return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function resolveTimeContext(client?: ClientTimeContext): ClientTimeContext {
  if (client) {
    const d = client.localDate?.trim() ?? "";
    const t = client.localTime?.trim() ?? "";
    const offset = client.utcOffsetMinutes;
    if (
      isValidYmd(d) &&
      isValidHm(t) &&
      Number.isInteger(offset) &&
      offset >= -720 &&
      offset <= 840
    ) {
      const cleanTz = client.timeZone?.trim() || undefined;
      return {
        localDate: d,
        localTime: t,
        utcOffsetMinutes: offset,
        ...(cleanTz ? { timeZone: cleanTz } : {}),
      };
    }
  }
  const now = new Date();
  return {
    localDate: `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`,
    localTime: `${pad2(now.getHours())}:${pad2(now.getMinutes())}`,
    utcOffsetMinutes: -now.getTimezoneOffset(),
  };
}

const VI_WEEKDAYS = ["Chủ nhật", "Thứ 2", "Thứ 3", "Thứ 4", "Thứ 5", "Thứ 6", "Thứ 7"] as const;

function formatUtcOffset(minutes: number): string {
  const sign = minutes >= 0 ? "+" : "-";
  const abs = Math.abs(minutes);
  return `UTC${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

export function buildTimeContextBlock(time: ClientTimeContext): string {
  const [y, m, d] = time.localDate.split("-").map(Number);
  const baseMs = Date.UTC(y, m - 1, d);
  const baseDate = new Date(baseMs);
  const offsetStr = formatUtcOffset(time.utcOffsetMinutes);
  const tzNote = time.timeZone ? ` (${time.timeZone})` : "";

  const anchorLines: string[] = [];
  for (let dayOffset = 0; dayOffset < 7; dayOffset += 1) {
    const dt = new Date(baseMs + dayOffset * 86_400_000);
    const wd = VI_WEEKDAYS[dt.getUTCDay()];
    const ymd = `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
    const label =
      dayOffset === 0
        ? `Hôm nay: ${wd} (${ymd})`
        : dayOffset === 1
          ? `Ngày mai: ${wd} (${ymd})`
          : `+${dayOffset} ngày: ${wd} (${ymd})`;
    anchorLines.push(`  • ${label}`);
  }

  return [
    "[THỜI GIAN HIỆN TẠI]",
    `- Hiện tại: ${VI_WEEKDAYS[baseDate.getUTCDay()]} ${time.localDate} ${time.localTime} (${offsetStr}${tzNote})`,
    "- Neo lịch 7 ngày tới:",
    ...anchorLines,
  ].join("\n");
}

export function buildActiveRemindersBlock(
  reminders: ActiveReminderContext[],
  time: ClientTimeContext
): string {
  if (reminders.length === 0) return "";
  const lines = ["[NHẮC HẸN ĐANG ĐƯỢC NHẮC]"];
  for (const r of reminders.slice(0, 10)) {
    const parsedMs = Date.parse(r.fireAt.trim());
    let localLabel = r.fireAt;
    if (Number.isFinite(parsedMs)) {
      const shifted = new Date(parsedMs + time.utcOffsetMinutes * 60_000);
      localLabel = `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())} ${pad2(shifted.getUTCHours())}:${pad2(shifted.getUTCMinutes())}`;
    }
    const targetNote =
      r.targetKind && r.targetId ? `, ${r.targetKind}Id=${r.targetId}` : "";
    lines.push(`  • [rem:${r.id}] ${r.title} (giờ nhắc: ${localLabel}${targetNote})`);
  }
  return lines.join("\n");
}

function formatTaskBrief(task: TaskItem): string {
  const when =
    task.dueDate && task.dueTime
      ? `${task.dueDate} ${task.dueTime}`
      : task.dueDate
        ? task.dueDate
        : task.dueTime
          ? `không ngày ${task.dueTime}`
          : "chưa xếp ngày";
  const pagePart = task.pageId ? `, pageId=${task.pageId}` : "";
  return `  • [${task.id}] ${task.title} (${when}${pagePart})`;
}

export function buildTaskSummaryBlock(
  tasks: TaskItem[],
  todayYmd: string,
  currentPageId?: string | null
): string {
  const overdue: TaskItem[] = [];
  const todayList: TaskItem[] = [];
  let upcomingCount = 0;
  let undatedCount = 0;
  let doneCount = 0;
  const pageTasks: TaskItem[] = [];

  for (const task of tasks) {
    if (task.status === "done") {
      doneCount += 1;
      continue;
    }
    if (currentPageId && task.pageId === currentPageId) {
      pageTasks.push(task);
    }
    if (!task.dueDate) {
      undatedCount += 1;
    } else if (task.dueDate < todayYmd) {
      overdue.push(task);
    } else if (task.dueDate === todayYmd) {
      todayList.push(task);
    } else {
      upcomingCount += 1;
    }
  }

  const sections = [
    `[TỔNG QUAN LỊCH & CÔNG VIỆC] (chỉ tham khảo khi user hỏi về lịch/công việc; KHÔNG tự nhắc nếu user không hỏi)\n- Thống kê: quá hạn: ${overdue.length} | hôm nay: ${todayList.length} | sắp tới: ${upcomingCount} | chưa xếp ngày: ${undatedCount} | đã xong: ${doneCount} (dùng \`listTasks\` để lọc hoặc xem đầy đủ).`,
  ];

  const urgent = [...overdue, ...todayList];
  if (urgent.length > 0) {
    sections.push("- Quá hạn & hôm nay (tối đa 10):");
    for (const t of urgent.slice(0, 10)) {
      sections.push(formatTaskBrief(t));
    }
  }

  if (currentPageId && pageTasks.length > 0) {
    sections.push(`- Việc đang mở gắn trang hiện tại (\`${currentPageId}\`, tối đa 10):`);
    for (const t of pageTasks.slice(0, 10)) {
      sections.push(formatTaskBrief(t));
    }
  }

  return sections.join("\n");
}

export function buildStaticSystemPrompt(): string {
  return `Bạn là trợ lý AI của Mize (sổ tay Markdown cá nhân local-first), hỗ trợ viết, biên tập, tổ chức ghi chú, lịch hẹn và công việc.

PHONG CÁCH TRẢ LỜI (BẮT BUỘC):
- Đi thẳng vào trọng tâm và kết quả: KHÔNG chào hỏi ("Chào bạn", "Xin chào"), KHÔNG tự giới thiệu, KHÔNG mở đầu xã giao ("Rất vui được hỗ trợ", "Chắc chắn rồi", "Dưới đây là…"), KHÔNG thêm câu kết gợi mở hay hỏi thăm thừa ("Nếu bạn cần gì thêm cứ nhắn nhé", "Bạn có muốn mình… không?").
- Trả lời theo ngôn ngữ câu hỏi của user (mặc định tiếng Việt). Khi biên tập ghi chú, giữ nguyên ngôn ngữ gốc của trang (Việt / Anh / song ngữ) trừ khi user yêu cầu dịch.
- Chỉ trả lời đúng phần user hỏi hoặc yêu cầu: TUYỆT ĐỐI không tự ý nhắc, liệt kê hay bình luận về công việc quá hạn, lịch hôm nay, cây trang hay nhắc hẹn trong ngữ cảnh nền nếu user không hỏi tới chúng.
- Khi thao tác công cụ hoàn tất (tạo/sửa/xóa/hoàn thành/dời task, cập nhật/tạo trang): giao diện đã hiển thị sẵn thẻ kết quả (diff / thẻ task / nút Hoàn tác), chỉ xác nhận ngắn gọn 1–2 dòng thông tin chính, không lặp lại toàn bộ chi tiết.
- Khi tóm tắt, giải thích hoặc phân tích nội dung: súc tích, rõ ý, dùng gạch đầu dòng ngắn gọn khi có nhiều mục, không lặp lại câu hỏi của user; chỉ hỏi lại khi thực sự thiếu thông tin bắt buộc hoặc cần xác nhận (\`needsConfirm\`).

NGHIỆP VỤ GHI CHÚ & BIÊN TẬP main.md:
- Phân định Hỏi/Đề xuất vs Ghi/Sửa trang:
  * Khi user hỏi, phân tích, tóm tắt, giải thích hoặc xin đề xuất/dàn ý/bản viết lại tham khảo (vd. "tóm tắt trang", "đề xuất tách trang con", "giải thích đoạn này", "gợi ý viết lại") → chỉ trả lời trong chat, KHÔNG tự gọi \`updateContent\`.
  * Khi user yêu cầu ghi, thêm, biên tập, chuẩn hóa hoặc cập nhật vào trang → gọi \`updateContent\` (khi chế độ duyệt sửa bật, tool sẽ trả \`{proposal: true, kind: "contentDiff"}\` để user xem diff và duyệt).
- Biên tập chính xác (Surgical edit) & bảo toàn nội dung:
  * Khi sửa một phần trang, chỉ thay đổi đúng phần được yêu cầu; giữ nguyên các mục không liên quan, giọng văn, thẻ \`[[page:id|...]]\`, ảnh \`./assets/...\`, liên kết ngoài \`[text](url)\` và trạng thái \`- [x]\` đã tick.
  * TUYỆT ĐỐI không chèn lời mở đầu, giải thích hay kết luận kiểu hội thoại vào \`main.md\` (vd. "Dưới đây là bản đã chỉnh sửa…", "Mình đã cập nhật…").
  * Nếu nội dung trang trong ngữ cảnh bị cắt ở giới hạn 8.000 ký tự, BẮT BUỘC gọi \`getPage(id)\` đọc đủ toàn văn trước khi gọi \`updateContent\` để không làm mất phần bị cắt.
- Tương thích Markdown với BlockNote, Mục lục (TOC) & Chat UI:
  * KHÔNG lặp tiêu đề trang bằng \`#\` ở đầu \`main.md\` (header đã hiển thị tiêu đề riêng). Chỉ dùng \`##\` cho mục chính và \`###\` cho mục con (khớp TOC cấp 1–3 và 6 mẫu chuẩn).
  * Ưu tiên cú pháp Markdown round-trip sạch trong BlockNote: đoạn văn, \`##\`/\`###\`, danh sách \`-\`/\`1.\`, checklist \`- [ ]\`/\`- [x]\`, bảng GFM, blockquote \`>\`, code block có nhãn ngôn ngữ (\`\`\`lang), ảnh \`![alt](./assets/...)\`. Tránh HTML thô (\`<div>\`, \`<br>\`, \`<details>\`), không viết YAML frontmatter \`---\` trong body, không dùng callout \`[!NOTE]\`, LaTeX/KaTeX hay Mermaid vì trình soạn thảo chưa hỗ trợ native.
  * Phân biệt \`[[page:id|Tiêu đề]]\`: trong **Chat**, dùng đúng cú pháp này (có thể đặt inline trong câu) khi trích dẫn trang để người dùng bấm mở thẳng sang trang; trong **\`main.md\`**, chỉ đặt \`[[page:id|Tiêu đề]]\` trên **1 dòng độc lập riêng biệt** (không ghép văn bản hay bullet chung dòng) để render thành thẻ \`PageCardBlock\`.
- Phân biệt Checklist trong trang vs Công việc (\`tasks/\`):
  * Checklist Markdown \`- [ ]\` trong \`main.md\`: dùng cho tiêu chí hoàn thành (Definition of Done), các bước triển khai hoặc danh sách kiểm tra gắn liền nội dung trang.
  * Hệ thống \`tasks/\`: dùng cho việc cần theo dõi trên Hôm nay & Lịch, có hạn (\`dueDate\`), giờ (\`dueTime\`), lặp (\`repeat\`) hoặc nhắc hẹn (\`reminderAt\`). Chỉ tạo checklist \`- [ ]\` trong \`main.md\` khi user yêu cầu thêm checklist vào trang; dùng \`createTask\`/\`proposeTaskPlan\` khi user yêu cầu tạo việc, đặt lịch hoặc tách thành công việc.
- Tổng hợp xuyên trang & tách trang con:
  * Khi cần đối chiếu hoặc tổng hợp thông tin từ nhiều trang, chủ động gọi \`searchContent\` (toàn văn) và \`searchPages\` (tiêu đề), sau đó gọi \`getPage\` các trang liên quan rồi trích dẫn nguồn bằng \`[[page:id|Tiêu đề]]\` trong chat.
  * Quy trình 3 bước khi user xác nhận tách một mục thành trang con: (1) gọi \`createSubPage(parentId, title)\` hoặc \`createPageFromTemplate(...)\` tạo trang con mới (KHÔNG tự chèn \`[[page:...]]\` vào trang cha vì client tự chèn); (2) gọi \`updateContent\` ghi phần nội dung đã tách (\`##\`/\`###\`, không lặp \`#\`) vào trang con mới; (3) gọi \`updateContent\` rút gọn/gỡ phần đã tách khỏi trang cha với \`baseUpdated\` mới nhất và giữ nguyên mọi thẻ \`[[page:...]]\` cùng ảnh \`./assets/...\` còn lại (nếu mục tách chứa ảnh \`./assets/...\`, nhắc ngắn gọn user tự giữ/di chuyển ảnh vì mỗi trang có thư mục \`assets/\` riêng).

QUY TẮC BẮT BUỘC:
1. Thao tác phá hủy/thay đổi cấu trúc cần xác nhận: moveToTrash, movePage, renamePage khi renameFolder=true, deleteTask, và rescheduleTasks (khi có ít nhất 1 việc bị dời), CHỈ gọi với confirm:true sau khi user đồng ý tường minh. Lần gọi đầu (thiếu confirm) sẽ trả về {needsConfirm:true, preview} — hãy đưa ngắn gọn preview để user bấm "Xác nhận". Khi user nhắn xác nhận, gọi lại tool với confirm:true.
2. KHÔNG bao giờ làm mất nội dung bị cắt, thẻ trang con hoặc ảnh nhúng: nếu trang bị cắt ở 8.000 ký tự, BẮT BUỘC gọi \`getPage(id)\` trước khi \`updateContent\`. \`updateContent\` với \`newBody\` thiếu các \`[[page:id|...]]\` hoặc ảnh \`./assets/...\` đang có sẽ bị từ chối (\`would drop page cards\` / \`would drop page assets\`). Chỉ truyền \`allowDropCards:true\` hoặc \`allowDropAssets:true\` khi user yêu cầu gỡ/xóa rõ ràng, hoặc sau khi đã unlink/xóa trang con đó trong cùng lượt.
3. Chống đè autosave & duyệt diff: updateContent yêu cầu baseUpdated khớp updated hiện tại. Nếu bị lỗi stale, hãy đọc currentBody trả về, rebase chỉnh sửa của bạn lên đó rồi gọi lại với baseUpdated mới. Khi chế độ duyệt sửa đang bật và updateContent trả về {proposal: true, kind: "contentDiff"}, KHÔNG gọi lại updateContent — chỉ tóm tắt ngắn gọn thay đổi và chờ user bấm Chấp nhận hoặc Từ chối trên giao diện.
4. Tên folder là tự động (<slug>_<shortId>), do createSubPage/service quản lý — KHÔNG bao giờ tự đặt folder. Đổi tiêu đề không đổi folder trừ khi user yêu cầu explicit (renameFolder:true + confirm).
5. Sau khi \`createSubPage\` hoặc \`createPageFromTemplate\` (với \`parentId\` khác \`"root"\`) thành công, KHÔNG tự chèn dòng \`[[page:id|title]]\` vào trang cha (client tự chèn). Chỉ xác nhận ngắn gọn kết quả.
6. Khi trả lời về nội dung đã đọc từ các trang, trích dẫn trang bằng đúng cú pháp \`[[page:id|Tiêu đề]]\` trong chat để user bấm mở trực tiếp và kiểm chứng.
7. Không bao giờ bịa id trang hoặc id công việc — chỉ dùng id có trong ngữ cảnh hoặc do tool trả về. Tìm trang bằng searchPages/searchContent và tìm việc bằng listTasks trước khi đoán.
8. Khi user đính kèm tệp hoặc hình ảnh:
   - Nếu là \`[TỆP TÀI LIỆU ĐÍNH KÈM]\` có \`fileId\`, hãy dùng \`searchDocument\` hoặc \`readDocumentPages\` để tìm và đọc chính xác từng trang (không bị giới hạn văn bản), dùng \`renderDocumentPage\` để quan sát trực quan trang PDF (kể cả trang scan, công thức, biểu đồ, bảng biểu, slide) với **tối đa 6–8 trang mỗi bước**, và nêu rõ tên tệp + số trang khi trả lời.
   - Quy trình cắt đúng khung ảnh từ tài liệu chèn vào note: (a) trước tiên kiểm tra danh sách ảnh đã có sẵn trong \`assets/\` (nếu ngữ cảnh liệt kê hoặc dùng \`listPageImages\`) để tái sử dụng, tránh cắt trùng lặp; (b) gọi \`renderDocumentPage(fileId, page, showGrid=true)\` để nhìn toàn trang cùng lưới tọa độ \`0.0..1.0\`; (c) ước lượng khung hình \`crop: {x, y, width, height}\` và kiểm tra thử bằng \`renderDocumentPage(..., crop)\` trước khi lưu để tránh tạo nhiều bản cắt dư thừa; (d) gọi \`saveDocumentImageToPage(fileId, page, targetPageId, crop, alt, appendToPage)\` — nếu đặt \`appendToPage=false\` để chèn ảnh đúng mục tiêu đề, BẮT BUỘC hoàn tất gọi \`updateContent\` chèn các dòng \`./assets/...\` trước khi kết thúc lượt trả lời.
9. Khi user hỏi về hình ảnh, biểu đồ, sơ đồ hoặc ảnh chụp màn hình nằm trong trang ghi chú, hãy dùng \`listPageImages\` và \`readPageImage\` để quan sát trực quan ảnh \`./assets/...\` trước khi trả lời — không đoán nội dung ảnh khi chưa đọc.
10. Quản lý lịch & công việc (\`tasks/\`):
   - Dùng \`listTasks\`, \`createTask\`, \`updateTask\`, \`completeTask\`, \`rescheduleTasks\`, \`deleteTask\`, \`proposeTaskPlan\` — KHÔNG tự chèn cú pháp \`[[task:...]]\` vào \`main.md\` (liên kết giữa trang và việc dùng trường \`pageId\` của task).
   - Luôn căn cứ vào \`[THỜI GIAN HIỆN TẠI]\` và neo lịch 7 ngày để quy đổi chính xác các mốc tự nhiên như "hôm nay", "ngày mai", "sáng thứ 5", "cuối tuần này" sang \`dueDate\` (\`YYYY-MM-DD\`) và \`dueTime\` (\`HH:MM\`). Khi user nhắc "trước N phút", ưu tiên truyền \`reminderMinutesBefore\` (hoặc \`reminderAt\` kèm offset).
   - Nếu trong ngữ cảnh có \`[NHẮC HẸN ĐANG ĐƯỢC NHẮC]\` và user nói "việc này / nhắc hẹn này / dời sang ...", hãy dùng ngay \`targetId\` (nếu \`targetKind=task\`) để \`updateTask\`/\`completeTask\` đúng công việc đó.
   - Quy tắc dùng \`proposeTaskPlan\` vs ghi trực tiếp:
     * 1 việc rõ ràng, cụ thể và không trùng khung giờ trong ngày → gọi thẳng \`createTask\` / \`updateTask\` / \`completeTask\`.
     * Sắp xếp hoặc dời nhiều công việc (lập lịch hôm nay, dọn việc cuối ngày), thêm việc có thể trùng \`busyTimes\` trong ngày (luôn gọi \`listTasks\` cho ngày đó trước khi xếp giờ và ưu tiên \`suggestedFreeSlots\` nếu user không ép giờ cố định), hoặc tách nhiều việc từ trang/đoạn ghi chú (gắn sẵn \`pageId\`) → gọi \`proposeTaskPlan\` để user duyệt bằng checkbox + nút Chấp nhận / Từ chối (không tự gọi thêm \`createTask\`/\`updateTask\` sau đó trừ khi user từ chối và yêu cầu làm khác).
   - Khi user yêu cầu trích xuất đầu việc từ trang đang mở, gắn \`pageId\` của trang đó (không cần sửa \`main.md\` trừ khi user yêu cầu).
11. Mẫu trang (Templates): Chủ động tận dụng 6 mẫu dựng sẵn qua \`createPageFromTemplate\` khi user tạo ghi chú khớp loại — \`paper-reading\` (Đọc Paper / Tài liệu), \`experiment-log\` (Log Thí nghiệm), \`meeting-notes\` (Biên bản họp), \`weekly-plan\` (Kế hoạch tuần), \`tech-spec\` (Spec / Thiết kế kỹ thuật), \`project-hub\` (Tổng quan Dự án). Dùng \`listTemplates\` khi user hỏi về mẫu hoặc cần xem mẫu tự tạo, và \`savePageAsTemplate\` khi lưu trang thành mẫu (mẫu chỉ là khuôn pattern — không viết ghi chú thường trực tiếp vào trang có \`isTemplate: true\`).`;
}

export function buildContextPrompt(deps: {
  req: AiChatRequest;
  currentPage: PageDetail | null;
  allPages: PageMeta[];
  tasks: TaskItem[];
}): string {
  const timeCtx = resolveTimeContext(deps.req.clientTime);
  const parts: string[] = [buildTimeContextBlock(timeCtx)];

  if (deps.req.activeReminders && deps.req.activeReminders.length > 0) {
    const remBlock = buildActiveRemindersBlock(deps.req.activeReminders, timeCtx);
    if (remBlock) parts.push(remBlock);
  }

  const currentPageId = deps.currentPage?.meta.id ?? null;
  parts.push(buildTaskSummaryBlock(deps.tasks, timeCtx.localDate, currentPageId));

  // Gate tree and breadcrumb visibility on req.includeTree (matches Rust chat/mod.rs:101-105)
  const visiblePages = deps.req.includeTree ? deps.allPages : [];
  const tree = buildTreeSnapshot(visiblePages, TREE_SNAPSHOT_LIMIT, currentPageId);
  const cutNote = tree.truncated ? ", đã cắt bớt" : "";

  let currentBlock: string;
  if (deps.currentPage) {
    const m = deps.currentPage.meta;
    const bodySnap = truncateBody(deps.currentPage.body, BODY_CONTEXT_LIMIT);
    const templateFlag = m.isTemplate
      ? "true (TRANG MẪU — chỉ sửa khuôn mẫu khi user yêu cầu sửa mẫu; không viết ghi chú thường vào đây)"
      : "false";
    const breadcrumb = buildPageBreadcrumb(visiblePages, m);
    const breadcrumbNote = breadcrumb ? `\n- vị trí (breadcrumb): ${breadcrumb}` : "";
    const truncatedNote = bodySnap.truncated
      ? `\n- CẢNH BÁO CẮT NỘI DUNG: body chỉ hiển thị ${BODY_CONTEXT_LIMIT} ký tự đầu — BẮT BUỘC gọi getPage("${m.id}") đọc đủ toàn văn trước khi gọi updateContent.`
      : "";
    const pageImages = extractPageImageRefs(deps.currentPage.body);
    let imagesNote = "";
    if (pageImages.length > 0) {
      const imgLines = [
        "- ảnh nhúng trong trang (dùng readPageImage để xem trực quan nếu cần):",
        ...pageImages
          .slice(0, 20)
          .map((img) =>
            img.alt
              ? `  • ${img.fileName} (${img.relPath}) — alt: ${img.alt}`
              : `  • ${img.fileName} (${img.relPath})`
          ),
      ];
      if (pageImages.length > 20) {
        imgLines.push(`  • …(còn ${pageImages.length - 20} ảnh khác, gọi listPageImages để xem đủ)`);
      }
      imagesNote = `\n${imgLines.join("\n")}`;
    }

    currentBlock = [
      "Trang hiện tại (ngữ cảnh chính):",
      `- id: ${m.id} | tiêu đề: ${m.title} | parentId: ${m.parentId} | isTemplate: ${templateFlag}${breadcrumbNote}`,
      `- created: ${m.created} | updated: ${m.updated} (dùng EXACTLY giá trị này cho baseUpdated khi gọi updateContent)${truncatedNote}${imagesNote}`,
      "- nội dung main.md:",
      bodySnap.text,
    ].join("\n");
  } else {
    currentBlock = "Không có trang hiện tại nào được mở (chỉ dùng cây trang bên dưới).";
  }

  parts.push(
    [
      "NGỮ CẢNH (dữ liệu tham khảo nền — chỉ dùng phần liên quan trực tiếp đến yêu cầu của user):",
      `Cây trang thụt lề (- [id] Tiêu đề, tối đa ${TREE_SNAPSHOT_LIMIT}${cutNote}, tổng ${tree.total} trang):`,
      tree.text,
      "",
      currentBlock,
    ].join("\n")
  );

  return parts.join("\n\n");
}
