use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;

use chrono::{SecondsFormat, Utc};

use mize_domain::diff::{compute_line_diff, diff_stats};
use mize_domain::frontmatter::{parse_main, stringify_main};
use mize_domain::task_frontmatter::{parse_task, stringify_task};
use mize_domain::text::{new_short_id, page_folder, task_file_name};
use mize_domain::{
    ConflictDiffView, DomainError, MainFrontmatter, PendingFileChange, SecretFinding, SyncConflict,
    SyncConflictResolution, SyncFileRecord, SyncRemote, SyncState, SyncStateStore, SyncStatus,
    TaskFrontmatter,
};

use crate::blob::{
    collect_excluded_prefixes, git_blob_sha1, is_media_asset_rel_path, is_path_excluded,
    is_synced_rel_path, read_synced_file, remove_file_and_prune, scan_local_workspace,
    write_file_atomic, DEFAULT_GITIGNORE,
};
use crate::secret_scan::scan_bytes_for_secrets;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SyncOptions {
    pub allow_secrets: bool,
    pub skip_media: bool,
}

#[derive(Debug, Clone)]
pub struct SyncOutcome {
    pub state: SyncState,
    pub pulled_paths: Vec<String>,
    pub pushed_paths: Vec<String>,
}

pub struct SyncEngine {
    remote: Arc<dyn SyncRemote>,
    store: Arc<dyn SyncStateStore>,
}

impl SyncEngine {
    pub fn new(remote: Arc<dyn SyncRemote>, store: Arc<dyn SyncStateStore>) -> Self {
        Self { remote, store }
    }

    pub async fn count_dirty(
        root: &Path,
        store: &dyn SyncStateStore,
    ) -> Result<usize, DomainError> {
        Self::count_dirty_filtered(root, store, false).await
    }

    pub async fn count_dirty_filtered(
        root: &Path,
        store: &dyn SyncStateStore,
        skip_media: bool,
    ) -> Result<usize, DomainError> {
        let excluded = collect_excluded_prefixes(root);
        let local_files = scan_local_workspace(root)?;
        let records = store.list_files().await?;
        let mut base_shas: BTreeMap<String, Option<String>> = BTreeMap::new();
        for rec in records {
            base_shas.insert(rec.rel_path, rec.base_blob_sha);
        }

        let mut all_paths = BTreeSet::new();
        for k in local_files.keys() {
            all_paths.insert(k.clone());
        }
        for k in base_shas.keys() {
            all_paths.insert(k.clone());
        }

        let mut dirty = 0usize;
        for path in all_paths {
            if is_path_excluded(&path, &excluded) {
                continue;
            }
            if skip_media && is_media_asset_rel_path(&path) {
                continue;
            }
            let local_sha = local_files
                .get(&path)
                .map(|bytes| git_blob_sha1(&path, bytes));
            let base_sha = base_shas.get(&path).cloned().flatten();
            if local_sha != base_sha {
                dirty += 1;
            }
        }
        Ok(dirty)
    }

    pub async fn sync_once(
        &self,
        root: &Path,
        repo: &str,
        branch: &str,
        allow_secrets: bool,
    ) -> Result<SyncOutcome, DomainError> {
        self.sync_once_with_options(
            root,
            repo,
            branch,
            SyncOptions {
                allow_secrets,
                skip_media: false,
            },
        )
        .await
    }

    pub async fn sync_once_with_options(
        &self,
        root: &Path,
        repo: &str,
        branch: &str,
        opts: SyncOptions,
    ) -> Result<SyncOutcome, DomainError> {
        match self.sync_attempt(root, repo, branch, opts).await {
            Ok(outcome) => Ok(outcome),
            Err(DomainError::NonFastForward(_)) => {
                // Retry once against the updated remote HEAD without overwriting remote commits.
                self.sync_attempt(root, repo, branch, opts).await
            }
            Err(e) => Err(e),
        }
    }

