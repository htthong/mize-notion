use serde_json::{json, Value};
use uuid::Uuid;

use mize_domain::text::{fold_vi, make_snippet, slugify};
use mize_domain::{AiWorkspacePort, DocumentRenderRequest, MediaInput, NormalizedCrop};

use crate::extract::{extract_office_image_by_index, list_office_images_summary, AttachmentKind};
use crate::vision::{prepare_vision_image, VISION_MAX_DIM};

use super::{err_json, err_out, ok_out, req_str, ToolExecutionOutput, ToolInjectedImage};

const CACHE_MISS_MSG: &str =
    "Tệp không còn trong bộ nhớ đệm (cache) — hãy nhờ người dùng đính kèm lại tệp.";

pub(super) async fn exec_list_page_images(app: &dyn AiWorkspacePort, args: &Value) -> Value {
    let Some(page_id) = req_str(args, "pageId") else {
        return err_json("listPageImages: pageId is required");
    };
    match app.list_page_assets(page_id).await {
        Ok(assets) => {
            let images: Vec<_> = assets
                .into_iter()
                .filter(|a| a.mime.starts_with("image/"))
                .collect();
            json!({
                "pageId": page_id,
                "count": images.len(),
                "images": images,
            })
        }
        Err(e) => err_json(e.to_string()),
    }
}

pub(super) async fn exec_read_page_image(
    app: &dyn AiWorkspacePort,
    args: &Value,
) -> ToolExecutionOutput {
    let Some(page_id) = req_str(args, "pageId") else {
        return err_out("readPageImage: pageId is required");
    };
    let Some(asset_name) = req_str(args, "assetName") else {
        return err_out("readPageImage: assetName is required");
    };

    let asset = match app.read_page_asset(page_id, asset_name).await {
        Ok(Some(a)) => a,
        Ok(None) => return err_out(format!("image asset not found: {asset_name}")),
        Err(e) => return err_out(e.to_string()),
    };

    if !asset.mime.starts_with("image/") {
        return err_out(format!(
            "asset is not an image: {} ({})",
            asset.file_name, asset.mime
        ));
    }

    let file_name = asset.file_name.clone();
    let mime = asset.mime.clone();
    let bytes = asset.bytes;
    let prepared = match tokio::task::spawn_blocking(move || {
        prepare_vision_image(&bytes, Some(&mime), VISION_MAX_DIM)
    })
    .await
    {
        Ok(Ok(p)) => p,
        Ok(Err(e)) => return err_out(e.to_string()),
        Err(e) => return err_out(format!("Lỗi xử lý ảnh: {e}")),
    };

    ToolExecutionOutput {
        result: json!({
            "pageId": page_id,
            "fileName": file_name,
            "mime": prepared.mime,
            "width": prepared.width,
            "height": prepared.height,
            "encodedBytes": prepared.encoded_bytes,
            "resized": prepared.resized,
            "loaded": true,
        }),
        injected_images: vec![ToolInjectedImage {
            label: format!("Ảnh từ trang {page_id}: ./assets/{file_name}"),
            data_url: prepared.data_url,
        }],
    }
}

fn parse_normalized_crop(args: &Value) -> Result<Option<NormalizedCrop>, String> {
    let Some(crop_val) = args.get("crop") else {
        return Ok(None);
    };
    if crop_val.is_null() {
        return Ok(None);
    }
    let Some(obj) = crop_val.as_object() else {
        return Err("crop phải là object {x, y, width, height}".to_string());
    };
    let (Some(raw_x), Some(raw_y), Some(raw_w), Some(raw_h)) = (
        obj.get("x").and_then(Value::as_f64),
        obj.get("y").and_then(Value::as_f64),
        obj.get("width").and_then(Value::as_f64),
        obj.get("height").and_then(Value::as_f64),
    ) else {
        return Err("crop cần đủ 4 số thực x, y, width, height trong khoảng 0..1".to_string());
    };
    if ![raw_x, raw_y, raw_w, raw_h].iter().all(|v| v.is_finite()) {
        return Err("crop chứa giá trị không hợp lệ".to_string());
    }
    let x = raw_x.clamp(0.0, 0.98);
    let y = raw_y.clamp(0.0, 0.98);
    let width = raw_w.clamp(0.02, (1.0 - x).max(0.02));
    let height = raw_h.clamp(0.02, (1.0 - y).max(0.02));
    Ok(Some(NormalizedCrop {
        x,
        y,
        width,
        height,
    }))
}

