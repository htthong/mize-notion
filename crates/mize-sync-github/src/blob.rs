use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Component, Path, PathBuf};

use sha1::{Digest, Sha1};

use mize_domain::frontmatter::parse_main;
use mize_domain::DomainError;

pub const DEFAULT_GITIGNORE: &[u8] = b".mize/\nsettings.json\n*.tmp-*\n.DS_Store\nThumbs.db\n";

pub fn is_text_rel_path(rel_path: &str) -> bool {
    let lower = rel_path.to_ascii_lowercase();
    lower == ".gitignore"
        || lower.ends_with(".md")
        || lower.ends_with(".json")
        || lower.ends_with(".txt")
        || lower.ends_with(".yml")
        || lower.ends_with(".yaml")
}

/// Normalizes CRLF -> LF on text files so Windows working copies produce the exact
/// same Git blob SHA-1 as GitHub/Unix. Leaves binary assets untouched.
pub fn normalize_for_hash<'a>(rel_path: &str, raw: &'a [u8]) -> Cow<'a, [u8]> {
    if !is_text_rel_path(rel_path) {
        return Cow::Borrowed(raw);
    }
    if !raw.windows(2).any(|w| w == b"\r\n") {
        return Cow::Borrowed(raw);
    }
    let mut out = Vec::with_capacity(raw.len());
    let mut i = 0;
    while i < raw.len() {
        if i + 1 < raw.len() && raw[i] == b'\r' && raw[i + 1] == b'\n' {
            out.push(b'\n');
            i += 2;
        } else {
            out.push(raw[i]);
            i += 1;
        }
    }
    Cow::Owned(out)
}

/// Computes Git's lowercase 40-char hex SHA-1 for `blob <len>\0<content>`.
pub fn git_blob_sha1(rel_path: &str, raw: &[u8]) -> String {
    let data = normalize_for_hash(rel_path, raw);
    let header = format!("blob {}\0", data.len());
    let mut hasher = Sha1::new();
    hasher.update(header.as_bytes());
    hasher.update(data.as_ref());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(40);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

pub fn is_synced_rel_path(rel_path: &str) -> bool {
    let p = rel_path.trim();
    if p != rel_path
        || p.is_empty()
        || p.starts_with('/')
        || p.starts_with('\\')
        || p.contains('\\')
        || p.contains('\0')
    {
        return false;
    }
    let segs: Vec<&str> = p.split('/').collect();
    if segs.iter().any(|s| s.is_empty() || *s == "." || *s == "..") {
        return false;
    }
    if segs.iter().any(|s| s.contains(".tmp-")) {
        return false;
    }
    let last = segs.last().copied().unwrap_or("");
    if matches!(
        last.to_ascii_lowercase().as_str(),
        ".ds_store" | "thumbs.db" | "desktop.ini" | "settings.json"
    ) {
        return false;
    }
    if p == ".gitignore" {
        return true;
    }
    if segs[0] == "tasks" {
        return segs.len() == 2
            && !segs[1].starts_with('.')
            && segs[1].ends_with(".md")
            && !segs[1].contains("..")
            && !segs[1].contains(':');
    }
    matches!(segs[0], "pages" | ".trash") && segs.len() >= 2
}

/// Returns `true` when `rel_path` points to a binary/media asset under
/// `pages/<folder>/assets/...` or `.trash/<folder>/assets/...`.
pub fn is_media_asset_rel_path(rel_path: &str) -> bool {
    let norm = rel_path.replace('\\', "/");
    let mut segs = norm.split('/');
    let Some(area) = segs.next() else {
        return false;
    };
    if area != "pages" && area != ".trash" {
        return false;
    }
    let Some(folder) = segs.next() else {
        return false;
    };
    let Some(sub) = segs.next() else {
        return false;
    };
    !folder.is_empty() && sub == "assets" && segs.any(|s| !s.is_empty())
}

fn resolve_safe_rel_path(root: &Path, rel_path: &str) -> Result<PathBuf, DomainError> {
    if !is_synced_rel_path(rel_path) {
        return Err(DomainError::Validation(format!(
            "invalid sync path outside workspace scope: {rel_path}"
        )));
    }
    let mut out = root.to_path_buf();
    for seg in rel_path.split('/') {
        let mut comps = Path::new(seg).components();
        match (comps.next(), comps.next()) {
            (Some(Component::Normal(_)), None) => out.push(seg),
            _ => {
                return Err(DomainError::Validation(format!(
                    "unsafe path segment in {rel_path}"
                )));
            }
        }
    }
    Ok(out)
}

fn scan_no_sync_folders(base_dir: &Path, area: &str, excluded: &mut BTreeSet<String>) {
    let Ok(rd) = fs::read_dir(base_dir) else {
        return;
    };
    for entry in rd.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_dir() {
            continue;
        }
        let Ok(folder) = entry.file_name().into_string() else {
            continue;
        };
        let main_path = entry.path().join("main.md");
        let Ok(raw) = fs::read_to_string(main_path) else {
            continue;
        };
        if let Ok((fm, _)) = parse_main(&raw) {
            if fm.no_sync {
                excluded.insert(format!("{area}/{folder}/"));
            }
        }
    }
}

/// Returns relative folder prefixes (e.g. `pages/secret_a1b2/`, `.trash/a1b2_.../`)
/// whose `main.md` has `noSync: true`. All files inside those folders (including `./assets/*`)
/// are excluded from local sync scanning, dirty tracking, pushes, and remote overwrites.
pub fn collect_excluded_prefixes(root: &Path) -> BTreeSet<String> {
    let mut excluded = BTreeSet::new();
    scan_no_sync_folders(&root.join("pages"), "pages", &mut excluded);
    scan_no_sync_folders(&root.join(".trash"), ".trash", &mut excluded);
    excluded
}

