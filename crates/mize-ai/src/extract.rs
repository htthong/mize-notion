use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Cursor, Read};
use std::path::PathBuf;
use std::process::Command;

use calamine::{open_workbook_auto_from_rs, Data, Reader};
use image::{DynamicImage, GrayImage, ImageReader, RgbImage};
use lopdf::{Dictionary, Document, Object, ObjectId};
use quick_xml::events::Event;
use quick_xml::Reader as XmlReader;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;
use zip::ZipArchive;

use mize_domain::{CachedChatFileMeta, CachedDocumentPage, DomainError};

use crate::vision::{
    encode_dynamic_image_for_vision, prepare_vision_image, VISION_DOC_MAX_DIM,
    VISION_MAX_RAW_BYTES, VISION_MIN_EMBEDDED_DIM,
};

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
    extract_file_bytes_with_options(file_name, mime_type, bytes, ExtractOptions::default())
}

fn supported_embedded_image_mime(path: &str) -> Option<&'static str> {
    match lower_ext(path).as_str() {
        ".png" => Some("image/png"),
        ".jpg" | ".jpeg" => Some("image/jpeg"),
        ".webp" => Some("image/webp"),
        ".gif" => Some("image/gif"),
        _ => None,
    }
}

fn zip_entry_basename(path: &str) -> String {
    path.rsplit(['/', '\\'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("image.png")
        .to_string()
}

fn parse_pptx_slide_media_map<R: Read + std::io::Seek>(
    zip: &mut ZipArchive<R>,
) -> HashMap<String, usize> {
    let mut rel_files: Vec<(usize, String)> = (0..zip.len())
        .filter_map(|i| zip.by_index(i).ok().map(|f| f.name().to_string()))
        .filter_map(|name| {
            let num_str = name
                .strip_prefix("ppt/slides/_rels/slide")?
                .strip_suffix(".xml.rels")?;
            let n = num_str.parse::<usize>().ok()?;
            Some((n, name))
        })
        .collect();
    rel_files.sort_by_key(|(n, _)| *n);

    let mut media_to_slide: HashMap<String, usize> = HashMap::new();
    for (slide_num, rel_path) in rel_files {
        let mut xml = String::new();
        let Ok(mut f) = zip.by_name(&rel_path) else {
            continue;
        };
        if f.read_to_string(&mut xml).is_err() {
            continue;
        }
        let mut reader = XmlReader::from_str(&xml);
        let mut buf = Vec::new();
        loop {
            match reader.read_event_into(&mut buf) {
                Ok(Event::Start(e)) | Ok(Event::Empty(e)) => {
                    if e.local_name().as_ref() == b"Relationship" {
                        for attr in e.attributes().flatten() {
                            if attr.key.local_name().as_ref() == b"Target" {
                                if let Ok(raw_target) = attr.unescape_value() {
                                    let norm = raw_target.replace('\\', "/");
                                    let clean = norm.trim_start_matches('/');
                                    let resolved = if let Some(rest) = clean.strip_prefix("../media/")
                                    {
                                        format!("ppt/media/{rest}")
                                    } else if let Some(rest) = clean.strip_prefix("media/") {
                                        format!("ppt/{rest}")
                                    } else {
                                        clean.to_string()
                                    };
                                    if resolved.starts_with("ppt/media/") {
                                        media_to_slide.entry(resolved).or_insert(slide_num);
                                    }
                                }
                            }
                        }
                    }
                }
                Ok(Event::Eof) | Err(_) => break,
                _ => {}
            }
            buf.clear();
        }
    }
    media_to_slide
}

fn check_image_header_min_size(raw: &[u8]) -> Option<(u32, u32)> {
    let reader = ImageReader::new(Cursor::new(raw))
        .with_guessed_format()
        .ok()?;
    reader.into_dimensions().ok()
}

fn extract_office_images(
    bytes: &[u8],
    kind: AttachmentKind,
    max_images: usize,
) -> (Vec<ExtractedImage>, usize) {
    let prefix = match kind {
        AttachmentKind::Docx => "word/media/",
        AttachmentKind::Pptx => "ppt/media/",
        AttachmentKind::Xlsx => "xl/media/",
        _ => return (Vec::new(), 0),
    };
    let Ok(mut zip) = ZipArchive::new(Cursor::new(bytes)) else {
        return (Vec::new(), 0);
    };

    let slide_map = if kind == AttachmentKind::Pptx {
        parse_pptx_slide_media_map(&mut zip)
    } else {
        HashMap::new()
    };

    let mut entries: Vec<(usize, String, &'static str)> = (0..zip.len())
        .filter_map(|i| zip.by_index(i).ok().map(|f| f.name().to_string()))
        .filter(|name| name.starts_with(prefix))
        .filter_map(|name| {
            let mime = supported_embedded_image_mime(&name)?;
            let order = slide_map.get(&name).copied().unwrap_or(usize::MAX);
            Some((order, name, mime))
        })
        .collect();

    entries.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

    let mut images = Vec::new();
    let mut total_found = 0usize;

    for (slide_ord, entry_name, mime) in entries {
        let mut raw = Vec::new();
        {
            let Ok(mut f) = zip.by_name(&entry_name) else {
                continue;
            };
            if f.size() > VISION_MAX_RAW_BYTES as u64 {
                continue;
            }
            if f.read_to_end(&mut raw).is_err() {
                continue;
            }
        }
        if raw.len() < 64 || raw.len() > VISION_MAX_RAW_BYTES {
            continue;
        }

        if images.len() < max_images {
            let Ok(prepared) = prepare_vision_image(&raw, Some(mime), VISION_DOC_MAX_DIM) else {
                continue;
            };
            if prepared.width < VISION_MIN_EMBEDDED_DIM
                || prepared.height < VISION_MIN_EMBEDDED_DIM
            {
                continue;
            }
            total_found += 1;
            let source_label = match kind {
                AttachmentKind::Pptx if slide_ord != usize::MAX => {
                    Some(format!("Slide {slide_ord}"))
                }
                AttachmentKind::Pptx => Some("PowerPoint".to_string()),
                AttachmentKind::Docx => Some("Word".to_string()),
                AttachmentKind::Xlsx => Some("Excel".to_string()),
                _ => None,
            };
            images.push(ExtractedImage {
                name: zip_entry_basename(&entry_name),
                mime: prepared.mime,
                data_url: prepared.data_url,
                width: prepared.width,
                height: prepared.height,
                size_bytes: prepared.encoded_bytes,
                source_label,
            });
        } else if let Some((w, h)) = check_image_header_min_size(&raw) {
            if w >= VISION_MIN_EMBEDDED_DIM && h >= VISION_MIN_EMBEDDED_DIM {
                total_found += 1;
            }
        }
    }

    (images, total_found)
}

#[derive(Debug, Clone, Copy)]
enum PdfColorChannels {
    Gray,
    Rgb,
    Cmyk,
}

fn pdf_resolve_dict<'a>(doc: &'a Document, obj: &'a Object) -> Option<&'a Dictionary> {
    match obj {
        Object::Dictionary(d) => Some(d),
        Object::Reference(id) => doc.get_dictionary(*id).ok(),
        _ => None,
    }
}

fn pdf_resolve_int(doc: &Document, obj: Result<&Object, lopdf::Error>) -> Option<i64> {
    let Ok(val) = obj else {
        return None;
    };
    let resolved = match val {
        Object::Reference(id) => doc.get_object(*id).ok()?,
        other => other,
    };
    match resolved {
        Object::Integer(n) => Some(*n),
        Object::Real(r) => Some(*r as i64),
        _ => None,
    }
}

fn pdf_stream_filters(doc: &Document, dict: &Dictionary) -> Option<Vec<Vec<u8>>> {
    let Ok(obj) = dict.get(b"Filter") else {
        return Some(Vec::new());
    };
    let resolved = match obj {
        Object::Reference(id) => doc.get_object(*id).ok()?,
        other => other,
    };
    match resolved {
        Object::Name(n) => Some(vec![n.clone()]),
        Object::Array(arr) => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                let item_res = match item {
                    Object::Reference(id) => doc.get_object(*id).ok()?,
                    other => other,
                };
                if let Object::Name(n) = item_res {
                    out.push(n.clone());
                } else {
                    return None;
                }
            }
            Some(out)
        }
        _ => None,
    }
}

fn pdf_resolve_color_channels(doc: &Document, dict: &Dictionary) -> Option<PdfColorChannels> {
    let Ok(cs_obj) = dict.get(b"ColorSpace") else {
        return None;
    };
    let resolved = match cs_obj {
        Object::Reference(id) => doc.get_object(*id).ok()?,
        other => other,
    };
    match resolved {
        Object::Name(n) => match n.as_slice() {
            b"DeviceGray" | b"CalGray" | b"G" => Some(PdfColorChannels::Gray),
            b"DeviceRGB" | b"CalRGB" | b"RGB" => Some(PdfColorChannels::Rgb),
            b"DeviceCMYK" | b"CMYK" => Some(PdfColorChannels::Cmyk),
            _ => None,
        },
        Object::Array(arr) if !arr.is_empty() => {
            let first = match &arr[0] {
                Object::Reference(id) => doc.get_object(*id).ok()?,
                other => other,
            };
            if let Object::Name(name) = first {
                match name.as_slice() {
                    b"DeviceGray" | b"CalGray" => return Some(PdfColorChannels::Gray),
                    b"DeviceRGB" | b"CalRGB" => return Some(PdfColorChannels::Rgb),
                    b"DeviceCMYK" => return Some(PdfColorChannels::Cmyk),
                    b"ICCBased" if arr.len() >= 2 => {
                        if let Object::Reference(stream_id) = &arr[1] {
                            if let Ok(stream) = doc.get_object(*stream_id).and_then(Object::as_stream)
                            {
                                return match pdf_resolve_int(doc, stream.dict.get(b"N")) {
                                    Some(1) => Some(PdfColorChannels::Gray),
                                    Some(3) => Some(PdfColorChannels::Rgb),
                                    Some(4) => Some(PdfColorChannels::Cmyk),
                                    _ => None,
                                };
                            }
                        }
                    }
                    _ => {}
                }
            }
            None
        }
        _ => None,
    }
}

fn decode_pdf_raw_image(
    width: u32,
    height: u32,
    channels: PdfColorChannels,
    pixels: &[u8],
) -> Option<DynamicImage> {
    let px_count = (width as usize).checked_mul(height as usize)?;
    match channels {
        PdfColorChannels::Gray => {
            if pixels.len() < px_count {
                return None;
            }
            let img = GrayImage::from_raw(width, height, pixels[..px_count].to_vec())?;
            Some(DynamicImage::ImageLuma8(img))
        }
        PdfColorChannels::Rgb => {
            let need = px_count.checked_mul(3)?;
            if pixels.len() < need {
                return None;
            }
            let img = RgbImage::from_raw(width, height, pixels[..need].to_vec())?;
            Some(DynamicImage::ImageRgb8(img))
        }
        PdfColorChannels::Cmyk => {
            let need = px_count.checked_mul(4)?;
            if pixels.len() < need {
                return None;
            }
            let mut rgb_bytes = Vec::with_capacity(px_count * 3);
            for &[c, m, y, k] in pixels[..need].as_chunks::<4>().0 {
                let c = c as u16;
                let m = m as u16;
                let y = y as u16;
                let k = k as u16;
                let r = ((255 - c) * (255 - k) / 255) as u8;
                let g = ((255 - m) * (255 - k) / 255) as u8;
                let b = ((255 - y) * (255 - k) / 255) as u8;
                rgb_bytes.push(r);
                rgb_bytes.push(g);
                rgb_bytes.push(b);
            }
            let img = RgbImage::from_raw(width, height, rgb_bytes)?;
            Some(DynamicImage::ImageRgb8(img))
        }
    }
}

struct PdfImageCollector<'a> {
    doc: &'a Document,
    max_images: usize,
    seen_ids: HashSet<ObjectId>,
    images: Vec<ExtractedImage>,
    total_found: usize,
}