fn office_kind_from_str(kind: &str) -> Option<AttachmentKind> {
    match kind {
        "docx" => Some(AttachmentKind::Docx),
        "pptx" => Some(AttachmentKind::Pptx),
        "xlsx" => Some(AttachmentKind::Xlsx),
        _ => None,
    }
}

pub(super) async fn exec_search_document(app: &dyn AiWorkspacePort, args: &Value) -> Value {
    let Some(file_id) = req_str(args, "fileId") else {
        return err_json("searchDocument: fileId is required");
    };
    let query = args.get("query").and_then(Value::as_str).unwrap_or("").trim();

    let meta = match app.get_cached_file_meta(file_id).await {
        Ok(Some(m)) => m,
        Ok(None) => return err_json(CACHE_MISS_MSG),
        Err(e) => return err_json(e.to_string()),
    };
    let pages = match app.read_cached_file_pages(file_id).await {
        Ok(Some(p)) => p,
        Ok(None) => return err_json(CACHE_MISS_MSG),
        Err(e) => return err_json(e.to_string()),
    };

    if query.is_empty() {
        return json!({
            "fileId": file_id,
            "fileName": meta.file_name,
            "totalPages": meta.total_pages,
            "isScanned": meta.is_scanned,
            "matches": [],
        });
    }

    let folded_query = fold_vi(query);
    let tokens: Vec<&str> = folded_query.split_whitespace().collect();
    let mut matches = Vec::new();

    for p in &pages {
        let (snippet, exact) = make_snippet(&p.text, query, 180);
        if exact {
            matches.push(json!({
                "page": p.page,
                "label": p.label,
                "snippet": snippet,
            }));
        } else if !tokens.is_empty() {
            let folded_page = fold_vi(&p.text);
            if tokens.iter().all(|t| folded_page.contains(t)) {
                let (tok_snippet, _) = make_snippet(&p.text, tokens[0], 180);
                matches.push(json!({
                    "page": p.page,
                    "label": p.label,
                    "snippet": tok_snippet,
                }));
            }
        }
        if matches.len() >= 15 {
            break;
        }
    }

    json!({
        "fileId": file_id,
        "fileName": meta.file_name,
        "totalPages": meta.total_pages,
        "isScanned": meta.is_scanned,
        "matches": matches,
    })
}

pub(super) async fn exec_read_document_pages(app: &dyn AiWorkspacePort, args: &Value) -> Value {
    let Some(file_id) = req_str(args, "fileId") else {
        return err_json("readDocumentPages: fileId is required");
    };
    let Some(from_u64) = args.get("fromPage").and_then(Value::as_u64) else {
        return err_json("readDocumentPages: fromPage is required");
    };
    let from = (from_u64 as usize).max(1);
    let to = args
        .get("toPage")
        .and_then(Value::as_u64)
        .map(|v| (v as usize).max(from))
        .unwrap_or(from)
        .min(from + 4);

    let meta = match app.get_cached_file_meta(file_id).await {
        Ok(Some(m)) => m,
        Ok(None) => return err_json(CACHE_MISS_MSG),
        Err(e) => return err_json(e.to_string()),
    };
    let pages = match app.read_cached_file_pages(file_id).await {
        Ok(Some(p)) => p,
        Ok(None) => return err_json(CACHE_MISS_MSG),
        Err(e) => return err_json(e.to_string()),
    };

    const BUDGET_CHARS: usize = 16_000;
    let mut used = 0usize;
    let mut out_pages = Vec::new();
    for p in pages.into_iter().filter(|p| p.page >= from && p.page <= to) {
        let left = BUDGET_CHARS.saturating_sub(used);
        if left == 0 {
            break;
        }
        let char_len = p.text.chars().count();
        let text = if char_len <= left {
            used += char_len;
            p.text
        } else {
            used += left;
            let prefix: String = p.text.chars().take(left).collect();
            format!("{prefix}\n…(cắt bớt do quá dài)")
        };
        out_pages.push(json!({
            "page": p.page,
            "label": p.label,
            "text": text,
        }));
    }

    json!({
        "fileId": file_id,
        "fileName": meta.file_name,
        "totalPages": meta.total_pages,
        "fromPage": from,
        "toPage": to,
        "pages": out_pages,
    })
}

