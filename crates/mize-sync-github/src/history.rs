use std::fmt::Write;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use reqwest::StatusCode;
use serde::Deserialize;

use mize_domain::diff::{compute_line_diff, diff_stats};
use mize_domain::frontmatter::parse_main;
use mize_domain::{DomainError, PageVersionDiffView, PageVersionEntry, SyncRemote};

use crate::blob::is_synced_rel_path;
use crate::github_api::{validate_repo_slug, GithubApiClient};

pub fn percent_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for &byte in input.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(byte));
        } else {
            let _ = write!(&mut out, "%{byte:02X}");
        }
    }
    out
}

pub fn encode_rel_path_segments(rel_path: &str) -> String {
    rel_path
        .replace('\\', "/")
        .split('/')
        .filter(|seg| !seg.is_empty())
        .map(percent_encode_component)
        .collect::<Vec<_>>()
        .join("/")
}

pub fn validate_commit_sha(commit_sha: &str) -> Result<&str, DomainError> {
    let trimmed = commit_sha.trim();
    if (4..=64).contains(&trimmed.len()) && trimmed.chars().all(|c| c.is_ascii_hexdigit()) {
        Ok(trimmed)
    } else {
        Err(DomainError::Validation(
            "Commit SHA không hợp lệ".to_string(),
        ))
    }
}

fn normalize_synced_rel_path(rel_path: &str) -> Result<String, DomainError> {
    let normalized = rel_path.trim().replace('\\', "/");
    if !is_synced_rel_path(&normalized) {
        return Err(DomainError::Validation(format!(
            "Đường dẫn file sync không hợp lệ: {rel_path}"
        )));
    }
    Ok(normalized)
}

fn extract_title_and_body(raw: &[u8]) -> (String, String) {
    let text = String::from_utf8_lossy(raw);
    match parse_main(&text) {
        Ok((meta, body)) => (meta.title, body),
        Err(_) => (String::new(), text.into_owned()),
    }
}

pub fn compute_version_diff(
    commit_sha: &str,
    path: &str,
    current_raw: &[u8],
    version_raw: &[u8],
) -> Result<PageVersionDiffView, DomainError> {
    let (current_title, current_body) = extract_title_and_body(current_raw);
    let (version_title, version_body) = extract_title_and_body(version_raw);
    let diff = compute_line_diff(&current_body, &version_body);
    let stats = diff_stats(&diff);
    Ok(PageVersionDiffView {
        commit_sha: commit_sha.to_string(),
        path: path.to_string(),
        version_title,
        version_body,
        current_title,
        current_body,
        diff,
        stats,
    })
}

fn map_commit_item(item: GhCommitListItem) -> PageVersionEntry {
    let short_sha = item.sha.chars().take(7).collect();
    let message = item
        .commit
        .message
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    let author_name = item
        .commit
        .author
        .as_ref()
        .and_then(|a| a.name.clone())
        .or_else(|| item.author.as_ref().map(|u| u.login.clone()))
        .unwrap_or_else(|| "Unknown".to_string());
    let committed_at = item
        .commit
        .committer
        .as_ref()
        .and_then(|c| c.date.clone())
        .or_else(|| item.commit.author.as_ref().and_then(|a| a.date.clone()))
        .unwrap_or_default();

    PageVersionEntry {
        commit_sha: item.sha,
        short_sha,
        message,
        author_name,
        committed_at,
        html_url: item.html_url,
    }
}

impl GithubApiClient {
    pub(crate) async fn list_file_commits_remote(
        &self,
        repo: &str,
        branch: &str,
        rel_path: &str,
        limit: usize,
    ) -> Result<Vec<PageVersionEntry>, DomainError> {
        let (owner, name) = validate_repo_slug(repo)?;
        let trimmed_branch = branch.trim();
        if trimmed_branch.is_empty() {
            return Err(DomainError::Validation(
                "Branch không được để trống".to_string(),
            ));
        }
        let normalized_path = normalize_synced_rel_path(rel_path)?;
        let per_page = limit.clamp(1, 50);
        let api_path = format!(
            "/repos/{owner}/{name}/commits?sha={}&path={}&per_page={per_page}",
            percent_encode_component(trimmed_branch),
            percent_encode_component(&normalized_path),
        );

        let resp = self.send_get(&api_path).await?;
        let status = resp.status();
        if status == StatusCode::NOT_FOUND || status == StatusCode::CONFLICT {
            return Ok(Vec::new());
        }
        if !status.is_success() {
            let (st, msg) = Self::read_error_message(resp).await;
            return Err(Self::map_http_error(st, msg));
        }

        let items: Vec<GhCommitListItem> = resp
            .json()
            .await
            .map_err(|e| DomainError::Network(format!("JSON lịch sử commit lỗi: {e}")))?;
        Ok(items.into_iter().map(map_commit_item).collect())
    }

