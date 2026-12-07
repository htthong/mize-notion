use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use chrono::Utc;
use serde_json::{json, Value};
use tempfile::tempdir;
use tokio::sync::watch;

use mize_ai::{
    detect_opencode_provider_bucket, is_reasoning_effort_400_error,
    is_unsupported_effort_parameter_error, offline_fallback_capabilities,
    parse_models_dev_v2_catalog, resolve_max_reasoning_effort, resolve_reasoning_effort_candidates,
    run_chat_stream_with_options, AiChatRequest, AiRuntimeConfig, AiStreamEvent,
    ChatStreamOptions, CompactOpenCodeCatalog, DowngradeOverride, IncomingChatMessage,
    OpenCodeProviderBucket, OpenCodeReasoningStore, ReasoningCapabilities, ReasoningEffort,
};
use mize_domain::{
    AiWorkspacePort, CachedChatFileMeta, CachedDocumentPage, CreateFromTemplateInput,
    CreateTaskInput, DocumentRenderRequest, DomainError, FullTextHit, IndexView, MediaInput,
    PageAssetData, PageAssetInfo, PageDetail, PageMeta, RenderedDocumentImage, TaskFilter,
    TaskItem, TrashEntry, UpdateTaskInput,
};

#[derive(Default)]
struct StubWorkspace;

#[async_trait]
impl AiWorkspacePort for StubWorkspace {
    async fn list_pages(&self, _q: Option<&str>) -> Result<IndexView, DomainError> {
        Ok(IndexView {
            pages: Vec::new(),
            trash: Vec::new(),
        })
    }
    async fn get_page(&self, _id: &str) -> Result<Option<PageDetail>, DomainError> {
        Ok(None)
    }
    async fn create_page(&self, _title: &str, _parent_id: &str) -> Result<PageMeta, DomainError> {
        Err(DomainError::Validation("unused".to_string()))
    }
    async fn update_body(&self, _id: &str, _body: &str) -> Result<PageMeta, DomainError> {
        Err(DomainError::Validation("unused".to_string()))
    }
    async fn rename_page(
        &self,
        _id: &str,
        _new_title: &str,
        _rename_folder: bool,
    ) -> Result<PageMeta, DomainError> {
        Err(DomainError::Validation("unused".to_string()))
    }
    async fn reparent(&self, _id: &str, _new_parent_id: &str) -> Result<PageMeta, DomainError> {
        Err(DomainError::Validation("unused".to_string()))
    }
    async fn unlink_child(&self, _parent_id: &str, _child_id: &str) -> Result<(), DomainError> {
        Ok(())
    }
    async fn move_to_trash(&self, _id: &str) -> Result<TrashEntry, DomainError> {
        Err(DomainError::Validation("unused".to_string()))
    }
    async fn restore_page(&self, _id: &str) -> Result<PageMeta, DomainError> {
        Err(DomainError::Validation("unused".to_string()))
    }
    async fn create_page_from_template(
        &self,
        _input: CreateFromTemplateInput,
    ) -> Result<PageMeta, DomainError> {
        Err(DomainError::Validation("unused".to_string()))
    }
    async fn save_page_as_template(&self, _page_id: &str) -> Result<PageMeta, DomainError> {
        Err(DomainError::Validation("unused".to_string()))
    }
    async fn search_content(
        &self,
        _query: &str,
        _limit: usize,
    ) -> Result<Vec<FullTextHit>, DomainError> {
        Ok(Vec::new())
    }
    async fn list_page_assets(&self, _page_id: &str) -> Result<Vec<PageAssetInfo>, DomainError> {
        Ok(Vec::new())
    }
    async fn read_page_asset(
        &self,
        _page_id: &str,
        _asset_name: &str,
    ) -> Result<Option<PageAssetData>, DomainError> {
        Ok(None)
    }
    async fn save_page_media(
        &self,
        _page_id: &str,
        _file: MediaInput,
    ) -> Result<String, DomainError> {
        Err(DomainError::Validation("unused".to_string()))
    }
    async fn get_cached_file_meta(
        &self,
        _file_id: &str,
    ) -> Result<Option<CachedChatFileMeta>, DomainError> {
        Ok(None)
    }
    async fn read_cached_file_pages(
        &self,
        _file_id: &str,
    ) -> Result<Option<Vec<CachedDocumentPage>>, DomainError> {
        Ok(None)
    }
    async fn read_cached_file_bytes(&self, _file_id: &str) -> Result<Option<Vec<u8>>, DomainError> {
        Ok(None)
    }
    async fn render_document_page(
        &self,
        _req: DocumentRenderRequest,
    ) -> Result<RenderedDocumentImage, DomainError> {
        Err(DomainError::Validation("unused".to_string()))
    }
    async fn list_tasks(&self, _filter: TaskFilter) -> Result<Vec<TaskItem>, DomainError> {
        Ok(Vec::new())
    }
    async fn get_task(&self, _id: &str) -> Result<Option<TaskItem>, DomainError> {
        Ok(None)
    }
    async fn create_task(&self, _input: CreateTaskInput) -> Result<TaskItem, DomainError> {
        Err(DomainError::Validation("unused".to_string()))
    }
    async fn update_task(
        &self,
        _id: &str,
        _patch: UpdateTaskInput,
    ) -> Result<TaskItem, DomainError> {
        Err(DomainError::Validation("unused".to_string()))
    }
    async fn toggle_task(&self, _id: &str, _done: bool) -> Result<TaskItem, DomainError> {
        Err(DomainError::Validation("unused".to_string()))
    }
    async fn delete_task(&self, _id: &str) -> Result<bool, DomainError> {
        Ok(false)
    }
}

#[derive(Debug, Clone)]
struct RecordedHttpRequest {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: String,
}

#[derive(Debug, Clone)]
struct MockHttpResponse {
    status: u16,
    reason: &'static str,
    headers: Vec<(String, String)>,
    body: String,
}