pub(super) async fn exec_render_document_page(
    app: &dyn AiWorkspacePort,
    args: &Value,
) -> ToolExecutionOutput {
    let Some(file_id) = req_str(args, "fileId") else {
        return err_out("renderDocumentPage: fileId is required");
    };
    let Some(page_u64) = args.get("page").and_then(Value::as_u64) else {
        return err_out("renderDocumentPage: page is required");
    };
    let page = page_u64 as usize;
    if page == 0 {
        return err_out("renderDocumentPage: page phải >= 1");
    }
    let crop = match parse_normalized_crop(args) {
        Ok(c) => c,
        Err(e) => return err_out(format!("renderDocumentPage: {e}")),
    };

    let meta = match app.get_cached_file_meta(file_id).await {
        Ok(Some(m)) => m,
        Ok(None) => return err_out(CACHE_MISS_MSG),
        Err(e) => return err_out(e.to_string()),
    };

    if meta.kind == "pdf" {
        let total_pages = meta.total_pages.max(1);
        if page > total_pages {
            return err_out(format!(
                "renderDocumentPage: trang {page} vượt quá tổng số trang ({total_pages})"
            ));
        }
        let show_grid = args
            .get("showGrid")
            .and_then(Value::as_bool)
            .unwrap_or(crop.is_none());
        let auto_trim = args
            .get("autoTrim")
            .and_then(Value::as_bool)
            .unwrap_or(crop.is_some());
        let req = DocumentRenderRequest {
            request_id: Uuid::new_v4().to_string(),
            file_id: file_id.to_string(),
            page,
            crop,
            show_grid,
            auto_trim,
            scale: Some(if crop.is_some() { 2.5 } else { 1.8 }),
        };
        let rendered = match app.render_document_page(req).await {
            Ok(r) => r,
            Err(e) => return err_out(e.to_string()),
        };

        let mime = rendered.mime.clone();
        let bytes = rendered.bytes;
        let prepared = match tokio::task::spawn_blocking(move || {
            prepare_vision_image(&bytes, Some(&mime), VISION_MAX_DIM)
        })
        .await
        {
            Ok(Ok(p)) => p,
            Ok(Err(e)) => return err_out(e.to_string()),
            Err(e) => return err_out(format!("Lỗi xử lý ảnh: {e}")),
        };

        let suffix = if crop.is_some() { " (đã cắt)" } else { "" };
        return ToolExecutionOutput {
            result: json!({
                "fileId": file_id,
                "fileName": meta.file_name,
                "page": page,
                "totalPages": rendered.total_pages,
                "cropped": crop.is_some(),
                "showGrid": show_grid,
                "width": prepared.width,
                "height": prepared.height,
                "loaded": true,
            }),
            injected_images: vec![ToolInjectedImage {
                label: format!("{} · Trang {page}{suffix}", meta.file_name),
                data_url: prepared.data_url,
            }],
        };
    }

    let Some(office_kind) = office_kind_from_str(&meta.kind) else {
        return err_out(format!(
            "renderDocumentPage chưa hỗ trợ loại tệp {}",
            meta.kind
        ));
    };
    let raw_doc = match app.read_cached_file_bytes(file_id).await {
        Ok(Some(b)) => b,
        Ok(None) => return err_out(CACHE_MISS_MSG),
        Err(e) => return err_out(e.to_string()),
    };
    let Some((img_name, img_mime, img_bytes)) =
        extract_office_image_by_index(&raw_doc, office_kind, page)
    else {
        let available = list_office_images_summary(&raw_doc, office_kind);
        return ok_out(json!({
            "error": format!("Không tìm thấy ảnh nhúng số {page} trong {}", meta.file_name),
            "availableImages": available,
        }));
    };
    let mime_for_prep = img_mime.clone();
    let prepared = match tokio::task::spawn_blocking(move || {
        prepare_vision_image(&img_bytes, Some(&mime_for_prep), VISION_MAX_DIM)
    })
    .await
    {
        Ok(Ok(p)) => p,
        Ok(Err(e)) => return err_out(e.to_string()),
        Err(e) => return err_out(format!("Lỗi xử lý ảnh: {e}")),
    };

    ToolExecutionOutput {
        result: json!({
            "fileId": file_id,
            "fileName": meta.file_name,
            "imageIndex": page,
            "imageName": img_name,
            "width": prepared.width,
            "height": prepared.height,
            "loaded": true,
        }),
        injected_images: vec![ToolInjectedImage {
            label: format!("{} · Ảnh #{page} ({img_name})", meta.file_name),
            data_url: prepared.data_url,
        }],
    }
}