    pub(crate) async fn fetch_file_at_commit_remote(
        &self,
        repo: &str,
        commit_sha: &str,
        rel_path: &str,
    ) -> Result<Vec<u8>, DomainError> {
        let (owner, name) = validate_repo_slug(repo)?;
        let sha = validate_commit_sha(commit_sha)?;
        let normalized_path = normalize_synced_rel_path(rel_path)?;
        let api_path = format!(
            "/repos/{owner}/{name}/contents/{}?ref={}",
            encode_rel_path_segments(&normalized_path),
            percent_encode_component(sha),
        );

        let resp = self.send_get(&api_path).await?;
        if !resp.status().is_success() {
            let (st, msg) = Self::read_error_message(resp).await;
            return Err(Self::map_http_error(st, msg));
        }

        let file: GhContentsFileResp = resp
            .json()
            .await
            .map_err(|e| DomainError::Network(format!("JSON nội dung file commit lỗi: {e}")))?;
        if file.kind.as_deref().is_some_and(|k| k != "file") {
            return Err(DomainError::Validation(format!(
                "Đường dẫn không phải file: {normalized_path}"
            )));
        }

        if let Some(raw) = file.content.filter(|s| !s.trim().is_empty()) {
            if file
                .encoding
                .as_deref()
                .is_some_and(|e| e.eq_ignore_ascii_case("base64"))
            {
                let cleaned: String = raw.chars().filter(|c| !c.is_ascii_whitespace()).collect();
                return BASE64.decode(cleaned).map_err(|e| {
                    DomainError::Io(format!("Giải mã nội dung commit base64 thất bại: {e}"))
                });
            }
            return Ok(raw.into_bytes());
        }

        if let Some(blob_sha) = file.sha.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            return self.fetch_blob(repo, blob_sha).await;
        }

        Err(DomainError::Io(
            "GitHub không trả về nội dung file tại commit".to_string(),
        ))
    }
}

#[derive(Deserialize)]
struct GhCommitListItem {
    sha: String,
    html_url: Option<String>,
    commit: GhCommitDetails,
    author: Option<GhCommitUser>,
}

#[derive(Deserialize)]
struct GhCommitDetails {
    #[serde(default)]
    message: String,
    author: Option<GhGitPerson>,
    committer: Option<GhGitPerson>,
}

#[derive(Deserialize)]
struct GhGitPerson {
    name: Option<String>,
    date: Option<String>,
}

#[derive(Deserialize)]
struct GhCommitUser {
    login: String,
}

#[derive(Deserialize)]
struct GhContentsFileResp {
    sha: Option<String>,
    content: Option<String>,
    encoding: Option<String>,
    #[serde(rename = "type")]
    kind: Option<String>,
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use base64::engine::general_purpose::STANDARD as BASE64;
    use base64::Engine;

    use mize_domain::{DiffKind, SyncRemote};

    use super::*;

