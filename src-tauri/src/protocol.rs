use std::fs;

use tauri::http::{header, Request, Response, StatusCode};

use mize_app::{media_content_type, media_ext_of, MizeApp};

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = &input[i + 1..i + 3];
            if let Ok(val) = u8::from_str_radix(hex, 16) {
                out.push(val);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn not_found_response() -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(b"media not found".to_vec())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

pub fn handle_mize_media(app: &MizeApp, req: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let raw_path = req.uri().path().trim_start_matches('/');
    let mut parts: Vec<String> = raw_path
        .split('/')
        .filter(|s| !s.is_empty())
        .map(percent_decode)
        .collect();
    if parts.len() < 2 {
        return not_found_response();
    }
    let page_id = parts.remove(0);

    let resolved = tauri::async_runtime::block_on(app.resolve_media_asset(&page_id, &parts));
    let Ok(Some(path)) = resolved else {
        return not_found_response();
    };

    let Ok(bytes) = fs::read(&path) else {
        return not_found_response();
    };
    let ext = path
        .to_str()
        .map(media_ext_of)
        .unwrap_or_default();
    let content_type = media_content_type(&ext);

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header("X-Content-Type-Options", "nosniff")
        .header(header::CONTENT_DISPOSITION, "inline")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(bytes)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}
