use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Cursor;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use chrono::{DateTime, Local};
use image::ImageFormat;
use rand::Rng;

use mize_domain::text::{extract_image_refs, normalize_asset_filename, slugify};
use mize_domain::{
    AssetRef, CleanupResult, DomainError, IndexCache, MediaInput, MediaMaintenance, MediaStore,
    PageAssetData, PageAssetInfo, UnusedAssetItem,
};

pub const MEDIA_MAX_BYTES: usize = 20 * 1024 * 1024;
pub const MEDIA_EXTS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "pdf"];
const WEBP_COMPRESS_MIN_BYTES: usize = 64 * 1024;

pub fn media_ext_of(filename: &str) -> String {
    let no_query = filename.split(['?', '#']).next().unwrap_or(filename);
    let base = no_query.rsplit(['/', '\\']).next().unwrap_or(no_query);
    match base.rfind('.') {
        Some(idx) if idx > 0 => base[idx + 1..].to_ascii_lowercase(),
        _ => String::new(),
    }
}

pub fn media_content_type(ext: &str) -> &'static str {
    match ext.to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

pub fn safe_media_name(filename: &str, now: DateTime<Local>) -> String {
    let ext = media_ext_of(filename);
    let no_query = filename.split(['?', '#']).next().unwrap_or(filename);
    let base_with_ext = no_query.rsplit(['/', '\\']).next().unwrap_or(no_query);
    let raw_base = match base_with_ext.rfind('.') {
        Some(idx) => &base_with_ext[..idx],
        None => base_with_ext,
    };
    let base = raw_base.trim();
    let base = if base.is_empty() { "file" } else { base };
    let mut slug = slugify(base);
    if slug == "untitled" && !base.eq_ignore_ascii_case("untitled") {
        slug = "file".to_string();
    }

    const ALPHABET: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut rng = rand::thread_rng();
    let rand4: String = (0..4)
        .map(|_| ALPHABET[rng.gen_range(0..ALPHABET.len())] as char)
        .collect();
    let ts = now.format("%Y%m%d-%H%M%S");
    format!("{ts}-{rand4}-{slug}.{ext}")
}

fn try_compress_to_webp(ext: &str, bytes: &[u8]) -> Option<Vec<u8>> {
    if !matches!(ext, "png" | "jpg" | "jpeg") || bytes.len() < WEBP_COMPRESS_MIN_BYTES {
        return None;
    }
    let img = image::load_from_memory(bytes).ok()?;
    let mut buf = Vec::new();
    img.write_to(&mut Cursor::new(&mut buf), ImageFormat::WebP)
        .ok()?;
    if buf.len() < bytes.len() {
        Some(buf)
    } else {
        None
    }
}

