//! Test-only OS input helper for the os-focus UI specs on Windows (README.md). It is never packaged.
//!
//! Every command except `foreground` names one top-level window and the process that must own it, and refuses
//! (exit 3) when the window is not that process's visible top-level window, when the pointer would land on any
//! other window, or when the keyboard focus belongs to another window. Coordinates are physical screen pixels;
//! the process is per-monitor DPI aware (v2).

use std::process::ExitCode;
use std::thread::sleep;
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{HWND, POINT, RECT};
use windows_sys::Win32::Graphics::Gdi::ClientToScreen;
use windows_sys::Win32::UI::HiDpi::{DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, GetDpiForWindow, SetProcessDpiAwarenessContext};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, INPUT, INPUT_KEYBOARD, INPUT_MOUSE, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSEEVENTF_ABSOLUTE,
    MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_VIRTUALDESK, SendInput, VIRTUAL_KEY, VK_LCONTROL,
    VK_LMENU, VK_LSHIFT, VK_LWIN, VK_RCONTROL, VK_RMENU, VK_RSHIFT, VK_RWIN,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GA_ROOT, GetAncestor, GetClientRect, GetCursorPos, GetForegroundWindow, GetSystemMetrics, GetWindowThreadProcessId, IsIconic,
    IsWindow, IsWindowVisible, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, WindowFromPoint,
};

const USAGE: &str = "usage: ave-os-input foreground
       ave-os-input query <hwnd> <owner-pid>
       ave-os-input move <hwnd> <owner-pid> <x> <y>
       ave-os-input click <hwnd> <owner-pid>
       ave-os-input type <hwnd> <owner-pid> [--delay <ms>] [--clearmodifiers] -- <text>";

const MODIFIERS: [VIRTUAL_KEY; 8] = [VK_LSHIFT, VK_RSHIFT, VK_LCONTROL, VK_RCONTROL, VK_LMENU, VK_RMENU, VK_LWIN, VK_RWIN];

#[derive(Clone, Copy, Debug, PartialEq)]
struct Owner {
    hwnd: u32,
    pid: u32,
}

#[derive(Debug, PartialEq)]
enum Command {
    Foreground,
    Query(Owner),
    Move(Owner, i32, i32),
    Click(Owner),
    Type { owner: Owner, delay_ms: u64, clear_modifiers: bool, text: String },
}

