use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::Duration;

use chrono::Utc;
use reqwest::header::{AUTHORIZATION, ETAG, IF_NONE_MATCH, USER_AGENT};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::Mutex as AsyncMutex;
use uuid::Uuid;

use crate::prompt::{is_opencode_base_url, CLIENT_USER_AGENT};

pub const MODELS_DEV_V2_CATALOG_URL: &str = "https://models.dev/experimental/v2.0/api.json";
pub const CATALOG_TTL_SECS: i64 = 24 * 60 * 60;
pub const MODELS_METADATA_TTL_SECS: i64 = 24 * 60 * 60;
pub const CATALOG_ERROR_COOLDOWN_SECS: i64 = 5 * 60;
const CATALOG_FETCH_TIMEOUT: Duration = Duration::from_secs(4);
const MODELS_METADATA_FETCH_TIMEOUT: Duration = Duration::from_millis(2500);
const CATALOG_CACHE_VERSION: u32 = 1;
const CATALOG_CACHE_FILENAME: &str = "opencode-reasoning-catalog.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum OpenCodeProviderBucket {
    #[serde(rename = "opencode")]
    OpenCode,
    #[serde(rename = "opencode-go")]
    OpenCodeGo,
}

impl OpenCodeProviderBucket {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OpenCode => "opencode",
            Self::OpenCodeGo => "opencode-go",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReasoningEffort {
    None,
    Minimal,
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}

impl ReasoningEffort {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "none" => Some(Self::None),
            "minimal" => Some(Self::Minimal),
            "low" => Some(Self::Low),
            "medium" => Some(Self::Medium),
            "high" => Some(Self::High),
            "xhigh" => Some(Self::Xhigh),
            "max" => Some(Self::Max),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Minimal => "minimal",
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Xhigh => "xhigh",
            Self::Max => "max",
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReasoningCapabilities {
    pub supported: bool,
    #[serde(default)]
    pub effort: Vec<ReasoningEffort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub toggle: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<ReasoningEffort>,
    #[serde(default)]
    pub has_budget: bool,
    #[serde(default)]
    pub requires_reasoning_content: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ResolvedReasoningPlan {
    pub candidates: Vec<ReasoningEffort>,
    pub requires_reasoning_content: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DowngradeOverride {
    MaxAllowed(ReasoningEffort),
    Omit,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactOpenCodeCatalog {
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub etag: Option<String>,
    pub fetched_at: i64,
    #[serde(default)]
    pub opencode: HashMap<String, ReasoningCapabilities>,
    #[serde(default, rename = "opencode-go")]
    pub opencode_go: HashMap<String, ReasoningCapabilities>,
}

impl CompactOpenCodeCatalog {
    pub fn get(&self, bucket: OpenCodeProviderBucket, model: &str) -> Option<&ReasoningCapabilities> {
        let key = normalize_model_key(model);
        if key.is_empty() {
            return None;
        }
        match bucket {
            OpenCodeProviderBucket::OpenCode => self.opencode.get(&key),
            OpenCodeProviderBucket::OpenCodeGo => self.opencode_go.get(&key),
        }
    }
}

#[derive(Debug, Clone, Default)]
struct CatalogMemoryState {
    disk_loaded: bool,
    catalog: Option<CompactOpenCodeCatalog>,
    last_failed_at: Option<i64>,
}

#[derive(Debug, Clone, Default)]
struct ModelsEndpointCacheEntry {
    fetched_at: Option<i64>,
    last_failed_at: Option<i64>,
    models: HashMap<String, ReasoningCapabilities>,
}

pub struct OpenCodeReasoningStore {
    cache_path: PathBuf,
    catalog_url: String,
    catalog_ttl_secs: i64,
    error_cooldown_secs: i64,
    http_client: reqwest::Client,
    models_http_client: reqwest::Client,
    catalog_state: StdMutex<CatalogMemoryState>,
    catalog_fetch_lock: AsyncMutex<()>,
    models_cache: StdMutex<HashMap<String, ModelsEndpointCacheEntry>>,
    models_fetch_lock: AsyncMutex<()>,
    session_downgrades: StdMutex<HashMap<(OpenCodeProviderBucket, String), DowngradeOverride>>,
}

fn normalize_model_key(model: &str) -> String {
    model.trim().to_ascii_lowercase()
}

fn normalize_base_url_key(base_url: &str) -> String {
    base_url.trim().trim_end_matches('/').to_ascii_lowercase()
}

pub fn detect_opencode_provider_bucket(base_url: &str) -> Option<OpenCodeProviderBucket> {
    let trimmed = base_url.trim();
    if trimmed.is_empty() || !is_opencode_base_url(trimmed) {
        return None;
    }

    let without_scheme = if let Some(idx) = trimmed.find("://") {
        &trimmed[idx + 3..]
    } else {
        trimmed
    };
    let before_query = without_scheme
        .split(['?', '#'])
        .next()
        .unwrap_or(without_scheme);
    let (raw_host, raw_path) = match before_query.find('/') {
        Some(idx) => (&before_query[..idx], &before_query[idx + 1..]),
        None => (before_query, ""),
    };
    let host_no_auth = raw_host.rsplit('@').next().unwrap_or(raw_host);
    let host = host_no_auth
        .split(':')
        .next()
        .unwrap_or(host_no_auth)
        .trim()
        .trim_end_matches('.')
        .to_ascii_lowercase();

    if host != "opencode.ai" && !host.ends_with(".opencode.ai") {
        return None;
    }

    let segments: Vec<String> = raw_path
        .split('/')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase())
        .collect();

    if matches!(
        (
            segments.first().map(String::as_str),
            segments.get(1).map(String::as_str)
        ),
        (Some("zen" | "inference"), Some("go"))
    ) {
        Some(OpenCodeProviderBucket::OpenCodeGo)
    } else {
        Some(OpenCodeProviderBucket::OpenCode)
    }
}

pub fn resolve_reasoning_effort_candidates(caps: &ReasoningCapabilities) -> Vec<ReasoningEffort> {
    if !caps.supported {
        return Vec::new();
    }
    let mut levels: Vec<ReasoningEffort> = caps
        .effort
        .iter()
        .copied()
        .filter(|e| *e > ReasoningEffort::None)
        .collect();
    levels.sort_by(|a, b| b.cmp(a));
    levels.dedup();
    levels
}

pub fn resolve_max_reasoning_effort(caps: &ReasoningCapabilities) -> Option<ReasoningEffort> {
    resolve_reasoning_effort_candidates(caps).into_iter().next()
}

pub fn offline_fallback_capabilities(
    bucket: OpenCodeProviderBucket,
    model: &str,
) -> Option<ReasoningCapabilities> {
    let key = normalize_model_key(model);
    match (bucket, key.as_str()) {
        (OpenCodeProviderBucket::OpenCodeGo, "deepseek-v4.1-flash") => Some(ReasoningCapabilities {
            supported: true,
            effort: vec![
                ReasoningEffort::Low,
                ReasoningEffort::Medium,
                ReasoningEffort::High,
                ReasoningEffort::Max,
            ],
            toggle: None,
            default_effort: None,
            has_budget: false,
            requires_reasoning_content: true,
        }),
        (OpenCodeProviderBucket::OpenCode, "big-pickle") => Some(ReasoningCapabilities {
            supported: true,
            effort: Vec::new(),
            toggle: Some(true),
            default_effort: None,
            has_budget: false,
            requires_reasoning_content: false,
        }),
        _ => None,
    }
}

fn model_requires_reasoning_content_fallback(norm_model: &str) -> bool {
    norm_model.starts_with("deepseek-v4")
        || norm_model.starts_with("deepseek-r1")
        || norm_model.starts_with("deepseek-reasoner")
}

fn extract_requires_reasoning_content(model_val: &Value, reasoning_val: Option<&Value>) -> bool {
    let compat_flag = model_val
        .get("compat")
        .and_then(|c| c.get("requiresReasoningContentOnAssistantMessages"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if compat_flag {
        return true;
    }

    let reasoning_flag = reasoning_val
        .and_then(|r| r.get("requiresReasoningContentOnAssistantMessages"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if reasoning_flag {
        return true;
    }

    if let Some(interleaved) = model_val.get("interleaved") {
        if interleaved.as_bool() == Some(true) {
            return true;
        }
        if interleaved
            .get("field")
            .and_then(Value::as_str)
            .is_some_and(|f| f.trim().eq_ignore_ascii_case("reasoning_content"))
        {
            return true;
        }
    }

    false
}

fn parse_reasoning_value(
    model_val: &Value,
    reasoning_val: &Value,
) -> Option<ReasoningCapabilities> {
    let requires_reasoning_content =
        extract_requires_reasoning_content(model_val, Some(reasoning_val));

    if let Some(flag) = reasoning_val.as_bool() {
        return Some(ReasoningCapabilities {
            supported: flag,
            effort: Vec::new(),
            toggle: None,
            default_effort: None,
            has_budget: false,
            requires_reasoning_content,
        });
    }

    let obj = reasoning_val.as_object()?;
    let supported = obj
        .get("supported")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let effort: Vec<ReasoningEffort> = obj
        .get("effort")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter_map(ReasoningEffort::parse)
                .collect()
        })
        .unwrap_or_default();
    let toggle = obj.get("toggle").and_then(Value::as_bool);
    let default_effort = obj
        .get("default")
        .and_then(Value::as_str)
        .and_then(ReasoningEffort::parse);
    let has_budget = obj
        .get("budget")
        .is_some_and(|b| !b.is_null() && b.as_bool() != Some(false));

    Some(ReasoningCapabilities {
        supported,
        effort,
        toggle,
        default_effort,
        has_budget,
        requires_reasoning_content,
    })
}

fn parse_catalog_model_entry(model_val: &Value) -> ReasoningCapabilities {
    let reasoning_val = model_val
        .get("capabilities")
        .and_then(|c| c.get("reasoning"))
        .or_else(|| model_val.get("reasoning"));
    if let Some(rv) = reasoning_val {
        if let Some(parsed) = parse_reasoning_value(model_val, rv) {
            return parsed;
        }
    }
    ReasoningCapabilities {
        supported: false,
        requires_reasoning_content: extract_requires_reasoning_content(model_val, None),
        ..Default::default()
    }
}

fn parse_provider_models_map(provider_val: &Value) -> HashMap<String, ReasoningCapabilities> {
    let mut out = HashMap::new();
    let Some(models_val) = provider_val.get("models") else {
        return out;
    };

    if let Some(obj) = models_val.as_object() {
        for (raw_key, model_val) in obj {
            let caps = parse_catalog_model_entry(model_val);
            let norm_key = normalize_model_key(raw_key);
            if !norm_key.is_empty() {
                out.insert(norm_key.clone(), caps.clone());
            }
            if let Some(inner_id) = model_val.get("id").and_then(Value::as_str) {
                let norm_id = normalize_model_key(inner_id);
                if !norm_id.is_empty() && norm_id != norm_key {
                    out.insert(norm_id, caps);
                }
            }
        }
    } else if let Some(arr) = models_val.as_array() {
        for model_val in arr {
            let Some(raw_id) = model_val.get("id").and_then(Value::as_str) else {
                continue;
            };
            let norm_id = normalize_model_key(raw_id);
            if norm_id.is_empty() {
                continue;
            }
            out.insert(norm_id, parse_catalog_model_entry(model_val));
        }
    }

    out
}

pub fn parse_models_dev_v2_catalog(
    raw: &Value,
    etag: Option<String>,
    fetched_at: i64,
) -> Option<CompactOpenCodeCatalog> {
    let obj = raw.as_object()?;
    let opencode_val = obj.get("opencode");
    let opencode_go_val = obj.get("opencode-go");
    if opencode_val.is_none() && opencode_go_val.is_none() {
        return None;
    }

    Some(CompactOpenCodeCatalog {
        version: CATALOG_CACHE_VERSION,
        etag,
        fetched_at,
        opencode: opencode_val
            .map(parse_provider_models_map)
            .unwrap_or_default(),
        opencode_go: opencode_go_val
            .map(parse_provider_models_map)
            .unwrap_or_default(),
    })
}

pub fn parse_models_endpoint_capabilities(raw: &Value) -> HashMap<String, ReasoningCapabilities> {
    let mut out = HashMap::new();
    let Some(data) = raw.get("data").and_then(Value::as_array) else {
        return out;
    };
    for item in data {
        let Some(raw_id) = item.get("id").and_then(Value::as_str) else {
            continue;
        };
        let norm_id = normalize_model_key(raw_id);
        if norm_id.is_empty() {
            continue;
        }
        let reasoning_val = item
            .get("capabilities")
            .and_then(|c| c.get("reasoning"))
            .or_else(|| item.get("reasoning").filter(|v| v.is_object() || v.is_boolean()));
        if let Some(rv) = reasoning_val {
            if let Some(caps) = parse_reasoning_value(item, rv) {
                out.insert(norm_id, caps);
            }
        }
    }
    out
}

pub fn is_reasoning_effort_400_error(status: u16, err_text: &str) -> bool {
    if status != 400 {
        return false;
    }
    let mut combined = err_text.to_ascii_lowercase();
    if let Ok(parsed) = serde_json::from_str::<Value>(err_text) {
        if let Some(err_obj) = parsed.get("error") {
            if err_obj
                .get("param")
                .and_then(Value::as_str)
                .is_some_and(|p| p.trim().eq_ignore_ascii_case("reasoning_effort"))
            {
                return true;
            }
            for field in ["message", "code", "type", "param"] {
                if let Some(s) = err_obj.get(field).and_then(Value::as_str) {
                    combined.push(' ');
                    combined.push_str(&s.to_ascii_lowercase());
                }
            }
        }
    }

    if combined.contains("reasoning_effort") || combined.contains("reasoning effort") {
        return true;
    }

    if combined.contains("reasoning_content") {
        return false;
    }

    combined.contains("reasoning")
        && [
            "effort",
            "invalid",
            "unsupported",
            "unknown",
            "unrecognized",
            "not allowed",
            "must be one of",
            "expected one of",
            "enum",
        ]
        .iter()
        .any(|kw| combined.contains(kw))
}

pub fn is_unsupported_effort_parameter_error(err_text: &str) -> bool {
    let lower = err_text.to_ascii_lowercase();
    [
        "unsupported parameter",
        "unknown parameter",
        "unrecognized request argument",
        "extra inputs are not permitted",
        "additional properties are not allowed",
        "does not support reasoning_effort",
        "does not support reasoning effort",
    ]
    .iter()
    .any(|phrase| lower.contains(phrase))
}

fn looks_like_workspace_dir(dir: &Path) -> bool {
    dir.join(".mize").is_dir() || (dir.join("pages").is_dir() && dir.join("package.json").is_file())
}

pub fn default_cache_path() -> PathBuf {
    if let Some(env_dir) = std::env::var_os("MIZE_DATA_DIR") {
        let p = PathBuf::from(env_dir);
        if !p.as_os_str().is_empty() {
            return p.join(".mize").join("cache").join(CATALOG_CACHE_FILENAME);
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        if looks_like_workspace_dir(&cwd) {
            return cwd.join(".mize").join("cache").join(CATALOG_CACHE_FILENAME);
        }
        if let Some(parent) = cwd.parent() {
            if looks_like_workspace_dir(parent) {
                return parent
                    .join(".mize")
                    .join("cache")
                    .join(CATALOG_CACHE_FILENAME);
            }
        }
    }

    let base = std::env::var_os("LOCALAPPDATA")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("XDG_CACHE_HOME")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
        })
        .or_else(|| {
            std::env::var_os("HOME")
                .filter(|v| !v.is_empty())
                .map(|h| PathBuf::from(h).join(".cache"))
        })
        .or_else(|| {
            std::env::var_os("TMPDIR")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
        })
        .unwrap_or_else(std::env::temp_dir);

    base.join("mize-notion")
        .join(".mize")
        .join("cache")
        .join(CATALOG_CACHE_FILENAME)
}

fn read_disk_cache_sync(path: &Path) -> Option<CompactOpenCodeCatalog> {
    let raw = fs::read_to_string(path).ok()?;
    let parsed: CompactOpenCodeCatalog = serde_json::from_str(&raw).ok()?;
    if parsed.version != CATALOG_CACHE_VERSION {
        return None;
    }
    Some(parsed)
}

fn atomic_write_bytes_sync(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_file_name(format!(
        ".opencode-reasoning.{}.tmp",
        Uuid::new_v4().simple()
    ));
    fs::write(&tmp, bytes)?;
    if let Err(err) = fs::rename(&tmp, path) {
        if path.exists() {
            let _ = fs::remove_file(path);
            if fs::rename(&tmp, path).is_ok() {
                return Ok(());
            }
        }
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

fn build_timeout_client(timeout: Duration) -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(timeout)
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

impl OpenCodeReasoningStore {
    pub fn global() -> Arc<Self> {
        static GLOBAL: OnceLock<Arc<OpenCodeReasoningStore>> = OnceLock::new();
        GLOBAL
            .get_or_init(|| {
                Arc::new(Self::with_config(
                    default_cache_path(),
                    MODELS_DEV_V2_CATALOG_URL.to_string(),
                ))
            })
            .clone()
    }

    pub fn with_config(cache_path: PathBuf, catalog_url: impl Into<String>) -> Self {
        Self::with_ttls(
            cache_path,
            catalog_url,
            CATALOG_TTL_SECS,
            CATALOG_ERROR_COOLDOWN_SECS,
        )
    }

    pub fn with_ttls(
        cache_path: PathBuf,
        catalog_url: impl Into<String>,
        catalog_ttl_secs: i64,
        error_cooldown_secs: i64,
    ) -> Self {
        Self {
            cache_path,
            catalog_url: catalog_url.into(),
            catalog_ttl_secs,
            error_cooldown_secs,
            http_client: build_timeout_client(CATALOG_FETCH_TIMEOUT),
            models_http_client: build_timeout_client(MODELS_METADATA_FETCH_TIMEOUT),
            catalog_state: StdMutex::new(CatalogMemoryState::default()),
            catalog_fetch_lock: AsyncMutex::new(()),
            models_cache: StdMutex::new(HashMap::new()),
            models_fetch_lock: AsyncMutex::new(()),
            session_downgrades: StdMutex::new(HashMap::new()),
        }
    }

    pub fn active_effort(
        &self,
        bucket: OpenCodeProviderBucket,
        model: &str,
        candidates: &[ReasoningEffort],
    ) -> Option<ReasoningEffort> {
        if candidates.is_empty() {
            return None;
        }
        let key = (bucket, normalize_model_key(model));
        let override_val = {
            let guard = self
                .session_downgrades
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            guard.get(&key).copied()
        };
        match override_val {
            None => candidates.first().copied(),
            Some(DowngradeOverride::Omit) => None,
            Some(DowngradeOverride::MaxAllowed(cap)) => {
                candidates.iter().copied().find(|c| *c <= cap)
            }
        }
    }

    pub fn record_effort_rejection(
        &self,
        bucket: OpenCodeProviderBucket,
        model: &str,
        candidates: &[ReasoningEffort],
        failed_effort: ReasoningEffort,
        err_text: &str,
    ) -> DowngradeOverride {
        let next = if is_unsupported_effort_parameter_error(err_text) {
            DowngradeOverride::Omit
        } else {
            match candidates.iter().copied().find(|c| *c < failed_effort) {
                Some(lower) => DowngradeOverride::MaxAllowed(lower),
                None => DowngradeOverride::Omit,
            }
        };
        let key = (bucket, normalize_model_key(model));
        let mut guard = self
            .session_downgrades
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.insert(key, next);
        next
    }

    async fn load_disk_cache_once(&self) {
        let already_loaded = {
            let guard = self.catalog_state.lock().unwrap_or_else(|e| e.into_inner());
            guard.disk_loaded
        };
        if already_loaded {
            return;
        }
        let path = self.cache_path.clone();
        let loaded = tokio::task::spawn_blocking(move || read_disk_cache_sync(&path))
            .await
            .ok()
            .flatten();

        let mut guard = self.catalog_state.lock().unwrap_or_else(|e| e.into_inner());
        if !guard.disk_loaded {
            guard.disk_loaded = true;
            if guard.catalog.is_none() {
                guard.catalog = loaded;
            }
        }
    }

    async fn persist_disk_cache(&self, catalog: &CompactOpenCodeCatalog) {
        let Ok(bytes) = serde_json::to_vec(catalog) else {
            return;
        };
        let path = self.cache_path.clone();
        let _ = tokio::task::spawn_blocking(move || atomic_write_bytes_sync(&path, &bytes)).await;
    }

    fn cached_catalog_if_usable(&self, now: i64) -> Option<Option<CompactOpenCodeCatalog>> {
        let guard = self.catalog_state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cat) = &guard.catalog {
            if now.saturating_sub(cat.fetched_at) < self.catalog_ttl_secs {
                return Some(Some(cat.clone()));
            }
        }
        if let Some(failed_at) = guard.last_failed_at {
            if now.saturating_sub(failed_at) < self.error_cooldown_secs {
                return Some(guard.catalog.clone());
            }
        }
        None
    }

    fn record_catalog_failure(&self, ts: i64) -> Option<CompactOpenCodeCatalog> {
        let mut guard = self.catalog_state.lock().unwrap_or_else(|e| e.into_inner());
        guard.last_failed_at = Some(ts);
        guard.catalog.clone()
    }

    fn header_etag(headers: &reqwest::header::HeaderMap) -> Option<String> {
        headers
            .get(ETAG)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    }

    async fn ensure_catalog_fresh(&self) -> Option<CompactOpenCodeCatalog> {
        self.load_disk_cache_once().await;
        if let Some(cached) = self.cached_catalog_if_usable(Utc::now().timestamp()) {
            return cached;
        }

        let _fetch_guard = self.catalog_fetch_lock.lock().await;
        if let Some(cached) = self.cached_catalog_if_usable(Utc::now().timestamp()) {
            return cached;
        }

        let (existing_catalog, cached_etag) = {
            let guard = self.catalog_state.lock().unwrap_or_else(|e| e.into_inner());
            let etag = guard.catalog.as_ref().and_then(|c| c.etag.clone());
            (guard.catalog.clone(), etag)
        };

        let mut req = self
            .http_client
            .get(&self.catalog_url)
            .header(USER_AGENT, CLIENT_USER_AGENT);
        if let Some(etag) = cached_etag.as_deref().filter(|s| !s.trim().is_empty()) {
            req = req.header(IF_NONE_MATCH, etag);
        }

        let fetched_at = Utc::now().timestamp();
        let Ok(res) = req.send().await else {
            return self.record_catalog_failure(fetched_at);
        };

        if res.status().as_u16() == 304 {
            let resp_etag = Self::header_etag(res.headers());
            if let Some(mut updated) = existing_catalog {
                updated.fetched_at = fetched_at;
                if let Some(e) = resp_etag {
                    updated.etag = Some(e);
                }
                {
                    let mut guard = self.catalog_state.lock().unwrap_or_else(|e| e.into_inner());
                    guard.catalog = Some(updated.clone());
                    guard.last_failed_at = None;
                }
                self.persist_disk_cache(&updated).await;
                return Some(updated);
            }
        }

        if !res.status().is_success() {
            return self.record_catalog_failure(fetched_at);
        }

        let new_etag = Self::header_etag(res.headers());
        let Ok(parsed_json) = res.json::<Value>().await else {
            return self.record_catalog_failure(fetched_at);
        };
        let Some(new_catalog) = parse_models_dev_v2_catalog(&parsed_json, new_etag, fetched_at)
        else {
            return self.record_catalog_failure(fetched_at);
        };

        let should_clear_downgrades = existing_catalog
            .as_ref()
            .is_some_and(|prev| prev.etag.is_none() || prev.etag != new_catalog.etag);
        {
            let mut guard = self.catalog_state.lock().unwrap_or_else(|e| e.into_inner());
            guard.catalog = Some(new_catalog.clone());
            guard.last_failed_at = None;
        }
        if should_clear_downgrades {
            self.session_downgrades
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clear();
        }
        self.persist_disk_cache(&new_catalog).await;
        Some(new_catalog)
    }

    fn cached_models_if_usable(
        &self,
        base_key: &str,
        norm_model: &str,
        now: i64,
    ) -> Option<Option<ReasoningCapabilities>> {
        let guard = self.models_cache.lock().unwrap_or_else(|e| e.into_inner());
        let entry = guard.get(base_key)?;
        let fresh = entry
            .fetched_at
            .is_some_and(|ts| now.saturating_sub(ts) < self.catalog_ttl_secs);
        let in_cooldown = entry
            .last_failed_at
            .is_some_and(|ts| now.saturating_sub(ts) < self.error_cooldown_secs);
        (fresh || in_cooldown).then(|| entry.models.get(norm_model).cloned())
    }

    async fn lookup_models_endpoint_capability(
        &self,
        cache_base_url: &str,
        fetch_base_url: &str,
        api_key: &str,
        norm_model: &str,
    ) -> Option<ReasoningCapabilities> {
        let base_key = normalize_base_url_key(cache_base_url);
        if base_key.is_empty() {
            return None;
        }
        if let Some(hit) = self.cached_models_if_usable(&base_key, norm_model, Utc::now().timestamp())
        {
            return hit;
        }

        let _fetch_guard = self.models_fetch_lock.lock().await;
        if let Some(hit) = self.cached_models_if_usable(&base_key, norm_model, Utc::now().timestamp())
        {
            return hit;
        }

        let url = format!("{}/models", fetch_base_url.trim().trim_end_matches('/'));
        let mut req = self
            .models_http_client
            .get(&url)
            .header(USER_AGENT, CLIENT_USER_AGENT);
        let key_trimmed = api_key.trim();
        if !key_trimmed.is_empty() {
            req = req.header(AUTHORIZATION, format!("Bearer {key_trimmed}"));
        }

        let attempt_ts = Utc::now().timestamp();
        let parsed = match req.send().await {
            Ok(res) if res.status().is_success() => res.json::<Value>().await.ok(),
            _ => None,
        };

        let mut guard = self.models_cache.lock().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(base_key).or_default();
        if let Some(json) = parsed {
            // Store even when empty so standard OpenAI /models responses without capabilities
            // do not cause repeated /models fetches on subsequent steps or turns.
            entry.models = parse_models_endpoint_capabilities(&json);
            entry.fetched_at = Some(attempt_ts);
            entry.last_failed_at = None;
        } else {
            entry.last_failed_at = Some(attempt_ts);
        }
        entry.models.get(norm_model).cloned()
    }

    pub async fn resolve_plan(
        &self,
        bucket: OpenCodeProviderBucket,
        cache_base_url: &str,
        fetch_base_url: &str,
        api_key: &str,
        model: &str,
    ) -> ResolvedReasoningPlan {
        let norm_model = normalize_model_key(model);
        if norm_model.is_empty() {
            return ResolvedReasoningPlan::default();
        }

        let catalog = self.ensure_catalog_fresh().await;
        let resolved_caps = if let Some(caps) = catalog
            .as_ref()
            .and_then(|c| c.get(bucket, &norm_model))
            .cloned()
        {
            Some(caps)
        } else if let Some(caps) = self
            .lookup_models_endpoint_capability(cache_base_url, fetch_base_url, api_key, &norm_model)
            .await
        {
            Some(caps)
        } else {
            offline_fallback_capabilities(bucket, &norm_model)
        };

        let candidates = resolved_caps
            .as_ref()
            .map(resolve_reasoning_effort_candidates)
            .unwrap_or_default();
        let requires_reasoning_content = resolved_caps.as_ref().is_some_and(|c| {
            c.requires_reasoning_content
                || (c.supported && model_requires_reasoning_content_fallback(&norm_model))
        });

        ResolvedReasoningPlan {
            candidates,
            requires_reasoning_content,
        }
    }
}
