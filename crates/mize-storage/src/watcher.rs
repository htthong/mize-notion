use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use notify::RecursiveMode;
use notify_debouncer_mini::{new_debouncer, DebounceEventResult, Debouncer};

use mize_domain::DomainError;

pub struct WorkspaceWatcher {
    _debouncer: Debouncer<notify::RecommendedWatcher>,
}

fn should_ignore_path(path: &Path) -> bool {
    for comp in path.components() {
        let s = comp.as_os_str().to_string_lossy();
        if s == ".mize" || s == ".git" || s.contains(".tmp-") {
            return true;
        }
    }
    false
}

impl WorkspaceWatcher {
    pub fn start<F>(root: &Path, on_change: F) -> Result<Self, DomainError>
    where
        F: Fn(Vec<PathBuf>) + Send + Sync + 'static,
    {
        let pages_dir = root.join("pages");
        let trash_dir = root.join(".trash");
        let tasks_dir = root.join("tasks");
        fs::create_dir_all(&pages_dir).map_err(|e| DomainError::Io(e.to_string()))?;
        fs::create_dir_all(&trash_dir).map_err(|e| DomainError::Io(e.to_string()))?;
        fs::create_dir_all(&tasks_dir).map_err(|e| DomainError::Io(e.to_string()))?;

        let cb = Arc::new(on_change);
        let mut debouncer = new_debouncer(
            Duration::from_millis(350),
            move |res: DebounceEventResult| {
                if let Ok(events) = res {
                    let paths: Vec<PathBuf> = events
                        .into_iter()
                        .map(|ev| ev.path)
                        .filter(|p| !should_ignore_path(p))
                        .collect();
                    if !paths.is_empty() {
                        cb(paths);
                    }
                }
            },
        )
        .map_err(|e| DomainError::Io(format!("watcher init failed: {e}")))?;

        debouncer
            .watcher()
            .watch(&pages_dir, RecursiveMode::Recursive)
            .map_err(|e| DomainError::Io(format!("watch pages failed: {e}")))?;
        debouncer
            .watcher()
            .watch(&trash_dir, RecursiveMode::Recursive)
            .map_err(|e| DomainError::Io(format!("watch trash failed: {e}")))?;
        debouncer
            .watcher()
            .watch(&tasks_dir, RecursiveMode::Recursive)
            .map_err(|e| DomainError::Io(format!("watch tasks failed: {e}")))?;

        Ok(Self {
            _debouncer: debouncer,
        })
    }
}
