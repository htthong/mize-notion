use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

use async_trait::async_trait;

use mize_domain::{DomainError, TaskStore};

use crate::fs_pages::atomic_write_bytes;

#[derive(Debug, Clone)]
pub struct FsTaskStore {
    root: PathBuf,
}

impl FsTaskStore {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn tasks_dir(&self) -> PathBuf {
        self.root.join("tasks")
    }

    fn resolve_task_path(&self, file_name: &str) -> Result<PathBuf, DomainError> {
        validate_task_file_name(file_name)?;
        Ok(self.tasks_dir().join(file_name))
    }
}

pub(crate) fn validate_task_file_name(file_name: &str) -> Result<(), DomainError> {
    if file_name.is_empty()
        || file_name.trim() != file_name
        || file_name.starts_with('.')
        || file_name.contains(".tmp-")
        || file_name.contains('/')
        || file_name.contains('\\')
        || file_name.contains("..")
        || file_name.contains(':')
        || file_name.contains('\0')
        || !file_name.ends_with(".md")
    {
        return Err(DomainError::Validation(format!(
            "invalid task filename: {file_name}"
        )));
    }
    let mut comps = Path::new(file_name).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(seg)), None) if seg.to_str() == Some(file_name) => Ok(()),
        _ => Err(DomainError::Validation(format!(
            "invalid task filename: {file_name}"
        ))),
    }
}

pub(crate) fn list_task_files_sync(dir: &Path) -> Result<Vec<String>, DomainError> {
    let entries = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(DomainError::Io(e.to_string())),
    };
    let mut out = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| DomainError::Io(e.to_string()))?;
        let is_file = entry.file_type().map(|t| t.is_file()).unwrap_or(false);
        if !is_file {
            continue;
        }
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if validate_task_file_name(&name).is_ok() {
            out.push(name);
        }
    }
    out.sort();
    Ok(out)
}

#[async_trait]
impl TaskStore for FsTaskStore {
    async fn read_task(&self, file_name: &str) -> Result<Option<String>, DomainError> {
        let path = self.resolve_task_path(file_name)?;
        match tokio::fs::read_to_string(&path).await {
            Ok(content) => Ok(Some(content)),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
            Err(e) => Err(DomainError::Io(e.to_string())),
        }
    }

    async fn write_task(&self, file_name: &str, raw: &str) -> Result<(), DomainError> {
        let path = self.resolve_task_path(file_name)?;
        let bytes = raw.as_bytes().to_vec();
        tokio::task::spawn_blocking(move || atomic_write_bytes(&path, &bytes))
            .await
            .map_err(|e| DomainError::Io(e.to_string()))?
    }

    async fn delete_task(&self, file_name: &str) -> Result<bool, DomainError> {
        let path = self.resolve_task_path(file_name)?;
        match tokio::fs::remove_file(&path).await {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
            Err(e) => Err(DomainError::Io(e.to_string())),
        }
    }

    async fn list_task_files(&self) -> Result<Vec<String>, DomainError> {
        let dir = self.tasks_dir();
        tokio::task::spawn_blocking(move || list_task_files_sync(&dir))
            .await
            .map_err(|e| DomainError::Io(e.to_string()))?
    }
}