    async fn sync_attempt(
        &self,
        root: &Path,
        repo: &str,
        branch: &str,
        opts: SyncOptions,
    ) -> Result<SyncOutcome, DomainError> {
        let repo = repo.trim();
        let branch = branch.trim();
        if repo.is_empty() || branch.is_empty() {
            return Err(DomainError::Validation(
                "Chưa cấu hình repository hoặc branch".into(),
            ));
        }

        let stored_repo = self.store.get_meta("repo").await?;
        let stored_branch = self.store.get_meta("branch").await?;
        if stored_repo.as_deref() != Some(repo) || stored_branch.as_deref() != Some(branch) {
            self.store.clear_all().await?;
        }

        let excluded = collect_excluded_prefixes(root);
        let mut local_files = scan_local_workspace(root)?;
        let snapshot = self.remote.fetch_tree(repo, branch).await?;
        let initial_empty_remote = snapshot.head.is_none();

        let mut remote_shas: BTreeMap<String, String> = BTreeMap::new();
        for entry in snapshot.entries {
            if is_synced_rel_path(&entry.path) {
                remote_shas.insert(entry.path, entry.sha);
            }
        }

        let mut base_shas: BTreeMap<String, Option<String>> = BTreeMap::new();
        for rec in self.store.list_files().await? {
            base_shas.insert(rec.rel_path, rec.base_blob_sha);
        }

        let mut all_paths = BTreeSet::new();
        for p in local_files.keys() {
            all_paths.insert(p.clone());
        }
        for p in remote_shas.keys() {
            all_paths.insert(p.clone());
        }
        for p in base_shas.keys() {
            all_paths.insert(p.clone());
        }

        let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
        let mut pulled_paths = Vec::new();
        let mut pending_push: Vec<(String, Option<String>, Option<Vec<u8>>)> = Vec::new();
        let mut conflicts = Vec::new();
        let mut deferred_local_media = 0usize;

        for path in all_paths {
            if is_path_excluded(&path, &excluded) {
                continue;
            }
            let local_bytes = local_files.get(&path);
            let local_sha = local_bytes.map(|b| git_blob_sha1(&path, b));
            let remote_sha = remote_shas.get(&path).cloned();
            let base_sha = base_shas.get(&path).cloned().flatten();

            if opts.skip_media && is_media_asset_rel_path(&path) {
                if local_sha != base_sha {
                    deferred_local_media += 1;
                }
                continue;
            }

            if local_sha == remote_sha {
                match local_sha {
                    Some(sha) => {
                        if base_sha.as_deref() != Some(sha.as_str()) {
                            self.store
                                .upsert_file(&SyncFileRecord {
                                    rel_path: path,
                                    base_blob_sha: Some(sha.clone()),
                                    local_blob_sha: Some(sha),
                                    last_synced_at: Some(now.clone()),
                                })
                                .await?;
                        }
                    }
                    None => {
                        if base_shas.contains_key(&path) {
                            self.store.delete_file(&path).await?;
                        }
                    }
                }
            } else if local_sha == base_sha {
                // Remote-only change -> pull
                if let Some(rsha) = remote_sha {
                    let bytes = self.remote.fetch_blob(repo, &rsha).await?;
                    write_file_atomic(root, &path, &bytes)?;
                    let actual_sha = git_blob_sha1(&path, &bytes);
                    self.store
                        .upsert_file(&SyncFileRecord {
                            rel_path: path.clone(),
                            base_blob_sha: Some(rsha),
                            local_blob_sha: Some(actual_sha),
                            last_synced_at: Some(now.clone()),
                        })
                        .await?;
                    pulled_paths.push(path);
                } else {
                    remove_file_and_prune(root, &path)?;
                    self.store.delete_file(&path).await?;
                    pulled_paths.push(path);
                }
            } else if remote_sha == base_sha {
                // Local-only change -> push
                if initial_empty_remote && path == ".gitignore" {
                    // bootstrap_branch creates .gitignore cleanly; avoid redundant re-upload unless user customized it.
                    if local_bytes.map(|b| b.as_slice()) == Some(DEFAULT_GITIGNORE) {
                        continue;
                    }
                }
                pending_push.push((path, local_sha, local_bytes.cloned()));
            } else {
                // Both diverged -> conflict
                let conflict = self
                    .build_conflict(
                        repo,
                        &path,
                        local_bytes.map(Vec::as_slice),
                        local_sha.as_deref().unwrap_or(""),
                        remote_sha.as_deref(),
                        base_sha,
                    )
                    .await?;
                conflicts.push(conflict);
            }
        }

        if !opts.allow_secrets && !pending_push.is_empty() {
            let mut secret_warnings: Vec<SecretFinding> = Vec::new();
            for (path, _, content) in &pending_push {
                if let Some(bytes) = content.as_deref() {
                    secret_warnings.extend(scan_bytes_for_secrets(path, bytes));
                }
            }
            if !secret_warnings.is_empty() {
                let last_sync_at = self.store.get_meta("last_sync_at").await?;
                return Ok(SyncOutcome {
                    state: SyncState {
                        status: SyncStatus::BlockedSecrets,
                        repo: Some(repo.to_string()),
                        branch: branch.to_string(),
                        dirty_count: pending_push.len() + conflicts.len() + deferred_local_media,
                        last_sync_at,
                        conflicts,
                        secret_warnings,
                        last_error: None,
                    },
                    pulled_paths,
                    pushed_paths: Vec::new(),
                });
            }
        }

        let mut pushed_paths = Vec::new();
        let mut latest_commit_sha = snapshot.head.as_ref().map(|h| h.commit_sha.clone());

        if !pending_push.is_empty() || (initial_empty_remote && !local_files.contains_key(".gitignore"))
        {
            let push_changes: Vec<PendingFileChange> = pending_push
                .iter()
                .map(|(path, _, content)| PendingFileChange {
                    path: path.clone(),
                    content: content.clone(),
                })
                .collect();
            let count = push_changes.len();
            let message = format!("chore(mize): sync {count} file(s)");
            let new_head = self
                .remote
                .push_commit(
                    repo,
                    branch,
                    snapshot.head.as_ref(),
                    &push_changes,
                    &message,
                )
                .await?;
            latest_commit_sha = Some(new_head.commit_sha);

            if initial_empty_remote && !local_files.contains_key(".gitignore") {
                write_file_atomic(root, ".gitignore", DEFAULT_GITIGNORE)?;
                let gi_sha = git_blob_sha1(".gitignore", DEFAULT_GITIGNORE);
                self.store
                    .upsert_file(&SyncFileRecord {
                        rel_path: ".gitignore".to_string(),
                        base_blob_sha: Some(gi_sha.clone()),
                        local_blob_sha: Some(gi_sha),
                        last_synced_at: Some(now.clone()),
                    })
                    .await?;
                local_files.insert(".gitignore".to_string(), DEFAULT_GITIGNORE.to_vec());
            }

            for (path, new_sha_opt, _) in pending_push {
                if let Some(sha) = new_sha_opt {
                    self.store
                        .upsert_file(&SyncFileRecord {
                            rel_path: path.clone(),
                            base_blob_sha: Some(sha.clone()),
                            local_blob_sha: Some(sha),
                            last_synced_at: Some(now.clone()),
                        })
                        .await?;
                } else {
                    self.store.delete_file(&path).await?;
                }
                pushed_paths.push(path);
            }
        }

        self.store.set_meta("repo", repo).await?;
        self.store.set_meta("branch", branch).await?;
        self.store.set_meta("last_sync_at", &now).await?;
        if let Some(sha) = latest_commit_sha {
            self.store.set_meta("last_commit_sha", &sha).await?;
        }

        let dirty_count = conflicts.len() + deferred_local_media;
        let status = if !conflicts.is_empty() {
            SyncStatus::Conflict
        } else if deferred_local_media > 0 {
            SyncStatus::Dirty
        } else {
            SyncStatus::Idle
        };

        Ok(SyncOutcome {
            state: SyncState {
                status,
                repo: Some(repo.to_string()),
                branch: branch.to_string(),
                dirty_count,
                last_sync_at: Some(now),
                conflicts,
                secret_warnings: Vec::new(),
                last_error: None,
            },
            pulled_paths,
            pushed_paths,
        })
    }

