use std::io::{Cursor, Read};

use calamine::{open_workbook_auto_from_rs, Data, Reader};
use quick_xml::events::Event;
use quick_xml::Reader as XmlReader;
use serde::{Deserialize, Serialize};
use zip::ZipArchive;

use mize_domain::DomainError;

pub const MAX_UPLOAD_BYTES: usize = 10 * 1024 * 1024;
pub const MAX_TEXT_CHARS: usize = 30_000;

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

fn extract_xml_paragraphs(xml: &str) -> Result<Vec<String>, DomainError> {
    let mut reader = XmlReader::from_str(xml);
    reader.config_mut().trim_text(false);
    let mut buf = Vec::new();
    let mut paragraphs = Vec::new();
    let mut cur_para = String::new();
    let mut in_para = false;
    let mut in_text = false;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let local = e.local_name();
                match local.as_ref() {
                    b"p" => {
                        in_para = true;
                        cur_para.clear();
                    }
                    b"t" if in_para => in_text = true,
                    b"tab" if in_para => cur_para.push('\t'),
                    b"br" if in_para => cur_para.push('\n'),
                    _ => {}
                }
            }
            Ok(Event::Empty(e)) => {
                let local = e.local_name();
                if in_para {
                    match local.as_ref() {
                        b"tab" => cur_para.push('\t'),
                        b"br" => cur_para.push('\n'),
                        _ => {}
                    }
                }
            }
            Ok(Event::End(e)) => {
                let local = e.local_name();
                match local.as_ref() {
                    b"t" => in_text = false,
                    b"p" => {
                        let line = cur_para.trim().to_string();
                        if !line.is_empty() {
                            paragraphs.push(line);
                        }
                        cur_para.clear();
                        in_para = false;
                        in_text = false;
                    }
                    _ => {}
                }
            }
            Ok(Event::Text(e)) => {
                if in_para && in_text {
                    if let Ok(t) = e.unescape() {
                        cur_para.push_str(&t);
                    }
                }
            }
            Ok(Event::CData(e)) => {
                if in_para && in_text {
                    if let Ok(t) = std::str::from_utf8(e.as_ref()) {
                        cur_para.push_str(t);
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => {
                return Err(DomainError::Validation(format!(
                    "Lỗi phân tích XML trong tài liệu: {e}"
                )));
            }
            _ => {}
        }
        buf.clear();
    }
    Ok(paragraphs)
}

pub fn extract_docx_text(bytes: &[u8]) -> Result<String, DomainError> {
    let mut zip = ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| DomainError::Validation(format!("Không mở được tệp Word (.docx): {e}")))?;
    let mut xml = String::new();
    zip.by_name("word/document.xml")
        .map_err(|_| DomainError::Validation("Tệp .docx thiếu word/document.xml.".to_string()))?
        .read_to_string(&mut xml)
        .map_err(|e| DomainError::Validation(format!("Không đọc được nội dung .docx: {e}")))?;
    Ok(extract_xml_paragraphs(&xml)?.join("\n\n"))
}

fn trailing_slide_number(name: &str) -> usize {
    let stripped = name
        .strip_prefix("ppt/slides/slide")
        .and_then(|s| s.strip_suffix(".xml"))
        .unwrap_or("");
    stripped.parse::<usize>().unwrap_or(0)
}

pub fn extract_pptx_text(bytes: &[u8]) -> Result<(String, usize), DomainError> {
    let mut zip = ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| DomainError::Validation(format!("Không mở được tệp PowerPoint: {e}")))?;

    let mut slide_names: Vec<String> = (0..zip.len())
        .filter_map(|i| zip.by_index(i).ok().map(|f| f.name().to_string()))
        .filter(|name| {
            name.starts_with("ppt/slides/slide")
                && name.ends_with(".xml")
                && trailing_slide_number(name) > 0
        })
        .collect();
    slide_names.sort_by_key(|n| trailing_slide_number(n));

    let slide_count = slide_names.len();
    let mut sections = Vec::new();
    for (idx, name) in slide_names.iter().enumerate() {
        let mut xml = String::new();
        if let Ok(mut f) = zip.by_name(name) {
            if f.read_to_string(&mut xml).is_ok() {
                let paras = extract_xml_paragraphs(&xml)?;
                if !paras.is_empty() {
                    sections.push(format!("### Slide {}\n{}", idx + 1, paras.join("\n")));
                }
            }
        }
    }
    Ok((sections.join("\n\n"), slide_count))
}

