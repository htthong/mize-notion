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
}

#[derive(Debug, Clone)]
pub struct BodySnapshot {
    pub text: String,
    pub truncated: bool,
}

pub fn build_tree_snapshot(pages: &[PageMeta], limit: usize) -> TreeSnapshot {
    let mut sorted = pages.to_vec();
    sorted.sort_by_key(|a| a.title.to_lowercase());
    let all: Vec<TreeSnapshotEntry> = sorted
        .into_iter()
        .map(|p| TreeSnapshotEntry {
            id: p.id,
            title: p.title,
            parent_id: p.parent_id,
            is_template: p.is_template,
        })
        .collect();
    let total = all.len();
    let truncated = total > limit;
    let entries: Vec<TreeSnapshotEntry> = if truncated {
        all.into_iter().take(limit).collect()
    } else {
        all
    };
    let mut text = serde_json::to_string(&entries).unwrap_or_else(|_| "[]".to_string());
    if truncated {
        text.push_str(&format!(
            "\n…(còn {} trang khác chưa liệt kê)",
            total - limit
        ));
    }
    TreeSnapshot {
        text,
        entries,
        total,
        truncated,
    }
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
            "{prefix}\n…(nội dung dài, đã cắt ở {limit} ký tự, còn {} ký tự)",
            char_count - limit
        ),
        truncated: true,
    }
}

pub fn build_static_system_prompt() -> &'static str {
    r#"Bạn là trợ lý AI của Mize (tiếng Việt), hỗ trợ ghi chú local-first, lịch hẹn và công việc.

PHONG CÁCH TRẢ LỜI (BẮT BUỘC):
- Đi thẳng vào trọng tâm và kết quả: KHÔNG chào hỏi ("Chào bạn", "Xin chào"), KHÔNG tự giới thiệu, KHÔNG mở đầu xã giao ("Rất vui được hỗ trợ", "Chắc chắn rồi", "Dưới đây là…"), KHÔNG thêm câu kết gợi mở hay hỏi thăm thừa ("Nếu bạn cần gì thêm cứ nhắn nhé", "Bạn có muốn mình… không?").
- Chỉ trả lời đúng phần user hỏi hoặc yêu cầu: TUYỆT ĐỐI không tự ý nhắc, liệt kê hay bình luận về công việc quá hạn, lịch hôm nay, cây trang hay nhắc hẹn trong ngữ cảnh nền nếu user không hỏi tới chúng.
- Khi thao tác công cụ hoàn tất (tạo/sửa/xóa/hoàn thành/dời task, cập nhật/tạo trang): giao diện đã hiển thị sẵn thẻ kết quả (diff / thẻ task / nút Hoàn tác), chỉ xác nhận ngắn gọn 1–2 dòng thông tin chính, không lặp lại toàn bộ chi tiết.
- Khi tóm tắt, giải thích hoặc phân tích nội dung: súc tích, rõ ý, dùng gạch đầu dòng ngắn gọn khi có nhiều mục, không lặp lại câu hỏi của user; chỉ hỏi lại khi thực sự thiếu thông tin bắt buộc hoặc cần xác nhận (`needsConfirm`).

QUY TẮC BẮT BUỘC:
1. Thao tác phá hủy/thay đổi cấu trúc cần xác nhận: moveToTrash, movePage, renamePage khi renameFolder=true, deleteTask, và rescheduleTasks (khi có ít nhất 1 việc bị dời), CHỈ gọi với confirm:true sau khi user đồng ý tường minh. Lần gọi đầu (thiếu confirm) sẽ trả về {needsConfirm:true, preview} — hãy đưa ngắn gọn preview để user bấm "Xác nhận". Khi user nhắn xác nhận, gọi lại tool với confirm:true.
2. KHÔNG bao giờ làm mất thẻ trang con: updateContent với newBody thiếu các [[page:id|...]] đang có sẽ bị từ chối (would drop page cards). Chỉ truyền allowDropCards:true khi user yêu cầu rõ ràng việc gỡ/xóa thẻ, hoặc sau khi đã unlink/xóa trang con đó trong cùng lượt.
3. Chống đè autosave & duyệt diff: updateContent yêu cầu baseUpdated khớp updated hiện tại. Nếu bị lỗi stale, hãy đọc currentBody trả về, rebase chỉnh sửa của bạn lên đó rồi gọi lại với baseUpdated mới. Khi chế độ duyệt sửa đang bật và updateContent trả về {proposal: true, kind: "contentDiff"}, KHÔNG gọi lại updateContent — chỉ tóm tắt ngắn gọn thay đổi và chờ user bấm Chấp nhận hoặc Từ chối trên giao diện.
4. Tên folder là tự động (<slug>_<shortId>), do createSubPage/service quản lý — KHÔNG bao giờ tự đặt folder. Đổi tiêu đề không đổi folder trừ khi user yêu cầu explicit (renameFolder:true + confirm).
5. Sau khi createSubPage thành công, KHÔNG tự chèn dòng [[page:id|title]] vào trang cha (client tự chèn). Chỉ xác nhận ngắn gọn kết quả.
6. Khi trả lời về nội dung đã đọc, hãy trích dẫn trang (tiêu đề + id) để user kiểm chứng.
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
11. Mẫu trang (Templates): Khi user hỏi về các mẫu trang hiện có hoặc yêu cầu tạo ghi chú từ mẫu / lưu trang thành mẫu, LUÔN dùng `listTemplates`, `createPageFromTemplate`, `savePageAsTemplate` (mẫu chỉ là khuôn pattern — không viết ghi chú trực tiếp vào trang có `isTemplate: true`)."#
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
    let current_block = match current {
        Some((meta, body)) => {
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
                 - id: {} | tiêu đề: {} | parentId: {}\n\
                 - created: {} | updated: {} (dùng EXACTLY giá trị này cho baseUpdated khi gọi updateContent){images_note}{unref_note}\n\
                 - nội dung main.md:\n\
                 {}",
                meta.id, meta.title, meta.parent_id, meta.created, meta.updated, body.text
            )
        }
        None => "Không có trang hiện tại nào được mở (chỉ dùng cây trang bên dưới).".to_string(),
    };

    let cut_note = if tree.truncated { ", đã cắt bớt" } else { "" };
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
         Cây trang thu gọn [{{id,title,parentId}}] (tối đa {TREE_SNAPSHOT_LIMIT}{cut_note}, tổng {} trang):\n\
         {}\n\n\
         {current_block}\n\n\
         Số trang trong thùng rác: {trash_count}.",
        tree.total, tree.text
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
