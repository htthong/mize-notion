use serde::Serialize;
use serde_yaml::Value;

use crate::error::DomainError;
use crate::models::{TaskFrontmatter, TaskRepeat, TaskStatus};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TaskFrontmatterSer<'a> {
    id: &'a str,
    title: &'a str,
    status: TaskStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    due_date: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    due_time: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reminder_at: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    repeat: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    page_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    completed_at: Option<&'a str>,
    created: &'a str,
    updated: &'a str,
}

fn scalar_to_string(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn get_field(map: &serde_yaml::Mapping, key: &str) -> Option<String> {
    map.get(Value::String(key.to_string()))
        .and_then(scalar_to_string)
}

fn clean_opt_str(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("undefined")
        || trimmed.eq_ignore_ascii_case("null")
    {
        None
    } else {
        Some(trimmed)
    }
}

fn get_optional_field(map: &serde_yaml::Mapping, key: &str) -> Option<String> {
    get_field(map, key).and_then(|s| clean_opt_str(&s).map(str::to_string))
}

fn required_field(map: &serde_yaml::Mapping, key: &str) -> Result<String, DomainError> {
    let val = get_field(map, key)
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if val.is_empty() || val.eq_ignore_ascii_case("undefined") {
        return Err(DomainError::Validation(format!(
            "missing or invalid frontmatter field: {key}"
        )));
    }
    Ok(val)
}

/// Parses a task Markdown document (`---\n...\n---` + notes body) into `TaskFrontmatter` and notes.
pub fn parse_task(raw: &str) -> Result<(TaskFrontmatter, String), DomainError> {
    let stripped_bom = raw.strip_prefix('\u{FEFF}').unwrap_or(raw);
    let normalized = stripped_bom.replace("\r\n", "\n");

    let rest = normalized
        .strip_prefix("---\n")
        .ok_or_else(|| DomainError::Validation("missing YAML frontmatter".to_string()))?;

    let (yaml_str, notes) = if let Some(idx) = rest.find("\n---\n") {
        (&rest[..idx], rest[idx + 5..].to_string())
    } else if let Some(yaml_only) = rest.strip_suffix("\n---") {
        (yaml_only, String::new())
    } else if rest == "---" || rest == "---\n" {
        ("", String::new())
    } else {
        return Err(DomainError::Validation(
            "unterminated YAML frontmatter".to_string(),
        ));
    };

    let doc: Value = serde_yaml::from_str(yaml_str)
        .map_err(|e| DomainError::Validation(format!("invalid YAML frontmatter: {e}")))?;

    let map = doc
        .as_mapping()
        .ok_or_else(|| DomainError::Validation("frontmatter must be a mapping".to_string()))?;

    let id = required_field(map, "id")?;
    let title = required_field(map, "title")?;
    let created = required_field(map, "created")?;
    let updated = required_field(map, "updated")?;

    let status = match map.get(Value::String("status".to_string())) {
        None | Some(Value::Null) => TaskStatus::Todo,
        Some(Value::String(s)) if s.trim().is_empty() => TaskStatus::Todo,
        Some(Value::String(s)) => TaskStatus::parse(s).ok_or_else(|| {
            DomainError::Validation(format!("invalid task status: {}", s.trim()))
        })?,
        Some(other) => {
            return Err(DomainError::Validation(format!(
                "invalid task status: {other:?}"
            )));
        }
    };

    Ok((
        TaskFrontmatter {
            id,
            title,
            status,
            due_date: get_optional_field(map, "dueDate"),
            due_time: get_optional_field(map, "dueTime"),
            reminder_at: get_optional_field(map, "reminderAt"),
            repeat: get_optional_field(map, "repeat").as_deref().and_then(TaskRepeat::parse),
            page_id: get_optional_field(map, "pageId"),
            completed_at: get_optional_field(map, "completedAt"),
            created,
            updated,
        },
        notes,
    ))
}

/// Serializes `TaskFrontmatter` and notes body into normalized YAML frontmatter + Markdown text.
pub fn stringify_task(meta: &TaskFrontmatter, notes: &str) -> String {
    let fm = TaskFrontmatterSer {
        id: meta.id.trim(),
        title: meta.title.trim(),
        status: meta.status,
        due_date: meta.due_date.as_deref().and_then(clean_opt_str),
        due_time: meta.due_time.as_deref().and_then(clean_opt_str),
        reminder_at: meta.reminder_at.as_deref().and_then(clean_opt_str),
        repeat: meta.repeat.map(|r| r.as_str()),
        page_id: meta.page_id.as_deref().and_then(clean_opt_str),
        completed_at: meta.completed_at.as_deref().and_then(clean_opt_str),
        created: meta.created.trim(),
        updated: meta.updated.trim(),
    };

    let yaml = serde_yaml::to_string(&fm).expect("task frontmatter serialization cannot fail");
    let clean_notes = notes.replace("\r\n", "\n");
    if clean_notes.is_empty() {
        format!("---\n{yaml}---\n")
    } else {
        format!("---\n{yaml}---\n{clean_notes}")
    }
}