    pub async fn resolve_conflict(
        &self,
        root: &Path,
        repo: &str,
        branch: &str,
        path: &str,
        resolution: SyncConflictResolution,
    ) -> Result<(), DomainError> {
        if !is_synced_rel_path(path) {
            return Err(DomainError::Validation(format!(
                "Đường dẫn sync không hợp lệ: {path}"
            )));
        }
        let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);

        match resolution {
            SyncConflictResolution::Reload => {
                let snapshot = self.remote.fetch_tree(repo, branch).await?;
                if let Some(entry) = snapshot.entries.into_iter().find(|e| e.path == path) {
                    let bytes = self.remote.fetch_blob(repo, &entry.sha).await?;
                    write_file_atomic(root, path, &bytes)?;
                    let local_sha = git_blob_sha1(path, &bytes);
                    self.store
                        .upsert_file(&SyncFileRecord {
                            rel_path: path.to_string(),
                            base_blob_sha: Some(entry.sha),
                            local_blob_sha: Some(local_sha),
                            last_synced_at: Some(now),
                        })
                        .await?;
                } else {
                    remove_file_and_prune(root, path)?;
                    self.store.delete_file(path).await?;
                }
            }
            SyncConflictResolution::Overwrite => {
                let local_bytes = read_synced_file(root, path)?;
                let snapshot = self.remote.fetch_tree(repo, branch).await?;
                let change = PendingFileChange {
                    path: path.to_string(),
                    content: local_bytes.clone(),
                };
                let new_head = self
                    .remote
                    .push_commit(
                        repo,
                        branch,
                        snapshot.head.as_ref(),
                        &[change],
                        &format!("chore(mize): resolve conflict overwrite {path}"),
                    )
                    .await?;
                if let Some(bytes) = local_bytes {
                    let sha = git_blob_sha1(path, &bytes);
                    self.store
                        .upsert_file(&SyncFileRecord {
                            rel_path: path.to_string(),
                            base_blob_sha: Some(sha.clone()),
                            local_blob_sha: Some(sha),
                            last_synced_at: Some(now.clone()),
                        })
                        .await?;
                } else {
                    self.store.delete_file(path).await?;
                }
                self.store
                    .set_meta("last_commit_sha", &new_head.commit_sha)
                    .await?;
            }
            SyncConflictResolution::Duplicate => {
                if let Some(local_bytes) = read_synced_file(root, path)? {
                    self.save_duplicate_copy(root, path, &local_bytes)?;
                }
                let snapshot = self.remote.fetch_tree(repo, branch).await?;
                if let Some(entry) = snapshot.entries.into_iter().find(|e| e.path == path) {
                    let bytes = self.remote.fetch_blob(repo, &entry.sha).await?;
                    write_file_atomic(root, path, &bytes)?;
                    let local_sha = git_blob_sha1(path, &bytes);
                    self.store
                        .upsert_file(&SyncFileRecord {
                            rel_path: path.to_string(),
                            base_blob_sha: Some(entry.sha),
                            local_blob_sha: Some(local_sha),
                            last_synced_at: Some(now),
                        })
                        .await?;
                } else {
                    remove_file_and_prune(root, path)?;
                    self.store.delete_file(path).await?;
                }
            }
        }
        Ok(())
    }

    pub async fn compute_conflict_diff(
        &self,
        root: &Path,
        repo: &str,
        branch: &str,
        path: &str,
    ) -> Result<ConflictDiffView, DomainError> {
        if !is_synced_rel_path(path) {
            return Err(DomainError::Validation(format!(
                "Đường dẫn sync không hợp lệ: {path}"
            )));
        }
        let local_bytes = read_synced_file(root, path)?.unwrap_or_default();
        let local_text = String::from_utf8_lossy(&local_bytes).into_owned();

        let snapshot = self.remote.fetch_tree(repo, branch).await?;
        let remote_bytes = match snapshot.entries.into_iter().find(|e| e.path == path) {
            Some(entry) => self.remote.fetch_blob(repo, &entry.sha).await?,
            None => Vec::new(),
        };
        let remote_text = String::from_utf8_lossy(&remote_bytes).into_owned();

        let title = extract_title_hint(path, Some(&local_bytes), Some(&remote_bytes));
        let diff = compute_line_diff(&remote_text, &local_text);
        let stats = diff_stats(&diff);
        Ok(ConflictDiffView {
            path: path.to_string(),
            title,
            local_text,
            remote_text,
            diff,
            stats,
        })
    }

    fn save_duplicate_copy(
        &self,
        root: &Path,
        path: &str,
        local_bytes: &[u8],
    ) -> Result<(), DomainError> {
        let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
        if path.starts_with("pages/") && path.ends_with("/main.md") {
            if let Ok(raw) = std::str::from_utf8(local_bytes) {
                if let Ok((fm, body)) = parse_main(raw) {
                    let new_id = new_short_id();
                    let new_title = format!("{} (bản cục bộ)", fm.title);
                    let new_folder = page_folder(&new_title, &new_id);
                    let next_fm = MainFrontmatter {
                        id: new_id,
                        title: new_title,
                        parent_id: fm.parent_id,
                        created: now.clone(),
                        updated: now,
                        icon: fm.icon,
                        no_sync: fm.no_sync,
                        is_template: fm.is_template,
                    };
                    let next_raw = stringify_main(&next_fm, &body);
                    let copy_path = format!("pages/{new_folder}/main.md");
                    return write_file_atomic(root, &copy_path, next_raw.as_bytes());
                }
            }
        }
        if path.starts_with("tasks/") && path.ends_with(".md") {
            if let Ok(raw) = std::str::from_utf8(local_bytes) {
                if let Ok((fm, notes)) = parse_task(raw) {
                    let new_id = new_short_id();
                    let new_title = format!("{} (bản cục bộ)", fm.title);
                    let file_name = task_file_name(&new_title, &new_id);
                    let next_fm = TaskFrontmatter {
                        id: new_id,
                        title: new_title,
                        status: fm.status,
                        due_date: fm.due_date,
                        due_time: fm.due_time,
                        reminder_at: fm.reminder_at,
                        repeat: fm.repeat,
                        page_id: fm.page_id,
                        completed_at: fm.completed_at,
                        created: now.clone(),
                        updated: now,
                    };
                    let next_raw = stringify_task(&next_fm, &notes);
                    let copy_path = format!("tasks/{file_name}");
                    return write_file_atomic(root, &copy_path, next_raw.as_bytes());
                }
            }
        }
        let stamp = Utc::now().format("%Y%m%dT%H%M%SZ").to_string();
        let copy_path = match path.rsplit_once('.') {
            Some((stem, ext)) => format!("{stem}.conflict-{stamp}.{ext}"),
            None => format!("{path}.conflict-{stamp}"),
        };
        write_file_atomic(root, &copy_path, local_bytes)
    }

    async fn build_conflict(
        &self,
        repo: &str,
        path: &str,
        local_bytes: Option<&[u8]>,
        local_sha: &str,
        remote_sha: Option<&str>,
        base_sha: Option<String>,
    ) -> Result<SyncConflict, DomainError> {
        let (remote_bytes, remote_preview) = if let Some(rsha) = remote_sha {
            let bytes = self.remote.fetch_blob(repo, rsha).await?;
            let preview = build_remote_preview(path, &bytes);
            (Some(bytes), preview)
        } else {
            (None, Some("(đã bị xóa trên GitHub)".to_string()))
        };

        let page_id = extract_page_id_hint(path, local_bytes, remote_bytes.as_deref());
        let title = extract_title_hint(path, local_bytes, remote_bytes.as_deref());

        Ok(SyncConflict {
            page_id,
            path: path.to_string(),
            title,
            local_sha: local_sha.to_string(),
            remote_sha: remote_sha.unwrap_or("").to_string(),
            base_sha,
            remote_preview,
        })
    }
}