    type RouteHandler =
        dyn Fn(&str, &str) -> (u16, &'static str, String) + Send + Sync + 'static;

    struct MockHttpServer {
        addr: String,
        stop: Arc<AtomicBool>,
        requests: Arc<Mutex<Vec<String>>>,
        handle: Option<std::thread::JoinHandle<()>>,
    }

    impl Drop for MockHttpServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    fn read_request_line(stream: &mut TcpStream) -> Option<(String, String)> {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 1024];
        let header_end = loop {
            let n = stream.read(&mut chunk).ok()?;
            if n == 0 {
                return None;
            }
            buf.extend_from_slice(&chunk[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
        };
        let header_str = String::from_utf8_lossy(&buf[..header_end]);
        let req_line = header_str.split("\r\n").next()?;
        let mut parts = req_line.split_whitespace();
        let method = parts.next()?.to_string();
        let target = parts.next()?.to_string();
        Some((method, target))
    }

    fn write_json_response(stream: &mut TcpStream, status: u16, reason: &str, body: &str) {
        let resp = format!(
            "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = stream.write_all(resp.as_bytes());
        let _ = stream.flush();
    }

    fn start_mock_server<F>(handler: F) -> MockHttpServer
    where
        F: Fn(&str, &str) -> (u16, &'static str, String) + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let addr = format!("http://{}", listener.local_addr().unwrap());
        let stop = Arc::new(AtomicBool::new(false));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let handler: Arc<RouteHandler> = Arc::new(handler);

        let stop_bg = Arc::clone(&stop);
        let requests_bg = Arc::clone(&requests);
        let handle = std::thread::spawn(move || {
            let mut workers = Vec::new();
            while !stop_bg.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let req_log = Arc::clone(&requests_bg);
                        let handler_fn = Arc::clone(&handler);
                        workers.push(std::thread::spawn(move || {
                            let _ = stream.set_nonblocking(false);
                            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                            let Some((method, target)) = read_request_line(&mut stream) else {
                                return;
                            };
                            req_log.lock().unwrap().push(format!("{method} {target}"));
                            let (status, reason, body) = handler_fn(&method, &target);
                            write_json_response(&mut stream, status, reason, &body);
                        }));
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
            for w in workers {
                let _ = w.join();
            }
        });

        MockHttpServer {
            addr,
            stop,
            requests,
            handle: Some(handle),
        }
    }

    #[test]
    fn encoding_and_commit_sha_validation_helpers() {
        assert_eq!(percent_encode_component("feature/notes"), "feature%2Fnotes");
        assert_eq!(
            percent_encode_component("pages/hello world_p1/main.md"),
            "pages%2Fhello%20world_p1%2Fmain.md"
        );
        assert_eq!(percent_encode_component("a-b_c.d~e"), "a-b_c.d~e");
        assert_eq!(
            encode_rel_path_segments("pages\\hello world_p1\\main.md"),
            "pages/hello%20world_p1/main.md"
        );
        assert_eq!(
            encode_rel_path_segments("/pages/a b/c+d.md"),
            "pages/a%20b/c%2Bd.md"
        );

        assert_eq!(validate_commit_sha(" a1B2c3d4 ").unwrap(), "a1B2c3d4");
        assert!(matches!(
            validate_commit_sha("abc"),
            Err(DomainError::Validation(_))
        ));
        assert!(matches!(
            validate_commit_sha("not_hex!"),
            Err(DomainError::Validation(_))
        ));
        assert!(matches!(
            validate_commit_sha(&"a".repeat(65)),
            Err(DomainError::Validation(_))
        ));
    }

    #[tokio::test]
    async fn list_file_commits_builds_expected_query_and_maps_fields() {
        let server = start_mock_server(|method, target| {
            if method == "GET" && target.starts_with("/repos/o/r/commits?") {
                let body = serde_json::json!([
                    {
                        "sha": "1234567890abcdef1234567890abcdef12345678",
                        "html_url": "https://github.com/o/r/commit/1234567890abcdef1234567890abcdef12345678",
                        "commit": {
                            "message": "  sync: update page  \n\nDetailed body",
                            "author": {
                                "name": "Alice",
                                "date": "2026-01-01T10:00:00Z"
                            },
                            "committer": {
                                "name": "GitHub",
                                "date": "2026-01-01T10:05:00Z"
                            }
                        },
                        "author": {
                            "login": "alice-gh"
                        }
                    },
                    {
                        "sha": "abcdef0",
                        "html_url": null,
                        "commit": {
                            "message": "second commit",
                            "author": {
                                "name": null,
                                "date": "2026-01-02T08:00:00Z"
                            },
                            "committer": null
                        },
                        "author": {
                            "login": "bob-gh"
                        }
                    },
                    {
                        "sha": "9999aaaa",
                        "commit": {
                            "message": "",
                            "author": null,
                            "committer": null
                        },
                        "author": null
                    }
                ])
                .to_string();
                (200, "OK", body)
            } else {
                (404, "Not Found", r#"{"message":"unexpected"}"#.to_string())
            }
        });

        let client = GithubApiClient::with_base_url("ghp_test", &server.addr);
        let commits = client
            .list_file_commits("o/r", "feature/notes", "pages/hello world_p1/main.md", 10)
            .await
            .unwrap();

        let recorded = server.requests.lock().unwrap().clone();
        assert_eq!(
            recorded,
            vec!["GET /repos/o/r/commits?sha=feature%2Fnotes&path=pages%2Fhello%20world_p1%2Fmain.md&per_page=10"]
        );

        assert_eq!(commits.len(), 3);
        assert_eq!(
            commits[0].commit_sha,
            "1234567890abcdef1234567890abcdef12345678"
        );
        assert_eq!(commits[0].short_sha, "1234567");
        assert_eq!(commits[0].message, "sync: update page");
        assert_eq!(commits[0].author_name, "Alice");
        assert_eq!(commits[0].committed_at, "2026-01-01T10:05:00Z");
        assert_eq!(
            commits[0].html_url.as_deref(),
            Some("https://github.com/o/r/commit/1234567890abcdef1234567890abcdef12345678")
        );

        assert_eq!(commits[1].short_sha, "abcdef0");
        assert_eq!(commits[1].author_name, "bob-gh");
        assert_eq!(commits[1].committed_at, "2026-01-02T08:00:00Z");
        assert_eq!(commits[1].html_url, None);

        assert_eq!(commits[2].author_name, "Unknown");
        assert_eq!(commits[2].committed_at, "");
        assert_eq!(commits[2].message, "");

        let _ = client
            .list_file_commits("o/r", "main", "pages/p1/main.md", 200)
            .await
            .unwrap();
        let _ = client
            .list_file_commits("o/r", "main", "pages/p1/main.md", 0)
            .await
            .unwrap();
        let reqs = server.requests.lock().unwrap();
        assert!(reqs[1].ends_with("&per_page=50"));
        assert!(reqs[2].ends_with("&per_page=1"));
    }

    #[tokio::test]
    async fn list_file_commits_handles_404_409_and_401() {
        let server = start_mock_server(|_, target| {
            if target.contains("sha=missing") {
                (404, "Not Found", r#"{"message":"Not Found"}"#.to_string())
            } else if target.contains("sha=empty") {
                (
                    409,
                    "Conflict",
                    r#"{"message":"Git Repository is empty."}"#.to_string(),
                )
            } else {
                (
                    401,
                    "Unauthorized",
                    r#"{"message":"Bad credentials"}"#.to_string(),
                )
            }
        });

        let client = GithubApiClient::with_base_url("ghp_test", &server.addr);
        assert!(client
            .list_file_commits("o/r", "missing", "pages/p1/main.md", 10)
            .await
            .unwrap()
            .is_empty());
        assert!(client
            .list_file_commits("o/r", "empty", "pages/p1/main.md", 10)
            .await
            .unwrap()
            .is_empty());

        let err = client
            .list_file_commits("o/r", "main", "pages/p1/main.md", 10)
            .await
            .unwrap_err();
        assert!(matches!(err, DomainError::AuthRequired(_)));
    }

    #[tokio::test]
    async fn list_file_commits_validates_repo_branch_and_rel_path() {
        let server = start_mock_server(|_, _| (500, "Error", "{}".to_string()));
        let client = GithubApiClient::with_base_url("ghp_test", &server.addr);

        assert!(matches!(
            client
                .list_file_commits("invalid_repo", "main", "pages/p1/main.md", 10)
                .await,
            Err(DomainError::Validation(_))
        ));
        assert!(matches!(
            client
                .list_file_commits("o/r", "   ", "pages/p1/main.md", 10)
                .await,
            Err(DomainError::Validation(_))
        ));
        for bad_path in [
            "../secrets.json",
            "/etc/passwd",
            ".mize/cache.db",
            "settings.json",
            "pages/../secret/main.md",
            "",
        ] {
            assert!(
                matches!(
                    client.list_file_commits("o/r", "main", bad_path, 10).await,
                    Err(DomainError::Validation(_))
                ),
                "expected validation error for path {bad_path:?}"
            );
        }
        assert!(server.requests.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn fetch_file_at_commit_encodes_path_and_decodes_multiline_base64() {
        let raw_content = "---\nid: p1\ntitle: Hello\n---\nBody text\n";
        let encoded = BASE64.encode(raw_content.as_bytes());
        let multiline = format!("{}\n{}\n", &encoded[..12], &encoded[12..]);

        let server = start_mock_server(move |method, target| {
            if method == "GET"
                && target == "/repos/o/r/contents/pages/hello%20world_p1/main.md?ref=a1b2c3d4"
            {
                let body = serde_json::json!({
                    "type": "file",
                    "encoding": "base64",
                    "sha": "blobsha123",
                    "content": multiline,
                })
                .to_string();
                (200, "OK", body)
            } else {
                (404, "Not Found", r#"{"message":"not found"}"#.to_string())
            }
        });

        let client = GithubApiClient::with_base_url("ghp_test", &server.addr);
        let bytes = client
            .fetch_file_at_commit("o/r", "a1b2c3d4", "pages\\hello world_p1\\main.md")
            .await
            .unwrap();
        assert_eq!(bytes, raw_content.as_bytes());
    }

    #[tokio::test]
    async fn fetch_file_at_commit_falls_back_to_blob_when_content_is_empty() {
        let large_bytes = b"# Big file\n".repeat(200);
        let b64_blob = BASE64.encode(&large_bytes);

        let server = start_mock_server(move |method, target| match (method, target) {
            ("GET", "/repos/o/r/contents/pages/big_p1/main.md?ref=deadbeef") => {
                let body = serde_json::json!({
                    "type": "file",
                    "encoding": "none",
                    "sha": "blob998877",
                    "content": "",
                })
                .to_string();
                (200, "OK", body)
            }
            ("GET", "/repos/o/r/git/blobs/blob998877") => {
                let body = serde_json::json!({
                    "encoding": "base64",
                    "content": b64_blob,
                })
                .to_string();
                (200, "OK", body)
            }
            _ => (404, "Not Found", r#"{"message":"not found"}"#.to_string()),
        });

        let client = GithubApiClient::with_base_url("ghp_test", &server.addr);
        let bytes = client
            .fetch_file_at_commit("o/r", "deadbeef", "pages/big_p1/main.md")
            .await
            .unwrap();
        assert_eq!(bytes, large_bytes);
        let reqs = server.requests.lock().unwrap();
        assert_eq!(
            reqs.as_slice(),
            [
                "GET /repos/o/r/contents/pages/big_p1/main.md?ref=deadbeef",
                "GET /repos/o/r/git/blobs/blob998877",
            ]
        );
    }

    #[tokio::test]
    async fn fetch_file_at_commit_rejects_invalid_inputs_and_non_file() {
        let server = start_mock_server(|_, target| {
            if target.contains("symlink") {
                let body = serde_json::json!({
                    "type": "symlink",
                    "sha": "11112222",
                    "content": "",
                })
                .to_string();
                (200, "OK", body)
            } else {
                (404, "Not Found", r#"{"message":"not found"}"#.to_string())
            }
        });
        let client = GithubApiClient::with_base_url("ghp_test", &server.addr);

        assert!(matches!(
            client
                .fetch_file_at_commit("o/r", "bad", "pages/p1/main.md")
                .await,
            Err(DomainError::Validation(_))
        ));
        assert!(matches!(
            client
                .fetch_file_at_commit("o/r", "zzzz1234", "pages/p1/main.md")
                .await,
            Err(DomainError::Validation(_))
        ));
        assert!(matches!(
            client
                .fetch_file_at_commit("o/r", "a1b2c3d4", "../secrets.json")
                .await,
            Err(DomainError::Validation(_))
        ));
        assert!(server.requests.lock().unwrap().is_empty());

        assert!(matches!(
            client
                .fetch_file_at_commit("o/r", "a1b2c3d4", "pages/symlink_p1/main.md")
                .await,
            Err(DomainError::Validation(_))
        ));
    }

    #[test]
    fn compute_version_diff_extracts_frontmatter_and_handles_plain_markdown_fallback() {
        let current = b"---\nid: p1\ntitle: Current Title\nparentId: root\ncreated: 2026-01-01T00:00:00Z\nupdated: 2026-01-02T00:00:00Z\n---\nline 1\nline 2 current\n";
        let version = b"---\nid: p1\ntitle: Old Title\nparentId: root\ncreated: 2026-01-01T00:00:00Z\nupdated: 2026-01-01T00:00:00Z\n---\nline 1\nline 2 old\nline 3 extra\n";

        let view =
            compute_version_diff("a1b2c3d4", "pages/p1/main.md", current, version).unwrap();
        assert_eq!(view.commit_sha, "a1b2c3d4");
        assert_eq!(view.path, "pages/p1/main.md");
        assert_eq!(view.current_title, "Current Title");
        assert_eq!(view.current_body, "line 1\nline 2 current\n");
        assert_eq!(view.version_title, "Old Title");
        assert_eq!(view.version_body, "line 1\nline 2 old\nline 3 extra\n");
        assert_eq!(view.stats.added, 2);
        assert_eq!(view.stats.removed, 1);
        assert!(view
            .diff
            .iter()
            .any(|d| d.kind == DiffKind::Same && d.text == "line 1"));
        assert!(view
            .diff
            .iter()
            .any(|d| d.kind == DiffKind::Del && d.text == "line 2 current"));
        assert!(view
            .diff
            .iter()
            .any(|d| d.kind == DiffKind::Add && d.text == "line 2 old"));

        let plain_curr = b"plain line a\n";
        let plain_ver = b"plain line b\n";
        let fallback_view =
            compute_version_diff("deadbeef", "pages/p1/main.md", plain_curr, plain_ver).unwrap();
        assert_eq!(fallback_view.current_title, "");
        assert_eq!(fallback_view.version_title, "");
        assert_eq!(fallback_view.current_body, "plain line a\n");
        assert_eq!(fallback_view.version_body, "plain line b\n");
        assert_eq!(fallback_view.stats.added, 1);
        assert_eq!(fallback_view.stats.removed, 1);

        let serialized_diff = serde_json::to_value(&fallback_view).unwrap();
        assert_eq!(serialized_diff["commitSha"], "deadbeef");
        assert_eq!(serialized_diff["versionTitle"], "");
        assert_eq!(serialized_diff["versionBody"], "plain line b\n");
        assert_eq!(serialized_diff["currentTitle"], "");
        assert_eq!(serialized_diff["currentBody"], "plain line a\n");

        let entry = PageVersionEntry {
            commit_sha: "deadbeef1234".into(),
            short_sha: "deadbee".into(),
            message: "msg".into(),
            author_name: "Alice".into(),
            committed_at: "2026-01-01T00:00:00Z".into(),
            html_url: None,
        };
        let serialized_entry = serde_json::to_value(&entry).unwrap();
        assert_eq!(serialized_entry["commitSha"], "deadbeef1234");
        assert_eq!(serialized_entry["shortSha"], "deadbee");
        assert_eq!(serialized_entry["authorName"], "Alice");
        assert_eq!(serialized_entry["committedAt"], "2026-01-01T00:00:00Z");
        assert!(serialized_entry.get("htmlUrl").is_none());
    }

    #[tokio::test]
    async fn fetch_file_at_commit_supports_plain_text_and_errors_when_payload_missing() {
        let server = start_mock_server(|_, target| {
            if target.contains("plain_p1") {
                (
                    200,
                    "OK",
                    serde_json::json!({
                        "type": "file",
                        "encoding": "utf-8",
                        "content": "hello plain",
                    })
                    .to_string(),
                )
            } else {
                (
                    200,
                    "OK",
                    serde_json::json!({
                        "type": "file",
                        "content": "",
                        "sha": null,
                    })
                    .to_string(),
                )
            }
        });
        let client = GithubApiClient::with_base_url("ghp_test", &server.addr);

        let plain = client
            .fetch_file_at_commit("o/r", "a1b2c3d4", "pages/plain_p1/main.md")
            .await
            .unwrap();
        assert_eq!(plain, b"hello plain");

        let err = client
            .fetch_file_at_commit("o/r", "a1b2c3d4", "pages/empty_p2/main.md")
            .await
            .unwrap_err();
        assert!(matches!(err, DomainError::Io(_)));
    }
}
