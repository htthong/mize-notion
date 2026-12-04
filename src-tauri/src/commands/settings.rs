use serde::Serialize;
use tauri::State;

use mize_domain::{BrowseResponse, PublicSettings, SettingsPatch};

use super::{err_str, DesktopState};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MkdirOut {
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformInfo {
    pub is_mobile: bool,
    pub os: &'static str,
}

#[tauri::command]
pub fn app_platform_info() -> PlatformInfo {
    PlatformInfo {
        is_mobile: cfg!(mobile),
        os: std::env::consts::OS,
    }
}

#[tauri::command]
pub async fn settings_get(state: State<'_, DesktopState>) -> Result<PublicSettings, String> {
    state.app.get_settings().await.map_err(err_str)
}

#[tauri::command]
pub async fn settings_update(
    state: State<'_, DesktopState>,
    patch: SettingsPatch,
) -> Result<PublicSettings, String> {
    let root_before = state.app.current_root().await;
    let out = state.app.save_settings(patch).await.map_err(err_str)?;
    state
        .minimize_to_tray
        .store(out.notifications.minimize_to_tray, std::sync::atomic::Ordering::Relaxed);
    let root_after = state.app.current_root().await;
    if root_after != root_before {
        state.restart_watcher(&root_after);
    }
    Ok(out)
}

#[tauri::command]
pub async fn fs_browse(
    #[cfg_attr(mobile, allow(unused_variables))] state: State<'_, DesktopState>,
    #[cfg_attr(mobile, allow(unused_variables))] path: String,
) -> Result<BrowseResponse, String> {
    #[cfg(desktop)]
    {
        state.app.browse_dir(&path).await.map_err(err_str)
    }
    #[cfg(mobile)]
    {
        Err("Duyệt thư mục đĩa không hỗ trợ trên thiết bị di động.".to_string())
    }
}

#[tauri::command]
pub async fn fs_mkdir(
    #[cfg_attr(mobile, allow(unused_variables))] state: State<'_, DesktopState>,
    #[cfg_attr(mobile, allow(unused_variables))] path: String,
    #[cfg_attr(mobile, allow(unused_variables))] name: String,
) -> Result<MkdirOut, String> {
    #[cfg(desktop)]
    {
        let created = state.app.make_dir(&path, &name).await.map_err(err_str)?;
        Ok(MkdirOut { path: created })
    }
    #[cfg(mobile)]
    {
        Err("Tạo thư mục tùy ý không hỗ trợ trên thiết bị di động.".to_string())
    }
}

const INVALID_URL_ERR: &str = "Chỉ cho phép mở URL hợp lệ (http, https hoặc mailto)";

pub(crate) fn validate_external_url(raw: &str) -> Result<&str, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().any(|c| {
            c.is_whitespace()
                || c.is_control()
                || matches!(c, '"' | '\'' | '<' | '>' | '`' | '$' | '\\')
        })
    {
        return Err(INVALID_URL_ERR.to_string());
    }

    let lower = trimmed.to_ascii_lowercase();
    if let Some(rest) = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))
    {
        let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
        if authority.is_empty()
            || authority.contains('@')
            || authority.starts_with('.')
            || authority.starts_with('-')
        {
            return Err(INVALID_URL_ERR.to_string());
        }

        if let Some(after_bracket) = authority.strip_prefix('[') {
            let Some((ipv6, port_suffix)) = after_bracket.split_once(']') else {
                return Err(INVALID_URL_ERR.to_string());
            };
            if ipv6.is_empty()
                || !ipv6.chars().all(|c| c.is_ascii_hexdigit() || c == ':')
            {
                return Err(INVALID_URL_ERR.to_string());
            }
            if !port_suffix.is_empty() {
                let Some(port) = port_suffix.strip_prefix(':') else {
                    return Err(INVALID_URL_ERR.to_string());
                };
                if port.is_empty() || !port.chars().all(|c| c.is_ascii_digit()) {
                    return Err(INVALID_URL_ERR.to_string());
                }
            }
        } else {
            let (host, port_opt) = match authority.split_once(':') {
                Some((h, p)) => (h, Some(p)),
                None => (authority, None),
            };
            if host.is_empty()
                || host.starts_with('.')
                || host.starts_with('-')
                || host.ends_with('-')
                || !host
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-'))
            {
                return Err(INVALID_URL_ERR.to_string());
            }
            if let Some(port) = port_opt {
                if port.is_empty() || !port.chars().all(|c| c.is_ascii_digit()) {
                    return Err(INVALID_URL_ERR.to_string());
                }
            }
        }

        return Ok(trimmed);
    }

    if let Some(rest) = lower.strip_prefix("mailto:") {
        let recipient = rest.split('?').next().unwrap_or("");
        if recipient.is_empty() || recipient.starts_with('-') {
            return Err(INVALID_URL_ERR.to_string());
        }
        let Some((local, domain)) = recipient.split_once('@') else {
            return Err(INVALID_URL_ERR.to_string());
        };
        if local.is_empty()
            || domain.is_empty()
            || domain.contains('@')
            || domain.starts_with('.')
            || domain.starts_with('-')
            || domain.ends_with('.')
            || domain.ends_with('-')
            || !domain
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-'))
        {
            return Err(INVALID_URL_ERR.to_string());
        }
        return Ok(trimmed);
    }

    Err(INVALID_URL_ERR.to_string())
}