fn truncate_preview(raw: &str) -> String {
    let trimmed = raw.trim();
    let mut out: String = trimmed.chars().take(240).collect();
    if trimmed.chars().count() > 240 {
        out.push('…');
    }
    out
}

fn format_task_summary(fm: &TaskFrontmatter, notes: &str) -> String {
    let trimmed_notes = notes.trim();
    if !trimmed_notes.is_empty() {
        return trimmed_notes.to_string();
    }
    match (&fm.due_date, &fm.due_time) {
        (Some(d), Some(t)) => format!("{} ({d} {t})", fm.title),
        (Some(d), None) => format!("{} ({d})", fm.title),
        _ => fm.title.clone(),
    }
}

fn build_remote_preview(path: &str, bytes: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(bytes).ok()?;
    let preview_source = if path.starts_with("tasks/") {
        match parse_task(text) {
            Ok((fm, notes)) => format_task_summary(&fm, &notes),
            Err(_) => text.to_string(),
        }
    } else if let Ok((_, body)) = parse_main(text) {
        body
    } else if let Ok((fm, notes)) = parse_task(text) {
        format_task_summary(&fm, &notes)
    } else {
        text.to_string()
    };
    Some(truncate_preview(&preview_source))
}

fn extract_page_id_hint(
    path: &str,
    local_bytes: Option<&[u8]>,
    remote_bytes: Option<&[u8]>,
) -> Option<String> {
    if path.starts_with("tasks/") {
        return None;
    }
    for candidate in [local_bytes, remote_bytes].into_iter().flatten() {
        if let Ok(raw) = std::str::from_utf8(candidate) {
            if let Ok((fm, _)) = parse_main(raw) {
                return Some(fm.id);
            }
        }
    }
    if path.starts_with("pages/") && path.ends_with("/main.md") {
        let folder = path
            .strip_prefix("pages/")
            .and_then(|s| s.strip_suffix("/main.md"))
            .unwrap_or("");
        if let Some((_, id)) = folder.rsplit_once('_') {
            if !id.is_empty() {
                return Some(id.to_string());
            }
        }
    }
    None
}

