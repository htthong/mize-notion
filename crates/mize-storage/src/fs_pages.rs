use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

use async_trait::async_trait;
use uuid::Uuid;

use mize_domain::frontmatter::parse_main;
use mize_domain::{DomainError, PageStore, TrashEntry, TrashStore};

#[derive(Debug, Clone)]
pub struct FsPageStore {
    root: PathBuf,
}

impl FsPageStore {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn pages_dir(&self) -> PathBuf {
        self.root.join("pages")
    }

    pub fn trash_dir(&self) -> PathBuf {
        self.root.join(".trash")
    }

    fn page_main_path(&self, folder: &str) -> PathBuf {
        self.pages_dir().join(folder).join("main.md")
    }

    fn trash_main_path(&self, trash_name: &str) -> PathBuf {
        self.trash_dir().join(trash_name).join("main.md")
    }

    fn trash_meta_path(&self, trash_name: &str) -> PathBuf {
        self.trash_dir().join(trash_name).join("trash.json")
    }

    pub fn read_trash_meta_sync(&self, trash_name: &str) -> Result<Option<TrashEntry>, DomainError> {
        let meta_path = self.trash_meta_path(trash_name);
        if meta_path.is_file() {
            let raw = fs::read_to_string(&meta_path).map_err(io_err)?;
            let entry: TrashEntry = serde_json::from_str(&raw).map_err(|e| {
                DomainError::Validation(format!("invalid trash.json in {trash_name}: {e}"))
            })?;
            return Ok(Some(entry));
        }

        // Legacy v2 fallback: folder exists without trash.json.
        let folder_path = self.trash_dir().join(trash_name);
        if !folder_path.is_dir() {
            return Ok(None);
        }

        let (id, raw_ts) = trash_name
            .split_once('_')
            .unwrap_or((trash_name, ""));
        if id.is_empty() {
            return Ok(None);
        }

        let mut title = String::new();
        let main_path = self.trash_main_path(trash_name);
        if let Ok(raw_main) = fs::read_to_string(&main_path) {
            if let Ok((fm, _)) = parse_main(&raw_main) {
                title = fm.title;
            }
        }

        // Try reading legacy .mize/index.json trash list for deletedFrom & deletedAt.
        let mut deleted_from = "root".to_string();
        let mut deleted_at = raw_ts.to_string();
        let legacy_idx = self.root.join(".mize").join("index.json");
        if let Ok(idx_raw) = fs::read_to_string(&legacy_idx) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&idx_raw) {
                if let Some(arr) = val.get("trash").and_then(|t| t.as_array()) {
                    if let Some(item) = arr
                        .iter()
                        .find(|e| e.get("id").and_then(|v| v.as_str()) == Some(id))
                    {
                        if let Some(df) = item.get("deletedFrom").and_then(|v| v.as_str()) {
                            deleted_from = df.to_string();
                        }
                        if let Some(da) = item.get("deletedAt").and_then(|v| v.as_str()) {
                            deleted_at = da.to_string();
                        }
                        if title.is_empty() {
                            if let Some(t) = item.get("title").and_then(|v| v.as_str()) {
                                title = t.to_string();
                            }
                        }
                    }
                }
            }
        }

        Ok(Some(TrashEntry {
            id: id.to_string(),
            title,
            deleted_from,
            deleted_at,
        }))
    }
}

fn io_err(err: std::io::Error) -> DomainError {
    DomainError::Io(err.to_string())
}

fn is_busy_error(err: &std::io::Error) -> bool {
    if err.kind() == ErrorKind::PermissionDenied {
        return true;
    }
    matches!(err.raw_os_error(), Some(5) | Some(32))
}

pub fn atomic_write_bytes(path: &Path, data: &[u8]) -> Result<(), DomainError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(io_err)?;
    }
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let tmp_path = path.with_file_name(format!("{file_name}.tmp-{}", Uuid::new_v4()));
    if let Err(e) = fs::write(&tmp_path, data) {
        let _ = fs::remove_file(&tmp_path);
        return Err(io_err(e));
    }
    if let Err(e) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(io_err(e));
    }
    Ok(())
}

fn copy_dir_all(src: &Path, dst: &Path) -> Result<(), std::io::Error> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let to_path = dst.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_all(&entry.path(), &to_path)?;
        } else {
            fs::copy(entry.path(), to_path)?;
        }
    }
    Ok(())
}

pub fn move_dir_busy_safe(from: &Path, to: &Path) -> Result<(), DomainError> {
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent).map_err(io_err)?;
    }
    match fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(e) if is_busy_error(&e) => {
            if let Err(cp_err) = copy_dir_all(from, to) {
                let _ = fs::remove_dir_all(to);
                return Err(io_err(cp_err));
            }
            for attempt in 0..3 {
                match fs::remove_dir_all(from) {
                    Ok(()) => return Ok(()),
                    Err(rm_err) if is_busy_error(&rm_err) && attempt < 2 => {
                        thread::sleep(Duration::from_millis(100));
                    }
                    Err(rm_err) => {
                        let _ = fs::remove_dir_all(to);
                        return Err(io_err(rm_err));
                    }
                }
            }
            Ok(())
        }
        Err(e) => Err(io_err(e)),
    }
}