impl<'a> PdfImageCollector<'a> {
    fn new(doc: &'a Document, max_images: usize) -> Self {
        Self {
            doc,
            max_images,
            seen_ids: HashSet::new(),
            images: Vec::new(),
            total_found: 0,
        }
    }

    fn collect_from_resources(&mut self, res_dict: &Dictionary, page_num: u32, depth: usize) {
        let Ok(xobj_obj) = res_dict.get(b"XObject") else {
            return;
        };
        let Some(xobj_dict) = pdf_resolve_dict(self.doc, xobj_obj) else {
            return;
        };

        for (_, val) in xobj_dict.iter() {
            let Object::Reference(obj_id) = val else {
                continue;
            };
            if !self.seen_ids.insert(*obj_id) {
                continue;
            }
            let Ok(stream) = self.doc.get_object(*obj_id).and_then(Object::as_stream) else {
                continue;
            };
            let subtype = stream
                .dict
                .get(b"Subtype")
                .ok()
                .and_then(|o| o.as_name().ok());

            if subtype == Some(b"Form") {
                if depth < 3 {
                    if let Ok(nested_res) = stream.dict.get(b"Resources") {
                        if let Some(nested_dict) = pdf_resolve_dict(self.doc, nested_res) {
                            self.collect_from_resources(nested_dict, page_num, depth + 1);
                        }
                    }
                }
                continue;
            }

            if subtype != Some(b"Image") {
                continue;
            }
            if matches!(stream.dict.get(b"ImageMask"), Ok(Object::Boolean(true))) {
                continue;
            }

            let Some(w_i64) = pdf_resolve_int(self.doc, stream.dict.get(b"Width")) else {
                continue;
            };
            let Some(h_i64) = pdf_resolve_int(self.doc, stream.dict.get(b"Height")) else {
                continue;
            };
            if w_i64 < VISION_MIN_EMBEDDED_DIM as i64
                || h_i64 < VISION_MIN_EMBEDDED_DIM as i64
                || w_i64 > 16384
                || h_i64 > 16384
            {
                continue;
            }
            let width = w_i64 as u32;
            let height = h_i64 as u32;

            let Some(filters) = pdf_stream_filters(self.doc, &stream.dict) else {
                continue;
            };

            if filters.len() == 1 && filters[0] == b"DCTDecode" {
                if stream.content.len() < 64 || stream.content.len() > VISION_MAX_RAW_BYTES {
                    continue;
                }
                if self.images.len() < self.max_images {
                    if let Ok(prepared) = prepare_vision_image(
                        &stream.content,
                        Some("image/jpeg"),
                        VISION_DOC_MAX_DIM,
                    ) {
                        if prepared.width >= VISION_MIN_EMBEDDED_DIM
                            && prepared.height >= VISION_MIN_EMBEDDED_DIM
                        {
                            self.total_found += 1;
                            let idx = self.images.len() + 1;
                            self.images.push(ExtractedImage {
                                name: format!("page-{page_num}-img-{idx}.jpg"),
                                mime: prepared.mime,
                                data_url: prepared.data_url,
                                width: prepared.width,
                                height: prepared.height,
                                size_bytes: prepared.encoded_bytes,
                                source_label: Some(format!("Trang {page_num}")),
                            });
                        }
                    }
                } else {
                    self.total_found += 1;
                }
                continue;
            }

            let supported_raw_filters = filters.iter().all(|f| {
                matches!(
                    f.as_slice(),
                    b"FlateDecode" | b"LZWDecode" | b"ASCIIHexDecode" | b"ASCII85Decode"
                )
            });
            if !supported_raw_filters {
                continue;
            }
            let bpc = pdf_resolve_int(self.doc, stream.dict.get(b"BitsPerComponent")).unwrap_or(8);
            if bpc != 8 {
                continue;
            }
            let Some(channels) = pdf_resolve_color_channels(self.doc, &stream.dict) else {
                continue;
            };

            if self.images.len() >= self.max_images {
                self.total_found += 1;
                continue;
            }

            let pixels = if filters.is_empty() {
                stream.content.clone()
            } else {
                let Ok(dec) = stream.decompressed_content() else {
                    continue;
                };
                dec
            };
            let raw_len = pixels.len();
            let Some(dyn_img) = decode_pdf_raw_image(width, height, channels, &pixels) else {
                continue;
            };
            if let Ok(prepared) =
                encode_dynamic_image_for_vision(&dyn_img, VISION_DOC_MAX_DIM, raw_len)
            {
                self.total_found += 1;
                let idx = self.images.len() + 1;
                self.images.push(ExtractedImage {
                    name: format!("page-{page_num}-img-{idx}.jpg"),
                    mime: prepared.mime,
                    data_url: prepared.data_url,
                    width: prepared.width,
                    height: prepared.height,
                    size_bytes: prepared.encoded_bytes,
                    source_label: Some(format!("Trang {page_num}")),
                });
            }
        }
    }
}