pub fn is_path_excluded(rel_path: &str, excluded_prefixes: &BTreeSet<String>) -> bool {
    excluded_prefixes
        .iter()
        .any(|prefix| rel_path.starts_with(prefix))
}

fn collect_dir_files(
    dir: &Path,
    prefix: &str,
    recursive: bool,
    excluded_prefixes: &BTreeSet<String>,
    out: &mut BTreeMap<String, Vec<u8>>,
) -> Result<(), DomainError> {
    let Ok(rd) = fs::read_dir(dir) else {
        return Ok(());
    };
    for entry in rd {
        let entry = entry.map_err(|e| DomainError::Io(e.to_string()))?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let rel = format!("{prefix}/{name}");
        let ft = entry.file_type().map_err(|e| DomainError::Io(e.to_string()))?;
        if ft.is_dir() {
            if !recursive {
                continue;
            }
            let dir_prefix = format!("{rel}/");
            if excluded_prefixes.contains(&dir_prefix) {
                continue;
            }
            collect_dir_files(&entry.path(), &rel, recursive, excluded_prefixes, out)?;
        } else if ft.is_file()
            && is_synced_rel_path(&rel)
            && !is_path_excluded(&rel, excluded_prefixes)
        {
            let bytes = fs::read(entry.path()).map_err(|e| DomainError::Io(e.to_string()))?;
            out.insert(rel, bytes);
        }
    }
    Ok(())
}

/// Scans ONLY synced workspace files (`pages/**`, `.trash/**`, `tasks/*.md`, `.gitignore`) excluding any
/// page folder marked `noSync: true` and secrets like `settings.json`, `.mize/cache.db`, or `.git/`.
pub fn scan_local_workspace(root: &Path) -> Result<BTreeMap<String, Vec<u8>>, DomainError> {
    let excluded = collect_excluded_prefixes(root);
    let mut files = BTreeMap::new();
    collect_dir_files(&root.join("pages"), "pages", true, &excluded, &mut files)?;
    collect_dir_files(&root.join(".trash"), ".trash", true, &excluded, &mut files)?;
    collect_dir_files(&root.join("tasks"), "tasks", false, &excluded, &mut files)?;
    let gi = root.join(".gitignore");
    if gi.is_file() {
        let bytes = fs::read(gi).map_err(|e| DomainError::Io(e.to_string()))?;
        files.insert(".gitignore".to_string(), bytes);
    }
    Ok(files)
}

pub fn read_synced_file(root: &Path, rel_path: &str) -> Result<Option<Vec<u8>>, DomainError> {
    let full = resolve_safe_rel_path(root, rel_path)?;
    if !full.is_file() {
        return Ok(None);
    }
    fs::read(&full)
        .map(Some)
        .map_err(|e| DomainError::Io(e.to_string()))
}

pub fn write_file_atomic(root: &Path, rel_path: &str, bytes: &[u8]) -> Result<(), DomainError> {
    let full = resolve_safe_rel_path(root, rel_path)?;
    if let Some(parent) = full.parent() {
        fs::create_dir_all(parent).map_err(|e| DomainError::Io(e.to_string()))?;
    }
    let tmp = full.with_file_name(format!(
        ".{}.tmp-{}",
        full.file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("file"),
        std::process::id()
    ));
    fs::write(&tmp, bytes).map_err(|e| DomainError::Io(e.to_string()))?;
    if let Err(err) = fs::rename(&tmp, &full) {
        let _ = fs::remove_file(&tmp);
        return Err(DomainError::Io(err.to_string()));
    }
    Ok(())
}

pub fn remove_file_and_prune(root: &Path, rel_path: &str) -> Result<(), DomainError> {
    let full = resolve_safe_rel_path(root, rel_path)?;
    if full.is_file() {
        fs::remove_file(&full).map_err(|e| DomainError::Io(e.to_string()))?;
    }
    let pages_root = root.join("pages");
    let trash_root = root.join(".trash");
    let tasks_root = root.join("tasks");
    let mut cur = full.parent().map(Path::to_path_buf);
    while let Some(dir) = cur {
        if dir == root || dir == pages_root || dir == trash_root || dir == tasks_root {
            break;
        }
        let Ok(mut entries) = fs::read_dir(&dir) else {
            break;
        };
        if entries.next().is_none() {
            if fs::remove_dir(&dir).is_err() {
                break;
            }
            cur = dir.parent().map(Path::to_path_buf);
        } else {
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::is_media_asset_rel_path;

    #[test]
    fn media_asset_rel_path_matches_only_asset_subtrees() {
        assert!(is_media_asset_rel_path("pages/note_ab12/assets/pic.webp"));
        assert!(is_media_asset_rel_path("pages/note_ab12/assets/sub/pic.png"));
        assert!(is_media_asset_rel_path(".trash/ab12_note/assets/cam.jpg"));
        assert!(!is_media_asset_rel_path("pages/note_ab12/main.md"));
        assert!(!is_media_asset_rel_path("pages/assets_ab12/main.md"));
        assert!(!is_media_asset_rel_path("tasks/assets_t1.md"));
        assert!(!is_media_asset_rel_path(".gitignore"));
        assert!(!is_media_asset_rel_path("pages/note_ab12/assets/"));
    }
}
