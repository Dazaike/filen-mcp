//! Thin Win32 helpers: single instance, finding/showing the main window, dark title bar, message box.

use std::ptr::null;
use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS, HWND};
use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE};
use windows_sys::Win32::System::Threading::CreateMutexW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    FindWindowW, MessageBoxW, SetForegroundWindow, ShowWindow, MB_ICONEXCLAMATION, MB_OK, SW_HIDE, SW_RESTORE,
};

pub const TITLE: &str = "Filen + Beeper gateway";

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

fn main_window() -> Option<HWND> {
    let hwnd = unsafe { FindWindowW(null(), wide(TITLE).as_ptr()) };
    (!hwnd.is_null()).then_some(hwnd)
}

/// True for the first instance; the mutex lives until the process exits.
pub fn claim_single_instance() -> bool {
    let name = wide("Local\\filen-mcp-gateway-gui");
    unsafe {
        CreateMutexW(null(), 0, name.as_ptr());
        GetLastError() != ERROR_ALREADY_EXISTS
    }
}

/// Shows (restoring if minimized or hidden) and focuses the main window.
pub fn show_main() {
    if let Some(hwnd) = main_window() {
        unsafe {
            ShowWindow(hwnd, SW_RESTORE);
            SetForegroundWindow(hwnd);
        }
    }
}

pub fn hide_main() {
    if let Some(hwnd) = main_window() {
        unsafe { ShowWindow(hwnd, SW_HIDE) };
    }
}

/// Returns false while the window does not exist yet.
pub fn dark_title_bar() -> bool {
    let Some(hwnd) = main_window() else { return false };
    let on: i32 = 1;
    unsafe {
        DwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE as u32, (&raw const on).cast(), 4);
    }
    true
}

/// Blocking warning dialog titled "Gateway".
pub fn message_box(text: &str) {
    unsafe {
        MessageBoxW(std::ptr::null_mut(), wide(text).as_ptr(), wide("Gateway").as_ptr(), MB_OK | MB_ICONEXCLAMATION);
    }
}