impl MockHttpResponse {
    fn json(status: u16, body: Value) -> Self {
        let reason = match status {
            200 => "OK",
            400 => "Bad Request",
            500 => "Internal Server Error",
            _ => "OK",
        };
        Self {
            status,
            reason,
            headers: vec![("Content-Type".to_string(), "application/json".to_string())],
            body: body.to_string(),
        }
    }

    fn sse(body: impl Into<String>) -> Self {
        Self {
            status: 200,
            reason: "OK",
            headers: vec![("Content-Type".to_string(), "text/event-stream".to_string())],
            body: body.into(),
        }
    }

    fn not_modified(etag: Option<&str>) -> Self {
        let mut headers = Vec::new();
        if let Some(e) = etag {
            headers.push(("ETag".to_string(), e.to_string()));
        }
        Self {
            status: 304,
            reason: "Not Modified",
            headers,
            body: String::new(),
        }
    }

    fn with_header(mut self, name: &str, val: &str) -> Self {
        self.headers.push((name.to_string(), val.to_string()));
        self
    }
}

type MockHandler = Arc<dyn Fn(&RecordedHttpRequest) -> MockHttpResponse + Send + Sync>;

struct LoopbackServer {
    addr: String,
    stop: Arc<AtomicBool>,
    requests: Arc<Mutex<Vec<RecordedHttpRequest>>>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl LoopbackServer {
    fn start(handler: MockHandler) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local addr").to_string();
        listener.set_nonblocking(true).expect("nonblocking");
        let stop = Arc::new(AtomicBool::new(false));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let stop_bg = stop.clone();
        let reqs_bg = requests.clone();

        let handle = std::thread::spawn(move || {
            while !stop_bg.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                        if let Some(req) = read_http_request(&mut stream) {
                            reqs_bg.lock().unwrap().push(req.clone());
                            let resp = handler(&req);
                            write_http_response(&mut stream, &resp);
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        Self {
            addr,
            stop,
            requests,
            handle: Some(handle),
        }
    }

    fn url(&self, path: &str) -> String {
        format!("http://{}{}", self.addr, path)
    }

    fn recorded(&self) -> Vec<RecordedHttpRequest> {
        self.requests.lock().unwrap().clone()
    }
}

impl Drop for LoopbackServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(&self.addr);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

fn read_http_request(stream: &mut TcpStream) -> Option<RecordedHttpRequest> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 2048];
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

    let header_str = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let mut lines = header_str.split("\r\n");
    let first_line = lines.next()?.to_string();
    let mut parts = first_line.split_whitespace();
    let method = parts.next()?.to_string();
    let path = parts.next()?.to_string();

    let mut headers = HashMap::new();
    let mut content_length = 0usize;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().to_string();
            if key == "content-length" {
                content_length = val.parse().unwrap_or(0);
            }
            headers.insert(key, val);
        }
    }

    while buf.len() < header_end + content_length {
        let n = stream.read(&mut chunk).ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
    }

    let body = String::from_utf8_lossy(&buf[header_end..buf.len().min(header_end + content_length)])
        .to_string();

    Some(RecordedHttpRequest {
        method,
        path,
        headers,
        body,
    })
}

fn write_http_response(stream: &mut TcpStream, resp: &MockHttpResponse) {
    let mut raw = format!("HTTP/1.1 {} {}\r\n", resp.status, resp.reason);
    for (k, v) in &resp.headers {
        raw.push_str(&format!("{k}: {v}\r\n"));
    }
    if resp.status != 304 {
        raw.push_str(&format!("Content-Length: {}\r\n", resp.body.len()));
    }
    raw.push_str("Connection: close\r\n\r\n");
    if resp.status != 304 {
        raw.push_str(&resp.body);
    }
    let _ = stream.write_all(raw.as_bytes());
    let _ = stream.flush();
}

fn sample_models_dev_catalog() -> Value {
    json!({
        "openai": {
            "id": "openai",
            "models": {
                "gpt-4o-mini": {
                    "capabilities": { "reasoning": { "supported": false } }
                }
            }
        },
        "opencode-go": {
            "id": "opencode-go",
            "models": {
                "deepseek-v4.1-flash": {
                    "id": "deepseek-v4.1-flash",
                    "capabilities": {
                        "reasoning": {
                            "supported": true,
                            "effort": ["low", "medium", "high", "max"],
                            "default": "medium"
                        }
                    }
                },
                "qwen3.8-max": {
                    "capabilities": {
                        "reasoning": {
                            "supported": true,
                            "effort": ["low", "medium", "xhigh"]
                        }
                    }
                },
                "shared-model": {
                    "capabilities": {
                        "reasoning": {
                            "supported": true,
                            "effort": ["low", "max"]
                        }
                    }
                },
                "fixed-think-replay": {
                    "capabilities": {
                        "reasoning": {
                            "supported": true,
                            "toggle": true
                        }
                    },
                    "compat": {
                        "requiresReasoningContentOnAssistantMessages": true
                    }
                }
            }
        },
        "opencode": {
            "id": "opencode",
            "models": {
                "hy4": {
                    "capabilities": {
                        "reasoning": {
                            "supported": true,
                            "effort": ["none", "high"]
                        }
                    }
                },
                "big-pickle": {
                    "capabilities": {
                        "reasoning": {
                            "supported": true,
                            "toggle": true
                        }
                    }
                },
                "shared-model": {
                    "capabilities": {
                        "reasoning": {
                            "supported": true,
                            "effort": ["low", "high"]
                        }
                    }
                },
                "non-reasoning": {
                    "capabilities": {
                        "reasoning": {
                            "supported": false
                        }
                    }
                }
            }
        }
    })
}

fn sample_request(text: &str) -> AiChatRequest {
    AiChatRequest {
        page_id: None,
        include_tree: false,
        include_page_images: false,
        session_id: Some("sess-bl42".to_string()),
        client_time: None,
        active_reminders: Vec::new(),
        review_edits_before_apply: false,
        messages: vec![IncomingChatMessage {
            role: "user".to_string(),
            content: Some(text.to_string()),
            parts: None,
            experimental_attachments: None,
        }],
    }
}

