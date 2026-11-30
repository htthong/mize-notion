use std::borrow::Cow;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, ExtendedColorType, ImageFormat, Rgb, RgbImage};
use serde::{Deserialize, Serialize};

use mize_domain::DomainError;

pub const VISION_MAX_DIM: u32 = 1536;
pub const VISION_DOC_MAX_DIM: u32 = 1280;
pub const VISION_PASSTHROUGH_BYTES: usize = 300 * 1024;
pub const VISION_MAX_RAW_BYTES: usize = 20 * 1024 * 1024;
pub const VISION_MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
pub const VISION_MIN_EMBEDDED_DIM: u32 = 32;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedVisionImage {
    pub mime: String,
    pub data_url: String,
    pub width: u32,
    pub height: u32,
    pub original_bytes: usize,
    pub encoded_bytes: usize,
    pub resized: bool,
}

fn mime_for_image_format(fmt: ImageFormat) -> Option<&'static str> {
    match fmt {
        ImageFormat::Png => Some("image/png"),
        ImageFormat::Jpeg => Some("image/jpeg"),
        ImageFormat::WebP => Some("image/webp"),
        ImageFormat::Gif => Some("image/gif"),
        _ => None,
    }
}

fn normalize_supported_mime(hint_mime: Option<&str>) -> Option<&'static str> {
    let raw = hint_mime?.split(';').next()?.trim().to_ascii_lowercase();
    match raw.as_str() {
        "image/png" => Some("image/png"),
        "image/jpeg" | "image/jpg" => Some("image/jpeg"),
        "image/webp" => Some("image/webp"),
        "image/gif" => Some("image/gif"),
        _ => None,
    }
}

fn flatten_to_rgb(img: &DynamicImage) -> RgbImage {
    if matches!(img, DynamicImage::ImageRgb8(_) | DynamicImage::ImageLuma8(_)) {
        return img.to_rgb8();
    }
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    let mut rgb = RgbImage::new(w, h);
    for (x, y, px) in rgba.enumerate_pixels() {
        let a = px[3] as u16;
        if a == 255 {
            rgb.put_pixel(x, y, Rgb([px[0], px[1], px[2]]));
        } else if a == 0 {
            rgb.put_pixel(x, y, Rgb([255, 255, 255]));
        } else {
            let inv = 255 - a;
            let r = ((px[0] as u16 * a + 255 * inv + 127) / 255) as u8;
            let g = ((px[1] as u16 * a + 255 * inv + 127) / 255) as u8;
            let b = ((px[2] as u16 * a + 255 * inv + 127) / 255) as u8;
            rgb.put_pixel(x, y, Rgb([r, g, b]));
        }
    }
    rgb
}

fn encode_jpeg(rgb: &RgbImage, quality: u8) -> Result<Vec<u8>, DomainError> {
    let mut buf = Vec::new();
    JpegEncoder::new_with_quality(&mut buf, quality)
        .encode(
            rgb.as_raw(),
            rgb.width(),
            rgb.height(),
            ExtendedColorType::Rgb8,
        )
        .map_err(|e| DomainError::Validation(format!("Không nén được ảnh sang JPEG: {e}")))?;
    Ok(buf)
}

