use serde::{Deserialize, Serialize};

const GITHUB_RELEASES_LATEST_API: &str =
    "https://api.github.com/repos/htthong/mize-notion/releases/latest";
const TRUSTED_DOWNLOAD_PREFIX: &str = "https://github.com/htthong/mize-notion/";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AndroidUpdateInfo {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub release_url: String,
    pub download_url: Option<String>,
    pub notes: String,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct ReleaseAsset {
    name: String,
    browser_download_url: String,
}

#[derive(Debug, Clone, Deserialize)]
struct LatestReleaseResponse {
    tag_name: String,
    html_url: String,
    #[serde(default)]
    body: String,
    #[serde(default)]
    assets: Vec<ReleaseAsset>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PrereleaseIdent {
    Num(u64),
    Alpha(String),
}

impl Ord for PrereleaseIdent {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        match (self, other) {
            (Self::Num(a), Self::Num(b)) => a.cmp(b),
            (Self::Num(_), Self::Alpha(_)) => std::cmp::Ordering::Less,
            (Self::Alpha(_), Self::Num(_)) => std::cmp::Ordering::Greater,
            (Self::Alpha(a), Self::Alpha(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for PrereleaseIdent {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

fn parse_prerelease_list(raw: &str) -> Vec<PrereleaseIdent> {
    raw.split('.')
        .filter(|seg| !seg.trim().is_empty())
        .map(|seg| match seg.trim().parse::<u64>() {
            Ok(n) => PrereleaseIdent::Num(n),
            Err(_) => PrereleaseIdent::Alpha(seg.trim().to_string()),
        })
        .collect()
}

fn parse_semver_key(raw: &str) -> Option<(u64, u64, u64, bool, Vec<PrereleaseIdent>)> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    let without_build = trimmed.split('+').next()?.trim();
    let (core, is_stable, pre) = match without_build.split_once('-') {
        Some((c, pre)) if !pre.trim().is_empty() => (c.trim(), false, parse_prerelease_list(pre)),
        _ => (without_build, true, Vec::new()),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch, is_stable, pre))
}

pub fn is_newer_version(current: &str, latest: &str) -> bool {
    match (parse_semver_key(current), parse_semver_key(latest)) {
        (Some(cur), Some(lat)) => lat > cur,
        _ => false,
    }
}

fn is_trusted_release_url(url: &str) -> bool {
    url.starts_with(TRUSTED_DOWNLOAD_PREFIX)
}

fn is_trusted_release_download_url(url: &str) -> bool {
    url.starts_with("https://github.com/htthong/mize-notion/releases/")
}

pub(crate) fn select_android_apk_asset(
    assets: &[ReleaseAsset],
    target_arch: &str,
) -> Option<String> {
    let valid_apks: Vec<&ReleaseAsset> = assets
        .iter()
        .filter(|a| {
            let name_lower = a.name.to_ascii_lowercase();
            name_lower.ends_with(".apk") && is_trusted_release_download_url(&a.browser_download_url)
        })
        .collect();

    if target_arch == "x86" {
        if let Some(asset) = valid_apks.iter().find(|a| {
            let name_lower = a.name.to_ascii_lowercase();
            name_lower.contains("x86")
                && !name_lower.contains("x86_64")
                && !name_lower.contains("x86-64")
        }) {
            return Some(asset.browser_download_url.clone());
        }
    }

    let preferred_tokens: &[&str] = match target_arch {
        "aarch64" => &["arm64", "aarch64", "android-arm64"],
        "x86_64" => &["x86_64", "x86-64", "x64", "android-x86_64"],
        "arm" => &["armeabi-v7a", "armv7", "universal"],
        "x86" => &["universal"],
        _ => &["universal"],
    };

    for token in preferred_tokens {
        if let Some(asset) = valid_apks
            .iter()
            .find(|a| a.name.to_ascii_lowercase().contains(token))
        {
            return Some(asset.browser_download_url.clone());
        }
    }

    valid_apks
        .into_iter()
        .find(|a| a.name.to_ascii_lowercase().contains("universal"))
        .map(|a| a.browser_download_url.clone())
}

#[tauri::command]
pub async fn app_check_android_update() -> Result<AndroidUpdateInfo, String> {
    let current_version = env!("CARGO_PKG_VERSION").to_string();
    let client = reqwest::Client::builder()
        .https_only(true)
        .timeout(std::time::Duration::from_secs(10))
        .user_agent(format!("Mize-Notion/{current_version}"))
        .build()
        .map_err(|e| format!("Không khởi tạo được HTTP client: {e}"))?;

    let resp = client
        .get(GITHUB_RELEASES_LATEST_API)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("Không kiểm tra được bản cập nhật: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!(
            "GitHub Releases trả về mã trạng thái {}",
            resp.status()
        ));
    }

    let release: LatestReleaseResponse = resp
        .json()
        .await
        .map_err(|e| format!("Phản hồi GitHub Releases không hợp lệ: {e}"))?;

    let latest_clean = release
        .tag_name
        .trim()
        .trim_start_matches(['v', 'V'])
        .to_string();
    let has_update = is_newer_version(&current_version, &latest_clean);
    let release_url = if is_trusted_release_url(&release.html_url) {
        release.html_url
    } else {
        "https://github.com/htthong/mize-notion/releases/latest".to_string()
    };
    let download_url = select_android_apk_asset(&release.assets, std::env::consts::ARCH);

    Ok(AndroidUpdateInfo {
        current_version,
        latest_version: latest_clean,
        has_update,
        release_url,
        download_url,
        notes: release.body,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison_handles_v_prefix_and_prerelease() {
        assert!(is_newer_version("0.1.0", "v0.2.0"));
        assert!(is_newer_version("0.1.0", "0.1.1"));
        assert!(is_newer_version("0.9.9", "1.0.0"));
        assert!(is_newer_version("1.0.0-rc.1", "1.0.0"));
        assert!(is_newer_version("1.0.0-rc.1", "1.0.0-rc.2"));
        assert!(is_newer_version("1.0.0-alpha.9", "1.0.0-alpha.10"));
        assert!(!is_newer_version("1.0.0-rc.2", "1.0.0-rc.1"));
        assert!(!is_newer_version("1.0.0", "1.0.0-rc.1"));
        assert!(!is_newer_version("0.2.0", "v0.2.0"));
        assert!(!is_newer_version("1.0.0", "0.9.9"));
        assert!(!is_newer_version("0.1.0", "not-semver"));
    }

    #[test]
    fn apk_asset_selection_validates_repo_origin_and_arch() {
        let assets = vec![
            ReleaseAsset {
                name: "Mize-Notion_0.2.0_android-arm64.apk".to_string(),
                browser_download_url:
                    "https://evil.example.com/Mize-Notion_0.2.0_android-arm64.apk".to_string(),
            },
            ReleaseAsset {
                name: "Mize-Notion_0.2.0_android-x86_64.apk".to_string(),
                browser_download_url:
                    "https://github.com/htthong/mize-notion/releases/download/v0.2.0/Mize-Notion_0.2.0_android-x86_64.apk"
                        .to_string(),
            },
            ReleaseAsset {
                name: "Mize-Notion_0.2.0_android-arm64.apk".to_string(),
                browser_download_url:
                    "https://github.com/htthong/mize-notion/blob/main/Mize-Notion_0.2.0_android-arm64.apk"
                        .to_string(),
            },
            ReleaseAsset {
                name: "Mize-Notion_0.2.0_android-x86-64.apk".to_string(),
                browser_download_url:
                    "https://github.com/htthong/mize-notion/releases/download/v0.2.0/Mize-Notion_0.2.0_android-x86-64.apk"
                        .to_string(),
            },
            ReleaseAsset {
                name: "Mize-Notion_0.2.0_android-arm64.apk".to_string(),
                browser_download_url:
                    "https://github.com/htthong/mize-notion/releases/download/v0.2.0/Mize-Notion_0.2.0_android-arm64.apk"
                        .to_string(),
            },
        ];

        assert_eq!(
            select_android_apk_asset(&assets, "aarch64").as_deref(),
            Some(
                "https://github.com/htthong/mize-notion/releases/download/v0.2.0/Mize-Notion_0.2.0_android-arm64.apk"
            )
        );
        assert_eq!(
            select_android_apk_asset(&assets, "x86_64").as_deref(),
            Some(
                "https://github.com/htthong/mize-notion/releases/download/v0.2.0/Mize-Notion_0.2.0_android-x86_64.apk"
            )
        );
        // 32-bit x86 never falls back to x86_64 / x86-64 or arm64 APKs.
        assert_eq!(select_android_apk_asset(&assets, "x86"), None);
        // Untrusted origin and non-release repo URLs are filtered out cleanly.
        let bad_only = vec![assets[0].clone(), assets[3].clone()];
        assert_eq!(select_android_apk_asset(&bad_only, "aarch64"), None);
    }
}
