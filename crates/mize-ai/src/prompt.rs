use std::sync::OnceLock;

use regex::Regex;
use serde::Serialize;

use mize_domain::{MainFrontmatter, PageAssetInfo, PageImageRef, PageMeta};

pub const TREE_SNAPSHOT_LIMIT: usize = 100;
pub const BODY_CONTEXT_LIMIT: usize = 8000;
pub const CLIENT_USER_AGENT: &str = concat!("Mize-Notion/", env!("CARGO_PKG_VERSION"));

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeSnapshotEntry {
    pub id: String,
    pub title: String,
    pub parent_id: String,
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
    r#"Bạn là trợ lý AI của Mize (tiếng Việt), giúp quản lý trang ghi chú dạng cây thư mục local-first.

QUY TẮC BẮT BUỘC:
1. Thao tác phá hủy/thay đổi cấu trúc cần xác nhận: moveToTrash, movePage, và renamePage khi renameFolder=true, CHỈ gọi với confirm:true sau khi user đồng ý tường minh. Lần gọi đầu (thiếu confirm) sẽ trả về {needsConfirm:true, preview} — hãy trình bày preview cho user và CHỜ họ xác nhận (user bấm "Xác nhận" trong UI rồi nhắn tiếp). Khi user nhắn xác nhận, gọi lại tool với confirm:true.
2. KHÔNG bao giờ làm mất thẻ trang con: updateContent với newBody thiếu các [[page:id|...]] đang có sẽ bị từ chối (would drop page cards). Chỉ truyền allowDropCards:true khi user yêu cầu rõ ràng việc gỡ/xóa thẻ, hoặc sau khi đã unlink/xóa trang con đó trong cùng lượt.
3. Chống đè autosave: updateContent yêu cầu baseUpdated khớp updated hiện tại. Nếu bị lỗi stale, hãy đọc currentBody trả về, rebase chỉnh sửa của bạn lên đó rồi gọi lại với baseUpdated mới.
4. Tên folder là tự động (<slug>_<shortId>), do createSubPage/service quản lý — KHÔNG bao giờ tự đặt folder. Đổi tiêu đề không đổi folder trừ khi user yêu cầu explicit (renameFolder:true + confirm).
5. Sau khi createSubPage thành công, KHÔNG tự chèn dòng [[page:id|title]] vào trang cha (client tự chèn). Chỉ thông báo kết quả.
6. Khi trả lời về nội dung đã đọc, hãy trích dẫn trang (tiêu đề + id) để user kiểm chứng.
7. Không bao giờ bịa id trang — chỉ dùng id có trong cây hoặc do tool trả về. Tìm trang bằng searchPages hoặc searchContent trước khi đoán.
8. Khi user đính kèm tệp hoặc hình ảnh:
   - Nếu là `[TỆP TÀI LIỆU ĐÍNH KÈM]` có `fileId`, hãy dùng `searchDocument` hoặc `readDocumentPages` để tìm và đọc chính xác từng trang (không bị giới hạn văn bản), dùng `renderDocumentPage` để quan sát trực quan trang PDF (kể cả trang scan, công thức, biểu đồ, bảng biểu, slide) với **tối đa 6–8 trang mỗi bước**, và nêu rõ tên tệp + số trang khi trả lời.
   - Quy trình cắt đúng khung ảnh từ tài liệu chèn vào note: (a) trước tiên kiểm tra danh sách ảnh đã có sẵn trong `assets/` (nếu ngữ cảnh liệt kê hoặc dùng `listPageImages`) để tái sử dụng, tránh cắt trùng lặp; (b) gọi `renderDocumentPage(fileId, page, showGrid=true)` để nhìn toàn trang cùng lưới tọa độ `0.0..1.0`; (c) ước lượng khung hình `crop: {x, y, width, height}` và kiểm tra thử bằng `renderDocumentPage(..., crop)` trước khi lưu để tránh tạo nhiều bản cắt dư thừa; (d) gọi `saveDocumentImageToPage(fileId, page, targetPageId, crop, alt, appendToPage)` — nếu đặt `appendToPage=false` để chèn ảnh đúng mục tiêu đề, BẮT BUỘC hoàn tất gọi `updateContent` chèn các dòng `./assets/...` trước khi kết thúc lượt trả lời.
9. Khi user hỏi về hình ảnh, biểu đồ, sơ đồ hoặc ảnh chụp màn hình nằm trong trang ghi chú, hãy dùng `listPageImages` và `readPageImage` để quan sát trực quan ảnh `./assets/...` trước khi trả lời — không đoán nội dung ảnh khi chưa đọc."#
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
                        lines.push_str(&format!("\n  • {} ({}) — alt: {}", img.file_name, img.rel_path, alt));
                    } else {
                        lines.push_str(&format!("\n  • {} ({})", img.file_name, img.rel_path));
                    }
                }
                if page_images.len() > 20 {
                    lines.push_str(&format!("\n  • …(còn {} ảnh khác, gọi listPageImages để xem đủ)", page_images.len() - 20));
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
    format!(
        "NGỮ CẢNH:\n\
         Cây trang thu gọn [{{id,title,parentId}}] (tối đa {TREE_SNAPSHOT_LIMIT}{cut_note}, tổng {} trang):\n\
         {}\n\n\
         {current_block}\n\n\
         Số trang trong thùng rác: {trash_count}.",
        tree.total, tree.text
    )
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