#[test]
fn provider_bucket_detection_matches_opencode_paths_and_rejects_spoofed_urls() {
    assert_eq!(
        detect_opencode_provider_bucket("https://opencode.ai/zen/go/v1"),
        Some(OpenCodeProviderBucket::OpenCodeGo)
    );
    assert_eq!(
        detect_opencode_provider_bucket("https://opencode.ai/zen/go/v1/"),
        Some(OpenCodeProviderBucket::OpenCodeGo)
    );
    assert_eq!(
        detect_opencode_provider_bucket("https://opencode.ai/zen/go"),
        Some(OpenCodeProviderBucket::OpenCodeGo)
    );
    assert_eq!(
        detect_opencode_provider_bucket("https://opencode.ai/inference/go/v1"),
        Some(OpenCodeProviderBucket::OpenCodeGo)
    );
    assert_eq!(
        detect_opencode_provider_bucket("https://OPENCODE.AI/ZEN/GO/v1?x=1#frag"),
        Some(OpenCodeProviderBucket::OpenCodeGo)
    );
    assert_eq!(
        detect_opencode_provider_bucket("https://api.opencode.ai/zen/go/v1"),
        Some(OpenCodeProviderBucket::OpenCodeGo)
    );

    assert_eq!(
        detect_opencode_provider_bucket("https://opencode.ai/zen/v1"),
        Some(OpenCodeProviderBucket::OpenCode)
    );
    assert_eq!(
        detect_opencode_provider_bucket("https://opencode.ai/zen"),
        Some(OpenCodeProviderBucket::OpenCode)
    );
    assert_eq!(
        detect_opencode_provider_bucket("https://opencode.ai/inference/v1"),
        Some(OpenCodeProviderBucket::OpenCode)
    );
    assert_eq!(
        detect_opencode_provider_bucket("https://opencode.ai/zen/gossip/v1"),
        Some(OpenCodeProviderBucket::OpenCode)
    );
    assert_eq!(
        detect_opencode_provider_bucket("https://opencode.ai/v1"),
        Some(OpenCodeProviderBucket::OpenCode)
    );

    assert_eq!(detect_opencode_provider_bucket("https://api.openai.com/v1"), None);
    assert_eq!(detect_opencode_provider_bucket("https://openrouter.ai/api/v1"), None);
    assert_eq!(
        detect_opencode_provider_bucket("https://generativelanguage.googleapis.com/v1beta/openai/"),
        None
    );
    assert_eq!(
        detect_opencode_provider_bucket("https://evil.example/opencode.ai/zen/go/v1"),
        None
    );
    assert_eq!(
        detect_opencode_provider_bucket("https://evil.example/a.opencode.ai/zen/go/v1"),
        None
    );
    assert_eq!(
        detect_opencode_provider_bucket("https://notopencode.ai/zen/v1"),
        None
    );
    assert_eq!(detect_opencode_provider_bucket(""), None);
}

#[test]
fn resolve_max_reasoning_effort_respects_canonical_order_and_conservative_guards() {
    let to_max = ReasoningCapabilities {
        supported: true,
        effort: vec![ReasoningEffort::Low, ReasoningEffort::High, ReasoningEffort::Max],
        ..Default::default()
    };
    assert_eq!(resolve_max_reasoning_effort(&to_max), Some(ReasoningEffort::Max));
    assert_eq!(
        resolve_reasoning_effort_candidates(&to_max),
        vec![ReasoningEffort::Max, ReasoningEffort::High, ReasoningEffort::Low]
    );

    let to_xhigh = ReasoningCapabilities {
        supported: true,
        effort: vec![
            ReasoningEffort::Low,
            ReasoningEffort::Medium,
            ReasoningEffort::Xhigh,
        ],
        ..Default::default()
    };
    assert_eq!(resolve_max_reasoning_effort(&to_xhigh), Some(ReasoningEffort::Xhigh));

    let none_and_high = ReasoningCapabilities {
        supported: true,
        effort: vec![ReasoningEffort::None, ReasoningEffort::High],
        ..Default::default()
    };
    assert_eq!(resolve_max_reasoning_effort(&none_and_high), Some(ReasoningEffort::High));
    assert_eq!(
        resolve_reasoning_effort_candidates(&none_and_high),
        vec![ReasoningEffort::High]
    );

    let minimal_only = ReasoningCapabilities {
        supported: true,
        effort: vec![ReasoningEffort::Minimal],
        ..Default::default()
    };
    assert_eq!(
        resolve_max_reasoning_effort(&minimal_only),
        Some(ReasoningEffort::Minimal)
    );

    let none_only = ReasoningCapabilities {
        supported: true,
        effort: vec![ReasoningEffort::None],
        ..Default::default()
    };
    assert_eq!(resolve_max_reasoning_effort(&none_only), None);

    let toggle_only = ReasoningCapabilities {
        supported: true,
        effort: Vec::new(),
        toggle: Some(true),
        ..Default::default()
    };
    assert_eq!(resolve_max_reasoning_effort(&toggle_only), None);

    let budget_only = ReasoningCapabilities {
        supported: true,
        effort: Vec::new(),
        has_budget: true,
        ..Default::default()
    };
    assert_eq!(resolve_max_reasoning_effort(&budget_only), None);

    let unsupported_with_effort = ReasoningCapabilities {
        supported: false,
        effort: vec![ReasoningEffort::Max],
        ..Default::default()
    };
    assert_eq!(resolve_max_reasoning_effort(&unsupported_with_effort), None);

    // Mixed case, duplicates, unknown values parsed via catalog JSON
    let parsed = parse_models_dev_v2_catalog(
        &json!({
            "opencode-go": {
                "models": {
                    "mixed": {
                        "capabilities": {
                            "reasoning": {
                                "supported": true,
                                "effort": [" HIGH ", "ultra", "low", "high"]
                            }
                        }
                    }
                }
            }
        }),
        None,
        100,
    )
    .expect("valid catalog");
    let mixed_caps = parsed
        .get(OpenCodeProviderBucket::OpenCodeGo, "MIXED")
        .expect("mixed model");
    assert_eq!(resolve_max_reasoning_effort(mixed_caps), Some(ReasoningEffort::High));
    assert_eq!(
        resolve_reasoning_effort_candidates(mixed_caps),
        vec![ReasoningEffort::High, ReasoningEffort::Low]
    );

    // Bucket isolation check
    let full = parse_models_dev_v2_catalog(&sample_models_dev_catalog(), None, 100).unwrap();
    assert_eq!(
        resolve_max_reasoning_effort(
            full.get(OpenCodeProviderBucket::OpenCodeGo, "shared-model").unwrap()
        ),
        Some(ReasoningEffort::Max)
    );
    assert_eq!(
        resolve_max_reasoning_effort(
            full.get(OpenCodeProviderBucket::OpenCode, "shared-model").unwrap()
        ),
        Some(ReasoningEffort::High)
    );
    assert!(full.get(OpenCodeProviderBucket::OpenCode, "qwen3.8-max").is_none());

    // Offline preset fallbacks
    assert_eq!(
        resolve_max_reasoning_effort(
            &offline_fallback_capabilities(
                OpenCodeProviderBucket::OpenCodeGo,
                "deepseek-v4.1-flash"
            )
            .unwrap()
        ),
        Some(ReasoningEffort::Max)
    );
    assert_eq!(
        resolve_max_reasoning_effort(
            &offline_fallback_capabilities(OpenCodeProviderBucket::OpenCode, "big-pickle").unwrap()
        ),
        None
    );
    assert!(offline_fallback_capabilities(OpenCodeProviderBucket::OpenCodeGo, "unknown-x").is_none());
}

