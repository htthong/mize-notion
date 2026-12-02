use std::collections::HashMap;
use std::sync::OnceLock;

use rand::Rng;
use regex::Regex;
use unicode_normalization::UnicodeNormalization;

use crate::models::{PageImageRef, PageLink};

fn is_combining_mark(c: char) -> bool {
    matches!(c as u32, 0x0300..=0x036F)
}

/// Fold Vietnamese text for accent-insensitive matching:
/// maps `đ`/`Đ` -> `d`, decomposes Unicode NFD, strips combining marks, and lowercases.
pub fn fold_vi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            'đ' | 'Đ' => out.push('d'),
            _ => {
                for dec in ch.nfd() {
                    if !is_combining_mark(dec) {
                        for lc in dec.to_lowercase() {
                            out.push(lc);
                        }
                    }
                }
            }
        }
    }
    out
}

pub fn slugify(input: &str) -> String {
    let folded = fold_vi(input);
    let mut slug = String::new();
    let mut prev_dash = true;
    for ch in folded.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch);
            prev_dash = false;
        } else if !prev_dash {
            slug.push('-');
            prev_dash = true;
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    if slug.len() > 60 {
        slug.truncate(60);
        while slug.ends_with('-') {
            slug.pop();
        }
    }
    if slug.is_empty() {
        "untitled".to_string()
    } else {
        slug
    }
}

pub fn page_folder(title: &str, id: &str) -> String {
    format!("{}_{}", slugify(title), id)
}

pub fn task_file_name(title: &str, id: &str) -> String {
    format!("{}_{}.md", slugify(title), id)
}

pub fn trash_name_for(id: &str, deleted_at: &str) -> String {
    let ts: String = deleted_at
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect();
    format!("{id}_{ts}")
}

pub fn new_short_id() -> String {
    const ALPHABET: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut rng = rand::thread_rng();
    (0..4)
        .map(|_| ALPHABET[rng.gen_range(0..ALPHABET.len())] as char)
        .collect()
}

pub fn extract_links(body: &str) -> Vec<PageLink> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"\[\[page:([A-Za-z0-9]+)\|([^\]]+)\]\]").expect("valid page link regex")
    });
    re.captures_iter(body)
        .filter_map(|cap| {
            let id = cap.get(1)?.as_str().to_string();
            let title = cap.get(2)?.as_str().to_string();
            Some(PageLink { id, title })
        })
        .collect()
}

