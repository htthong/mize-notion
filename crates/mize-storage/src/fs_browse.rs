use std::fs;
use std::path::{Path, PathBuf};

use mize_domain::{BrowseEntry, BrowseResponse, DomainError};

fn list_drives() -> Vec<String> {
    if cfg!(windows) {
        let drives: Vec<String> = (b'A'..=b'Z')
            .map(|c| format!("{}:\\", c as char))
            .filter(|d| Path::new(d).is_dir())
            .collect();
        if drives.is_empty() {
            vec!["C:\\".to_string()]
        } else {
            drives
        }
    } else {
        vec!["/".to_string()]
    }
}

pub async fn browse_dir(path: &str) -> Result<BrowseResponse, DomainError> {
    let q = path.trim().to_string();
    tokio::task::spawn_blocking(move || {
        if q.is_empty() {
            return Ok(BrowseResponse {
                path: String::new(),
                parent: None,
                entries: Vec::new(),
                drives: list_drives(),
            });
        }
        let p = PathBuf::from(&q);
        if !p.is_absolute() {
            return Err(DomainError::Validation(
                "đường dẫn phải là tuyệt đối".to_string(),
            ));
        }
        if !p.is_dir() {
            return Err(DomainError::NotFound("thư mục không tồn tại".to_string()));
        }
        let parent = p
            .parent()
            .filter(|par| *par != p.as_path())
            .map(|par| par.to_string_lossy().to_string());

        let dirents =
            fs::read_dir(&p).map_err(|_| DomainError::Io("không mở được thư mục".to_string()))?;
        let mut entries = Vec::new();
        for d in dirents.flatten() {
            if !d.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                continue;
            }
            let Ok(name) = d.file_name().into_string() else {
                continue;
            };
            if name.starts_with('.') && name != ".mize" {
                continue;
            }
            let full = d.path();
            let has_pages = full.join("pages").is_dir();
            let has_index = full.join(".mize").join("cache.db").is_file()
                || full.join(".mize").join("index.json").is_file();
            entries.push(BrowseEntry {
                name,
                has_pages,
                has_index,
            });
        }
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(BrowseResponse {
            path: p.to_string_lossy().to_string(),
            parent,
            entries,
            drives: Vec::new(),
        })
    })
    .await
    .map_err(|e| DomainError::Io(e.to_string()))?
}

pub async fn make_dir(path: &str, name: &str) -> Result<String, DomainError> {
    let trimmed_name = name.trim().to_string();
    if trimmed_name.is_empty()
        || trimmed_name == "."
        || trimmed_name == ".."
        || trimmed_name
            .chars()
            .any(|c| matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || c.is_control())
    {
        return Err(DomainError::Validation(
            "tên thư mục không hợp lệ".to_string(),
        ));
    }
    let base = PathBuf::from(path.trim());
    if !base.is_absolute() {
        return Err(DomainError::Validation(
            "đường dẫn phải là tuyệt đối".to_string(),
        ));
    }
    let dir = base.join(&trimmed_name);
    tokio::task::spawn_blocking(move || {
        if dir.exists() {
            return Err(DomainError::Validation("thư mục đã tồn tại".to_string()));
        }
        fs::create_dir(&dir).map_err(|e| DomainError::Io(e.to_string()))?;
        Ok(dir.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| DomainError::Io(e.to_string()))?
}
