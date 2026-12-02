use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::process::Command;

use image::{DynamicImage, GrayImage, RgbImage};
use lopdf::{Dictionary, Document, Object, ObjectId};
use uuid::Uuid;

use mize_domain::{CachedDocumentPage, DomainError};

use crate::vision::{
    encode_dynamic_image_for_vision, prepare_vision_image, VISION_DOC_MAX_DIM,
    VISION_MAX_RAW_BYTES, VISION_MIN_EMBEDDED_DIM,
};

use super::ExtractedImage;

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

fn pdf_resolve_icc_channels(doc: &Document, stream_obj: &Object) -> Option<PdfColorChannels> {
    let Object::Reference(stream_id) = stream_obj else {
        return None;
    };
    let stream = doc.get_object(*stream_id).and_then(Object::as_stream).ok()?;
    match pdf_resolve_int(doc, stream.dict.get(b"N")) {
        Some(1) => Some(PdfColorChannels::Gray),
        Some(3) => Some(PdfColorChannels::Rgb),
        Some(4) => Some(PdfColorChannels::Cmyk),
        _ => None,
    }
}

fn pdf_resolve_color_channels(doc: &Document, dict: &Dictionary) -> Option<PdfColorChannels> {
    let cs_obj = dict.get(b"ColorSpace").ok()?;
    let resolved = match cs_obj {
        Object::Reference(id) => doc.get_object(*id).ok()?,
        other => other,
    };
    if let Object::Name(n) = resolved {
        return match n.as_slice() {
            b"DeviceGray" | b"CalGray" | b"G" => Some(PdfColorChannels::Gray),
            b"DeviceRGB" | b"CalRGB" | b"RGB" => Some(PdfColorChannels::Rgb),
            b"DeviceCMYK" | b"CMYK" => Some(PdfColorChannels::Cmyk),
            _ => None,
        };
    }
    let Object::Array(arr) = resolved else {
        return None;
    };
    let first = match arr.first()? {
        Object::Reference(id) => doc.get_object(*id).ok()?,
        other => other,
    };
    let Object::Name(name) = first else {
        return None;
    };
    match name.as_slice() {
        b"DeviceGray" | b"CalGray" => Some(PdfColorChannels::Gray),
        b"DeviceRGB" | b"CalRGB" => Some(PdfColorChannels::Rgb),
        b"DeviceCMYK" => Some(PdfColorChannels::Cmyk),
        b"ICCBased" => pdf_resolve_icc_channels(doc, arr.get(1)?),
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

pub(super) fn extract_pdf_details(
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

pub(super) fn extract_pdf_pages_fallback(
    bytes: &[u8],
) -> Result<(Vec<CachedDocumentPage>, bool), DomainError> {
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
