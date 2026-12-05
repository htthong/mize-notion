use std::collections::BTreeSet;

use mize_domain::frontmatter::parse_main;
use mize_domain::PendingFileChange;

fn parse_page_folder_from_main_path(path: &str) -> Option<&str> {
    let rest = path.strip_prefix("pages/")?;
    let folder = rest.strip_suffix("/main.md")?;
    if folder.is_empty() || folder.contains('/') {
        return None;
    }
    Some(folder)
}

fn is_task_md_path(path: &str) -> bool {
    match path.strip_prefix("tasks/") {
        Some(file) => !file.is_empty() && !file.contains('/') && file.ends_with(".md"),
        None => false,
    }
}

fn plural_word<'a>(count: usize, singular: &'a str, plural: &'a str) -> &'a str {
    if count == 1 {
        singular
    } else {
        plural
    }
}

fn truncate_commit_message(base: &str, detail: Option<&str>) -> String {
    const MAX_LEN: usize = 120;
    let full = match detail {
        Some(d) if !d.is_empty() => format!("{base} ({d})"),
        _ => base.to_string(),
    };
    if full.chars().count() <= MAX_LEN {
        return full;
    }
    if let Some(d) = detail {
        let base_len = base.chars().count();
        // Reserve 4 chars for " (" + "…)"
        if base_len + 5 <= MAX_LEN {
            let avail = MAX_LEN - base_len - 4;
            let trimmed: String = d.chars().take(avail).collect();
            let trimmed = trimmed.trim_end_matches(|c: char| c.is_whitespace() || c == ',');
            if !trimmed.is_empty() {
                return format!("{base} ({trimmed}…)");
            }
        }
    }
    let mut out: String = full.chars().take(MAX_LEN - 1).collect();
    out.push('…');
    out
}

pub fn build_sync_commit_message(changes: &[PendingFileChange]) -> String {
    let mut seen_pages = BTreeSet::new();
    let mut page_count = 0usize;
    let mut page_names: Vec<String> = Vec::new();
    let mut task_count = 0usize;
    let mut other_count = 0usize;

    for ch in changes {
        if let Some(folder) = parse_page_folder_from_main_path(&ch.path) {
            if seen_pages.insert(ch.path.as_str()) {
                page_count += 1;
                if let Some(bytes) = ch.content.as_deref() {
                    let name = std::str::from_utf8(bytes)
                        .ok()
                        .and_then(|raw| parse_main(raw).ok())
                        .map(|(fm, _)| fm.title.trim().to_string())
                        .filter(|t| !t.is_empty())
                        .unwrap_or_else(|| folder.to_string());
                    if !page_names.contains(&name) {
                        page_names.push(name);
                    }
                }
            }
        } else if is_task_md_path(&ch.path) {
            task_count += 1;
        } else {
            other_count += 1;
        }
    }

    if page_count == 0 && task_count == 0 {
        let total = other_count;
        return truncate_commit_message(
            &format!("sync: update {total} {}", plural_word(total, "file", "files")),
            None,
        );
    }

    let mut summary_parts = Vec::new();
    if page_count > 0 {
        summary_parts.push(format!(
            "{page_count} {}",
            plural_word(page_count, "page", "pages")
        ));
    }
    if task_count > 0 {
        summary_parts.push(format!(
            "{task_count} {}",
            plural_word(task_count, "task", "tasks")
        ));
    }
    if other_count > 0 {
        summary_parts.push(format!(
            "{other_count} {}",
            plural_word(other_count, "file", "files")
        ));
    }

    let base = format!("sync: update {}", summary_parts.join(", "));
    let detail = if page_names.is_empty() {
        None
    } else if page_names.len() <= 3 {
        Some(page_names.join(", "))
    } else {
        let extra = page_names.len() - 3;
        Some(format!("{}, +{extra} more", page_names[..3].join(", ")))
    };

    truncate_commit_message(&base, detail.as_deref())
}
