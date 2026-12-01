use serde::Serialize;
use tauri::State;

use mize_domain::{BrowseResponse, PublicSettings, SettingsPatch};

use super::{err_str, DesktopState};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MkdirOut {
    pub path: String,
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
    state: State<'_, DesktopState>,
    path: String,
) -> Result<BrowseResponse, String> {
    state.app.browse_dir(&path).await.map_err(err_str)
}

#[tauri::command]
pub async fn fs_mkdir(
    state: State<'_, DesktopState>,
    path: String,
    name: String,
) -> Result<MkdirOut, String> {
    let created = state.app.make_dir(&path, &name).await.map_err(err_str)?;
    Ok(MkdirOut { path: created })
}

#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("https://github.com/")
        || trimmed.chars().any(|c| {
            c.is_whitespace() || c.is_control() || matches!(c, '"' | '\'' | '<' | '>' | '`' | '$')
        })
    {
        return Err("Chỉ cho phép mở URL hợp lệ thuộc https://github.com/".to_string());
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
    #[cfg(all(unix, not(target_os = "macos")))]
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
    apply_window_theme(&window, theme.trim().eq_ignore_ascii_case("dark"));
    Ok(())
}