fn ext_for_image_mime(mime: &str) -> &'static str {
    match mime.to_ascii_lowercase().as_str() {
        "image/png" => "png",
        "image/jpeg" | "image/jpg" => "jpg",
        "image/gif" => "gif",
        _ => "webp",
    }
}

pub(super) async fn exec_save_document_image_to_page(
    app: &dyn AiWorkspacePort,
    args: &Value,
    review_edits_before_apply: bool,
) -> Value {
    let Some(file_id) = req_str(args, "fileId") else {
        return err_json("saveDocumentImageToPage: fileId is required");
    };
    let Some(page_u64) = args.get("page").and_then(Value::as_u64) else {
        return err_json("saveDocumentImageToPage: page is required");
    };
    let page = page_u64 as usize;
    if page == 0 {
        return err_json("saveDocumentImageToPage: page phải >= 1");
    }
    let Some(target_page_id) = req_str(args, "targetPageId") else {
        return err_json("saveDocumentImageToPage: targetPageId is required");
    };
    let crop = match parse_normalized_crop(args) {
        Ok(c) => c,
        Err(e) => return err_json(format!("saveDocumentImageToPage: {e}")),
    };
    let append_to_page = args
        .get("appendToPage")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let target_detail = match app.get_page(target_page_id).await {
        Ok(Some(d)) => d,
        Ok(None) => return err_json(format!("page not found: {target_page_id}")),
        Err(e) => return err_json(e.to_string()),
    };
    let meta = match app.get_cached_file_meta(file_id).await {
        Ok(Some(m)) => m,
        Ok(None) => return err_json(CACHE_MISS_MSG),
        Err(e) => return err_json(e.to_string()),
    };

    let (mime, img_bytes, width, height) = if meta.kind == "pdf" {
        let total_pages = meta.total_pages.max(1);
        if page > total_pages {
            return err_json(format!(
                "saveDocumentImageToPage: trang {page} vượt quá tổng số trang ({total_pages})"
            ));
        }
        let auto_trim = args
            .get("autoTrim")
            .and_then(Value::as_bool)
            .unwrap_or(crop.is_some());
        let req = DocumentRenderRequest {
            request_id: Uuid::new_v4().to_string(),
            file_id: file_id.to_string(),
            page,
            crop,
            show_grid: false, // Clean output image — never burn grid lines into saved notes
            auto_trim,
            scale: Some(2.5),
        };
        let rendered = match app.render_document_page(req).await {
            Ok(r) => r,
            Err(e) => return err_json(e.to_string()),
        };
        (rendered.mime, rendered.bytes, rendered.width, rendered.height)
    } else if let Some(office_kind) = office_kind_from_str(&meta.kind) {
        let raw_doc = match app.read_cached_file_bytes(file_id).await {
            Ok(Some(b)) => b,
            Ok(None) => return err_json(CACHE_MISS_MSG),
            Err(e) => return err_json(e.to_string()),
        };
        let Some((_, img_mime, img_bytes)) =
            extract_office_image_by_index(&raw_doc, office_kind, page)
        else {
            return err_json(format!(
                "Không tìm thấy ảnh nhúng số {page} trong {}",
                meta.file_name
            ));
        };
        let (w, h) = image::load_from_memory(&img_bytes)
            .map(|i| (i.width(), i.height()))
            .unwrap_or((0, 0));
        (img_mime, img_bytes, w, h)
    } else {
        return err_json(format!(
            "saveDocumentImageToPage chưa hỗ trợ loại tệp {}",
            meta.kind
        ));
    };

    let ext = ext_for_image_mime(&mime);
    let doc_stem = meta
        .file_name
        .rsplit_once('.')
        .map(|(s, _)| s)
        .unwrap_or(&meta.file_name);
    let requested_stem = req_str(args, "fileName")
        .map(|n| n.rsplit_once('.').map(|(s, _)| s).unwrap_or(n))
        .map(slugify)
        .unwrap_or_else(|| format!("{}-p{page}", slugify(doc_stem)));
    let save_name = format!("{requested_stem}.{ext}");

    let rel_path = match app
        .save_page_media(
            target_page_id,
            MediaInput {
                name: save_name,
                mime,
                data: img_bytes,
            },
        )
        .await
    {
        Ok(p) => p,
        Err(e) => return err_json(e.to_string()),
    };

    let saved_file_name = rel_path.trim_start_matches("./assets/").to_string();
    let default_alt = format!("{} — Trang {page}", meta.file_name);
    let clean_alt = req_str(args, "alt")
        .unwrap_or(&default_alt)
        .replace([']', '\r', '\n'], " ")
        .trim()
        .to_string();
    let markdown = format!("![{clean_alt}]({rel_path})");

    if append_to_page {
        let prev_body = target_detail.body;
        let new_body = if prev_body.trim_end().is_empty() {
            format!("{markdown}\n")
        } else {
            format!("{}\n\n{markdown}\n", prev_body.trim_end())
        };
        if review_edits_before_apply {
            return json!({
                "proposal": true,
                "kind": "contentDiff",
                "pageId": target_page_id,
                "title": target_detail.meta.title,
                "baseUpdated": target_detail.meta.updated,
                "prevBody": prev_body,
                "newBody": new_body,
                "allowDropCards": false,
                "fileName": saved_file_name,
                "relPath": rel_path,
                "markdown": markdown,
                "sourcePage": page,
                "width": width,
                "height": height,
                "appended": false,
            });
        }
        return match app.update_body(target_page_id, &new_body).await {
            Ok(updated_meta) => json!({
                "pageId": target_page_id,
                "fileName": saved_file_name,
                "relPath": rel_path,
                "markdown": markdown,
                "sourcePage": page,
                "width": width,
                "height": height,
                "appended": true,
                "meta": updated_meta,
                "body": new_body,
                "prevBody": prev_body,
            }),
            Err(e) => err_json(e.to_string()),
        };
    }

    json!({
        "pageId": target_page_id,
        "fileName": saved_file_name,
        "relPath": rel_path,
        "markdown": markdown,
        "sourcePage": page,
        "width": width,
        "height": height,
        "appended": false,
    })
}