pub fn encode_dynamic_image_for_vision(
    img: &DynamicImage,
    max_dim: u32,
    original_bytes: usize,
) -> Result<PreparedVisionImage, DomainError> {
    let max_dim = max_dim.max(64);
    let (src_w, src_h) = (img.width(), img.height());
    if src_w == 0 || src_h == 0 {
        return Err(DomainError::Validation(
            "Ảnh không có kích thước hợp lệ.".to_string(),
        ));
    }

    let mut resized = src_w > max_dim || src_h > max_dim;
    let working: Cow<'_, DynamicImage> = if resized {
        Cow::Owned(img.resize(max_dim, max_dim, FilterType::Triangle))
    } else {
        Cow::Borrowed(img)
    };

    let rgb = flatten_to_rgb(&working);
    let mut out_w = rgb.width();
    let mut out_h = rgb.height();
    let mut buf = encode_jpeg(&rgb, 82)?;

    if buf.len() > VISION_MAX_OUTPUT_BYTES {
        let retry_dim = max_dim.min(1024);
        let retry_img: Cow<'_, DynamicImage> = if out_w > retry_dim || out_h > retry_dim {
            resized = true;
            Cow::Owned(working.resize(retry_dim, retry_dim, FilterType::Triangle))
        } else {
            Cow::Borrowed(working.as_ref())
        };
        let retry_rgb = flatten_to_rgb(&retry_img);
        out_w = retry_rgb.width();
        out_h = retry_rgb.height();
        buf = encode_jpeg(&retry_rgb, 72)?;
    }

    if buf.len() > VISION_MAX_OUTPUT_BYTES {
        return Err(DomainError::Validation(
            "Ảnh quá lớn sau khi nén để gửi AI.".to_string(),
        ));
    }

    let encoded_bytes = buf.len();
    let data_url = format!("data:image/jpeg;base64,{}", BASE64.encode(&buf));
    Ok(PreparedVisionImage {
        mime: "image/jpeg".to_string(),
        data_url,
        width: out_w,
        height: out_h,
        original_bytes,
        encoded_bytes,
        resized,
    })
}

pub fn prepare_vision_image(
    bytes: &[u8],
    hint_mime: Option<&str>,
    max_dim: u32,
) -> Result<PreparedVisionImage, DomainError> {
    if bytes.is_empty() {
        return Err(DomainError::Validation("Dữ liệu ảnh trống.".to_string()));
    }
    if bytes.len() > VISION_MAX_RAW_BYTES {
        return Err(DomainError::MediaTooLarge {
            size_bytes: bytes.len(),
            max_bytes: VISION_MAX_RAW_BYTES,
        });
    }

    let guessed = image::guess_format(bytes).ok();
    let img = match guessed {
        Some(fmt) => image::load_from_memory_with_format(bytes, fmt)
            .or_else(|_| image::load_from_memory(bytes)),
        None => image::load_from_memory(bytes),
    }
    .map_err(|e| DomainError::Validation(format!("Không giải mã được ảnh: {e}")))?;

    let (w, h) = (img.width(), img.height());
    if w == 0 || h == 0 {
        return Err(DomainError::Validation(
            "Ảnh không có kích thước hợp lệ.".to_string(),
        ));
    }

    let max_dim = max_dim.max(64);
    let passthrough_mime = guessed
        .and_then(mime_for_image_format)
        .or_else(|| normalize_supported_mime(hint_mime));
    if let Some(mime) = passthrough_mime {
        if w <= max_dim && h <= max_dim && bytes.len() <= VISION_PASSTHROUGH_BYTES {
            return Ok(PreparedVisionImage {
                mime: mime.to_string(),
                data_url: format!("data:{mime};base64,{}", BASE64.encode(bytes)),
                width: w,
                height: h,
                original_bytes: bytes.len(),
                encoded_bytes: bytes.len(),
                resized: false,
            });
        }
    }

    encode_dynamic_image_for_vision(&img, max_dim, bytes.len())
}

pub fn optimize_image_data_url(data_url: &str) -> String {
    let trimmed = data_url.trim();
    let Some((header, body)) = trimmed.split_once(',') else {
        return data_url.to_string();
    };
    let lower_header = header.to_ascii_lowercase();
    if !lower_header.starts_with("data:image/") || !lower_header.contains(";base64") {
        return data_url.to_string();
    }

    let mime_part = header
        .strip_prefix("data:")
        .or_else(|| header.strip_prefix("DATA:"))
        .and_then(|s| s.split(';').next());
    let estimated_bytes = (body.len() * 3) / 4;
    if estimated_bytes <= VISION_PASSTHROUGH_BYTES {
        return data_url.to_string();
    }

    let cleaned_b64: String = body.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    let Ok(bytes) = BASE64.decode(&cleaned_b64) else {
        return data_url.to_string();
    };
    match prepare_vision_image(&bytes, mime_part, VISION_MAX_DIM) {
        Ok(prepared) => prepared.data_url,
        Err(_) => data_url.to_string(),
    }
}
