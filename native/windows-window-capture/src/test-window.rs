//! A plain window with known colour regions, for proving the capture helper standalone (never packaged).
//!
//!   ave-window-capture-test-window [--unaware] [--cover] [--frameless] <seconds>
//!
//! The client area is red with a green rectangle at CSS (40,30) 100x50 and a blue one at CSS (200,120) 60x40. A per-monitor
//! aware window draws them at CSS x scale physical pixels; with `--unaware` the window draws at 100% and DWM stretches it by
//! the monitor scale. It is shown without activation, prints `{"hwnd":..,"pid":..,"dpi":..}` after its first paint and closes itself after `seconds`.

use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{BeginPaint, CreateSolidBrush, DeleteObject, EndPaint, FillRect, HBRUSH, PAINTSTRUCT};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::HiDpi::{
    AdjustWindowRectExForDpi, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, DPI_AWARENESS_CONTEXT_UNAWARE, GetDpiForWindow,
    SetProcessDpiAwarenessContext,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CW_USEDEFAULT, CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW, KillTimer, MSG, PostQuitMessage,
    HWND_TOPMOST, RegisterClassW, SW_SHOWNOACTIVATE, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SetTimer, SetWindowPos, ShowWindow, TranslateMessage,
    WINDOW_EX_STYLE, WM_DESTROY, WM_NCCALCSIZE, WM_PAINT, WM_TIMER, WNDCLASSW, WS_OVERLAPPEDWINDOW,
};
use windows::core::w;

static mut UNAWARE: bool = false;
static mut FIELD: u32 = 0x0000_00FF;
static mut FRAMELESS: bool = false;
static mut ANNOUNCED: bool = false;

fn scale(hwnd: HWND) -> f64 {
    if unsafe { UNAWARE } { 1.0 } else { f64::from(unsafe { GetDpiForWindow(hwnd) }) / 96.0 }
}

fn css_rect(hwnd: HWND, x: f64, y: f64, w: f64, h: f64) -> RECT {
    let s = scale(hwnd);
    RECT { left: (x * s).round() as i32, top: (y * s).round() as i32, right: ((x + w) * s).round() as i32, bottom: ((y + h) * s).round() as i32 }
}

fn fill(hdc: windows::Win32::Graphics::Gdi::HDC, rect: &RECT, rgb: u32) {
    unsafe {
        let brush: HBRUSH = CreateSolidBrush(COLORREF(rgb));
        FillRect(hdc, rect, brush);
        let _ = DeleteObject(brush.into());
    }
}

unsafe extern "system" fn window_proc(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match message {
        WM_PAINT => {
            let mut paint = PAINTSTRUCT::default();
            let hdc = unsafe { BeginPaint(hwnd, &mut paint) };
            fill(hdc, &css_rect(hwnd, 0.0, 0.0, 4000.0, 4000.0), unsafe { FIELD });
            if unsafe { FIELD } == 0x0000_00FF {
                fill(hdc, &css_rect(hwnd, 40.0, 30.0, 100.0, 50.0), 0x0000_FF00);
                fill(hdc, &css_rect(hwnd, 200.0, 120.0, 60.0, 40.0), 0x00FF_0000);
            }
            let _ = unsafe { EndPaint(hwnd, &paint) };
            // Announced once, after the first paint, so a caller never captures an unpainted window.
            if !unsafe { ANNOUNCED } {
                unsafe { ANNOUNCED = true };
                println!("{{\"hwnd\":{},\"pid\":{},\"dpi\":{}}}", hwnd.0 as usize, std::process::id(), unsafe { GetDpiForWindow(hwnd) });
            }
            LRESULT(0)
        }
        WM_TIMER => {
            let _ = unsafe { KillTimer(Some(hwnd), 1) };
            let _ = unsafe { DestroyWindow(hwnd) };
            LRESULT(0)
        }
        // `--frameless` mirrors Chromium's frameless window (Ave's Windows main window): the thick frame stays, the client area is the whole window.
        WM_NCCALCSIZE if wparam.0 != 0 && unsafe { FRAMELESS } => LRESULT(0),
        WM_DESTROY => {
            unsafe { PostQuitMessage(0) };
            LRESULT(0)
        }
        _ => unsafe { DefWindowProcW(hwnd, message, wparam, lparam) },
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let unaware = args.iter().any(|arg| arg == "--unaware");
    let seconds: u32 = args.last().and_then(|value| value.parse().ok()).unwrap_or(30);
    unsafe {
        UNAWARE = unaware;
        FRAMELESS = args.iter().any(|arg| arg == "--frameless");
        // `--cover` paints the whole field grey, for a window placed over another to prove occluded capture.
        if args.iter().any(|arg| arg == "--cover") {
            FIELD = 0x0080_8080;
        }
        let _ = SetProcessDpiAwarenessContext(if unaware { DPI_AWARENESS_CONTEXT_UNAWARE } else { DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 });
        let instance = GetModuleHandleW(None).expect("module handle");
        let class = WNDCLASSW { lpfnWndProc: Some(window_proc), hInstance: instance.into(), lpszClassName: w!("AveWindowCaptureTest"), ..Default::default() };
        RegisterClassW(&class);
        let hwnd = CreateWindowExW(WINDOW_EX_STYLE(0), w!("AveWindowCaptureTest"), w!("Ave window capture test"), WS_OVERLAPPEDWINDOW,
            120, 120, CW_USEDEFAULT, CW_USEDEFAULT, None, None, Some(instance.into()), None).expect("test window");
        // A 400x300 CSS client area at the window's own scale.
        let dpi = if unaware { 96 } else { GetDpiForWindow(hwnd) };
        let s = f64::from(dpi) / 96.0;
        let mut outer = RECT { left: 0, top: 0, right: (400.0 * s).round() as i32, bottom: (300.0 * s).round() as i32 };
        if !FRAMELESS {
            let _ = AdjustWindowRectExForDpi(&mut outer, WS_OVERLAPPEDWINDOW, false, WINDOW_EX_STYLE(0), dpi);
        }
        let _ = SetWindowPos(hwnd, None, 0, 0, outer.right - outer.left, outer.bottom - outer.top, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        if FIELD != 0x0000_00FF {
            let _ = SetWindowPos(hwnd, Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        }
        SetTimer(Some(hwnd), 1, seconds * 1000, None);
        let mut message = MSG::default();
        while GetMessageW(&mut message, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    }
}
