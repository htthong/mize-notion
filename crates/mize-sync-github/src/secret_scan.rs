use std::sync::OnceLock;

use regex::Regex;

use mize_domain::frontmatter::parse_main;
use mize_domain::SecretFinding;

use crate::blob::is_text_rel_path;

struct SecretRule {
    kind: &'static str,
    regex: Regex,
    value_group: usize,
    is_pem: bool,
}

fn secret_rules() -> &'static [SecretRule] {
    static RULES: OnceLock<Vec<SecretRule>> = OnceLock::new();
    RULES.get_or_init(|| {
        let specs: [(&str, &str, usize, bool); 13] = [
            ("Anthropic API Key", r"\bsk-ant-[A-Za-z0-9_-]{20,}\b", 0, false),
            (
                "OpenRouter API Key",
                r"\bsk-or-v1-[0-9a-fA-F]{40,}\b",
                0,
                false,
            ),
            (
                "Stripe Secret Key",
                r"\b[rs]k_(?:live|test)_[0-9A-Za-z]{20,}\b",
                0,
                false,
            ),
            (
                "OpenAI API Key",
                r"\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b",
                0,
                false,
            ),
            (
                "GitHub Fine-grained PAT",
                r"\bgithub_pat_[A-Za-z0-9_]{20,}\b",
                0,
                false,
            ),
            (
                "GitHub Token",
                r"\bgh[pousr]_[A-Za-z0-9]{20,}\b",
                0,
                false,
            ),
            (
                "Google / Gemini API Key",
                r"\bAIza[0-9A-Za-z_-]{35}\b",
                0,
                false,
            ),
            (
                "AWS Access Key ID",
                r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b",
                0,
                false,
            ),
            ("Slack Token", r"\bxox[baprs]-[0-9A-Za-z-]{10,}\b", 0, false),
            ("HuggingFace Token", r"\bhf_[A-Za-z0-9]{25,}\b", 0, false),
            ("Groq API Key", r"\bgsk_[A-Za-z0-9]{25,}\b", 0, false),
            (
                "Private Key (PEM)",
                r"-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----",
                0,
                true,
            ),
            (
                "API Key / Secret",
                r#"(?i)\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|client[_-]?secret|private[_-]?key|auth[_-]?token)\s*[:=]\s*["']?([A-Za-z0-9_\-\.]{20,})["']?"#,
                1,
                false,
            ),
        ];

        specs
            .into_iter()
            .map(|(kind, pattern, value_group, is_pem)| SecretRule {
                kind,
                regex: Regex::new(pattern).expect("secret regex must compile"),
                value_group,
                is_pem,
            })
            .collect()
    })
}

fn is_likely_placeholder(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    if lower.contains("example")
        || lower.contains("placeholder")
        || lower.contains("your_")
        || lower.contains("your-")
        || lower.contains("dummy")
        || lower.contains("sample")
        || lower.contains("xxxx")
        || lower.contains("****")
    {
        return true;
    }
    let mut chars = value.chars();
    if let Some(first) = chars.next() {
        if chars.all(|c| c == first) {
            return true;
        }
    }
    false
}

/// Never return raw secret values in findings/UI/logs.
pub fn mask_secret(raw: &str, is_pem: bool) -> String {
    if is_pem {
        return raw.to_string();
    }
    let chars: Vec<char> = raw.chars().collect();
    if chars.len() <= 10 {
        return "••••••••".to_string();
    }
    let prefix: String = chars.iter().take(6).collect();
    let suffix: String = chars[chars.len() - 4..].iter().collect();
    format!("{prefix}••••{suffix}")
}

fn extract_page_id_from_rel_path(rel_path: &str) -> Option<String> {
    if rel_path.starts_with("pages/") {
        let folder = rel_path
            .strip_prefix("pages/")
            .and_then(|s| s.split('/').next())
            .unwrap_or("");
        if let Some((_, id)) = folder.rsplit_once('_') {
            if !id.is_empty() {
                return Some(id.to_string());
            }
        }
    }
    None
}

fn scan_lines<'a>(
    lines: impl Iterator<Item = (usize, &'a str)>,
    rel_path: &str,
    page_id: &Option<String>,
    title: &str,
    findings: &mut Vec<SecretFinding>,
) {
    let rules = secret_rules();
    for (line_num, line_text) in lines {
        let mut seen_spans: Vec<(usize, usize)> = Vec::new();
        for rule in rules {
            for caps in rule.regex.captures_iter(line_text) {
                let Some(full_m) = caps.get(0) else {
                    continue;
                };
                let value_m = caps.get(rule.value_group).unwrap_or(full_m);
                let span = (full_m.start(), full_m.end());
                if seen_spans
                    .iter()
                    .any(|&(s, e)| span.0 < e && span.1 > s)
                {
                    continue;
                }
                let secret_str = value_m.as_str();
                if rule.value_group > 0 && is_likely_placeholder(secret_str) {
                    continue;
                }
                seen_spans.push(span);
                findings.push(SecretFinding {
                    page_id: page_id.clone(),
                    path: rel_path.to_string(),
                    title: title.to_string(),
                    kind: rule.kind.to_string(),
                    masked_match: mask_secret(secret_str, rule.is_pem),
                    line: line_num,
                });
            }
        }
    }
}

/// Scans a pending synced text file for API keys / private tokens.
/// Returns masked findings (never exposes the raw secret).
pub fn scan_bytes_for_secrets(rel_path: &str, bytes: &[u8]) -> Vec<SecretFinding> {
    if !is_text_rel_path(rel_path) {
        return Vec::new();
    }
    let Ok(text) = std::str::from_utf8(bytes) else {
        return Vec::new();
    };

    let mut findings = Vec::new();
    if (rel_path.starts_with("pages/") || rel_path.starts_with(".trash/"))
        && rel_path.ends_with("/main.md")
    {
        if let Ok((fm, body)) = parse_main(text) {
            let page_id = Some(fm.id);
            let title = if fm.title.trim().is_empty() {
                rel_path.to_string()
            } else {
                fm.title
            };
            scan_lines(
                std::iter::once((1usize, title.as_str())),
                rel_path,
                &page_id,
                &title,
                &mut findings,
            );
            let body_lines = body
                .lines()
                .enumerate()
                .map(|(idx, line)| (idx + 1, line));
            scan_lines(body_lines, rel_path, &page_id, &title, &mut findings);
            return findings;
        }
    }

    let page_id = extract_page_id_from_rel_path(rel_path);
    let lines = text.lines().enumerate().map(|(idx, line)| (idx + 1, line));
    scan_lines(lines, rel_path, &page_id, rel_path, &mut findings);
    findings
}