#[test]
fn reasoning_effort_400_classifier_excludes_reasoning_content_and_non_400() {
    assert!(is_reasoning_effort_400_error(
        400,
        r#"{"error":{"message":"Invalid value for 'reasoning_effort': 'max'","param":"reasoning_effort"}}"#
    ));
    assert!(is_reasoning_effort_400_error(
        400,
        r#"{"error":{"message":"Unsupported parameter: reasoning_effort"}}"#
    ));
    assert!(is_unsupported_effort_parameter_error(
        r#"{"error":{"message":"Unsupported parameter: reasoning_effort"}}"#
    ));
    assert!(!is_unsupported_effort_parameter_error(
        r#"{"error":{"message":"Invalid value for 'reasoning_effort': 'max'"}}"#
    ));

    // Must NOT misclassify DeepSeek reasoning_content replay errors or unrelated 400s
    assert!(!is_reasoning_effort_400_error(
        400,
        r#"{"error":{"message":"The reasoning_content in the thinking mode must be passed back to the API."}}"#
    ));
    assert!(!is_reasoning_effort_400_error(
        400,
        r#"{"error":{"message":"maximum context length exceeded"}}"#
    ));
    assert!(!is_reasoning_effort_400_error(
        500,
        r#"{"error":{"message":"Invalid reasoning_effort"}}"#
    ));
}