fn list_subdirs_sorted(dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out: Vec<String> = entries
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .filter_map(|e| e.file_name().into_string().ok())
        .collect();
    out.sort();
    out
}

#[async_trait]
impl PageStore for FsPageStore {
    async fn read_page(&self, folder: &str) -> Result<Option<String>, DomainError> {
        let path = self.page_main_path(folder);
        tokio::task::spawn_blocking(move || match fs::read_to_string(&path) {
            Ok(s) => Ok(Some(s)),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
            Err(e) => Err(io_err(e)),
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn write_page(&self, folder: &str, raw: &str) -> Result<(), DomainError> {
        let path = self.page_main_path(folder);
        let bytes = raw.as_bytes().to_vec();
        tokio::task::spawn_blocking(move || atomic_write_bytes(&path, &bytes))
            .await
            .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn list_folders(&self) -> Result<Vec<String>, DomainError> {
        let dir = self.pages_dir();
        tokio::task::spawn_blocking(move || Ok(list_subdirs_sorted(&dir)))
            .await
            .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn rename_folder(&self, from: &str, to: &str) -> Result<(), DomainError> {
        if from == to {
            return Ok(());
        }
        let from_path = self.pages_dir().join(from);
        let to_path = self.pages_dir().join(to);
        tokio::task::spawn_blocking(move || move_dir_busy_safe(&from_path, &to_path))
            .await
            .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn move_to_trash(&self, folder: &str, trash_name: &str) -> Result<(), DomainError> {
        let from_path = self.pages_dir().join(folder);
        let to_path = self.trash_dir().join(trash_name);
        tokio::task::spawn_blocking(move || move_dir_busy_safe(&from_path, &to_path))
            .await
            .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn restore_from_trash(&self, trash_name: &str, folder: &str) -> Result<(), DomainError> {
        let from_path = self.trash_dir().join(trash_name);
        let to_path = self.pages_dir().join(folder);
        tokio::task::spawn_blocking(move || {
            move_dir_busy_safe(&from_path, &to_path)?;
            let leftover_meta = to_path.join("trash.json");
            if leftover_meta.exists() {
                let _ = fs::remove_file(leftover_meta);
            }
            Ok(())
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn remove_trash(&self, trash_name: &str) -> Result<(), DomainError> {
        let path = self.trash_dir().join(trash_name);
        tokio::task::spawn_blocking(move || match fs::remove_dir_all(&path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
            Err(e) => Err(io_err(e)),
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn read_trash(&self, trash_name: &str) -> Result<Option<String>, DomainError> {
        let path = self.trash_main_path(trash_name);
        tokio::task::spawn_blocking(move || match fs::read_to_string(&path) {
            Ok(s) => Ok(Some(s)),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
            Err(e) => Err(io_err(e)),
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn list_trash(&self) -> Result<Vec<String>, DomainError> {
        let dir = self.trash_dir();
        tokio::task::spawn_blocking(move || Ok(list_subdirs_sorted(&dir)))
            .await
            .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn copy_assets(&self, from_folder: &str, to_folder: &str) -> Result<(), DomainError> {
        if from_folder == to_folder {
            return Ok(());
        }
        let src_dir = self.pages_dir().join(from_folder).join("assets");
        let dst_dir = self.pages_dir().join(to_folder).join("assets");
        tokio::task::spawn_blocking(move || {
            let entries = match fs::read_dir(&src_dir) {
                Ok(e) => e,
                Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
                Err(e) => return Err(io_err(e)),
            };
            let mut created_dst = false;
            for entry in entries {
                let entry = entry.map_err(io_err)?;
                let ft = entry.file_type().map_err(io_err)?;
                if !ft.is_file() {
                    continue;
                }
                if !created_dst {
                    fs::create_dir_all(&dst_dir).map_err(io_err)?;
                    created_dst = true;
                }
                fs::copy(entry.path(), dst_dir.join(entry.file_name())).map_err(io_err)?;
            }
            Ok(())
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }
}

#[async_trait]
impl TrashStore for FsPageStore {
    async fn list(&self) -> Result<Vec<TrashEntry>, DomainError> {
        let store = self.clone();
        tokio::task::spawn_blocking(move || {
            let dirs = list_subdirs_sorted(&store.trash_dir());
            let mut entries = Vec::new();
            for dir in dirs {
                if let Some(entry) = store.read_trash_meta_sync(&dir)? {
                    entries.push(entry);
                }
            }
            Ok(entries)
        })
        .await
        .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn write_meta(&self, trash_name: &str, entry: &TrashEntry) -> Result<(), DomainError> {
        let path = self.trash_meta_path(trash_name);
        let json = serde_json::to_vec_pretty(entry).map_err(|e| DomainError::Io(e.to_string()))?;
        tokio::task::spawn_blocking(move || atomic_write_bytes(&path, &json))
            .await
            .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn read_meta(&self, trash_name: &str) -> Result<Option<TrashEntry>, DomainError> {
        let store = self.clone();
        let name = trash_name.to_string();
        tokio::task::spawn_blocking(move || store.read_trash_meta_sync(&name))
            .await
            .map_err(|e| DomainError::Io(e.to_string()))?
    }
}
