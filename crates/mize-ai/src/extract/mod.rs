mod office;
mod pdf;

use std::io::Cursor;

use image::ImageReader;
use serde::{Deserialize, Serialize};

use mize_domain::{CachedChatFileMeta, CachedDocumentPage, DomainError};

pub use office::{
    extract_docx_text, extract_office_image_by_index, extract_pptx_text, extract_xlsx_text,
    list_office_images_summary,
};
pub use pdf::extract_pdf_text;

pub const MAX_UPLOAD_BYTES: usize = 25 * 1024 * 1024;
pub const MAX_TEXT_CHARS: usize = 30_000;
const DOC_CHUNK_CHARS: usize = 3500;
const MANIFEST_MAX_CHARS: usize = 12_000;

fn is_zero(v: &usize) -> bool {
    *v == 0
}

fn default_max_images() -> usize {
    4
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractOptions {
    #[serde(default)]
    pub extract_images: bool,
    #[serde(default = "default_max_images")]
    pub max_images: usize,
}

impl Default for ExtractOptions {
    fn default() -> Self {
        Self {
            extract_images: false,
            max_images: default_max_images(),
        }
    }
}

impl ExtractOptions {
    pub fn clamped_max_images(self) -> usize {
        self.max_images.clamp(1, 8)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedImage {
    pub name: String,
    pub mime: String,
    pub data_url: String,
    pub width: u32,
    pub height: u32,
    pub size_bytes: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_label: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AttachmentKind {
    Image,
    Pdf,
    Docx,
    Xlsx,
    Pptx,
    Text,
    Unsupported,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedDocument {
    pub name: String,
    pub kind: AttachmentKind,
    pub label: String,
    pub text: String,
    pub truncated: bool,
    pub original_chars: usize,
    pub size_bytes: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_count: Option<usize>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<ExtractedImage>,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub total_images_found: usize,
}

const IMAGE_EXTS: &[&str] = &[".png", ".jpg", ".jpeg", ".webp", ".gif"];
const TEXT_EXTS: &[&str] = &[
    ".txt",
    ".md",
    ".markdown",
    ".csv",
    ".tsv",
    ".json",
    ".jsonl",
    ".yaml",
    ".yml",
    ".xml",
    ".html",
    ".htm",
    ".css",
    ".scss",
    ".less",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".ts",
    ".tsx",
    ".py",
    ".go",
    ".rs",
    ".java",
    ".kt",
    ".c",
    ".cpp",
    ".h",
    ".hpp",
    ".cs",
    ".php",
    ".rb",
    ".sh",
    ".bash",
    ".zsh",
    ".ps1",
    ".sql",
    ".log",
    ".ini",
    ".toml",
    ".conf",
    ".cfg",
    ".svg",
    ".env",
    ".gitignore",
    ".dockerfile",
];
const TEXT_MIMES: &[&str] = &[
    "application/json",
    "application/ld+json",
    "application/xml",
    "application/javascript",
    "application/x-javascript",
    "application/typescript",
    "application/x-yaml",
    "application/yaml",
    "application/sql",
    "application/x-sh",
    "image/svg+xml",
];

fn lower_ext(file_name: &str) -> String {
    let base = file_name.rsplit(['/', '\\']).next().unwrap_or(file_name);
    match base.rfind('.') {
        Some(idx) => base[idx..].to_ascii_lowercase(),
        None => String::new(),
    }
}

pub(super) fn supported_embedded_image_mime(path: &str) -> Option<&'static str> {
    match lower_ext(path).as_str() {
        ".png" => Some("image/png"),
        ".jpg" | ".jpeg" => Some("image/jpeg"),
        ".webp" => Some("image/webp"),
        ".gif" => Some("image/gif"),
        _ => None,
    }
}

pub(super) fn zip_entry_basename(path: &str) -> String {
    path.rsplit(['/', '\\'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("image.png")
        .to_string()
}

pub(super) fn check_image_header_min_size(raw: &[u8]) -> Option<(u32, u32)> {
    let reader = ImageReader::new(Cursor::new(raw))
        .with_guessed_format()
        .ok()?;
    reader.into_dimensions().ok()
}

pub fn classify_file(file_name: &str, mime_type: &str) -> AttachmentKind {
    let ext = lower_ext(file_name);
    let mime = mime_type.trim().to_ascii_lowercase();

    if ext == ".svg" || mime == "image/svg+xml" {
        return AttachmentKind::Text;
    }
    if IMAGE_EXTS.contains(&ext.as_str())
        || matches!(
            mime.as_str(),
            "image/png" | "image/jpeg" | "image/jpg" | "image/webp" | "image/gif"
        )
    {
        return AttachmentKind::Image;
    }
    if ext == ".pdf" || mime == "application/pdf" {
        return AttachmentKind::Pdf;
    }
    if ext == ".docx"
        || mime == "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    {
        return AttachmentKind::Docx;
    }
    if ext == ".xlsx"
        || mime == "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    {
        return AttachmentKind::Xlsx;
    }
    if ext == ".pptx"
        || mime == "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    {
        return AttachmentKind::Pptx;
    }
    if TEXT_EXTS.contains(&ext.as_str())
        || mime.starts_with("text/")
        || TEXT_MIMES.contains(&mime.as_str())
    {
        return AttachmentKind::Text;
    }
    AttachmentKind::Unsupported
}

pub fn truncate_extracted_text(raw: &str, max_chars: usize) -> (String, bool, usize) {
    let normalized = raw.replace("\r\n", "\n").trim().to_string();
    let original_chars = normalized.chars().count();
    if original_chars <= max_chars {
        return (normalized, false, original_chars);
    }
    let prefix: String = normalized.chars().take(max_chars).collect();
    let trimmed = prefix.trim_end();
    let remaining = original_chars.saturating_sub(max_chars);
    (
        format!("{trimmed}\n\n…(tệp dài, đã cắt ở {max_chars} ký tự, còn {remaining} ký tự)"),
        true,
        original_chars,
    )
}

pub fn extract_file_bytes(
    file_name: &str,
    mime_type: Option<&str>,
    bytes: &[u8],
) -> Result<ExtractedDocument, DomainError> {
    extract_file_bytes_with_options(file_name, mime_type, bytes, ExtractOptions::default())
}

pub fn extract_file_bytes_with_options(
    file_name: &str,
    mime_type: Option<&str>,
    bytes: &[u8],
    options: ExtractOptions,
) -> Result<ExtractedDocument, DomainError> {
    let size_bytes = bytes.len();
    if size_bytes > MAX_UPLOAD_BYTES {
        return Err(DomainError::Validation(
            "Tệp quá lớn (tối đa 10 MB).".to_string(),
        ));
    }

    let kind = classify_file(file_name, mime_type.unwrap_or(""));
    match kind {
        AttachmentKind::Image => {
            return Err(DomainError::Validation(
                "Ảnh được gửi trực tiếp ở client, không cần trích xuất văn bản.".to_string(),
            ));
        }
        AttachmentKind::Unsupported => {
            return Err(DomainError::Validation(format!(
                "Chưa hỗ trợ định dạng tệp “{file_name}”."
            )));
        }
        _ => {}
    }

    let max_images = options.clamped_max_images();
    let (mut raw_text, label, page_count, images, total_images_found) = match kind {
        AttachmentKind::Pdf => {
            let text_res = pdf::extract_pdf_text(bytes);
            let need_images = options.extract_images
                || text_res.as_ref().map(|t| t.trim().is_empty()).unwrap_or(true);
            let (pages_opt, pdf_images, pdf_total) =
                pdf::extract_pdf_details(bytes, need_images, max_images);
            let raw_text = match text_res {
                Ok(t) => t,
                Err(err) => {
                    if pdf_images.is_empty() {
                        return Err(err);
                    }
                    String::new()
                }
            };
            let lbl = match pages_opt {
                Some(n) if n > 0 => format!("PDF · {n} trang"),
                _ => "PDF".to_string(),
            };
            (raw_text, lbl, pages_opt, pdf_images, pdf_total)
        }
        AttachmentKind::Docx => {
            let text = office::extract_docx_text(bytes)?;
            let (imgs, total) = if options.extract_images {
                office::extract_office_images(bytes, AttachmentKind::Docx, max_images)
            } else {
                (Vec::new(), 0)
            };
            (text, "Word (.docx)".to_string(), None, imgs, total)
        }
        AttachmentKind::Xlsx => {
            let (text, sheets) = office::extract_xlsx_text(bytes)?;
            let (imgs, total) = if options.extract_images {
                office::extract_office_images(bytes, AttachmentKind::Xlsx, max_images)
            } else {
                (Vec::new(), 0)
            };
            let lbl = if sheets > 0 {
                format!("Excel · {sheets} sheet")
            } else {
                "Excel (.xlsx)".to_string()
            };
            (text, lbl, Some(sheets), imgs, total)
        }
        AttachmentKind::Pptx => {
            let (text, slides) = office::extract_pptx_text(bytes)?;
            let (imgs, total) = if options.extract_images {
                office::extract_office_images(bytes, AttachmentKind::Pptx, max_images)
            } else {
                (Vec::new(), 0)
            };
            let lbl = if slides > 0 {
                format!("PowerPoint · {slides} slide")
            } else {
                "PowerPoint (.pptx)".to_string()
            };
            (text, lbl, Some(slides), imgs, total)
        }
        AttachmentKind::Text => {
            let sample_len = bytes.len().min(8192);
            if bytes[..sample_len].contains(&0) {
                return Err(DomainError::Validation(format!(
                    "Tệp “{file_name}” chứa dữ liệu nhị phân, không thể đọc dạng văn bản."
                )));
            }
            let text = String::from_utf8_lossy(bytes).into_owned();
            (text, "Văn bản".to_string(), None, Vec::new(), 0)
        }
        AttachmentKind::Image | AttachmentKind::Unsupported => unreachable!(),
    };

    if raw_text.trim().is_empty() {
        if !images.is_empty() {
            raw_text = format!(
                "[Tài liệu {label} không có lớp văn bản (dạng ảnh/scan) — đã trích xuất {} hình ảnh từ tài liệu để AI quan sát trực quan.]",
                images.len()
            );
        } else if kind == AttachmentKind::Pdf {
            return Err(DomainError::Validation(
                "PDF này không có lớp văn bản (có thể là file scan/ảnh) — hãy dùng công cụ Capture vùng hoặc chụp ảnh trang cần hỏi rồi dán trực tiếp vào chat.".to_string(),
            ));
        } else {
            return Err(DomainError::Validation(
                "Tệp không có nội dung văn bản để đọc.".to_string(),
            ));
        }
    }

    let (text, truncated, original_chars) = truncate_extracted_text(&raw_text, MAX_TEXT_CHARS);
    Ok(ExtractedDocument {
        name: file_name.to_string(),
        kind,
        label,
        text,
        truncated,
        original_chars,
        size_bytes,
        page_count,
        images,
        total_images_found,
    })
}

fn split_text_into_pages(raw: &str, label_prefix: &str) -> Vec<CachedDocumentPage> {
    let normalized = raw.replace("\r\n", "\n").trim().to_string();
    if normalized.is_empty() {
        return Vec::new();
    }
    let mut chunks: Vec<String> = Vec::new();
    let mut cur = String::new();
    for para in normalized.split("\n\n") {
        let p = para.trim();
        if p.is_empty() {
            continue;
        }
        if !cur.is_empty() && cur.chars().count() + p.chars().count() + 2 > DOC_CHUNK_CHARS {
            chunks.push(std::mem::take(&mut cur));
        }
        if p.chars().count() > DOC_CHUNK_CHARS {
            if !cur.is_empty() {
                chunks.push(std::mem::take(&mut cur));
            }
            let mut slice = String::new();
            for line in p.lines() {
                if !slice.is_empty()
                    && slice.chars().count() + line.chars().count() + 1 > DOC_CHUNK_CHARS
                {
                    chunks.push(std::mem::take(&mut slice));
                }
                if !slice.is_empty() {
                    slice.push('\n');
                }
                slice.push_str(line);
            }
            if !slice.is_empty() {
                chunks.push(slice);
            }
        } else {
            if !cur.is_empty() {
                cur.push_str("\n\n");
            }
            cur.push_str(p);
        }
    }
    if !cur.is_empty() {
        chunks.push(cur);
    }

    chunks
        .into_iter()
        .enumerate()
        .map(|(i, text)| CachedDocumentPage {
            page: i + 1,
            label: format!("{label_prefix} {}", i + 1),
            text,
        })
        .collect()
}

pub fn extract_document_pages(
    file_name: &str,
    mime_type: Option<&str>,
    bytes: &[u8],
) -> Result<(AttachmentKind, Vec<CachedDocumentPage>, bool), DomainError> {
    if bytes.len() > MAX_UPLOAD_BYTES {
        return Err(DomainError::Validation(
            "Tệp quá lớn (tối đa 25 MB).".to_string(),
        ));
    }
    let kind = classify_file(file_name, mime_type.unwrap_or(""));
    match kind {
        AttachmentKind::Image => {
            return Err(DomainError::Validation(
                "Ảnh được xử lý trực tiếp ở client.".to_string(),
            ));
        }
        AttachmentKind::Unsupported => {
            return Err(DomainError::Validation(format!(
                "Chưa hỗ trợ định dạng tệp “{file_name}”."
            )));
        }
        _ => {}
    }

    match kind {
        AttachmentKind::Pdf => {
            let (pages, is_scanned) = pdf::extract_pdf_pages_fallback(bytes)?;
            Ok((kind, pages, is_scanned))
        }
        AttachmentKind::Pptx => {
            let pages = office::extract_pptx_pages_list(bytes)?;
            if pages.is_empty() {
                return Err(DomainError::Validation(
                    "Tệp PowerPoint không có slide nào.".to_string(),
                ));
            }
            let non_ws: usize = pages
                .iter()
                .map(|p| p.text.chars().filter(|c| !c.is_whitespace()).count())
                .sum();
            Ok((kind, pages, non_ws == 0))
        }
        AttachmentKind::Xlsx => {
            let pages = office::extract_xlsx_pages_list(bytes)?;
            if pages.iter().all(|p| p.text.trim().is_empty()) {
                return Err(DomainError::Validation(
                    "Tệp Excel không có nội dung dữ liệu.".to_string(),
                ));
            }
            Ok((kind, pages, false))
        }
        AttachmentKind::Docx => {
            let text = office::extract_docx_text(bytes)?;
            let mut pages = split_text_into_pages(&text, "Phần");
            let mut is_scanned = false;
            if pages.is_empty() {
                let (imgs, _) = office::extract_office_images(bytes, AttachmentKind::Docx, 1);
                if imgs.is_empty() {
                    return Err(DomainError::Validation(
                        "Tệp Word không có nội dung văn bản hoặc hình ảnh.".to_string(),
                    ));
                }
                is_scanned = true;
                pages.push(CachedDocumentPage {
                    page: 1,
                    label: "Trang 1".to_string(),
                    text: String::new(),
                });
            }
            Ok((kind, pages, is_scanned))
        }
        AttachmentKind::Text => {
            let sample_len = bytes.len().min(8192);
            if bytes[..sample_len].contains(&0) {
                return Err(DomainError::Validation(format!(
                    "Tệp “{file_name}” chứa dữ liệu nhị phân, không thể đọc dạng văn bản."
                )));
            }
            let text = String::from_utf8_lossy(bytes).into_owned();
            let pages = split_text_into_pages(&text, "Phần");
            if pages.is_empty() {
                return Err(DomainError::Validation(
                    "Tệp không có nội dung văn bản để đọc.".to_string(),
                ));
            }
            Ok((kind, pages, false))
        }
        AttachmentKind::Image | AttachmentKind::Unsupported => unreachable!(),
    }
}

fn format_bytes_label(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{} KB", (bytes / 1024).max(1))
    } else {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

fn one_line_preview(text: &str, max_chars: usize) -> String {
    let collapsed: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return "(trang ảnh / không có lớp chữ)".to_string();
    }
    let count = collapsed.chars().count();
    if count <= max_chars {
        collapsed
    } else {
        let prefix: String = collapsed.chars().take(max_chars).collect();
        format!("{}…", prefix.trim_end())
    }
}

pub fn build_document_manifest(meta: &CachedChatFileMeta, pages: &[CachedDocumentPage]) -> String {
    let scan_label = if meta.is_scanned {
        "có (PDF scan / ít chữ — dùng renderDocumentPage để đọc trực quan từng trang)"
    } else {
        "không"
    };
    let mut out = format!(
        "[TỆP TÀI LIỆU ĐÍNH KÈM]\n\
         - fileId: {}\n\
         - tên tệp: {} | loại: {} | dung lượng: {} | số trang: {} | dạng scan: {}\n",
        meta.file_id,
        meta.file_name,
        meta.kind,
        format_bytes_label(meta.size_bytes),
        meta.total_pages,
        scan_label
    );

    let total_chars: usize = pages.iter().map(|p| p.text.chars().count()).sum();
    if !meta.is_scanned && pages.len() <= 3 && total_chars <= 6000 {
        out.push_str("\nNội dung toàn văn:\n");
        for p in pages {
            out.push_str(&format!("\n--- {} (trang {}) ---\n{}\n", p.label, p.page, p.text));
        }
    } else {
        out.push_str("\nMục lục tóm tắt từng trang:\n");
        for (shown, p) in pages.iter().enumerate() {
            let line = format!("  • {}: {}\n", p.label, one_line_preview(&p.text, 120));
            if out.chars().count() + line.chars().count() > MANIFEST_MAX_CHARS - 500 {
                let remaining = pages.len().saturating_sub(shown);
                out.push_str(&format!(
                    "  …(còn {remaining} trang nữa — dùng searchDocument hoặc readDocumentPages để tra cứu)\n"
                ));
                break;
            }
            out.push_str(&line);
        }
    }

    out.push_str(&format!(
        "\nHướng dẫn đọc & trích ảnh: dùng `searchDocument(fileId=\"{}\", query=...)` để tìm trang, `readDocumentPages(fileId=\"{}\", fromPage=..., toPage=...)` để đọc chữ trang cụ thể, `renderDocumentPage(fileId=\"{}\", page=..., showGrid=true)` để xem trang dạng ảnh/scan/sơ đồ, và `saveDocumentImageToPage(fileId=\"{}\", page=..., targetPageId=..., crop=...)` để cắt đúng khung ảnh lưu vào trang ghi chú.\n[/TỆP TÀI LIỆU ĐÍNH KÈM]",
        meta.file_id, meta.file_id, meta.file_id, meta.file_id
    ));
    out
}
