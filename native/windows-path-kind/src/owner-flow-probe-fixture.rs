#![cfg(windows)]

use std::ffi::{OsString, c_void};
use std::io::Write;
use std::process::ExitCode;
use std::ptr::null_mut;

type Raw = *mut c_void;

const WS_POPUP: u32 = 0x8000_0000;

#[link(name = "user32")]
unsafe extern "system" {
    fn CreateWindowExW(
        ex_style: u32,
        class_name: *const u16,
        window_name: *const u16,
        style: u32,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        parent: Raw,
        menu: Raw,
        instance: Raw,
        param: Raw,
    ) -> Raw;
    fn DestroyWindow(hwnd: Raw) -> i32;
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetLastError() -> u32;
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(Some(0)).collect()
}

fn parse_expected_exit(args: impl IntoIterator<Item = OsString>) -> Result<u8, String> {
    let values: Vec<OsString> = args.into_iter().collect();
    let [only] = values.as_slice() else {
        return Err("expected a single exit code argument (0 or 7)".to_string());
    };
    match only.to_str() {
        Some("0") => Ok(0),
        Some("7") => Ok(7),
        _ => Err("owner flow probe accepts only exit code 0 or 7".to_string()),
    }
}

fn verify_desktop_window() -> Result<(), String> {
    let class = wide("STATIC");
    let title = wide("owner-probe");
    let hwnd = unsafe {
        CreateWindowExW(
            0,
            class.as_ptr(),
            title.as_ptr(),
            WS_POPUP,
            0,
            0,
            1,
            1,
            null_mut(),
            null_mut(),
            null_mut(),
            null_mut(),
        )
    };
    if hwnd.is_null() {
        return Err(format!(
            "CreateWindowExW failed with error {}",
            unsafe { GetLastError() }
        ));
    }
    if unsafe { DestroyWindow(hwnd) } == 0 {
        return Err(format!(
            "DestroyWindow failed with error {}",
            unsafe { GetLastError() }
        ));
    }
    Ok(())
}

fn main() -> ExitCode {
    let expected = match parse_expected_exit(std::env::args_os().skip(1)) {
        Ok(code) => code,
        Err(message) => {
            let _ = writeln!(std::io::stderr(), "{message}");
            return ExitCode::FAILURE;
        }
    };
    if let Err(message) = verify_desktop_window() {
        let _ = writeln!(std::io::stderr(), "{message}");
        return ExitCode::FAILURE;
    }
    ExitCode::from(expected)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_zero_or_seven() {
        assert_eq!(parse_expected_exit([OsString::from("0")]), Ok(0));
        assert_eq!(parse_expected_exit([OsString::from("7")]), Ok(7));
        assert!(parse_expected_exit(Vec::<OsString>::new()).is_err());
        assert!(parse_expected_exit([OsString::from("1")]).is_err());
        assert!(parse_expected_exit([OsString::from("")]).is_err());
        assert!(parse_expected_exit([OsString::from("0"), OsString::from("7")]).is_err());
    }
}
