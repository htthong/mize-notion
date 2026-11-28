use std::time::Duration;

use reqwest::header::{AUTHORIZATION, USER_AGENT};
use serde_json::Value;

use mize_domain::DomainError;

use crate::prompt::CLIENT_USER_AGENT;

pub async fn list_models(base_url: &str, api_key: &str) -> Result<Vec<String>, DomainError> {
    let key = api_key.trim();
    if key.is_empty() {
        return Err(DomainError::AuthRequired(
            "Vui lòng nhập API key trước".to_string(),
        ));
    }

    let trimmed_base = base_url.trim();
    let base = if trimmed_base.is_empty() {
        "https://api.openai.com/v1"
    } else {
        trimmed_base.trim_end_matches('/')
    };
    let url = format!("{base}/models");

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .build()
        .map_err(|e| DomainError::Network(e.to_string()))?;

    let res = client
        .get(&url)
        .header(AUTHORIZATION, format!("Bearer {key}"))
        .header(USER_AGENT, CLIENT_USER_AGENT)
        .send()
        .await
        .map_err(|e| {
            DomainError::Network(format!("Không kết nối được tới endpoint /models: {e}"))
        })?;

    if !res.status().is_success() {
        return Err(DomainError::Network(format!(
            "Không tải được model (HTTP {})",
            res.status().as_u16()
        )));
    }

    let json: Value = res
        .json()
        .await
        .map_err(|e| DomainError::Network(format!("Phản hồi /models không hợp lệ: {e}")))?;

    let mut list: Vec<String> = json
        .get("data")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.get("id").and_then(Value::as_str))
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();

    list.sort();
    Ok(list)
}
