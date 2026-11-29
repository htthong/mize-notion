use reqwest::header::{ACCEPT, USER_AGENT};
use serde::Deserialize;
use serde_json::Value;

use mize_domain::{DeviceFlowStart, DomainError};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RawDevicePoll {
    Pending,
    SlowDown(u64),
    AccessToken(String),
    Expired,
    Denied,
    Error(String),
}

pub fn parse_device_poll_json(val: &Value, current_interval: u64) -> RawDevicePoll {
    if let Some(tok) = val
        .get("access_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return RawDevicePoll::AccessToken(tok.to_string());
    }

    let err = val
        .get("error")
        .and_then(Value::as_str)
        .unwrap_or("unknown_error");
    match err {
        "authorization_pending" => RawDevicePoll::Pending,
        "slow_down" => {
            let next = val
                .get("interval")
                .and_then(Value::as_u64)
                .unwrap_or_else(|| current_interval.saturating_add(5));
            RawDevicePoll::SlowDown(next.max(5))
        }
        "expired_token" => RawDevicePoll::Expired,
        "access_denied" => RawDevicePoll::Denied,
        _ => {
            let desc = val
                .get("error_description")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(err);
            RawDevicePoll::Error(desc.to_string())
        }
    }
}

pub fn parse_device_poll_response(
    status_code: u16,
    body: &str,
    current_interval: u64,
) -> Result<RawDevicePoll, DomainError> {
    if let Ok(val) = serde_json::from_str::<Value>(body) {
        if val.get("access_token").is_some() || val.get("error").is_some() {
            return Ok(parse_device_poll_json(&val, current_interval));
        }
    }

    if !(200..300).contains(&status_code) {
        return Err(DomainError::Network(format!(
            "GitHub OAuth token HTTP {status_code}: {}",
            body.trim()
        )));
    }

    Err(DomainError::Network(
        "Phản hồi token GitHub không hợp lệ".to_string(),
    ))
}

pub async fn start_device_flow(client_id: &str) -> Result<DeviceFlowStart, DomainError> {
    let cid = client_id.trim();
    if cid.is_empty() {
        return Err(DomainError::Validation(
            "Thiếu GitHub OAuth Client ID".to_string(),
        ));
    }

    let client = reqwest::Client::new();
    let resp = client
        .post("https://github.com/login/device/code")
        .header(ACCEPT, "application/json")
        .header(USER_AGENT, "Mize-Notion/0.1")
        .form(&[("client_id", cid), ("scope", "repo")])
        .send()
        .await
        .map_err(|e| DomainError::Network(format!("Lỗi kết nối GitHub OAuth: {e}")))?;

    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if let Ok(val) = serde_json::from_str::<Value>(&text) {
        if let Some(err) = val.get("error").and_then(Value::as_str) {
            let desc = val
                .get("error_description")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(err);
            return Err(DomainError::Validation(format!(
                "GitHub OAuth lỗi: {desc}"
            )));
        }
        if status.is_success() {
            let parsed: GhDeviceCodeResp = serde_json::from_value(val).map_err(|e| {
                DomainError::Network(format!(
                    "Thiếu trường device_code từ GitHub (hãy kiểm tra đã bật Device Flow trên OAuth App): {e}"
                ))
            })?;

            return Ok(DeviceFlowStart {
                device_code: parsed.device_code,
                user_code: parsed.user_code,
                verification_uri: parsed.verification_uri,
                expires_in: parsed.expires_in.unwrap_or(900),
                interval: parsed.interval.unwrap_or(5).max(5),
            });
        }
    }

    if !status.is_success() {
        return Err(DomainError::Network(format!(
            "GitHub OAuth HTTP {}: {}",
            status.as_u16(),
            text.trim()
        )));
    }

    Err(DomainError::Network(
        "Phản hồi GitHub OAuth không hợp lệ".to_string(),
    ))
}

pub async fn poll_device_token(
    client_id: &str,
    device_code: &str,
    current_interval: u64,
) -> Result<RawDevicePoll, DomainError> {
    let cid = client_id.trim();
    let dcode = device_code.trim();
    if cid.is_empty() || dcode.is_empty() {
        return Err(DomainError::Validation(
            "Thiếu client_id hoặc device_code".to_string(),
        ));
    }

    let client = reqwest::Client::new();
    let resp = client
        .post("https://github.com/login/oauth/access_token")
        .header(ACCEPT, "application/json")
        .header(USER_AGENT, "Mize-Notion/0.1")
        .form(&[
            ("client_id", cid),
            ("device_code", dcode),
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
        ])
        .send()
        .await
        .map_err(|e| DomainError::Network(format!("Lỗi poll GitHub OAuth: {e}")))?;

    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    parse_device_poll_response(status.as_u16(), &text, current_interval)
}

#[derive(Deserialize)]
struct GhDeviceCodeResp {
    device_code: String,
    user_code: String,
    verification_uri: String,
    expires_in: Option<u64>,
    interval: Option<u64>,
}