#[derive(Debug)]
enum Failure {
    Usage(String),
    Refused(String),
    Failed(String),
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Rect {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

impl Rect {
    fn contains(&self, x: i32, y: i32) -> bool {
        x >= self.x && y >= self.y && x < self.x + self.width && y < self.y + self.height
    }
}

fn number<T: std::str::FromStr>(value: Option<&String>, name: &str) -> Result<T, Failure> {
    value.and_then(|value| value.parse().ok()).ok_or_else(|| Failure::Usage(format!("{name} must be a number")))
}

fn owner(args: &[String]) -> Result<Owner, Failure> {
    let owner = Owner { hwnd: number(args.get(1), "hwnd")?, pid: number(args.get(2), "owner-pid")? };
    if owner.hwnd == 0 || owner.pid == 0 {
        return Err(Failure::Usage("hwnd and owner-pid must be non-zero".into()));
    }
    Ok(owner)
}

fn exact(args: &[String], count: usize) -> Result<(), Failure> {
    if args.len() == count { Ok(()) } else { Err(Failure::Usage(format!("{} takes {} arguments", args[0], count - 1))) }
}

fn parse(args: &[String]) -> Result<Command, Failure> {
    match args.first().map(String::as_str) {
        Some("foreground") => exact(args, 1).map(|()| Command::Foreground),
        Some("query") => exact(args, 3).and_then(|()| owner(args).map(Command::Query)),
        Some("move") => {
            exact(args, 5)?;
            Ok(Command::Move(owner(args)?, number(args.get(3), "x")?, number(args.get(4), "y")?))
        }
        Some("click") => exact(args, 3).and_then(|()| owner(args).map(Command::Click)),
        Some("type") => {
            let owner = owner(args)?;
            let (mut delay_ms, mut clear_modifiers, mut index) = (0, false, 3);
            loop {
                match args.get(index).map(String::as_str) {
                    Some("--delay") => {
                        delay_ms = number(args.get(index + 1), "--delay")?;
                        index += 2;
                    }
                    Some("--clearmodifiers") => {
                        clear_modifiers = true;
                        index += 1;
                    }
                    Some("--") if args.len() == index + 2 => {
                        return Ok(Command::Type { owner, delay_ms, clear_modifiers, text: args[index + 1].clone() });
                    }
                    _ => return Err(Failure::Usage("type options end with -- <text>".into())),
                }
            }
        }
        _ => Err(Failure::Usage("unknown command".into())),
    }
}

/// A window value as the specs carry it (the low 32 bits of the handle, unsigned); handles sign-extend from 32 bits.
fn hwnd_from(value: u32) -> HWND {
    value as i32 as isize as HWND
}

fn hwnd_value(hwnd: HWND) -> u32 {
    hwnd as usize as u32
}

/// The absolute `SendInput` coordinate that Windows maps back to exactly `pixel` on a virtual desktop axis, which maps
/// `n` to `origin + floor(n * extent / 65536)`.
fn normalize(pixel: i32, origin: i32, extent: i32) -> Result<i32, Failure> {
    if extent <= 0 || pixel < origin || pixel >= origin + extent {
        return Err(Failure::Refused(format!("{pixel} lies outside the virtual desktop [{origin}, {})", origin + extent)));
    }
    Ok((((i64::from(pixel - origin)) * 65536 + i64::from(extent) - 1) / i64::from(extent)) as i32)
}

fn process_of(hwnd: HWND) -> u32 {
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
    pid
}

fn root(hwnd: HWND) -> HWND {
    if hwnd.is_null() { hwnd } else { unsafe { GetAncestor(hwnd, GA_ROOT) } }
}

/// The owner's window, refused unless it is a visible, restored top-level window of the owner process.
fn verify(owner: Owner) -> Result<HWND, Failure> {
    let hwnd = hwnd_from(owner.hwnd);
    if unsafe { IsWindow(hwnd) } == 0 {
        return Err(Failure::Refused(format!("{} is not a window", owner.hwnd)));
    }
    if root(hwnd) != hwnd {
        return Err(Failure::Refused(format!("{} is not a top-level window", owner.hwnd)));
    }
    let pid = process_of(hwnd);
    if pid != owner.pid {
        return Err(Failure::Refused(format!("window {} belongs to process {pid}, not {}", owner.hwnd, owner.pid)));
    }
    if unsafe { IsWindowVisible(hwnd) } == 0 || unsafe { IsIconic(hwnd) } != 0 {
        return Err(Failure::Refused(format!("window {} is hidden or minimized", owner.hwnd)));
    }
    Ok(hwnd)
}

fn client(hwnd: HWND) -> Result<Rect, Failure> {
    let mut rect = RECT { left: 0, top: 0, right: 0, bottom: 0 };
    let mut origin = POINT { x: 0, y: 0 };
    if unsafe { GetClientRect(hwnd, &mut rect) } == 0 || unsafe { ClientToScreen(hwnd, &mut origin) } == 0 {
        return Err(Failure::Failed("the client area is unavailable".into()));
    }
    Ok(Rect { x: origin.x, y: origin.y, width: rect.right - rect.left, height: rect.bottom - rect.top })
}

fn cursor() -> Result<POINT, Failure> {
    let mut point = POINT { x: 0, y: 0 };
    if unsafe { GetCursorPos(&mut point) } == 0 {
        return Err(Failure::Failed("the cursor position is unavailable".into()));
    }
    Ok(point)
}

/// Refuses a point outside the owner's client area or covered by any other top-level window.
fn verify_point(hwnd: HWND, owner: Owner, x: i32, y: i32) -> Result<(), Failure> {
    let area = client(hwnd)?;
    if !area.contains(x, y) {
        return Err(Failure::Refused(format!("({x},{y}) lies outside the client area {area:?} of window {}", owner.hwnd)));
    }
    let hit = root(unsafe { WindowFromPoint(POINT { x, y }) });
    if hit != hwnd {
        return Err(Failure::Refused(format!(
            "({x},{y}) hits window {} of process {}, not window {}",
            hwnd_value(hit),
            process_of(hit),
            owner.hwnd
        )));
    }
    Ok(())
}

fn verify_foreground(hwnd: HWND, owner: Owner) -> Result<(), Failure> {
    let foreground = root(unsafe { GetForegroundWindow() });
    if foreground != hwnd {
        return Err(Failure::Refused(format!(
            "the keyboard focus belongs to window {} of process {}, not window {}",
            hwnd_value(foreground),
            process_of(foreground),
            owner.hwnd
        )));
    }
    Ok(())
}

fn send(inputs: &[INPUT]) -> Result<(), Failure> {
    let sent = unsafe { SendInput(inputs.len() as u32, inputs.as_ptr(), size_of::<INPUT>() as i32) };
    if sent as usize != inputs.len() {
        return Err(Failure::Failed(format!("SendInput delivered {sent} of {} events (blocked by UIPI or a secure desktop)", inputs.len())));
    }
    Ok(())
}

fn mouse(dx: i32, dy: i32, flags: u32) -> INPUT {
    let mut input = INPUT { r#type: INPUT_MOUSE, ..Default::default() };
    input.Anonymous.mi.dx = dx;
    input.Anonymous.mi.dy = dy;
    input.Anonymous.mi.dwFlags = flags;
    input
}

fn key(vk: VIRTUAL_KEY, scan: u16, flags: u32) -> INPUT {
    let mut input = INPUT { r#type: INPUT_KEYBOARD, ..Default::default() };
    input.Anonymous.ki.wVk = vk;
    input.Anonymous.ki.wScan = scan;
    input.Anonymous.ki.dwFlags = flags;
    input
}

fn move_to(owner: Owner, x: i32, y: i32) -> Result<String, Failure> {
    let hwnd = verify(owner)?;
    verify_point(hwnd, owner, x, y)?;
    let (left, top) = unsafe { (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN)) };
    let (width, height) = unsafe { (GetSystemMetrics(SM_CXVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN)) };
    let flags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    send(&[mouse(normalize(x, left, width)?, normalize(y, top, height)?, flags)])?;
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let at = cursor()?;
        if (at.x, at.y) == (x, y) {
            return Ok(format!("{{\"cursor\":{{\"x\":{x},\"y\":{y}}}}}"));
        }
        if Instant::now() >= deadline {
            return Err(Failure::Failed(format!("the cursor reached ({},{}), not ({x},{y})", at.x, at.y)));
        }
        sleep(Duration::from_millis(10));
    }
}

fn click(owner: Owner) -> Result<String, Failure> {
    let hwnd = verify(owner)?;
    let at = cursor()?;
    verify_point(hwnd, owner, at.x, at.y)?;
    send(&[mouse(0, 0, MOUSEEVENTF_LEFTDOWN), mouse(0, 0, MOUSEEVENTF_LEFTUP)])?;
    Ok(format!("{{\"clicked\":{{\"x\":{},\"y\":{}}}}}", at.x, at.y))
}

fn type_text(owner: Owner, delay_ms: u64, clear_modifiers: bool, text: &str) -> Result<String, Failure> {
    let hwnd = verify(owner)?;
    verify_foreground(hwnd, owner)?;
    let held: Vec<VIRTUAL_KEY> = MODIFIERS.into_iter().filter(|vk| unsafe { GetAsyncKeyState(i32::from(*vk)) } < 0).collect();
    if !held.is_empty() && !clear_modifiers {
        return Err(Failure::Refused("a modifier key is held; pass --clearmodifiers".into()));
    }
    send(&held.iter().map(|vk| key(*vk, 0, KEYEVENTF_KEYUP)).collect::<Vec<_>>())?;
    let typed = (|| {
        for (index, unit) in text.encode_utf16().enumerate() {
            if index > 0 && delay_ms > 0 {
                sleep(Duration::from_millis(delay_ms));
            }
            verify_foreground(hwnd, owner)?;
            send(&[key(0, unit, KEYEVENTF_UNICODE), key(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP)])?;
        }
        Ok(())
    })();
    send(&held.iter().map(|vk| key(*vk, 0, 0)).collect::<Vec<_>>())?;
    typed.map(|()| format!("{{\"typed\":{}}}", text.encode_utf16().count()))
}

fn run(command: Command) -> Result<String, Failure> {
    match command {
        Command::Foreground => {
            let hwnd = root(unsafe { GetForegroundWindow() });
            Ok(format!("{{\"hwnd\":{},\"pid\":{}}}", hwnd_value(hwnd), if hwnd.is_null() { 0 } else { process_of(hwnd) }))
        }
        Command::Query(owner) => {
            let hwnd = verify(owner)?;
            let area = client(hwnd)?;
            let foreground = root(unsafe { GetForegroundWindow() }) == hwnd;
            Ok(format!(
                "{{\"hwnd\":{},\"pid\":{},\"client\":{{\"x\":{},\"y\":{},\"width\":{},\"height\":{}}},\"dpi\":{},\"foreground\":{foreground}}}",
                owner.hwnd,
                owner.pid,
                area.x,
                area.y,
                area.width,
                area.height,
                unsafe { GetDpiForWindow(hwnd) }
            ))
        }
        Command::Move(owner, x, y) => move_to(owner, x, y),
        Command::Click(owner) => click(owner),
        Command::Type { owner, delay_ms, clear_modifiers, text } => type_text(owner, delay_ms, clear_modifiers, &text),
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    match parse(&args).and_then(run) {
        Ok(report) => {
            println!("{report}");
            ExitCode::SUCCESS
        }
        Err(Failure::Usage(message)) => {
            eprintln!("ave-os-input: {message}\n{USAGE}");
            ExitCode::from(2)
        }
        Err(Failure::Refused(message)) => {
            eprintln!("ave-os-input: refused: {message}");
            ExitCode::from(3)
        }
        Err(Failure::Failed(message)) => {
            eprintln!("ave-os-input: {message}");
            ExitCode::from(1)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(ToString::to_string).collect()
    }

    const OWNER: Owner = Owner { hwnd: 4_000_000, pid: 77 };

    #[test]
    fn parses_each_command() {
        assert_eq!(parse(&args(&["foreground"])).unwrap(), Command::Foreground);
        assert_eq!(parse(&args(&["query", "4000000", "77"])).unwrap(), Command::Query(OWNER));
        assert_eq!(parse(&args(&["move", "4000000", "77", "-20", "15"])).unwrap(), Command::Move(OWNER, -20, 15));
        assert_eq!(parse(&args(&["click", "4000000", "77"])).unwrap(), Command::Click(OWNER));
        assert_eq!(
            parse(&args(&["type", "4000000", "77", "--clearmodifiers", "--delay", "4", "--", "-- PAGEKEYS"])).unwrap(),
            Command::Type { owner: OWNER, delay_ms: 4, clear_modifiers: true, text: "-- PAGEKEYS".into() },
        );
        assert_eq!(
            parse(&args(&["type", "4000000", "77", "--", ""])).unwrap(),
            Command::Type { owner: OWNER, delay_ms: 0, clear_modifiers: false, text: String::new() },
        );
    }

    #[test]
    fn rejects_malformed_commands() {
        for bad in [
            &["foreground", "1"][..],
            &["query", "4000000"],
            &["query", "0", "77"],
            &["query", "4000000", "0"],
            &["query", "window", "77"],
            &["move", "4000000", "77", "1"],
            &["move", "4000000", "77", "1.5", "2"],
            &["click", "4000000", "77", "1", "2"],
            &["type", "4000000", "77", "PAGEKEYS"],
            &["type", "4000000", "77", "--", "a", "b"],
            &["type", "4000000", "77", "--delay", "--", "a"],
            &["mousemove", "1", "2"],
            &[],
        ] {
            assert!(matches!(parse(&args(bad)), Err(Failure::Usage(_))), "{bad:?}");
        }
    }

    #[test]
    fn window_values_round_trip_as_sign_extended_handles() {
        assert_eq!(hwnd_from(0x000A_0B2C) as isize, 0x000A_0B2C);
        assert_eq!(hwnd_from(0xFFFF_FFFE) as isize, -2);
        assert_eq!(hwnd_value(hwnd_from(0x8000_1234)), 0x8000_1234);
    }

    #[test]
    fn absolute_coordinates_map_back_to_every_pixel() {
        for (origin, extent) in [(0, 1), (0, 1920), (0, 3440), (-1920, 5360), (-2560, 7680), (0, 65536)] {
            for pixel in origin..origin + extent {
                let n = normalize(pixel, origin, extent).unwrap();
                assert!((0..=65535).contains(&n), "{n}");
                assert_eq!(origin + ((i64::from(n) * i64::from(extent)) / 65536) as i32, pixel, "origin {origin} extent {extent}");
            }
        }
        assert!(matches!(normalize(3440, 0, 3440), Err(Failure::Refused(_))));
        assert!(matches!(normalize(-1, 0, 3440), Err(Failure::Refused(_))));
    }

    #[test]
    fn client_rect_contains_only_its_pixels() {
        let rect = Rect { x: -100, y: 20, width: 400, height: 300 };
        assert!(rect.contains(-100, 20));
        assert!(rect.contains(299, 319));
        assert!(!rect.contains(300, 100));
        assert!(!rect.contains(0, 320));
        assert!(!rect.contains(-101, 100));
    }
}
