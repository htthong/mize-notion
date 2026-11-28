use similar::{ChangeTag, TextDiff};

use crate::models::{DiffKind, DiffLine, DiffStats};

pub fn compute_line_diff(old_text: &str, new_text: &str) -> Vec<DiffLine> {
    let a = old_text.replace("\r\n", "\n");
    let b = new_text.replace("\r\n", "\n");
    if a.is_empty() && b.is_empty() {
        return Vec::new();
    }

    let diff = TextDiff::from_lines(&a, &b);
    diff.iter_all_changes()
        .map(|change| {
            let kind = match change.tag() {
                ChangeTag::Equal => DiffKind::Same,
                ChangeTag::Insert => DiffKind::Add,
                ChangeTag::Delete => DiffKind::Del,
            };
            let text = change.value().trim_end_matches('\n').to_string();
            DiffLine { kind, text }
        })
        .collect()
}

pub fn diff_stats(lines: &[DiffLine]) -> DiffStats {
    let mut added = 0;
    let mut removed = 0;
    for l in lines {
        match l.kind {
            DiffKind::Add => added += 1,
            DiffKind::Del => removed += 1,
            DiffKind::Same => {}
        }
    }
    DiffStats { added, removed }
}
