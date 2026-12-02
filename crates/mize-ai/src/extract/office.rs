use std::collections::HashMap;
use std::io::{Cursor, Read};

use calamine::{open_workbook_auto_from_rs, Data, Reader};
use quick_xml::events::Event;
use quick_xml::Reader as XmlReader;
use serde_json::{json, Value};
use zip::ZipArchive;

use mize_domain::{CachedDocumentPage, DomainError};

use crate::vision::{
    prepare_vision_image, VISION_DOC_MAX_DIM, VISION_MAX_RAW_BYTES, VISION_MIN_EMBEDDED_DIM,
};

use super::{
    check_image_header_min_size, supported_embedded_image_mime, zip_entry_basename, AttachmentKind,
    ExtractedImage,
};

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
            Ok(Event::Start(e)) => match e.local_name().as_ref() {
                b"p" => {
                    in_para = true;
                    cur_para.clear();
                }
                b"t" if in_para => in_text = true,
                b"tab" if in_para => cur_para.push('\t'),
                b"br" if in_para => cur_para.push('\n'),
                _ => {}
            },
            Ok(Event::Empty(e)) if in_para => match e.local_name().as_ref() {
                b"tab" => cur_para.push('\t'),
                b"br" => cur_para.push('\n'),
                _ => {}
            },
            Ok(Event::End(e)) => match e.local_name().as_ref() {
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
            },
            Ok(Event::Text(e)) if in_para && in_text => {
                if let Ok(t) = e.unescape() {
                    cur_para.push_str(&t);
                }
            }
            Ok(Event::CData(e)) if in_para && in_text => {
                if let Ok(t) = std::str::from_utf8(e.as_ref()) {
                    cur_para.push_str(t);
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
        let Ok(mut f) = zip.by_name(name) else {
            continue;
        };
        if f.read_to_string(&mut xml).is_err() {
            continue;
        }
        let paras = extract_xml_paragraphs(&xml)?;
        if !paras.is_empty() {
            sections.push(format!("### Slide {}\n{}", idx + 1, paras.join("\n")));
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
        let Ok(range) = workbook.worksheet_range(&name) else {
            continue;
        };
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
    Ok((sections.join("\n\n"), sheet_count))
}

fn resolve_pptx_media_target(raw_target: &str) -> Option<String> {
    let norm = raw_target.replace('\\', "/");
    let clean = norm.trim_start_matches('/');
    let resolved = if let Some(rest) = clean.strip_prefix("../media/") {
        format!("ppt/media/{rest}")
    } else if let Some(rest) = clean.strip_prefix("media/") {
        format!("ppt/{rest}")
    } else {
        clean.to_string()
    };
    resolved.starts_with("ppt/media/").then_some(resolved)
}

fn parse_slide_rels_xml(
    xml: &str,
    slide_num: usize,
    media_to_slide: &mut HashMap<String, usize>,
) {
    let mut reader = XmlReader::from_str(xml);
    let mut buf = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) | Ok(Event::Empty(e))
                if e.local_name().as_ref() == b"Relationship" =>
            {
                for attr in e.attributes().flatten() {
                    if attr.key.local_name().as_ref() != b"Target" {
                        continue;
                    }
                    let Ok(raw_target) = attr.unescape_value() else {
                        continue;
                    };
                    if let Some(resolved) = resolve_pptx_media_target(&raw_target) {
                        media_to_slide.entry(resolved).or_insert(slide_num);
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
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
        parse_slide_rels_xml(&xml, slide_num, &mut media_to_slide);
    }
    media_to_slide
}

pub(super) fn extract_office_images(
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

pub(super) fn extract_pptx_pages_list(bytes: &[u8]) -> Result<Vec<CachedDocumentPage>, DomainError> {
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

pub(super) fn extract_xlsx_pages_list(bytes: &[u8]) -> Result<Vec<CachedDocumentPage>, DomainError> {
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
