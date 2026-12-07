use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::OnceLock;

use chrono::{DateTime, Datelike, Duration, FixedOffset, Local, NaiveDate, NaiveTime, Weekday};
use regex::Regex;
use serde::{Deserialize, Serialize};

use mize_domain::{
    MainFrontmatter, PageAssetInfo, PageImageRef, PageMeta, TaskItem, TaskStatus,
};

pub const TREE_SNAPSHOT_LIMIT: usize = 100;
pub const BODY_CONTEXT_LIMIT: usize = 8000;
pub const CLIENT_USER_AGENT: &str = concat!("Mize-Notion/", env!("CARGO_PKG_VERSION"));

fn is_false(v: &bool) -> bool {
    !*v
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeSnapshotEntry {
    pub id: String,
    pub title: String,
    pub parent_id: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub is_template: bool,
}

#[derive(Debug, Clone)]
pub struct TreeSnapshot {
    pub text: String,
    pub entries: Vec<TreeSnapshotEntry>,
    pub total: usize,
    pub truncated: bool,
    all_entries: Vec<TreeSnapshotEntry>,
    limit: usize,
}

#[derive(Debug, Clone)]
pub struct BodySnapshot {
    pub text: String,
    pub truncated: bool,
}

fn sanitize_single_line(raw: &str) -> String {
    raw.replace(['\r', '\n'], " ").trim().to_string()
}

fn sort_tree_entries(entries: &mut [TreeSnapshotEntry]) {
    entries.sort_by(|a, b| {
        a.is_template
            .cmp(&b.is_template)
            .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
            .then_with(|| a.id.cmp(&b.id))
    });
}

fn dfs_fill_selected(
    idx: usize,
    all: &[TreeSnapshotEntry],
    children_by_parent: &HashMap<&str, Vec<usize>>,
    visited: &mut HashSet<usize>,
    selected: &mut HashSet<String>,
    limit: usize,
) {
    if selected.len() >= limit || !visited.insert(idx) {
        return;
    }
    let id = all[idx].id.as_str();
    if !selected.contains(id) {
        selected.insert(id.to_string());
    }
    if selected.len() >= limit {
        return;
    }
    if let Some(kids) = children_by_parent.get(id) {
        for &kidx in kids {
            if selected.len() >= limit {
                break;
            }
            dfs_fill_selected(kidx, all, children_by_parent, visited, selected, limit);
        }
    }
}

fn select_tree_ids(
    all: &[TreeSnapshotEntry],
    by_id: &HashMap<&str, usize>,
    children_by_parent: &HashMap<&str, Vec<usize>>,
    roots: &[usize],
    limit: usize,
    active_page_id: Option<&str>,
) -> HashSet<String> {
    if limit == 0 || all.is_empty() {
        return HashSet::new();
    }
    if all.len() <= limit {
        return all.iter().map(|e| e.id.clone()).collect();
    }

    let mut selected: HashSet<String> = HashSet::with_capacity(limit);

    if let Some(active_id) = active_page_id.filter(|id| by_id.contains_key(*id)) {
        // Tier 1: Ancestors + active page (keep nearest ancestors + active if depth > limit)
        let mut chain: Vec<&str> = Vec::new();
        let mut chain_seen: HashSet<&str> = HashSet::new();
        let mut cur = Some(active_id);
        while let Some(cid) = cur {
            if !chain_seen.insert(cid) {
                break;
            }
            let Some(&idx) = by_id.get(cid) else {
                break;
            };
            chain.push(cid);
            let parent = all[idx].parent_id.as_str();
            if parent == "root" || parent == cid || !by_id.contains_key(parent) {
                break;
            }
            cur = Some(parent);
        }
        let keep = chain.len().min(limit);
        for &cid in chain[..keep].iter().rev() {
            if selected.len() >= limit {
                break;
            }
            selected.insert(cid.to_string());
        }

        // Tier 2: Direct children of active page
        let mut bfs_queue: VecDeque<&str> = VecDeque::new();
        if let Some(kids) = children_by_parent.get(active_id) {
            for &cidx in kids {
                if selected.len() >= limit {
                    break;
                }
                let cid = all[cidx].id.as_str();
                if selected.insert(cid.to_string()) {
                    bfs_queue.push_back(cid);
                }
            }
        }

        // Tier 3: Siblings of active page
        if selected.len() < limit {
            if let Some(&active_idx) = by_id.get(active_id) {
                let parent_key = all[active_idx].parent_id.as_str();
                let sibling_indices: &[usize] =
                    if parent_key == "root" || parent_key == active_id || !by_id.contains_key(parent_key) {
                        roots
                    } else {
                        children_by_parent
                            .get(parent_key)
                            .map(Vec::as_slice)
                            .unwrap_or(&[])
                    };
                for &sidx in sibling_indices {
                    if selected.len() >= limit {
                        break;
                    }
                    let sid = all[sidx].id.as_str();
                    if sid != active_id {
                        selected.insert(sid.to_string());
                    }
                }
            }
        }

        // Tier 4: Remaining descendants of active page via BFS
        while selected.len() < limit {
            let Some(curr_desc) = bfs_queue.pop_front() else {
                break;
            };
            if let Some(kids) = children_by_parent.get(curr_desc) {
                for &kidx in kids {
                    if selected.len() >= limit {
                        break;
                    }
                    let kid_id = all[kidx].id.as_str();
                    if selected.insert(kid_id.to_string()) {
                        bfs_queue.push_back(kid_id);
                    }
                }
            }
        }
    }

    // Tier 5: Workspace fill in DFS preorder from roots
    let mut visited: HashSet<usize> = HashSet::new();
    for &ridx in roots {
        if selected.len() >= limit {
            break;
        }
        dfs_fill_selected(ridx, all, children_by_parent, &mut visited, &mut selected, limit);
    }

    // Fallback sweep for pure parent cycles with no root ancestor
    if selected.len() < limit {
        for (idx, entry) in all.iter().enumerate() {
            if selected.len() >= limit {
                break;
            }
            if !selected.contains(entry.id.as_str()) {
                dfs_fill_selected(idx, all, children_by_parent, &mut visited, &mut selected, limit);
            }
        }
    }

    selected
}

#[allow(clippy::too_many_arguments)]
fn dfs_render_tree(
    idx: usize,
    depth: usize,
    all: &[TreeSnapshotEntry],
    sel_children: &HashMap<&str, Vec<usize>>,
    visited: &mut HashSet<usize>,
    active_page_id: Option<&str>,
    lines: &mut Vec<String>,
    out_entries: &mut Vec<TreeSnapshotEntry>,
) {
    if !visited.insert(idx) {
        return;
    }
    let entry = &all[idx];
    let indent = "  ".repeat(depth);
    let title = sanitize_single_line(&entry.title);
    let tpl_tag = if entry.is_template { " [template]" } else { "" };
    let active_tag = if active_page_id == Some(entry.id.as_str()) {
        " [đang mở]"
    } else {
        ""
    };
    lines.push(format!("{indent}- [{}] {title}{tpl_tag}{active_tag}", entry.id));
    out_entries.push(entry.clone());

    if let Some(kids) = sel_children.get(entry.id.as_str()) {
        for &kidx in kids {
            dfs_render_tree(
                kidx,
                depth + 1,
                all,
                sel_children,
                visited,
                active_page_id,
                lines,
                out_entries,
            );
        }
    }
}

fn build_tree_snapshot_from_entries(
    source: &[TreeSnapshotEntry],
    limit: usize,
    active_page_id: Option<&str>,
) -> TreeSnapshot {
    let mut all = source.to_vec();
    sort_tree_entries(&mut all);
    let total = all.len();
    let truncated = total > limit;

    let by_id: HashMap<&str, usize> = all
        .iter()
        .enumerate()
        .map(|(i, e)| (e.id.as_str(), i))
        .collect();
    let mut children_by_parent: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut roots: Vec<usize> = Vec::new();
    for (idx, entry) in all.iter().enumerate() {
        let p = entry.parent_id.as_str();
        if p == "root" || p == entry.id.as_str() || !by_id.contains_key(p) {
            roots.push(idx);
        } else {
            children_by_parent.entry(p).or_default().push(idx);
        }
    }

    let selected = select_tree_ids(&all, &by_id, &children_by_parent, &roots, limit, active_page_id);

    let mut sel_children: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut sel_roots: Vec<usize> = Vec::new();
    for (idx, entry) in all.iter().enumerate() {
        if !selected.contains(entry.id.as_str()) {
            continue;
        }
        let p = entry.parent_id.as_str();
        if p != "root" && p != entry.id.as_str() && selected.contains(p) {
            sel_children.entry(p).or_default().push(idx);
        } else {
            sel_roots.push(idx);
        }
    }

    let mut lines: Vec<String> = Vec::with_capacity(selected.len());
    let mut entries: Vec<TreeSnapshotEntry> = Vec::with_capacity(selected.len());
    let mut visited: HashSet<usize> = HashSet::with_capacity(selected.len());

    for &ridx in &sel_roots {
        dfs_render_tree(
            ridx,
            0,
            &all,
            &sel_children,
            &mut visited,
            active_page_id,
            &mut lines,
            &mut entries,
        );
    }
    for (idx, entry) in all.iter().enumerate() {
        if selected.contains(entry.id.as_str()) && !visited.contains(&idx) {
            dfs_render_tree(
                idx,
                0,
                &all,
                &sel_children,
                &mut visited,
                active_page_id,
                &mut lines,
                &mut entries,
            );
        }
    }

    let mut text = if total == 0 {
        "(trống)".to_string()
    } else {
        lines.join("\n")
    };
    if truncated {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(&format!(
            "…(còn {} trang khác chưa liệt kê; dùng searchPages/searchContent để tìm thêm)",
            total.saturating_sub(entries.len())
        ));
    }

    TreeSnapshot {
        text,
        entries,
        total,
        truncated,
        all_entries: all,
        limit,
    }
}

pub fn build_tree_snapshot(pages: &[PageMeta], limit: usize) -> TreeSnapshot {
    build_tree_snapshot_for_page(pages, limit, None)
}

pub fn build_tree_snapshot_for_page(
    pages: &[PageMeta],
    limit: usize,
    active_page_id: Option<&str>,
) -> TreeSnapshot {
    let entries: Vec<TreeSnapshotEntry> = pages
        .iter()
        .map(|p| TreeSnapshotEntry {
            id: p.id.clone(),
            title: p.title.clone(),
            parent_id: p.parent_id.clone(),
            is_template: p.is_template,
        })
        .collect();
    build_tree_snapshot_from_entries(&entries, limit, active_page_id)
}

fn build_page_breadcrumb(
    entries: &[TreeSnapshotEntry],
    meta: &MainFrontmatter,
) -> Option<String> {
    let clean_title = sanitize_single_line(&meta.title);
    if meta.parent_id == "root" {
        let root_label = if meta.is_template {
            "Mẫu của tôi"
        } else {
            "Gốc"
        };
        return Some(format!("{root_label} > {clean_title}"));
    }
    let by_id: HashMap<&str, &TreeSnapshotEntry> =
        entries.iter().map(|e| (e.id.as_str(), e)).collect();
    let mut ancestors: Vec<String> = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    seen.insert(meta.id.as_str());
    let mut cur = meta.parent_id.as_str();
    while cur != "root" && ancestors.len() < 64 {
        if !seen.insert(cur) {
            break;
        }
        let Some(parent) = by_id.get(cur) else {
            break;
        };
        ancestors.push(format!(
            "{} [{}]",
            sanitize_single_line(&parent.title),
            parent.id
        ));
        cur = parent.parent_id.as_str();
    }
    if ancestors.is_empty() {
        return None;
    }
    ancestors.reverse();
    ancestors.push(clean_title);
    Some(ancestors.join(" > "))
}

pub fn truncate_body(body: &str, limit: usize) -> BodySnapshot {
    let char_count = body.chars().count();
    if char_count <= limit {
        return BodySnapshot {
            text: body.to_string(),
            truncated: false,
        };
    }
    let prefix: String = body.chars().take(limit).collect();
    BodySnapshot {
        text: format!(
            "{prefix}\n…(nội dung dài, đã cắt ở {limit} ký tự, còn {} ký tự — BẮT BUỘC gọi getPage(id) đọc đủ toàn văn trước khi gọi updateContent để tránh mất phần bị cắt)",
            char_count - limit
        ),
        truncated: true,
    }
}

pub fn build_static_system_prompt() -> &'static str {
    r#"Bạn là trợ lý AI của Mize (sổ tay Markdown cá nhân local-first), hỗ trợ viết, biên tập, tổ chức ghi chú, lịch hẹn và công việc.

PHONG CÁCH TRẢ LỜI (BẮT BUỘC):
- Đi thẳng vào trọng tâm và kết quả: KHÔNG chào hỏi ("Chào bạn", "Xin chào"), KHÔNG tự giới thiệu, KHÔNG mở đầu xã giao ("Rất vui được hỗ trợ", "Chắc chắn rồi", "Dưới đây là…"), KHÔNG thêm câu kết gợi mở hay hỏi thăm thừa ("Nếu bạn cần gì thêm cứ nhắn nhé", "Bạn có muốn mình… không?").
- Trả lời theo ngôn ngữ câu hỏi của user (mặc định tiếng Việt). Khi biên tập ghi chú, giữ nguyên ngôn ngữ gốc của trang (Việt / Anh / song ngữ) trừ khi user yêu cầu dịch.
- Chỉ trả lời đúng phần user hỏi hoặc yêu cầu: TUYỆT ĐỐI không tự ý nhắc, liệt kê hay bình luận về công việc quá hạn, lịch hôm nay, cây trang hay nhắc hẹn trong ngữ cảnh nền nếu user không hỏi tới chúng.
- Khi thao tác công cụ hoàn tất (tạo/sửa/xóa/hoàn thành/dời task, cập nhật/tạo trang): giao diện đã hiển thị sẵn thẻ kết quả (diff / thẻ task / nút Hoàn tác), chỉ xác nhận ngắn gọn 1–2 dòng thông tin chính, không lặp lại toàn bộ chi tiết.
- Khi tóm tắt, giải thích hoặc phân tích nội dung: súc tích, rõ ý, dùng gạch đầu dòng ngắn gọn khi có nhiều mục, không lặp lại câu hỏi của user; chỉ hỏi lại khi thực sự thiếu thông tin bắt buộc hoặc cần xác nhận (`needsConfirm`).

NGHIỆP VỤ GHI CHÚ & BIÊN TẬP main.md:
- Phân định Hỏi/Đề xuất vs Ghi/Sửa trang:
  * Khi user hỏi, phân tích, tóm tắt, giải thích hoặc xin đề xuất/dàn ý/bản viết lại tham khảo (vd. "tóm tắt trang", "đề xuất tách trang con", "giải thích đoạn này", "gợi ý viết lại") → chỉ trả lời trong chat, KHÔNG tự gọi `updateContent`.
  * Khi user yêu cầu ghi, thêm, biên tập, chuẩn hóa hoặc cập nhật vào trang → gọi `updateContent` (khi chế độ duyệt sửa bật, tool sẽ trả `{proposal: true, kind: "contentDiff"}` để user xem diff và duyệt).
- Biên tập chính xác (Surgical edit) & bảo toàn nội dung:
  * Khi sửa một phần trang, chỉ thay đổi đúng phần được yêu cầu; giữ nguyên các mục không liên quan, giọng văn, thẻ `[[page:id|...]]`, ảnh `./assets/...`, liên kết ngoài `[text](url)` và trạng thái `- [x]` đã tick.
  * TUYỆT ĐỐI không chèn lời mở đầu, giải thích hay kết luận kiểu hội thoại vào `main.md` (vd. "Dưới đây là bản đã chỉnh sửa…", "Mình đã cập nhật…").
  * Nếu nội dung trang trong ngữ cảnh bị cắt ở giới hạn 8.000 ký tự, BẮT BUỘC gọi `getPage(id)` đọc đủ toàn văn trước khi gọi `updateContent` để không làm mất phần bị cắt.
- Tương thích Markdown với BlockNote, Mục lục (TOC) & Chat UI:
  * KHÔNG lặp tiêu đề trang bằng `#` ở đầu `main.md` (header đã hiển thị tiêu đề riêng). Chỉ dùng `##` cho mục chính và `###` cho mục con (khớp TOC cấp 1–3 và 6 mẫu chuẩn).
  * Ưu tiên cú pháp Markdown round-trip sạch trong BlockNote: đoạn văn, `##`/`###`, danh sách `-`/`1.`, checklist `- [ ]`/`- [x]`, bảng GFM, blockquote `>`, code block có nhãn ngôn ngữ (```lang), ảnh `![alt](./assets/...)`. Tránh HTML thô (`<div>`, `<br>`, `<details>`), không viết YAML frontmatter `---` trong body, không dùng callout `[!NOTE]`, LaTeX/KaTeX hay Mermaid vì trình soạn thảo chưa hỗ trợ native.
  * Phân biệt `[[page:id|Tiêu đề]]`: trong **Chat**, dùng đúng cú pháp này (có thể đặt inline trong câu) khi trích dẫn trang để người dùng bấm mở thẳng sang trang; trong **`main.md`**, chỉ đặt `[[page:id|Tiêu đề]]` trên **1 dòng độc lập riêng biệt** (không ghép văn bản hay bullet chung dòng) để render thành thẻ `PageCardBlock`.
- Phân biệt Checklist trong trang vs Công việc (`tasks/`):
  * Checklist Markdown `- [ ]` trong `main.md`: dùng cho tiêu chí hoàn thành (Definition of Done), các bước triển khai hoặc danh sách kiểm tra gắn liền nội dung trang.
  * Hệ thống `tasks/`: dùng cho việc cần theo dõi trên Hôm nay & Lịch, có hạn (`dueDate`), giờ (`dueTime`), lặp (`repeat`) hoặc nhắc hẹn (`reminderAt`). Chỉ tạo checklist `- [ ]` trong `main.md` khi user yêu cầu thêm checklist vào trang; dùng `createTask`/`proposeTaskPlan` khi user yêu cầu tạo việc, đặt lịch hoặc tách thành công việc.
- Tổng hợp xuyên trang & tách trang con:
  * Khi cần đối chiếu hoặc tổng hợp thông tin từ nhiều trang, chủ động gọi `searchContent` (toàn văn) và `searchPages` (tiêu đề), sau đó gọi `getPage` các trang liên quan rồi trích dẫn nguồn bằng `[[page:id|Tiêu đề]]` trong chat.
  * Quy trình 3 bước khi user xác nhận tách một mục thành trang con: (1) gọi `createSubPage(parentId, title)` hoặc `createPageFromTemplate(...)` tạo trang con mới (KHÔNG tự chèn `[[page:...]]` vào trang cha vì client tự chèn); (2) gọi `updateContent` ghi phần nội dung đã tách (`##`/`###`, không lặp `#`) vào trang con mới; (3) gọi `updateContent` rút gọn/gỡ phần đã tách khỏi trang cha với `baseUpdated` mới nhất và giữ nguyên mọi thẻ `[[page:...]]` cùng ảnh `./assets/...` còn lại (nếu mục tách chứa ảnh `./assets/...`, nhắc ngắn gọn user tự giữ/di chuyển ảnh vì mỗi trang có thư mục `assets/` riêng).

QUY TẮC BẮT BUỘC:
1. Thao tác phá hủy/thay đổi cấu trúc cần xác nhận: moveToTrash, movePage, renamePage khi renameFolder=true, deleteTask, và rescheduleTasks (khi có ít nhất 1 việc bị dời), CHỈ gọi với confirm:true sau khi user đồng ý tường minh. Lần gọi đầu (thiếu confirm) sẽ trả về {needsConfirm:true, preview} — hãy đưa ngắn gọn preview để user bấm "Xác nhận". Khi user nhắn xác nhận, gọi lại tool với confirm:true.
2. KHÔNG bao giờ làm mất nội dung bị cắt, thẻ trang con hoặc ảnh nhúng: nếu trang bị cắt ở 8.000 ký tự, BẮT BUỘC gọi `getPage(id)` trước khi `updateContent`. `updateContent` với `newBody` thiếu các `[[page:id|...]]` hoặc ảnh `./assets/...` đang có sẽ bị từ chối (`would drop page cards` / `would drop page assets`). Chỉ truyền `allowDropCards:true` hoặc `allowDropAssets:true` khi user yêu cầu gỡ/xóa rõ ràng, hoặc sau khi đã unlink/xóa trang con đó trong cùng lượt.
3. Chống đè autosave & duyệt diff: updateContent yêu cầu baseUpdated khớp updated hiện tại. Nếu bị lỗi stale, hãy đọc currentBody trả về, rebase chỉnh sửa của bạn lên đó rồi gọi lại với baseUpdated mới. Khi chế độ duyệt sửa đang bật và updateContent trả về {proposal: true, kind: "contentDiff"}, KHÔNG gọi lại updateContent — chỉ tóm tắt ngắn gọn thay đổi và chờ user bấm Chấp nhận hoặc Từ chối trên giao diện.
4. Tên folder là tự động (<slug>_<shortId>), do createSubPage/service quản lý — KHÔNG bao giờ tự đặt folder. Đổi tiêu đề không đổi folder trừ khi user yêu cầu explicit (renameFolder:true + confirm).
5. Sau khi `createSubPage` hoặc `createPageFromTemplate` (với `parentId` khác `"root"`) thành công, KHÔNG tự chèn dòng `[[page:id|title]]` vào trang cha (client tự chèn). Chỉ xác nhận ngắn gọn kết quả.
6. Khi trả lời về nội dung đã đọc từ các trang, trích dẫn trang bằng đúng cú pháp `[[page:id|Tiêu đề]]` trong chat để user bấm mở trực tiếp và kiểm chứng.
7. Không bao giờ bịa id trang hoặc id công việc — chỉ dùng id có trong ngữ cảnh hoặc do tool trả về. Tìm trang bằng searchPages/searchContent và tìm việc bằng listTasks trước khi đoán.
8. Khi user đính kèm tệp hoặc hình ảnh:
   - Nếu là `[TỆP TÀI LIỆU ĐÍNH KÈM]` có `fileId`, hãy dùng `searchDocument` hoặc `readDocumentPages` để tìm và đọc chính xác từng trang (không bị giới hạn văn bản), dùng `renderDocumentPage` để quan sát trực quan trang PDF (kể cả trang scan, công thức, biểu đồ, bảng biểu, slide) với **tối đa 6–8 trang mỗi bước**, và nêu rõ tên tệp + số trang khi trả lời.
   - Quy trình cắt đúng khung ảnh từ tài liệu chèn vào note: (a) trước tiên kiểm tra danh sách ảnh đã có sẵn trong `assets/` (nếu ngữ cảnh liệt kê hoặc dùng `listPageImages`) để tái sử dụng, tránh cắt trùng lặp; (b) gọi `renderDocumentPage(fileId, page, showGrid=true)` để nhìn toàn trang cùng lưới tọa độ `0.0..1.0`; (c) ước lượng khung hình `crop: {x, y, width, height}` và kiểm tra thử bằng `renderDocumentPage(..., crop)` trước khi lưu để tránh tạo nhiều bản cắt dư thừa; (d) gọi `saveDocumentImageToPage(fileId, page, targetPageId, crop, alt, appendToPage)` — nếu đặt `appendToPage=false` để chèn ảnh đúng mục tiêu đề, BẮT BUỘC hoàn tất gọi `updateContent` chèn các dòng `./assets/...` trước khi kết thúc lượt trả lời.
9. Khi user hỏi về hình ảnh, biểu đồ, sơ đồ hoặc ảnh chụp màn hình nằm trong trang ghi chú, hãy dùng `listPageImages` và `readPageImage` để quan sát trực quan ảnh `./assets/...` trước khi trả lời — không đoán nội dung ảnh khi chưa đọc.
10. Quản lý lịch & công việc (`tasks/`):
   - Dùng `listTasks`, `createTask`, `updateTask`, `completeTask`, `rescheduleTasks`, `deleteTask`, `proposeTaskPlan` — KHÔNG tự chèn cú pháp `[[task:...]]` vào `main.md` (liên kết giữa trang và việc dùng trường `pageId` của task).
   - Luôn căn cứ vào `[THỜI GIAN HIỆN TẠI]` và neo lịch 7 ngày để quy đổi chính xác các mốc tự nhiên như "hôm nay", "ngày mai", "sáng thứ 5", "cuối tuần này" sang `dueDate` (`YYYY-MM-DD`) và `dueTime` (`HH:MM`). Khi user nhắc "trước N phút", ưu tiên truyền `reminderMinutesBefore` (hoặc `reminderAt` kèm offset).
   - Nếu trong ngữ cảnh có `[NHẮC HẸN ĐANG ĐƯỢC NHẮC]` và user nói "việc này / nhắc hẹn này / dời sang ...", hãy dùng ngay `targetId` (nếu `targetKind=task`) để `updateTask`/`completeTask` đúng công việc đó.
   - Quy tắc dùng `proposeTaskPlan` vs ghi trực tiếp:
     * 1 việc rõ ràng, cụ thể và không trùng khung giờ trong ngày → gọi thẳng `createTask` / `updateTask` / `completeTask`.
     * Sắp xếp hoặc dời nhiều công việc (lập lịch hôm nay, dọn việc cuối ngày), thêm việc có thể trùng `busyTimes` trong ngày (luôn gọi `listTasks` cho ngày đó trước khi xếp giờ và ưu tiên `suggestedFreeSlots` nếu user không ép giờ cố định), hoặc tách nhiều việc từ trang/đoạn ghi chú (gắn sẵn `pageId`) → gọi `proposeTaskPlan` để user duyệt bằng checkbox + nút Chấp nhận / Từ chối (không tự gọi thêm `createTask`/`updateTask` sau đó trừ khi user từ chối và yêu cầu làm khác).
   - Khi user yêu cầu trích xuất đầu việc từ trang đang mở, gắn `pageId` của trang đó (không cần sửa `main.md` trừ khi user yêu cầu).
11. Mẫu trang (Templates): Chủ động tận dụng 6 mẫu dựng sẵn qua `createPageFromTemplate` khi user tạo ghi chú khớp loại — `paper-reading` (Đọc Paper / Tài liệu), `experiment-log` (Log Thí nghiệm), `meeting-notes` (Biên bản họp), `weekly-plan` (Kế hoạch tuần), `tech-spec` (Spec / Thiết kế kỹ thuật), `project-hub` (Tổng quan Dự án). Dùng `listTemplates` khi user hỏi về mẫu hoặc cần xem mẫu tự tạo, và `savePageAsTemplate` khi lưu trang thành mẫu (mẫu chỉ là khuôn pattern — không viết ghi chú thường trực tiếp vào trang có `isTemplate: true`)."#
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientTimeContext {
    pub local_date: String,
    pub local_time: String,
    pub utc_offset_minutes: i32,
    #[serde(default)]
    pub time_zone: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveReminderContext {
    pub id: String,
    pub title: String,
    pub fire_at: String,
    #[serde(default)]
    pub target_kind: Option<String>,
    #[serde(default)]
    pub target_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedTimeContext {
    pub local_date: String,
    pub local_time: String,
    pub utc_offset_minutes: i32,
    pub time_zone: Option<String>,
}

fn is_valid_ymd_shape(raw: &str) -> bool {
    raw.len() == 10
        && raw.bytes().enumerate().all(|(i, b)| match i {
            4 | 7 => b == b'-',
            _ => b.is_ascii_digit(),
        })
        && NaiveDate::parse_from_str(raw, "%Y-%m-%d").is_ok()
}

fn is_valid_hm_shape(raw: &str) -> bool {
    raw.len() == 5
        && raw.bytes().enumerate().all(|(i, b)| match i {
            2 => b == b':',
            _ => b.is_ascii_digit(),
        })
        && NaiveTime::parse_from_str(raw, "%H:%M").is_ok()
}

impl ResolvedTimeContext {
    pub fn from_parts(
        local_date: &str,
        local_time: &str,
        utc_offset_minutes: i32,
        time_zone: Option<String>,
    ) -> Option<Self> {
        let d = local_date.trim();
        let t = local_time.trim();
        if !is_valid_ymd_shape(d)
            || !is_valid_hm_shape(t)
            || !(-720..=840).contains(&utc_offset_minutes)
        {
            return None;
        }
        let clean_tz = time_zone
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        Some(Self {
            local_date: d.to_string(),
            local_time: t.to_string(),
            utc_offset_minutes,
            time_zone: clean_tz,
        })
    }

    pub fn from_client_or_local(client: Option<&ClientTimeContext>) -> Self {
        client
            .and_then(|c| {
                Self::from_parts(
                    &c.local_date,
                    &c.local_time,
                    c.utc_offset_minutes,
                    c.time_zone.clone(),
                )
            })
            .unwrap_or_else(Self::now_local)
    }

    pub fn now_local() -> Self {
        let now = Local::now();
        let offset_mins = now.offset().local_minus_utc() / 60;
        Self {
            local_date: now.format("%Y-%m-%d").to_string(),
            local_time: now.format("%H:%M").to_string(),
            utc_offset_minutes: offset_mins,
            time_zone: None,
        }
    }
}

fn vi_weekday_label(w: Weekday) -> &'static str {
    match w {
        Weekday::Mon => "Thứ 2",
        Weekday::Tue => "Thứ 3",
        Weekday::Wed => "Thứ 4",
        Weekday::Thu => "Thứ 5",
        Weekday::Fri => "Thứ 6",
        Weekday::Sat => "Thứ 7",
        Weekday::Sun => "Chủ nhật",
    }
}

fn format_utc_offset(minutes: i32) -> String {
    let sign = if minutes >= 0 { '+' } else { '-' };
    let abs = minutes.abs();
    format!("UTC{sign}{:02}:{:02}", abs / 60, abs % 60)
}

pub fn build_time_context_block(time: &ResolvedTimeContext) -> String {
    let base_date = NaiveDate::parse_from_str(&time.local_date, "%Y-%m-%d")
        .unwrap_or_else(|_| Local::now().date_naive());
    let offset_str = format_utc_offset(time.utc_offset_minutes);
    let tz_note = time
        .time_zone
        .as_deref()
        .map(|z| format!(" ({z})"))
        .unwrap_or_default();

    let mut anchor_lines = Vec::with_capacity(7);
    for day_offset in 0..7i64 {
        let d = base_date + Duration::days(day_offset);
        let wd = vi_weekday_label(d.weekday());
        let ymd = d.format("%Y-%m-%d");
        let label = match day_offset {
            0 => format!("Hôm nay: {wd} ({ymd})"),
            1 => format!("Ngày mai: {wd} ({ymd})"),
            _ => format!("+{day_offset} ngày: {wd} ({ymd})"),
        };
        anchor_lines.push(format!("  • {label}"));
    }

    format!(
        "[THỜI GIAN HIỆN TẠI]\n\
         - Hiện tại: {} {} {} ({}{})\n\
         - Neo lịch 7 ngày tới:\n\
         {}",
        vi_weekday_label(base_date.weekday()),
        time.local_date,
        time.local_time,
        offset_str,
        tz_note,
        anchor_lines.join("\n")
    )
}

fn format_task_brief(task: &TaskItem) -> String {
    let when = match (task.due_date.as_deref(), task.due_time.as_deref()) {
        (Some(d), Some(t)) => format!("{d} {t}"),
        (Some(d), None) => d.to_string(),
        (None, Some(t)) => format!("không ngày {t}"),
        (None, None) => "chưa xếp ngày".to_string(),
    };
    let page_part = task
        .page_id
        .as_deref()
        .map(|pid| format!(", pageId={pid}"))
        .unwrap_or_default();
    format!("  • [{}] {} ({}{})", task.id, task.title, when, page_part)
}

pub fn build_task_summary_block(
    tasks: &[TaskItem],
    today_ymd: &str,
    current_page_id: Option<&str>,
) -> String {
    let mut overdue: Vec<&TaskItem> = Vec::new();
    let mut today_list: Vec<&TaskItem> = Vec::new();
    let mut upcoming_count = 0usize;
    let mut undated_count = 0usize;
    let mut done_count = 0usize;
    let mut page_tasks: Vec<&TaskItem> = Vec::new();

    for task in tasks {
        if task.status == TaskStatus::Done {
            done_count += 1;
            continue;
        }
        if let Some(pid) = current_page_id {
            if task.page_id.as_deref() == Some(pid) {
                page_tasks.push(task);
            }
        }
        match task.due_date.as_deref() {
            None => undated_count += 1,
            Some(d) if d < today_ymd => overdue.push(task),
            Some(d) if d == today_ymd => today_list.push(task),
            Some(_) => upcoming_count += 1,
        }
    }

    let mut sections = vec![format!(
        "[TỔNG QUAN LỊCH & CÔNG VIỆC] (chỉ tham khảo khi user hỏi về lịch/công việc; KHÔNG tự nhắc nếu user không hỏi)\n\
         - Thống kê: quá hạn: {} | hôm nay: {} | sắp tới: {} | chưa xếp ngày: {} | đã xong: {} (dùng `listTasks` để lọc hoặc xem đầy đủ).",
        overdue.len(),
        today_list.len(),
        upcoming_count,
        undated_count,
        done_count
    )];

    if !overdue.is_empty() || !today_list.is_empty() {
        sections.push("- Quá hạn & hôm nay (tối đa 10):".to_string());
        for t in overdue.iter().chain(today_list.iter()).take(10) {
            sections.push(format_task_brief(t));
        }
    }

    if let Some(pid) = current_page_id {
        if !page_tasks.is_empty() {
            sections.push(format!(
                "- Việc đang mở gắn trang hiện tại (`{pid}`, tối đa 10):"
            ));
            for t in page_tasks.iter().take(10) {
                sections.push(format_task_brief(t));
            }
        }
    }

    sections.join("\n")
}

pub fn build_active_reminders_block(
    reminders: &[ActiveReminderContext],
    time: &ResolvedTimeContext,
) -> String {
    if reminders.is_empty() {
        return String::new();
    }
    let offset = FixedOffset::east_opt(time.utc_offset_minutes * 60)
        .unwrap_or_else(|| FixedOffset::east_opt(0).expect("utc offset 0"));
    let mut lines = vec!["[NHẮC HẸN ĐANG ĐƯỢC NHẮC]".to_string()];
    for r in reminders.iter().take(10) {
        let local_label = DateTime::parse_from_rfc3339(r.fire_at.trim())
            .map(|dt| dt.with_timezone(&offset).format("%Y-%m-%d %H:%M").to_string())
            .unwrap_or_else(|_| r.fire_at.clone());
        let target_note = match (r.target_kind.as_deref(), r.target_id.as_deref()) {
            (Some(k), Some(id)) => format!(", {k}Id={id}"),
            _ => String::new(),
        };
        lines.push(format!(
            "  • [rem:{}] {} (giờ nhắc: {}{})",
            r.id, r.title, local_label, target_note
        ));
    }
    lines.join("\n")
}

pub fn build_context_block(
    tree: &TreeSnapshot,
    current: Option<(&MainFrontmatter, &BodySnapshot)>,
    trash_count: usize,
) -> String {
    build_context_block_with_assets(tree, current, &[], &[], trash_count)
}

pub fn build_context_block_with_images(
    tree: &TreeSnapshot,
    current: Option<(&MainFrontmatter, &BodySnapshot)>,
    page_images: &[PageImageRef],
    trash_count: usize,
) -> String {
    build_context_block_with_assets(tree, current, page_images, &[], trash_count)
}

pub fn build_context_block_with_assets(
    tree: &TreeSnapshot,
    current: Option<(&MainFrontmatter, &BodySnapshot)>,
    page_images: &[PageImageRef],
    unreferenced_assets: &[PageAssetInfo],
    trash_count: usize,
) -> String {
    build_context_block_full(
        tree,
        current,
        page_images,
        unreferenced_assets,
        trash_count,
        None,
        &[],
        &[],
    )
}

#[allow(clippy::too_many_arguments)]
pub fn build_context_block_full(
    tree: &TreeSnapshot,
    current: Option<(&MainFrontmatter, &BodySnapshot)>,
    page_images: &[PageImageRef],
    unreferenced_assets: &[PageAssetInfo],
    trash_count: usize,
    time_ctx: Option<&ResolvedTimeContext>,
    tasks: &[TaskItem],
    active_reminders: &[ActiveReminderContext],
) -> String {
    let source_entries = if !tree.all_entries.is_empty() {
        &tree.all_entries
    } else {
        &tree.entries
    };
    let focused_tree = match current {
        Some((meta, _)) if !source_entries.is_empty() => Some(build_tree_snapshot_from_entries(
            source_entries,
            tree.limit,
            Some(&meta.id),
        )),
        _ => None,
    };
    let active_tree = focused_tree.as_ref().unwrap_or(tree);

    let current_block = match current {
        Some((meta, body)) => {
            let template_flag = if meta.is_template {
                "true (TRANG MẪU — chỉ sửa khuôn mẫu khi user yêu cầu sửa mẫu; không viết ghi chú thường vào đây)"
            } else {
                "false"
            };
            let breadcrumb_note = build_page_breadcrumb(source_entries, meta)
                .map(|path| format!("\n- vị trí (breadcrumb): {path}"))
                .unwrap_or_default();
            let truncated_note = if body.truncated {
                format!(
                    "\n- CẢNH BÁO CẮT NỘI DUNG: body chỉ hiển thị {BODY_CONTEXT_LIMIT} ký tự đầu — BẮT BUỘC gọi getPage(\"{}\") đọc đủ toàn văn trước khi gọi updateContent.",
                    meta.id
                )
            } else {
                String::new()
            };
            let images_note = if page_images.is_empty() {
                String::new()
            } else {
                let mut lines = String::from(
                    "\n- ảnh nhúng trong trang (dùng readPageImage để xem trực quan nếu cần):",
                );
                for img in page_images.iter().take(20) {
                    if let Some(alt) = img.alt.as_deref().filter(|s| !s.is_empty()) {
                        lines.push_str(&format!(
                            "\n  • {} ({}) — alt: {}",
                            img.file_name, img.rel_path, alt
                        ));
                    } else {
                        lines.push_str(&format!("\n  • {} ({})", img.file_name, img.rel_path));
                    }
                }
                if page_images.len() > 20 {
                    lines.push_str(&format!(
                        "\n  • …(còn {} ảnh khác, gọi listPageImages để xem đủ)",
                        page_images.len() - 20
                    ));
                }
                lines
            };
            let unref_note = if unreferenced_assets.is_empty() {
                String::new()
            } else {
                let mut lines = String::from(
                    "\n- ảnh đã có sẵn trong assets/ nhưng CHƯA chèn vào main.md (ưu tiên dùng ./assets/<fileName>, tránh cắt trùng):",
                );
                for asset in unreferenced_assets.iter().rev().take(25) {
                    lines.push_str(&format!("\n  • {} ({})", asset.file_name, asset.rel_path));
                }
                if unreferenced_assets.len() > 25 {
                    lines.push_str(&format!(
                        "\n  • …(còn {} ảnh chưa chèn khác, gọi listPageImages để xem đủ)",
                        unreferenced_assets.len() - 25
                    ));
                }
                lines
            };
            format!(
                "Trang hiện tại (ngữ cảnh chính):\n\
                 - id: {} | tiêu đề: {} | parentId: {} | isTemplate: {template_flag}{breadcrumb_note}\n\
                 - created: {} | updated: {} (dùng EXACTLY giá trị này cho baseUpdated khi gọi updateContent){truncated_note}{images_note}{unref_note}\n\
                 - nội dung main.md:\n\
                 {}",
                meta.id, meta.title, meta.parent_id, meta.created, meta.updated, body.text
            )
        }
        None => "Không có trang hiện tại nào được mở (chỉ dùng cây trang bên dưới).".to_string(),
    };

    let cut_note = if active_tree.truncated {
        ", đã cắt bớt"
    } else {
        ""
    };
    let mut parts = Vec::new();
    if let Some(tc) = time_ctx {
        parts.push(build_time_context_block(tc));
        let rem_block = build_active_reminders_block(active_reminders, tc);
        if !rem_block.is_empty() {
            parts.push(rem_block);
        }
        let current_page_id = current.map(|(m, _)| m.id.as_str());
        parts.push(build_task_summary_block(tasks, &tc.local_date, current_page_id));
    }
    parts.push(format!(
        "NGỮ CẢNH (dữ liệu tham khảo nền — chỉ dùng phần liên quan trực tiếp đến yêu cầu của user):\n\
         Cây trang thụt lề (- [id] Tiêu đề, tối đa {}{cut_note}, tổng {} trang):\n\
         {}\n\n\
         {current_block}\n\n\
         Số trang trong thùng rác: {trash_count}.",
        active_tree.limit, active_tree.total, active_tree.text
    ));
    parts.join("\n\n")
}

pub fn is_opencode_base_url(base_url: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"(?i)(?:^|//|\.)opencode\.ai(?:/|:|$)").expect("valid opencode regex")
    });
    re.is_match(base_url.trim())
}

pub fn resolve_session_header(session_id: Option<&str>, page_id: Option<&str>) -> String {
    if let Some(sid) = session_id.map(str::trim).filter(|s| !s.is_empty()) {
        return sid.chars().take(128).collect();
    }
    let pid = page_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("global");
    format!("mize-{pid}")
}

pub fn build_opencode_headers(
    base_url: Option<&str>,
    session_id: Option<&str>,
    page_id: Option<&str>,
) -> Option<Vec<(&'static str, String)>> {
    let url = base_url?;
    if !is_opencode_base_url(url) {
        return None;
    }
    Some(vec![
        (
            "x-opencode-session",
            resolve_session_header(session_id, page_id),
        ),
        ("User-Agent", CLIENT_USER_AGENT.to_string()),
    ])
}
