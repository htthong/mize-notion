use serde::Serialize;
use serde_yaml::Value;

use crate::error::DomainError;
use crate::models::MainFrontmatter;

fn is_false(v: &bool) -> bool {
    !*v
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FrontmatterSer<'a> {
    id: &'a str,
    title: &'a str,
    parent_id: &'a str,
    created: &'a str,
    updated: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon: Option<&'a str>,
    #[serde(skip_serializing_if = "is_false")]
    no_sync: bool,
    #[serde(skip_serializing_if = "is_false")]
    is_template: bool,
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

fn get_bool_flag(map: &serde_yaml::Mapping, key: &str) -> bool {
    matches!(
        map.get(Value::String(key.to_string())),
        Some(Value::Bool(true))
    ) || matches!(
        map.get(Value::String(key.to_string())),
        Some(Value::String(s)) if s.trim().eq_ignore_ascii_case("true")
    )
}

pub fn parse_main(raw: &str) -> Result<(MainFrontmatter, String), DomainError> {
    let stripped_bom = raw.strip_prefix('\u{FEFF}').unwrap_or(raw);
    let normalized = stripped_bom.replace("\r\n", "\n");

    let rest = normalized
        .strip_prefix("---\n")
        .ok_or_else(|| DomainError::Validation("missing YAML frontmatter".to_string()))?;

    let (yaml_str, body) = if let Some(idx) = rest.find("\n---\n") {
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

    let id = get_field(map, "id").unwrap_or_default();
    let title = get_field(map, "title").unwrap_or_default();
    let parent_id = get_field(map, "parentId")
        .filter(|s| !s.trim().is_empty() && s != "undefined")
        .unwrap_or_else(|| "root".to_string());
    let created = get_field(map, "created").unwrap_or_default();
    let updated = get_field(map, "updated").unwrap_or_default();

    for (name, val) in [
        ("id", &id),
        ("title", &title),
        ("created", &created),
        ("updated", &updated),
    ] {
        if val.is_empty() || val == "undefined" {
            return Err(DomainError::Validation(format!(
                "missing or invalid frontmatter field: {name}"
            )));
        }
    }

    let icon = get_field(map, "icon")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && s != "undefined");

    let no_sync = get_bool_flag(map, "noSync");
    let is_template = get_bool_flag(map, "isTemplate");

    Ok((
        MainFrontmatter {
            id,
            title,
            parent_id,
            created,
            updated,
            icon,
            no_sync,
            is_template,
        },
        body,
    ))
}

pub fn stringify_main(meta: &MainFrontmatter, body: &str) -> String {
    let clean_icon = meta
        .icon
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let fm = FrontmatterSer {
        id: &meta.id,
        title: &meta.title,
        parent_id: &meta.parent_id,
        created: &meta.created,
        updated: &meta.updated,
        icon: clean_icon,
        no_sync: meta.no_sync,
        is_template: meta.is_template,
    };

    let yaml = serde_yaml::to_string(&fm).expect("frontmatter serialization cannot fail");
    let clean_body = body.replace("\r\n", "\n");
    if clean_body.is_empty() {
        format!("---\n{yaml}---\n")
    } else {
        format!("---\n{yaml}---\n{clean_body}")
    }
}