struct TempDirGuard(PathBuf);

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn configure_headless_command(cmd: &mut Command) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(target_os = "windows"))]
    let _ = cmd;
}

fn render_pdf_pages_via_cli(bytes: &[u8], max_images: usize) -> Vec<ExtractedImage> {
    let tmp_dir = std::env::temp_dir().join(format!("mize-pdf-render-{}", Uuid::new_v4()));
    if fs::create_dir_all(&tmp_dir).is_err() {
        return Vec::new();
    }
    let _guard = TempDirGuard(tmp_dir.clone());
    let pdf_path = tmp_dir.join("input.pdf");
    if fs::write(&pdf_path, bytes).is_err() {
        return Vec::new();
    }

    let max_arg = max_images.clamp(1, 8);
    let mut pdftoppm = Command::new("pdftoppm");
    configure_headless_command(&mut pdftoppm);
    let prefix = tmp_dir.join("page");
    let _ = pdftoppm
        .args([
            "-png",
            "-r",
            "144",
            "-f",
            "1",
            "-l",
            &max_arg.to_string(),
        ])
        .arg(&pdf_path)
        .arg(&prefix)
        .output();

    let mut png_files: Vec<PathBuf> = fs::read_dir(&tmp_dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.extension()
                .and_then(|s| s.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("png"))
        })
        .collect();

    if png_files.is_empty() {
        let mut mutool = Command::new("mutool");
        configure_headless_command(&mut mutool);
        let out_pattern = tmp_dir.join("page-%03d.png");
        let _ = mutool
            .arg("draw")
            .arg("-F")
            .arg("png")
            .arg("-r")
            .arg("144")
            .arg("-o")
            .arg(&out_pattern)
            .arg(&pdf_path)
            .arg(format!("1-{max_arg}"))
            .output();

        png_files = fs::read_dir(&tmp_dir)
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.extension()
                    .and_then(|s| s.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("png"))
            })
            .collect();
    }

    png_files.sort();
    let mut out = Vec::new();
    for (idx, path) in png_files.into_iter().take(max_images).enumerate() {
        let Ok(raw) = fs::read(&path) else {
            continue;
        };
        let Ok(prepared) = prepare_vision_image(&raw, Some("image/png"), VISION_DOC_MAX_DIM) else {
            continue;
        };
        let page_num = idx + 1;
        out.push(ExtractedImage {
            name: format!("page-{page_num}.jpg"),
            mime: prepared.mime,
            data_url: prepared.data_url,
            width: prepared.width,
            height: prepared.height,
            size_bytes: prepared.encoded_bytes,
            source_label: Some(format!("Trang {page_num}")),
        });
    }
    out
}