fn cell_to_string(cell: &Data) -> String {
    match cell {
        Data::Empty => String::new(),
        Data::String(s) => s.replace(['\r', '\n'], " ").trim().to_string(),
        Data::Int(v) => v.to_string(),
        Data::Float(v) => {
            if v.fract() == 0.0 && *v >= i64::MIN as f64 && *v <= i64::MAX as f64 {
                (*v as i64).to_string()
            } else {
                v.to_string()
            }
        }
        Data::Bool(b) => {
            if *b {
                "TRUE".to_string()
            } else {
                "FALSE".to_string()
            }
        }
        Data::DateTime(dt) => dt.to_string(),
        Data::DateTimeIso(s) | Data::DurationIso(s) => s.clone(),
        Data::Error(e) => format!("{e:?}"),
    }
}

pub fn extract_xlsx_text(bytes: &[u8]) -> Result<(String, usize), DomainError> {
    let mut workbook = open_workbook_auto_from_rs(Cursor::new(bytes))
        .map_err(|e| DomainError::Validation(format!("Không mở được tệp Excel (.xlsx): {e}")))?;
    let sheet_names = workbook.sheet_names().to_vec();
    let sheet_count = sheet_names.len();

    let mut sections = Vec::new();
    for name in sheet_names {
        if let Ok(range) = workbook.worksheet_range(&name) {
            let mut lines = Vec::new();
            for row in range.rows() {
                let mut cells: Vec<String> = row.iter().map(cell_to_string).collect();
                while cells.last().is_some_and(String::is_empty) {
                    cells.pop();
                }
                if cells.iter().any(|c| !c.is_empty()) {
                    lines.push(cells.join("\t"));
                }
            }
            if !lines.is_empty() {
                sections.push(format!("### Sheet: {name}\n{}", lines.join("\n")));
            }
        }
    }
    Ok((sections.join("\n\n"), sheet_count))
}

pub fn extract_pdf_text(bytes: &[u8]) -> Result<String, DomainError> {
    let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        pdf_extract::extract_text_from_mem(bytes)
    }));
    match res {
        Ok(Ok(text)) => Ok(text),
        Ok(Err(e)) => Err(DomainError::Validation(format!("Không đọc được PDF: {e}"))),
        Err(_) => Err(DomainError::Validation(
            "Không thể trích xuất văn bản từ tệp PDF này.".to_string(),
        )),
    }
}

pub fn extract_file_bytes(
    file_name: &str,
    mime_type: Option<&str>,
    bytes: &[u8],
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

    let (raw_text, label, page_count) = match kind {
        AttachmentKind::Pdf => {
            let text = extract_pdf_text(bytes)?;
            (text, "PDF".to_string(), None)
        }
        AttachmentKind::Docx => {
            let text = extract_docx_text(bytes)?;
            (text, "Word (.docx)".to_string(), None)
        }
        AttachmentKind::Xlsx => {
            let (text, sheets) = extract_xlsx_text(bytes)?;
            let lbl = if sheets > 0 {
                format!("Excel · {sheets} sheet")
            } else {
                "Excel (.xlsx)".to_string()
            };
            (text, lbl, Some(sheets))
        }
        AttachmentKind::Pptx => {
            let (text, slides) = extract_pptx_text(bytes)?;
            let lbl = if slides > 0 {
                format!("PowerPoint · {slides} slide")
            } else {
                "PowerPoint (.pptx)".to_string()
            };
            (text, lbl, Some(slides))
        }
        AttachmentKind::Text => {
            let sample_len = bytes.len().min(8192);
            if bytes[..sample_len].contains(&0) {
                return Err(DomainError::Validation(format!(
                    "Tệp “{file_name}” chứa dữ liệu nhị phân, không thể đọc dạng văn bản."
                )));
            }
            let text = String::from_utf8_lossy(bytes).into_owned();
            (text, "Văn bản".to_string(), None)
        }
        AttachmentKind::Image | AttachmentKind::Unsupported => unreachable!(),
    };

    if raw_text.trim().is_empty() {
        if kind == AttachmentKind::Pdf {
            return Err(DomainError::Validation(
                "PDF này không có lớp văn bản (có thể là file scan/ảnh) — hãy chụp ảnh trang cần hỏi rồi dán trực tiếp vào chat.".to_string(),
            ));
        }
        return Err(DomainError::Validation(
            "Tệp không có nội dung văn bản để đọc.".to_string(),
        ));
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
    })
}