#[tokio::test]
async fn catalog_cache_supports_compact_disk_persistence_ttl_etag_304_and_stale_fallback() {
    let dir = tempdir().unwrap();
    let cache_path = dir
        .path()
        .join(".mize")
        .join("cache")
        .join("opencode-reasoning-catalog.json");

    let mode = Arc::new(Mutex::new("v1_200".to_string()));
    let mode_bg = mode.clone();
    let server = LoopbackServer::start(Arc::new(move |req| {
        let cur_mode = mode_bg.lock().unwrap().clone();
        match (req.path.as_str(), cur_mode.as_str()) {
            ("/catalog.json", "v1_200") => MockHttpResponse::json(200, sample_models_dev_catalog())
                .with_header("ETag", "\"etag-v1\""),
            ("/catalog.json", "v1_304") => {
                if req.headers.get("if-none-match").map(String::as_str) == Some("\"etag-v1\"") {
                    MockHttpResponse::not_modified(Some("\"etag-v1\""))
                } else {
                    MockHttpResponse::json(500, json!({"error": "missing if-none-match"}))
                }
            }
            ("/catalog.json", "v2_200") => {
                let mut cat = sample_models_dev_catalog();
                cat["opencode-go"]["models"]["qwen3.8-max"]["capabilities"]["reasoning"]["effort"] =
                    json!(["low", "max"]);
                MockHttpResponse::json(200, cat).with_header("ETag", "\"etag-v2\"")
            }
            ("/catalog.json", "fail_500") => {
                MockHttpResponse::json(500, json!({"error": "upstream down"}))
            }
            _ => MockHttpResponse::json(404, json!({"error": "not found"})),
        }
    }));

    // 1) Initial fetch writes compact cache (stripping non-opencode providers like "openai")
    let store1 = OpenCodeReasoningStore::with_config(cache_path.clone(), server.url("/catalog.json"));
    let plan1 = store1
        .resolve_plan(
            OpenCodeProviderBucket::OpenCodeGo,
            "https://opencode.ai/zen/go/v1",
            &server.url("/zen/go/v1"),
            "sk-test",
            "qwen3.8-max",
        )
        .await;
    assert_eq!(plan1.candidates.first().copied(), Some(ReasoningEffort::Xhigh));
    assert_eq!(server.recorded().len(), 1);
    assert_eq!(server.recorded()[0].method, "GET");

    let disk_raw = fs::read_to_string(&cache_path).expect("disk cache written");
    assert!(!disk_raw.contains("gpt-4o-mini"), "non-opencode providers must be stripped");
    assert!(disk_raw.contains("qwen3.8-max"));

    // 2) Second call within TTL hits memory cache -> zero additional HTTP requests
    let plan2 = store1
        .resolve_plan(
            OpenCodeProviderBucket::OpenCode,
            "https://opencode.ai/zen/v1",
            &server.url("/zen/v1"),
            "sk-test",
            "hy4",
        )
        .await;
    assert_eq!(plan2.candidates.first().copied(), Some(ReasoningEffort::High));
    assert_eq!(server.recorded().len(), 1);

    // 3) Expire disk cache -> new store sends If-None-Match and refreshes TTL on 304
    let mut persisted: CompactOpenCodeCatalog = serde_json::from_str(&disk_raw).unwrap();
    persisted.fetched_at = Utc::now().timestamp() - 90_000;
    fs::write(&cache_path, serde_json::to_vec(&persisted).unwrap()).unwrap();
    *mode.lock().unwrap() = "v1_304".to_string();

    let store2 = OpenCodeReasoningStore::with_config(cache_path.clone(), server.url("/catalog.json"));
    let plan3 = store2
        .resolve_plan(
            OpenCodeProviderBucket::OpenCodeGo,
            "https://opencode.ai/zen/go/v1",
            &server.url("/zen/go/v1"),
            "sk-test",
            "qwen3.8-max",
        )
        .await;
    assert_eq!(plan3.candidates.first().copied(), Some(ReasoningEffort::Xhigh));
    assert_eq!(server.recorded().len(), 2);
    assert_eq!(
        server.recorded()[1]
            .headers
            .get("if-none-match")
            .map(String::as_str),
        Some("\"etag-v1\"")
    );
    let refreshed: CompactOpenCodeCatalog =
        serde_json::from_str(&fs::read_to_string(&cache_path).unwrap()).unwrap();
    assert!(Utc::now().timestamp() - refreshed.fetched_at < 60);

    // 4) Expire again + record downgrade -> 200 with new ETag updates catalog AND clears downgrade
    let mut expired = refreshed;
    expired.fetched_at = Utc::now().timestamp() - 90_000;
    fs::write(&cache_path, serde_json::to_vec(&expired).unwrap()).unwrap();
    *mode.lock().unwrap() = "v2_200".to_string();

    let store3 = OpenCodeReasoningStore::with_config(cache_path.clone(), server.url("/catalog.json"));
    store3.record_effort_rejection(
        OpenCodeProviderBucket::OpenCodeGo,
        "qwen3.8-max",
        &[ReasoningEffort::Xhigh, ReasoningEffort::Low],
        ReasoningEffort::Xhigh,
        "Invalid value for reasoning_effort",
    );
    assert_eq!(
        store3.active_effort(
            OpenCodeProviderBucket::OpenCodeGo,
            "qwen3.8-max",
            &[ReasoningEffort::Xhigh, ReasoningEffort::Low]
        ),
        Some(ReasoningEffort::Low)
    );
    let plan4 = store3
        .resolve_plan(
            OpenCodeProviderBucket::OpenCodeGo,
            "https://opencode.ai/zen/go/v1",
            &server.url("/zen/go/v1"),
            "sk-test",
            "qwen3.8-max",
        )
        .await;
    assert_eq!(plan4.candidates.first().copied(), Some(ReasoningEffort::Max));
    assert_eq!(
        store3.active_effort(
            OpenCodeProviderBucket::OpenCodeGo,
            "qwen3.8-max",
            &plan4.candidates
        ),
        Some(ReasoningEffort::Max),
        "new ETag must clear stale session downgrades"
    );

    // 5) Stale-while-error fallback when upstream returns 500
    let mut stale: CompactOpenCodeCatalog =
        serde_json::from_str(&fs::read_to_string(&cache_path).unwrap()).unwrap();
    stale.fetched_at = Utc::now().timestamp() - 90_000;
    fs::write(&cache_path, serde_json::to_vec(&stale).unwrap()).unwrap();
    *mode.lock().unwrap() = "fail_500".to_string();

    let store4 = OpenCodeReasoningStore::with_config(cache_path.clone(), server.url("/catalog.json"));
    let plan5 = store4
        .resolve_plan(
            OpenCodeProviderBucket::OpenCodeGo,
            "https://opencode.ai/zen/go/v1",
            &server.url("/zen/go/v1"),
            "sk-test",
            "qwen3.8-max",
        )
        .await;
    assert_eq!(plan5.candidates.first().copied(), Some(ReasoningEffort::Max));

    // 6) Corrupted disk cache recovers cleanly
    fs::write(&cache_path, b"{not-valid-json").unwrap();
    *mode.lock().unwrap() = "v1_200".to_string();
    let store5 = OpenCodeReasoningStore::with_config(cache_path, server.url("/catalog.json"));
    let plan6 = store5
        .resolve_plan(
            OpenCodeProviderBucket::OpenCode,
            "https://opencode.ai/zen/v1",
            &server.url("/zen/v1"),
            "sk-test",
            "hy4",
        )
        .await;
    assert_eq!(plan6.candidates.first().copied(), Some(ReasoningEffort::High));
}