#[tauri::command]
pub async fn open_external_url(
    #[cfg_attr(desktop, allow(unused_variables))] app: tauri::AppHandle,
    url: String,
) -> Result<(), String> {
    let trimmed = validate_external_url(&url)?;

    #[cfg(mobile)]
    {
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .open_url(trimmed, None::<&str>)
            .map_err(err_str)?;
    }
    #[cfg(target_os = "windows")]
    {
        win_shell::open_url(trimmed)?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(trimmed)
            .spawn()
            .map_err(err_str)?;
    }
    #[cfg(all(desktop, unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(trimmed)
            .spawn()
            .map_err(err_str)?;
    }

    Ok(())
}

#[cfg(target_os = "windows")]
mod win_shell {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    fn to_wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    pub fn open_url(url: &str) -> Result<(), String> {
        let op = to_wide("open");
        let target = to_wide(url);
        // SAFETY: `op` and `target` are valid NUL-terminated UTF-16 buffers (`to_wide`) kept alive
        // for the synchronous `ShellExecuteW` call; null pointers are valid for unused parameters.
        let rc = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                op.as_ptr(),
                target.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1,
            )
        };
        if rc <= 32 {
            return Err(format!("Không mở được trình duyệt (ShellExecuteW code {rc})"));
        }
        Ok(())
    }
}

#[cfg(target_os = "windows")]
mod win_dwm {
    use std::ffi::c_void;

    use tauri::WebviewWindow;

    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmSetWindowAttribute(
            hwnd: *mut c_void,
            dw_attribute: u32,
            pv_attribute: *const c_void,
            cb_attribute: u32,
        ) -> i32;
    }

    pub fn set_caption_colors(window: &WebviewWindow, is_dark: bool) {
        let Ok(hwnd) = window.hwnd() else {
            return;
        };
        let raw_hwnd = hwnd.0;
        let dark_val: u32 = if is_dark { 1 } else { 0 };
        // COLORREF uses 0x00BBGGRR: #141416 -> 0x00161414, #FFFFFF -> 0x00FFFFFF.
        let caption_color: u32 = if is_dark { 0x0016_1414 } else { 0x00FF_FFFF };
        let text_color: u32 = if is_dark { 0x00F5_F4F4 } else { 0x001B_1818 };
        // SAFETY: `raw_hwnd` comes from a live `WebviewWindow`, and each pointer references a
        // valid stack-allocated `u32` whose byte length matches `size_of::<u32>()` for attributes 20, 35, 36.
        unsafe {
            DwmSetWindowAttribute(
                raw_hwnd,
                20,
                (&dark_val as *const u32).cast::<c_void>(),
                std::mem::size_of::<u32>() as u32,
            );
            DwmSetWindowAttribute(
                raw_hwnd,
                35,
                (&caption_color as *const u32).cast::<c_void>(),
                std::mem::size_of::<u32>() as u32,
            );
            DwmSetWindowAttribute(
                raw_hwnd,
                36,
                (&text_color as *const u32).cast::<c_void>(),
                std::mem::size_of::<u32>() as u32,
            );
        }
    }
}

#[cfg(desktop)]
pub fn apply_window_theme(window: &tauri::WebviewWindow, is_dark: bool) {
    let target = if is_dark {
        tauri::Theme::Dark
    } else {
        tauri::Theme::Light
    };
    let _ = window.set_theme(Some(target));
    #[cfg(target_os = "windows")]
    win_dwm::set_caption_colors(window, is_dark);
}

#[tauri::command]
pub fn window_set_theme(window: tauri::WebviewWindow, theme: String) -> Result<(), String> {
    let is_dark = theme.trim().eq_ignore_ascii_case("dark");
    #[cfg(desktop)]
    apply_window_theme(&window, is_dark);
    #[cfg(target_os = "android")]
    {
        #[allow(unused_imports)]
        use tauri::Manager;
        crate::android_bridge::set_system_bar_theme(window.app_handle(), is_dark);
    }
    #[cfg(target_os = "ios")]
    let _ = (&window, is_dark);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{app_platform_info, validate_external_url};

    #[test]
    fn app_platform_info_matches_compile_target() {
        let info = app_platform_info();
        assert_eq!(info.is_mobile, cfg!(mobile));
        assert!(!info.os.is_empty());
    }

    #[test]
    fn validate_external_url_allows_http_https_and_mailto() {
        assert_eq!(
            validate_external_url("https://github.com/htthong/mize-notion"),
            Ok("https://github.com/htthong/mize-notion")
        );
        assert_eq!(
            validate_external_url("  https://docs.rs/tauri/latest/tauri/?q=window#top  "),
            Ok("https://docs.rs/tauri/latest/tauri/?q=window#top")
        );
        assert_eq!(
            validate_external_url("http://localhost:1420/docs"),
            Ok("http://localhost:1420/docs")
        );
        assert_eq!(
            validate_external_url("HTTPS://Example.COM/Path"),
            Ok("HTTPS://Example.COM/Path")
        );
        assert_eq!(
            validate_external_url("mailto:user@example.com?subject=Hello"),
            Ok("mailto:user@example.com?subject=Hello")
        );
    }

    #[test]
    fn validate_external_url_rejects_unsafe_schemes_and_malformed_inputs() {
        for bad in [
            "",
            "   ",
            "file:///C:/Windows/System32/cmd.exe",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "vbscript:msgbox(1)",
            "https://",
            "http:///missing-host",
            "https://user@evil.com",
            "https://-flag.example.com",
            "https://example.com/with space",
            "https://example.com/\"quote",
            "https://example.com/`cmd`",
            "https://example.com/$var",
            "https://example.com/\\slash",
            "https://example.com/\nline",
            "mailto:",
            "mailto:missing-at.example.com",
            "mailto:@example.com",
            "mailto:user@",
            "mailto:-flag@example.com",
        ] {
            assert!(validate_external_url(bad).is_err(), "expected error for {bad:?}");
        }
    }
}