fn extract_pdf_details(
    bytes: &[u8],
    extract_images: bool,
    max_images: usize,
) -> (Option<usize>, Vec<ExtractedImage>, usize) {
    let parsed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let Ok(doc) = Document::load_mem(bytes) else {
            return (None, Vec::new(), 0);
        };
        let pages = doc.get_pages();
        let page_count = (!pages.is_empty()).then_some(pages.len());
        if !extract_images {
            return (page_count, Vec::new(), 0);
        }

        let mut collector = PdfImageCollector::new(&doc, max_images);

        for (page_num, page_id) in pages {
            let Ok((direct_opt, ref_ids)) = doc.get_page_resources(page_id) else {
                continue;
            };
            if let Some(dict) = direct_opt {
                collector.collect_from_resources(dict, page_num, 0);
            }
            for res_id in ref_ids {
                if let Ok(dict) = doc.get_dictionary(res_id) {
                    collector.collect_from_resources(dict, page_num, 0);
                }
            }
        }

        (page_count, collector.images, collector.total_found)
    }))
    .unwrap_or((None, Vec::new(), 0));

    let (page_count, mut images, mut total_found) = parsed;
    if extract_images && images.is_empty() {
        let rendered = render_pdf_pages_via_cli(bytes, max_images);
        if !rendered.is_empty() {
            total_found = rendered.len();
            images = rendered;
        }
    }
    (page_count, images, total_found)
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
            let text_res = extract_pdf_text(bytes);
            let need_images = options.extract_images
                || text_res.as_ref().map(|t| t.trim().is_empty()).unwrap_or(true);
            let (pages_opt, pdf_images, pdf_total) =
                extract_pdf_details(bytes, need_images, max_images);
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
            let text = extract_docx_text(bytes)?;
            let (imgs, total) = if options.extract_images {
                extract_office_images(bytes, AttachmentKind::Docx, max_images)
            } else {
                (Vec::new(), 0)
            };
            (text, "Word (.docx)".to_string(), None, imgs, total)
        }
        AttachmentKind::Xlsx => {
            let (text, sheets) = extract_xlsx_text(bytes)?;
            let (imgs, total) = if options.extract_images {
                extract_office_images(bytes, AttachmentKind::Xlsx, max_images)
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
            let (text, slides) = extract_pptx_text(bytes)?;
            let (imgs, total) = if options.extract_images {
                extract_office_images(bytes, AttachmentKind::Pptx, max_images)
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

fn extract_pptx_pages_list(bytes: &[u8]) -> Result<Vec<CachedDocumentPage>, DomainError> {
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

    let mut out = Vec::with_capacity(slide_names.len());
    for (idx, name) in slide_names.iter().enumerate() {
        let mut xml = String::new();
        let text = if let Ok(mut f) = zip.by_name(name) {
            if f.read_to_string(&mut xml).is_ok() {
                extract_xml_paragraphs(&xml)?.join("\n")
            } else {
                String::new()
            }
        } else {
            String::new()
        };
        out.push(CachedDocumentPage {
            page: idx + 1,
            label: format!("Slide {}", idx + 1),
            text,
        });
    }
    Ok(out)
}

fn extract_xlsx_pages_list(bytes: &[u8]) -> Result<Vec<CachedDocumentPage>, DomainError> {
    let mut workbook = open_workbook_auto_from_rs(Cursor::new(bytes))
        .map_err(|e| DomainError::Validation(format!("Không mở được tệp Excel (.xlsx): {e}")))?;
    let sheet_names = workbook.sheet_names().to_vec();
    let mut out = Vec::with_capacity(sheet_names.len());

    for (idx, name) in sheet_names.into_iter().enumerate() {
        let mut lines = Vec::new();
        if let Ok(range) = workbook.worksheet_range(&name) {
            for row in range.rows() {
                let mut cells: Vec<String> = row.iter().map(cell_to_string).collect();
                while cells.last().is_some_and(String::is_empty) {
                    cells.pop();
                }
                if cells.iter().any(|c| !c.is_empty()) {
                    lines.push(cells.join("\t"));
                }
            }
        }
        out.push(CachedDocumentPage {
            page: idx + 1,
            label: format!("Sheet: {name}"),
            text: lines.join("\n"),
        });
    }
    Ok(out)
}

fn extract_pdf_pages_fallback(bytes: &[u8]) -> Result<(Vec<CachedDocumentPage>, bool), DomainError> {
    let parsed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let doc = Document::load_mem(bytes)
            .map_err(|e| DomainError::Validation(format!("Không đọc được PDF: {e}")))?;
        let page_map = doc.get_pages();
        if page_map.is_empty() {
            return Err(DomainError::Validation(
                "Tệp PDF không có trang nào.".to_string(),
            ));
        }
        let mut pages = Vec::with_capacity(page_map.len());
        for (page_num, _) in page_map {
            let page_text = doc
                .extract_text(&[page_num])
                .unwrap_or_default()
                .replace("\r\n", "\n")
                .trim()
                .to_string();
            pages.push(CachedDocumentPage {
                page: page_num as usize,
                label: format!("Trang {page_num}"),
                text: page_text,
            });
        }
        Ok(pages)
    }));

    let mut pages = match parsed {
        Ok(res) => res?,
        Err(_) => {
            return Err(DomainError::Validation(
                "Không thể phân tích cấu trúc tệp PDF này.".to_string(),
            ))
        }
    };

    let non_ws_chars: usize = pages
        .iter()
        .map(|p| p.text.chars().filter(|c| !c.is_whitespace()).count())
        .sum();

    if non_ws_chars < 40 && pages.len() == 1 {
        if let Ok(full_text) = extract_pdf_text(bytes) {
            let trimmed = full_text.trim();
            if trimmed.chars().filter(|c| !c.is_whitespace()).count() >= 40 {
                pages[0].text = trimmed.to_string();
                return Ok((pages, false));
            }
        }
    }

    Ok((pages, non_ws_chars < 40))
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
            let (pages, is_scanned) = extract_pdf_pages_fallback(bytes)?;
            Ok((kind, pages, is_scanned))
        }
        AttachmentKind::Pptx => {
            let pages = extract_pptx_pages_list(bytes)?;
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
            let pages = extract_xlsx_pages_list(bytes)?;
            if pages.iter().all(|p| p.text.trim().is_empty()) {
                return Err(DomainError::Validation(
                    "Tệp Excel không có nội dung dữ liệu.".to_string(),
                ));
            }
            Ok((kind, pages, false))
        }
        AttachmentKind::Docx => {
            let text = extract_docx_text(bytes)?;
            let mut pages = split_text_into_pages(&text, "Phần");
            let mut is_scanned = false;
            if pages.is_empty() {
                let (imgs, _) = extract_office_images(bytes, AttachmentKind::Docx, 1);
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

struct OfficeMediaEntry {
    file_name: String,
    mime: String,
    source_label: Option<String>,
    width: u32,
    height: u32,
    raw_bytes: Vec<u8>,
}

fn collect_office_media_entries(bytes: &[u8], kind: AttachmentKind) -> Vec<OfficeMediaEntry> {
    let prefix = match kind {
        AttachmentKind::Docx => "word/media/",
        AttachmentKind::Pptx => "ppt/media/",
        AttachmentKind::Xlsx => "xl/media/",
        _ => return Vec::new(),
    };
    let Ok(mut zip) = ZipArchive::new(Cursor::new(bytes)) else {
        return Vec::new();
    };
    let slide_map = if kind == AttachmentKind::Pptx {
        parse_pptx_slide_media_map(&mut zip)
    } else {
        HashMap::new()
    };

    let mut entries: Vec<(usize, String, &'static str)> = (0..zip.len())
        .filter_map(|i| zip.by_index(i).ok().map(|f| f.name().to_string()))
        .filter(|name| name.starts_with(prefix))
        .filter_map(|name| {
            let mime = supported_embedded_image_mime(&name)?;
            let order = slide_map.get(&name).copied().unwrap_or(usize::MAX);
            Some((order, name, mime))
        })
        .collect();
    entries.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

    let mut out = Vec::new();
    for (slide_ord, entry_name, mime) in entries {
        let mut raw = Vec::new();
        {
            let Ok(mut f) = zip.by_name(&entry_name) else {
                continue;
            };
            if f.size() > VISION_MAX_RAW_BYTES as u64 {
                continue;
            }
            if f.read_to_end(&mut raw).is_err() {
                continue;
            }
        }
        if raw.len() < 64 || raw.len() > VISION_MAX_RAW_BYTES {
            continue;
        }
        let Some((w, h)) = check_image_header_min_size(&raw) else {
            continue;
        };
        if w < VISION_MIN_EMBEDDED_DIM || h < VISION_MIN_EMBEDDED_DIM {
            continue;
        }
        let source_label = match kind {
            AttachmentKind::Pptx if slide_ord != usize::MAX => Some(format!("Slide {slide_ord}")),
            AttachmentKind::Pptx => Some("PowerPoint".to_string()),
            AttachmentKind::Docx => Some("Word".to_string()),
            AttachmentKind::Xlsx => Some("Excel".to_string()),
            _ => None,
        };
        out.push(OfficeMediaEntry {
            file_name: zip_entry_basename(&entry_name),
            mime: mime.to_string(),
            source_label,
            width: w,
            height: h,
            raw_bytes: raw,
        });
    }
    out
}

pub fn list_office_images_summary(bytes: &[u8], kind: AttachmentKind) -> Vec<Value> {
    collect_office_media_entries(bytes, kind)
        .into_iter()
        .enumerate()
        .map(|(i, e)| {
            json!({
                "index": i + 1,
                "name": e.file_name,
                "mime": e.mime,
                "width": e.width,
                "height": e.height,
                "sourceLabel": e.source_label,
            })
        })
        .collect()
}

pub fn extract_office_image_by_index(
    bytes: &[u8],
    kind: AttachmentKind,
    index_1based: usize,
) -> Option<(String, String, Vec<u8>)> {
    if index_1based == 0 {
        return None;
    }
    let entry = collect_office_media_entries(bytes, kind)
        .into_iter()
        .nth(index_1based - 1)?;
    Some((entry.file_name, entry.mime, entry.raw_bytes))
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
