//! A plain window that reports the input it receives, for proving `ave-os-input` standalone (never packaged).
//!
//!   ave-os-input-test-window [--cover <x> <y>] <seconds>
//!
//! Per-monitor DPI aware. Prints `{"hwnd":..,"pid":..,"dpi":..,"client":{..}}` (client area in physical screen pixels), then
//! one JSON line per left button press (client coordinates), character and activation. It is shown without activation and
//! closes itself after `seconds`. `--cover` instead shows a 200x200 topmost window at screen (x, y), to prove that a covered
//! point is refused.

use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::ClientToScreen;
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::HiDpi::{DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, GetDpiForWindow, SetProcessDpiAwarenessContext};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetClientRect, GetMessageW, HWND_TOPMOST, KillTimer, MSG,
    PostQuitMessage, RegisterClassW, SW_SHOWNOACTIVATE, SWP_NOACTIVATE, SWP_SHOWWINDOW, SetTimer, SetWindowPos, ShowWindow,
    TranslateMessage, WA_INACTIVE, WM_ACTIVATE, WM_CHAR, WM_DESTROY, WM_LBUTTONDOWN, WM_TIMER, WNDCLASSW, WS_EX_TOPMOST, WS_OVERLAPPEDWINDOW,
    WS_POPUP, WS_VISIBLE,
};

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}

unsafe extern "system" fn window_proc(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match message {
        WM_LBUTTONDOWN => {
            let (x, y) = ((lparam & 0xFFFF) as u16 as i16, ((lparam >> 16) & 0xFFFF) as u16 as i16);
            println!("{{\"event\":\"down\",\"x\":{x},\"y\":{y}}}");
            0
        }
        WM_CHAR => {
            println!("{{\"event\":\"char\",\"code\":{}}}", wparam & 0xFFFF);
            0
        }
        WM_ACTIVATE => {
            println!("{{\"event\":\"activate\",\"active\":{}}}", (wparam & 0xFFFF) as u32 != WA_INACTIVE);
            unsafe { DefWindowProcW(hwnd, message, wparam, lparam) }
        }
        WM_TIMER => {
            unsafe { KillTimer(hwnd, 1) };
            unsafe { DestroyWindow(hwnd) };
            0
        }
        WM_DESTROY => {
            unsafe { PostQuitMessage(0) };
            0
        }
        _ => unsafe { DefWindowProcW(hwnd, message, wparam, lparam) },
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let seconds: u32 = args.last().and_then(|value| value.parse().ok()).unwrap_or(30);
    let cover = args.iter().position(|arg| arg == "--cover").map(|index| {
        let at = |offset: usize| args.get(index + offset).and_then(|value| value.parse::<i32>().ok()).expect("--cover <x> <y>");
        (at(1), at(2))
    });
    unsafe {
        SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let instance = GetModuleHandleW(std::ptr::null());
        let class = wide("AveOsInputTest");
        let window_class = WNDCLASSW { lpfnWndProc: Some(window_proc), hInstance: instance, lpszClassName: class.as_ptr(), ..std::mem::zeroed() };
        RegisterClassW(&window_class);
        let title = wide("Ave OS input test");
        let hwnd = match cover {
            Some((x, y)) => {
                let hwnd = CreateWindowExW(WS_EX_TOPMOST, class.as_ptr(), title.as_ptr(), WS_POPUP, x, y, 200, 200, std::ptr::null_mut(),
                    std::ptr::null_mut(), instance, std::ptr::null());
                SetWindowPos(hwnd, HWND_TOPMOST, x, y, 200, 200, SWP_NOACTIVATE | SWP_SHOWWINDOW);
                hwnd
            }
            None => {
                let hwnd = CreateWindowExW(0, class.as_ptr(), title.as_ptr(), WS_OVERLAPPEDWINDOW & !WS_VISIBLE, 200, 200, 480, 360,
                    std::ptr::null_mut(), std::ptr::null_mut(), instance, std::ptr::null());
                ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                hwnd
            }
        };
        assert!(!hwnd.is_null(), "test window");
        let mut rect = RECT { left: 0, top: 0, right: 0, bottom: 0 };
        let mut origin = POINT { x: 0, y: 0 };
        GetClientRect(hwnd, &mut rect);
        ClientToScreen(hwnd, &mut origin);
        SetTimer(hwnd, 1, seconds * 1000, None);
        println!(
            "{{\"hwnd\":{},\"pid\":{},\"dpi\":{},\"client\":{{\"x\":{},\"y\":{},\"width\":{},\"height\":{}}}}}",
            hwnd as usize as u32,
            std::process::id(),
            GetDpiForWindow(hwnd),
            origin.x,
            origin.y,
            rect.right - rect.left,
            rect.bottom - rect.top
        );
        let mut message: MSG = std::mem::zeroed();
        while GetMessageW(&mut message, std::ptr::null_mut(), 0, 0) > 0 {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    }
}