#[tokio::test]
async fn models_endpoint_fallback_populates_missing_model_and_caches_empty_responses_against_storms()
{
    let dir = tempdir().unwrap();
    let models_hits = Arc::new(AtomicUsize::new(0));
    let models_hits_bg = models_hits.clone();
    let server = LoopbackServer::start(Arc::new(move |req| match req.path.as_str() {
        "/catalog.json" => MockHttpResponse::json(200, sample_models_dev_catalog()),
        "/zen/go/v1/models" => {
            models_hits_bg.fetch_add(1, Ordering::SeqCst);
            MockHttpResponse::json(
                200,
                json!({
                    "data": [
                        {
                            "id": "brand-new-with-caps",
                            "capabilities": {
                                "reasoning": {
                                    "supported": true,
                                    "effort": ["low", "xhigh"]
                                }
                            }
                        }
                    ]
                }),
            )
        }
        "/zen/v1/models" => {
            models_hits_bg.fetch_add(1, Ordering::SeqCst);
            // Standard OpenAI /models with NO capabilities metadata
            MockHttpResponse::json(
                200,
                json!({
                    "data": [{ "id": "mystery-zen-model", "object": "model" }]
                }),
            )
        }
        _ => MockHttpResponse::json(404, json!({})),
    }));

    let store = OpenCodeReasoningStore::with_config(
        dir.path().join("cache.json"),
        server.url("/catalog.json"),
    );

    // Model absent from models.dev resolves from /models metadata
    let p_new = store
        .resolve_plan(
            OpenCodeProviderBucket::OpenCodeGo,
            "https://opencode.ai/zen/go/v1",
            &server.url("/zen/go/v1"),
            "sk-test",
            "brand-new-with-caps",
        )
        .await;
    assert_eq!(p_new.candidates.first().copied(), Some(ReasoningEffort::Xhigh));
    assert_eq!(models_hits.load(Ordering::SeqCst), 1);

    // Unknown model on Zen where /models has no capabilities -> cached even when empty!
    for _ in 0..5 {
        let p_unknown = store
            .resolve_plan(
                OpenCodeProviderBucket::OpenCode,
                "https://opencode.ai/zen/v1",
                &server.url("/zen/v1"),
                "sk-test",
                "mystery-zen-model",
            )
            .await;
        assert!(p_unknown.candidates.is_empty());
    }
    // Exactly 1 hit for /zen/go/v1/models + 1 hit for /zen/v1/models (no storm across 5 calls)
    assert_eq!(models_hits.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn offline_without_cache_uses_conservative_preset_fallbacks() {
    let dir = tempdir().unwrap();
    let server = LoopbackServer::start(Arc::new(|_req| {
        MockHttpResponse::json(500, json!({"error": "offline"}))
    }));
    let store = OpenCodeReasoningStore::with_config(
        dir.path().join("missing-cache.json"),
        server.url("/catalog.json"),
    );

    let ds = store
        .resolve_plan(
            OpenCodeProviderBucket::OpenCodeGo,
            "https://opencode.ai/zen/go/v1",
            &server.url("/zen/go/v1"),
            "sk-test",
            "deepseek-v4.1-flash",
        )
        .await;
    assert_eq!(ds.candidates.first().copied(), Some(ReasoningEffort::Max));
    assert!(ds.requires_reasoning_content);

    let bp = store
        .resolve_plan(
            OpenCodeProviderBucket::OpenCode,
            "https://opencode.ai/zen/v1",
            &server.url("/zen/v1"),
            "sk-test",
            "big-pickle",
        )
        .await;
    assert!(bp.candidates.is_empty());

    let unknown = store
        .resolve_plan(
            OpenCodeProviderBucket::OpenCodeGo,
            "https://opencode.ai/zen/go/v1",
            &server.url("/zen/go/v1"),
            "sk-test",
            "completely-unknown-model",
        )
        .await;
    assert!(unknown.candidates.is_empty());
}

#[tokio::test]
async fn run_chat_stream_injects_exact_effort_per_opencode_model_and_skips_non_opencode() {
    let dir = tempdir().unwrap();
    let server = LoopbackServer::start(Arc::new(|req| match req.path.as_str() {
        "/catalog.json" => MockHttpResponse::json(200, sample_models_dev_catalog()),
        p if p.ends_with("/chat/completions") => MockHttpResponse::sse(
            "data: {\"choices\":[{\"delta\":{\"content\":\"OK\"}}]}\n\ndata: [DONE]\n\n",
        ),
        _ => MockHttpResponse::json(404, json!({})),
    }));

    let store = Arc::new(OpenCodeReasoningStore::with_config(
        dir.path().join("cache.json"),
        server.url("/catalog.json"),
    ));
    let ws = StubWorkspace;

    // 1) Non-OpenCode MUST NOT hit catalog and MUST NOT inject reasoning_effort
    let (_tx0, rx0) = watch::channel(false);
    run_chat_stream_with_options(
        &ws,
        &AiRuntimeConfig {
            api_key: "sk-openai".to_string(),
            base_url: "https://api.openai.com/v1".to_string(),
            model: "gpt-4o-mini".to_string(),
        },
        sample_request("hello"),
        rx0,
        |_| {},
        ChatStreamOptions {
            endpoint_base_override: Some(server.url("/openai/v1")),
            reasoning_store: Some(store.clone()),
        },
    )
    .await
    .unwrap();
    let after_openai = server.recorded();
    assert_eq!(after_openai.len(), 1);
    assert_eq!(after_openai[0].method, "POST");
    assert_eq!(after_openai[0].path, "/openai/v1/chat/completions");
    let openai_body: Value = serde_json::from_str(&after_openai[0].body).unwrap();
    assert!(openai_body.get("reasoning_effort").is_none());

    // 2) OpenCode Go deepseek-v4.1-flash -> max; qwen3.8-max -> xhigh; Zen hy4 -> high; Zen big-pickle -> omitted
    let cases = [
        ("https://opencode.ai/zen/go/v1", "deepseek-v4.1-flash", Some("max")),
        ("https://opencode.ai/zen/go/v1", "qwen3.8-max", Some("xhigh")),
        ("https://opencode.ai/zen/v1", "hy4", Some("high")),
        ("https://opencode.ai/zen/v1", "big-pickle", None),
    ];
    for (base_url, model, expected_effort) in cases {
        let (_tx, rx) = watch::channel(false);
        run_chat_stream_with_options(
            &ws,
            &AiRuntimeConfig {
                api_key: "sk-oc".to_string(),
                base_url: base_url.to_string(),
                model: model.to_string(),
            },
            sample_request("test"),
            rx,
            |_| {},
            ChatStreamOptions {
                endpoint_base_override: Some(server.url("/oc/v1")),
                reasoning_store: Some(store.clone()),
            },
        )
        .await
        .unwrap();

        let last = server.recorded().pop().unwrap();
        assert_eq!(last.headers.get("x-opencode-session").map(String::as_str), Some("sess-bl42"));
        let body: Value = serde_json::from_str(&last.body).unwrap();
        assert_eq!(
            body.get("reasoning_effort").and_then(Value::as_str),
            expected_effort,
            "mismatch for {base_url} / {model}"
        );
    }
}

#[tokio::test]
async fn run_chat_stream_downgrades_on_400_caches_for_session_and_replays_reasoning_content() {
    let dir = tempdir().unwrap();
    let chat_call_idx = Arc::new(AtomicUsize::new(0));
    let chat_call_idx_bg = chat_call_idx.clone();

    let server = LoopbackServer::start(Arc::new(move |req| match req.path.as_str() {
        "/catalog.json" => MockHttpResponse::json(200, sample_models_dev_catalog()),
        "/oc/v1/chat/completions" => {
            let n = chat_call_idx_bg.fetch_add(1, Ordering::SeqCst);
            let body: Value = serde_json::from_str(&req.body).unwrap();
            let eff = body.get("reasoning_effort").and_then(Value::as_str);
            if n == 0 {
                // Step 1 attempt 1: reject "max" with 400
                assert_eq!(eff, Some("max"));
                return MockHttpResponse::json(
                    400,
                    json!({
                        "error": {
                            "message": "Invalid value for 'reasoning_effort': 'max'. Supported: low, medium, high.",
                            "param": "reasoning_effort"
                        }
                    }),
                );
            }
            if n == 1 {
                // Step 1 attempt 2 (downgraded to "high"): stream reasoning_content-only chunks + tool_call
                assert_eq!(eff, Some("high"));
                let sse = concat!(
                    "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\",\"content\":null,\"reasoning_content\":\"Thinking step 1. \"}}]}\n\n",
                    "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"Checking tasks.\",\"reasoning\":\"Checking tasks.\"}}]}\n\n",
                    "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_t1\",\"type\":\"function\",\"function\":{\"name\":\"listTasks\",\"arguments\":\"{}\"}}]}}]}\n\n",
                    "data: [DONE]\n\n"
                );
                return MockHttpResponse::sse(sse);
            }
            // Step 2 (after tool execution) & next turn: must already use cached "high" and replay reasoning_content
            assert_eq!(eff, Some("high"));
            MockHttpResponse::sse(
                "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"Final think\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"Done!\"}}]}\n\ndata: [DONE]\n\n",
            )
        }
        _ => MockHttpResponse::json(404, json!({})),
    }));

    let store = Arc::new(OpenCodeReasoningStore::with_config(
        dir.path().join("cache.json"),
        server.url("/catalog.json"),
    ));
    let ws = StubWorkspace;
    let mut events = Vec::new();
    let (_tx, rx) = watch::channel(false);

    run_chat_stream_with_options(
        &ws,
        &AiRuntimeConfig {
            api_key: "sk-oc".to_string(),
            base_url: "https://opencode.ai/zen/go/v1".to_string(),
            model: "deepseek-v4.1-flash".to_string(),
        },
        sample_request("xem việc hôm nay"),
        rx,
        |ev| events.push(ev),
        ChatStreamOptions {
            endpoint_base_override: Some(server.url("/oc/v1")),
            reasoning_store: Some(store.clone()),
        },
    )
    .await
    .unwrap();

    // No reasoning_content leaked to user-visible TextDelta!
    let text_deltas: String = events
        .iter()
        .filter_map(|e| match e {
            AiStreamEvent::TextDelta { delta } => Some(delta.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(text_deltas, "Done!");

    // Inspect chat requests: 0 (400 max), 1 (200 high -> tool), 2 (200 high with replayed reasoning_content)
    let chat_reqs: Vec<Value> = server
        .recorded()
        .into_iter()
        .filter(|r| r.path == "/oc/v1/chat/completions")
        .map(|r| serde_json::from_str(&r.body).unwrap())
        .collect();
    assert_eq!(chat_reqs.len(), 3);
    let step2_msgs = chat_reqs[2]["messages"].as_array().unwrap();
    let assistant_msg = step2_msgs
        .iter()
        .find(|m| m["role"] == "assistant" && m.get("tool_calls").is_some())
        .expect("assistant tool_calls message in step 2");
    assert_eq!(
        assistant_msg["reasoning_content"].as_str(),
        Some("Thinking step 1. Checking tasks.")
    );

    // Next turn in same session immediately uses cached "high" (zero 400 retry!)
    let (_tx2, rx2) = watch::channel(false);
    run_chat_stream_with_options(
        &ws,
        &AiRuntimeConfig {
            api_key: "sk-oc".to_string(),
            base_url: "https://opencode.ai/zen/go/v1".to_string(),
            model: "deepseek-v4.1-flash".to_string(),
        },
        sample_request("tiếp tục"),
        rx2,
        |_| {},
        ChatStreamOptions {
            endpoint_base_override: Some(server.url("/oc/v1")),
            reasoning_store: Some(store),
        },
    )
    .await
    .unwrap();
    let last_chat: Value = serde_json::from_str(
        &server
            .recorded()
            .into_iter()
            .rfind(|r| r.path == "/oc/v1/chat/completions")
            .unwrap()
            .body,
    )
    .unwrap();
    assert_eq!(last_chat["reasoning_effort"].as_str(), Some("high"));
}

#[tokio::test]
async fn omit_downgrade_and_fixed_thinking_still_replay_empty_reasoning_content_and_do_not_retry_unrelated_400()
{
    let dir = tempdir().unwrap();
    let call_num = Arc::new(AtomicUsize::new(0));
    let call_num_bg = call_num.clone();

    let server = LoopbackServer::start(Arc::new(move |req| match req.path.as_str() {
        "/catalog.json" => MockHttpResponse::json(200, sample_models_dev_catalog()),
        "/oc/v1/chat/completions" => {
            let n = call_num_bg.fetch_add(1, Ordering::SeqCst);
            let body: Value = serde_json::from_str(&req.body).unwrap();
            let model = body["model"].as_str().unwrap_or("");
            if model == "deepseek-v4.1-flash" {
                if n == 0 {
                    // Unsupported parameter -> jump straight to Omit
                    return MockHttpResponse::json(
                        400,
                        json!({"error": {"message": "Unsupported parameter: reasoning_effort"}}),
                    );
                }
                if n == 1 {
                    // Retried WITHOUT reasoning_effort -> returns tool call with empty reasoning_content
                    assert!(body.get("reasoning_effort").is_none());
                    return MockHttpResponse::sse(
                        "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_o1\",\"type\":\"function\",\"function\":{\"name\":\"listTasks\",\"arguments\":\"{}\"}}]}}]}\n\ndata: [DONE]\n\n",
                    );
                }
                if n == 2 {
                    // Step 2 must still have reasoning_content: "" even though effort was omitted!
                    return MockHttpResponse::sse(
                        "data: {\"choices\":[{\"delta\":{\"content\":\"After omit\"}}]}\n\ndata: [DONE]\n\n",
                    );
                }
            }
            if model == "fixed-think-replay" {
                // Toggle-only thinking model with requiresReasoningContentOnAssistantMessages: true
                assert!(body.get("reasoning_effort").is_none());
                let msgs = body["messages"].as_array().unwrap();
                let has_tool_result = msgs.iter().any(|m| m["role"] == "tool");
                if !has_tool_result {
                    return MockHttpResponse::sse(
                        "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_f1\",\"type\":\"function\",\"function\":{\"name\":\"listTasks\",\"arguments\":\"{}\"}}]}}]}\n\ndata: [DONE]\n\n",
                    );
                }
                return MockHttpResponse::sse(
                    "data: {\"choices\":[{\"delta\":{\"content\":\"Fixed ok\"}}]}\n\ndata: [DONE]\n\n",
                );
            }
            // Unrelated 400 mentioning reasoning_content -> must NOT trigger downgrade retry
            MockHttpResponse::json(
                400,
                json!({"error": {"message": "The reasoning_content in the thinking mode must be passed back to the API."}}),
            )
        }
        _ => MockHttpResponse::json(404, json!({})),
    }));

    let store = Arc::new(OpenCodeReasoningStore::with_config(
        dir.path().join("cache.json"),
        server.url("/catalog.json"),
    ));
    let ws = StubWorkspace;

    // 1) deepseek-v4.1-flash downgraded to Omit still replays reasoning_content: ""
    let (_tx1, rx1) = watch::channel(false);
    run_chat_stream_with_options(
        &ws,
        &AiRuntimeConfig {
            api_key: "sk-oc".to_string(),
            base_url: "https://opencode.ai/zen/go/v1".to_string(),
            model: "deepseek-v4.1-flash".to_string(),
        },
        sample_request("omit test"),
        rx1,
        |_| {},
        ChatStreamOptions {
            endpoint_base_override: Some(server.url("/oc/v1")),
            reasoning_store: Some(store.clone()),
        },
    )
    .await
    .unwrap();
    let ds_reqs: Vec<Value> = server
        .recorded()
        .into_iter()
        .filter(|r| r.path == "/oc/v1/chat/completions")
        .map(|r| serde_json::from_str(&r.body).unwrap())
        .collect();
    assert_eq!(ds_reqs.len(), 3);
    assert_eq!(
        ds_reqs[2]["messages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["role"] == "assistant" && m.get("tool_calls").is_some())
            .unwrap()["reasoning_content"]
            .as_str(),
        Some("")
    );
    assert_eq!(
        store.record_effort_rejection(
            OpenCodeProviderBucket::OpenCodeGo,
            "deepseek-v4.1-flash",
            &[ReasoningEffort::Max],
            ReasoningEffort::Max,
            "Unsupported parameter: reasoning_effort",
        ),
        DowngradeOverride::Omit
    );

    // 2) Fixed-thinking model (no effort array) with requiresReasoningContentOnAssistantMessages replays ""
    let (_tx2, rx2) = watch::channel(false);
    run_chat_stream_with_options(
        &ws,
        &AiRuntimeConfig {
            api_key: "sk-oc".to_string(),
            base_url: "https://opencode.ai/zen/go/v1".to_string(),
            model: "fixed-think-replay".to_string(),
        },
        sample_request("fixed test"),
        rx2,
        |_| {},
        ChatStreamOptions {
            endpoint_base_override: Some(server.url("/oc/v1")),
            reasoning_store: Some(store.clone()),
        },
    )
    .await
    .unwrap();
    let fixed_last: Value = serde_json::from_str(
        &server
            .recorded()
            .into_iter()
            .rfind(|r| r.path == "/oc/v1/chat/completions")
            .unwrap()
            .body,
    )
    .unwrap();
    assert_eq!(
        fixed_last["messages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["role"] == "assistant" && m.get("tool_calls").is_some())
            .unwrap()["reasoning_content"]
            .as_str(),
        Some("")
    );

    // 3) Unrelated 400 (reasoning_content error) fails on first try without retrying
    let before_count = server
        .recorded()
        .into_iter()
        .filter(|r| r.path == "/oc/v1/chat/completions")
        .count();
    let (_tx3, rx3) = watch::channel(false);
    let err = run_chat_stream_with_options(
        &ws,
        &AiRuntimeConfig {
            api_key: "sk-oc".to_string(),
            base_url: "https://opencode.ai/zen/go/v1".to_string(),
            model: "qwen3.8-max".to_string(),
        },
        sample_request("unrelated 400"),
        rx3,
        |_| {},
        ChatStreamOptions {
            endpoint_base_override: Some(server.url("/oc/v1")),
            reasoning_store: Some(store),
        },
    )
    .await
    .unwrap_err();
    assert!(err.to_string().contains("reasoning_content"));
    let after_count = server
        .recorded()
        .into_iter()
        .filter(|r| r.path == "/oc/v1/chat/completions")
        .count();
    assert_eq!(after_count, before_count + 1, "must NOT retry unrelated 400");
}