fn percent_encode_asset(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for b in name.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn is_asset_referenced(main_raw: &str, file_name: &str) -> bool {
    if main_raw.contains(&format!("./assets/{file_name}")) {
        return true;
    }
    let encoded = percent_encode_asset(file_name);
    encoded != file_name && main_raw.contains(&format!("./assets/{encoded}"))
}

#[derive(Clone)]
pub struct FsMediaStore {
    root: PathBuf,
    cache: Arc<dyn IndexCache>,
    compress_images: bool,
}

impl FsMediaStore {
    pub fn new(root: impl Into<PathBuf>, cache: Arc<dyn IndexCache>, compress_images: bool) -> Self {
        Self {
            root: root.into(),
            cache,
            compress_images,
        }
    }
}

#[async_trait]
impl MediaStore for FsMediaStore {
    async fn save(&self, page_id: &str, file: MediaInput) -> Result<String, DomainError> {
        if file.data.len() > MEDIA_MAX_BYTES {
            return Err(DomainError::MediaTooLarge {
                size_bytes: file.data.len(),
                max_bytes: MEDIA_MAX_BYTES,
            });
        }
        let ext = media_ext_of(&file.name);
        if !MEDIA_EXTS.contains(&ext.as_str()) {
            return Err(DomainError::UnsupportedMedia(if ext.is_empty() {
                file.name.clone()
            } else {
                ext
            }));
        }

        let meta = self
            .cache
            .get_page_meta(page_id)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("page not found: {page_id}")))?;

        let (final_name, final_bytes) = if self.compress_images {
            if let Some(webp) = try_compress_to_webp(&ext, &file.data) {
                let renamed = if let Some(dot) = file.name.rfind('.') {
                    format!("{}.webp", &file.name[..dot])
                } else {
                    format!("{}.webp", file.name)
                };
                (safe_media_name(&renamed, Local::now()), webp)
            } else {
                (safe_media_name(&file.name, Local::now()), file.data)
            }
        } else {
            (safe_media_name(&file.name, Local::now()), file.data)
        };

        let assets_dir = self.root.join("pages").join(&meta.folder).join("assets");
        let target_path = assets_dir.join(&final_name);
        tokio::task::spawn_blocking(move || {
            fs::create_dir_all(&assets_dir).map_err(|e| DomainError::Io(e.to_string()))?;
            fs::write(&target_path, final_bytes).map_err(|e| DomainError::Io(e.to_string()))?;
            Ok::<_, DomainError>(())
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))??;

        Ok(format!("./assets/{final_name}"))
    }

    async fn resolve_asset_path(
        &self,
        page_id: &str,
        rel_segs: &[String],
    ) -> Result<Option<PathBuf>, DomainError> {
        let meta = self
            .cache
            .get_page_meta(page_id)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("page not found: {page_id}")))?;

        let page_dir = self.root.join("pages").join(&meta.folder);
        let assets_dir = page_dir.join("assets");

        let mut candidate = page_dir.clone();
        for seg in rel_segs {
            let p = Path::new(seg);
            for comp in p.components() {
                match comp {
                    Component::Normal(part) => candidate.push(part),
                    Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                        return Ok(None);
                    }
                    Component::CurDir => {}
                }
            }
        }

        tokio::task::spawn_blocking(move || {
            let Ok(canon_assets) = fs::canonicalize(&assets_dir) else {
                return Ok(None);
            };
            let Ok(canon_target) = fs::canonicalize(&candidate) else {
                return Ok(None);
            };
            if !canon_target.starts_with(&canon_assets) || canon_target == canon_assets {
                return Ok(None);
            }
            match fs::metadata(&canon_target) {
                Ok(st) if st.is_file() => Ok(Some(canon_target)),
                _ => Ok(None),
            }
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn list_assets(&self, page_id: &str) -> Result<Vec<PageAssetInfo>, DomainError> {
        let meta = self
            .cache
            .get_page_meta(page_id)
            .await?
            .ok_or_else(|| DomainError::NotFound(format!("page not found: {page_id}")))?;

        let root = self.root.clone();
        tokio::task::spawn_blocking(move || {
            let page_dir = root.join("pages").join(&meta.folder);
            let assets_dir = page_dir.join("assets");
            let Ok(dirents) = fs::read_dir(&assets_dir) else {
                return Ok(Vec::new());
            };
            let main_raw = fs::read_to_string(page_dir.join("main.md")).unwrap_or_default();
            let refs = extract_image_refs(&main_raw);
            let mut ref_map: HashMap<String, (usize, Option<String>)> =
                HashMap::with_capacity(refs.len());
            for (idx, r) in refs.into_iter().enumerate() {
                ref_map.insert(r.file_name, (idx, r.alt));
            }

            let mut items: Vec<(Option<usize>, PageAssetInfo)> = Vec::new();
            for ent in dirents.flatten() {
                let Ok(ft) = ent.file_type() else {
                    continue;
                };
                if !ft.is_file() {
                    continue;
                }
                let Ok(file_name) = ent.file_name().into_string() else {
                    continue;
                };
                let (order_idx, alt) = match ref_map.get(&file_name) {
                    Some((idx, alt)) => (Some(*idx), alt.clone()),
                    None => (None, None),
                };
                let referenced =
                    order_idx.is_some() || is_asset_referenced(&main_raw, &file_name);
                let size_bytes = ent.metadata().map(|st| st.len()).unwrap_or(0);
                let mime = media_content_type(&media_ext_of(&file_name)).to_string();
                items.push((
                    order_idx,
                    PageAssetInfo {
                        rel_path: format!("./assets/{file_name}"),
                        file_name,
                        mime,
                        size_bytes,
                        referenced,
                        alt,
                    },
                ));
            }

            items.sort_by(|(ord_a, a), (ord_b, b)| {
                (!a.referenced)
                    .cmp(&(!b.referenced))
                    .then_with(|| ord_a.unwrap_or(usize::MAX).cmp(&ord_b.unwrap_or(usize::MAX)))
                    .then_with(|| {
                        a.file_name
                            .to_ascii_lowercase()
                            .cmp(&b.file_name.to_ascii_lowercase())
                    })
            });

            Ok(items.into_iter().map(|(_, info)| info).collect())
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn read_asset(
        &self,
        page_id: &str,
        asset_name: &str,
    ) -> Result<Option<PageAssetData>, DomainError> {
        let Some(clean_name) = normalize_asset_filename(asset_name) else {
            return Ok(None);
        };
        let Some(path) = self
            .resolve_asset_path(page_id, &["assets".to_string(), clean_name.clone()])
            .await?
        else {
            return Ok(None);
        };

        tokio::task::spawn_blocking(move || {
            let st = fs::metadata(&path).map_err(|e| DomainError::Io(e.to_string()))?;
            if st.len() > MEDIA_MAX_BYTES as u64 {
                return Err(DomainError::MediaTooLarge {
                    size_bytes: st.len() as usize,
                    max_bytes: MEDIA_MAX_BYTES,
                });
            }
            let bytes = fs::read(&path).map_err(|e| DomainError::Io(e.to_string()))?;
            if bytes.len() > MEDIA_MAX_BYTES {
                return Err(DomainError::MediaTooLarge {
                    size_bytes: bytes.len(),
                    max_bytes: MEDIA_MAX_BYTES,
                });
            }
            let mime = media_content_type(&media_ext_of(&clean_name)).to_string();
            Ok(Some(PageAssetData {
                file_name: clean_name,
                mime,
                bytes,
            }))
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }
}

#[async_trait]
impl MediaMaintenance for FsMediaStore {
    async fn scan_unused(&self) -> Result<Vec<UnusedAssetItem>, DomainError> {
        let view = self.cache.get_view().await?;
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || {
            let mut out = Vec::new();
            for meta in view.pages {
                let page_dir = root.join("pages").join(&meta.folder);
                let assets_dir = page_dir.join("assets");
                let Ok(dirents) = fs::read_dir(&assets_dir) else {
                    continue;
                };
                let main_raw = fs::read_to_string(page_dir.join("main.md")).unwrap_or_default();
                for ent in dirents.flatten() {
                    let Ok(ft) = ent.file_type() else {
                        continue;
                    };
                    if !ft.is_file() {
                        continue;
                    }
                    let Ok(file_name) = ent.file_name().into_string() else {
                        continue;
                    };
                    if is_asset_referenced(&main_raw, &file_name) {
                        continue;
                    }
                    let Ok(st) = ent.metadata() else {
                        continue;
                    };
                    out.push(UnusedAssetItem {
                        page_id: meta.id.clone(),
                        page_title: meta.title.clone(),
                        folder: meta.folder.clone(),
                        file_name,
                        size_bytes: st.len(),
                    });
                }
            }
            Ok(out)
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn delete_unused(&self, items: Vec<AssetRef>) -> Result<CleanupResult, DomainError> {
        let view = self.cache.get_view().await?;
        let by_id: std::collections::HashMap<String, mize_domain::PageMeta> =
            view.pages.into_iter().map(|p| (p.id.clone(), p)).collect();
        let root = self.root.clone();

        tokio::task::spawn_blocking(move || {
            let mut deleted_count = 0usize;
            let mut freed_bytes = 0u64;
            let mut seen = HashSet::new();

            for item in items {
                if item.page_id.is_empty() || item.file_name.is_empty() {
                    continue;
                }
                if !seen.insert((item.page_id.clone(), item.file_name.clone())) {
                    continue;
                }
                let Some(meta) = by_id.get(&item.page_id) else {
                    continue;
                };
                if item.file_name.contains('/')
                    || item.file_name.contains('\\')
                    || item.file_name == "."
                    || item.file_name == ".."
                {
                    continue;
                }
                let page_dir = root.join("pages").join(&meta.folder);
                let assets_dir = page_dir.join("assets");
                let target = assets_dir.join(&item.file_name);

                let Ok(canon_assets) = fs::canonicalize(&assets_dir) else {
                    continue;
                };
                let Ok(canon_target) = fs::canonicalize(&target) else {
                    continue;
                };
                if canon_target.parent() != Some(canon_assets.as_path()) {
                    continue;
                }
                let main_raw = fs::read_to_string(page_dir.join("main.md")).unwrap_or_default();
                if is_asset_referenced(&main_raw, &item.file_name) {
                    continue;
                }
                let Ok(st) = fs::metadata(&canon_target) else {
                    continue;
                };
                if !st.is_file() {
                    continue;
                }
                if fs::remove_file(&canon_target).is_ok() {
                    deleted_count += 1;
                    freed_bytes += st.len();
                }
            }
            Ok(CleanupResult {
                deleted_count,
                freed_bytes,
            })
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }
}