fn extract_title_from_str(path: &str, raw: &str) -> Option<String> {
    let title = if path.starts_with("tasks/") {
        parse_task(raw)
            .ok()
            .map(|(fm, _)| fm.title)
            .or_else(|| parse_main(raw).ok().map(|(fm, _)| fm.title))
    } else {
        parse_main(raw)
            .ok()
            .map(|(fm, _)| fm.title)
            .or_else(|| parse_task(raw).ok().map(|(fm, _)| fm.title))
    };
    title.filter(|t| !t.trim().is_empty())
}

fn extract_title_hint(
    path: &str,
    local_bytes: Option<&[u8]>,
    remote_bytes: Option<&[u8]>,
) -> String {
    for candidate in [local_bytes, remote_bytes].into_iter().flatten() {
        if let Ok(raw) = std::str::from_utf8(candidate) {
            if let Some(title) = extract_title_from_str(path, raw) {
                return title;
            }
        }
    }
    path.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_title_hint_prefers_task_parser_for_tasks_and_falls_back_cleanly() {
        let task_raw = b"---\nid: t1\ntitle: Nhac hop\nstatus: todo\ncreated: 2026-11-30T08:00:00Z\nupdated: 2026-11-30T08:00:00Z\n---\n";
        assert_eq!(
            extract_title_hint("tasks/nhac-hop_t1.md", Some(task_raw), None),
            "Nhac hop"
        );
        // Invalid task status fails parse_task and falls back to parse_main cleanly.
        let bad_task_status = b"---\nid: t1\ntitle: Fallback title\nstatus: invalid\ncreated: 2026-11-30T08:00:00Z\nupdated: 2026-11-30T08:00:00Z\n---\n";
        assert_eq!(
            extract_title_hint("tasks/fallback_t1.md", None, Some(bad_task_status)),
            "Fallback title"
        );
        assert_eq!(
            extract_title_hint("tasks/missing_t1.md", Some(b"plain text"), None),
            "tasks/missing_t1.md"
        );
    }
}