fn percent_decode_asset(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn normalize_asset_filename(raw: &str) -> Option<String> {
    let stripped = raw
        .trim()
        .trim_matches(|c| c == '<' || c == '>')
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .trim();
    let without_prefix = stripped
        .strip_prefix("./assets/")
        .or_else(|| stripped.strip_prefix("assets/"))
        .unwrap_or(stripped);
    let decoded = percent_decode_asset(without_prefix).trim().to_string();
    if decoded.is_empty()
        || decoded == "."
        || decoded.contains("..")
        || decoded.contains('/')
        || decoded.contains('\\')
        || decoded.contains('\0')
    {
        return None;
    }
    Some(decoded)
}

pub fn extract_image_refs(body: &str) -> Vec<PageImageRef> {
    static RE_MD_IMG: OnceLock<Regex> = OnceLock::new();
    static RE_HTML_IMG: OnceLock<Regex> = OnceLock::new();
    static RE_HTML_ALT: OnceLock<Regex> = OnceLock::new();

    let re_md = RE_MD_IMG.get_or_init(|| {
        Regex::new(
            r#"!\[([^\]]*)\]\(\s*(?:<(\./assets/[^>\r\n]+)>|(\./assets/[^)\r\n]+?))(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'))?\s*\)"#,
        )
        .expect("valid markdown image regex")
    });
    let re_html = RE_HTML_IMG.get_or_init(|| {
        Regex::new(
            r#"(?is)<img\b[^>]*?\bsrc\s*=\s*(?:"(\./assets/[^"]+)"|'(\./assets/[^']+)')[^>]*>"#,
        )
        .expect("valid html img regex")
    });
    let re_alt = RE_HTML_ALT.get_or_init(|| {
        Regex::new(r#"(?is)\balt\s*=\s*(?:"([^"]*)"|'([^']*)')"#).expect("valid html alt regex")
    });

    let mut raw_hits: Vec<(usize, &str, Option<&str>)> = Vec::new();
    for cap in re_md.captures_iter(body) {
        let Some(full) = cap.get(0) else { continue };
        let Some(path_m) = cap.get(2).or_else(|| cap.get(3)) else {
            continue;
        };
        let alt = cap.get(1).map(|m| m.as_str());
        raw_hits.push((full.start(), path_m.as_str(), alt));
    }
    for cap in re_html.captures_iter(body) {
        let Some(full) = cap.get(0) else { continue };
        let Some(path_m) = cap.get(1).or_else(|| cap.get(2)) else {
            continue;
        };
        let alt = re_alt
            .captures(full.as_str())
            .and_then(|c| c.get(1).or_else(|| c.get(2)))
            .map(|m| m.as_str());
        raw_hits.push((full.start(), path_m.as_str(), alt));
    }

    raw_hits.sort_by_key(|(pos, _, _)| *pos);

    let mut out: Vec<PageImageRef> = Vec::new();
    let mut seen: HashMap<String, usize> = HashMap::new();
    for (_, raw_path, raw_alt) in raw_hits {
        let Some(file_name) = normalize_asset_filename(raw_path) else {
            continue;
        };
        let clean_alt = raw_alt
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        if let Some(&idx) = seen.get(&file_name) {
            if out[idx].alt.is_none() && clean_alt.is_some() {
                out[idx].alt = clean_alt;
            }
            continue;
        }
        seen.insert(file_name.clone(), out.len());
        out.push(PageImageRef {
            rel_path: format!("./assets/{file_name}"),
            file_name,
            alt: clean_alt,
        });
    }
    out
}

pub fn strip_markdown_for_search(body: &str) -> String {
    static RE_CARD: OnceLock<Regex> = OnceLock::new();
    static RE_IMG: OnceLock<Regex> = OnceLock::new();
    static RE_LINK: OnceLock<Regex> = OnceLock::new();
    static RE_HEADING: OnceLock<Regex> = OnceLock::new();
    static RE_DECOR: OnceLock<Regex> = OnceLock::new();
    static RE_WS: OnceLock<Regex> = OnceLock::new();

    let s = RE_CARD
        .get_or_init(|| Regex::new(r"\[\[page:[A-Za-z0-9]+\|([^\]]+)\]\]").expect("valid page card regex"))
        .replace_all(body, "$1");
    let s = RE_IMG
        .get_or_init(|| Regex::new(r"!\[([^\]]*)\]\([^)]+\)").expect("valid markdown image regex"))
        .replace_all(&s, "$1");
    let s = RE_LINK
        .get_or_init(|| Regex::new(r"\[([^\]]+)\]\([^)]+\)").expect("valid markdown link regex"))
        .replace_all(&s, "$1");
    let s = RE_HEADING
        .get_or_init(|| Regex::new(r"(?m)^#{1,6}\s+").expect("valid heading regex"))
        .replace_all(&s, "");
    let s = RE_DECOR
        .get_or_init(|| Regex::new(r"[`*_~>]").expect("valid markdown decor regex"))
        .replace_all(&s, "");
    RE_WS
        .get_or_init(|| Regex::new(r"\s+").expect("valid whitespace regex"))
        .replace_all(&s, " ")
        .trim()
        .to_string()
}

pub fn normalize_whitespace(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn find_folded_char_index(plain_chars: &[char], folded_query: &str) -> Option<usize> {
    let mut folded = String::with_capacity(plain_chars.len());
    let mut orig_char_idx: Vec<usize> = Vec::with_capacity(plain_chars.len());
    for (idx, &ch) in plain_chars.iter().enumerate() {
        let mut tmp = [0u8; 4];
        let f = fold_vi(ch.encode_utf8(&mut tmp));
        for fc in f.chars() {
            folded.push(fc);
            orig_char_idx.push(idx);
        }
    }
    let byte_hit = folded.find(folded_query)?;
    let folded_char_pos = folded[..byte_hit].chars().count();
    orig_char_idx.get(folded_char_pos).copied().or(Some(0))
}

/// Build a readable Vietnamese snippet around the first accent-insensitive match.
pub fn make_snippet(body: &str, query: &str, max_len: usize) -> (String, bool) {
    let plain = strip_markdown_for_search(body);
    let plain_chars: Vec<char> = plain.chars().collect();
    let fq = normalize_whitespace(&fold_vi(query));

    if plain_chars.is_empty() || fq.is_empty() {
        let take = plain_chars.len().min(max_len);
        let prefix: String = plain_chars[..take].iter().collect();
        let ellipsis = if plain_chars.len() > max_len { "…" } else { "" };
        return (format!("{prefix}{ellipsis}"), false);
    }

    let Some(idx) = find_folded_char_index(&plain_chars, &fq) else {
        let take = plain_chars.len().min(max_len);
        let prefix: String = plain_chars[..take].iter().collect();
        let ellipsis = if plain_chars.len() > max_len { "…" } else { "" };
        return (format!("{prefix}{ellipsis}"), false);
    };

    let fq_len = fq.chars().count();
    let half = max_len / 2;
    let mut start = idx.saturating_sub((half * 3) / 5);
    let mut end = (start + max_len).min(plain_chars.len());
    if end - start < max_len && start > 0 {
        start = end.saturating_sub(max_len);
    }

    if start > 0 {
        if let Some(rel_space) = plain_chars[start..end].iter().position(|&c| c == ' ') {
            if rel_space > 0 && rel_space < 16 {
                start += rel_space + 1;
            }
        }
    }
    if end < plain_chars.len() {
        if let Some(rel_space) = plain_chars[start..end].iter().rposition(|&c| c == ' ') {
            let abs_space = start + rel_space;
            if abs_space > idx + fq_len && end - abs_space < 16 {
                end = abs_space;
            }
        }
    }

    let slice: String = plain_chars[start..end].iter().collect();
    let trimmed = slice.trim();
    let prefix = if start > 0 { "…" } else { "" };
    let suffix = if end < plain_chars.len() { "…" } else { "" };
    (format!("{prefix}{trimmed}{suffix}"), true)
}
