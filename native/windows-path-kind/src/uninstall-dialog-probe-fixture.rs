#![cfg(windows)]

use std::ffi::{OsString, c_void};
use std::io::Write;
use std::process::ExitCode;
use std::ptr::null_mut;

type Raw = *mut c_void;

const DISPOSABLE_GATE_ERROR: &str =
    "Dialog automation requires an explicitly authorized disposable hosted runner";
const PROBE_TITLE: &str = "Ave uninstall probe";
const CONFIRM_TEXT: &str = "Remove Ave?";
const DATA_TEXT: &str = "Ave 사용자 데이터를 함께 삭제하시겠습니까?";
// MB_OKCANCEL | MB_SETFOREGROUND | MB_TOPMOST
const CONFIRM_FLAGS: u32 = 0x0005_0001;
// MB_YESNOCANCEL | MB_ICONQUESTION | MB_DEFBUTTON2 | MB_SETFOREGROUND | MB_TOPMOST
const DATA_FLAGS: u32 = 0x0005_0123;
const IDOK: i32 = 1;

#[link(name = "user32")]
unsafe extern "system" {
    fn MessageBoxW(owner: Raw, text: *const u16, caption: *const u16, flags: u32) -> i32;
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Scenario {
    ConfirmationOnly,
    UnexpectedData,
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(Some(0)).collect()
}

fn check_disposable_gate_from<F>(get: F) -> Result<(), &'static str>
where
    F: Fn(&str) -> Option<String>,
{
    let authorized = get("AVE_ALLOW_DISPOSABLE_WINDOWS_INSTALLER_SMOKE").as_deref() == Some("1")
        && get("GITHUB_ACTIONS").as_deref() == Some("true")
        && get("RUNNER_ENVIRONMENT").as_deref() == Some("github-hosted");
    if authorized {
        Ok(())
    } else {
        Err(DISPOSABLE_GATE_ERROR)
    }
}

fn parse_scenario(args: impl IntoIterator<Item = OsString>) -> Result<Scenario, String> {
    let values: Vec<OsString> = args.into_iter().collect();
    let [only] = values.as_slice() else {
        return Err("expected a single scenario argument".to_string());
    };
    match only.to_str() {
        Some("confirmation-only") => Ok(Scenario::ConfirmationOnly),
        Some("unexpected-data") => Ok(Scenario::UnexpectedData),
        _ => Err("unsupported uninstall dialog probe scenario".to_string()),
    }
}

fn run_scenario<F>(scenario: Scenario, mut show_box: F) -> u8
where
    F: FnMut(&str, &str, u32) -> i32,
{
    if show_box(CONFIRM_TEXT, PROBE_TITLE, CONFIRM_FLAGS) != IDOK {
        return 99;
    }
    match scenario {
        Scenario::ConfirmationOnly => 0,
        Scenario::UnexpectedData => {
            let reply = show_box(DATA_TEXT, PROBE_TITLE, DATA_FLAGS);
            u8::try_from(reply).unwrap_or(1)
        }
    }
}

fn main() -> ExitCode {
    if let Err(message) = check_disposable_gate_from(|name| std::env::var(name).ok()) {
        let _ = writeln!(std::io::stderr(), "{message}");
        return ExitCode::FAILURE;
    }
    let scenario = match parse_scenario(std::env::args_os().skip(1)) {
        Ok(value) => value,
        Err(message) => {
            let _ = writeln!(std::io::stderr(), "{message}");
            return ExitCode::FAILURE;
        }
    };
    let code = run_scenario(scenario, |text, title, flags| {
        let wide_text = wide(text);
        let wide_title = wide(title);
        unsafe { MessageBoxW(null_mut(), wide_text.as_ptr(), wide_title.as_ptr(), flags) }
    });
    ExitCode::from(code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_disposable_gate() {
        let valid = |name: &str| -> Option<String> {
            match name {
                "AVE_ALLOW_DISPOSABLE_WINDOWS_INSTALLER_SMOKE" => Some("1".into()),
                "GITHUB_ACTIONS" => Some("true".into()),
                "RUNNER_ENVIRONMENT" => Some("github-hosted".into()),
                _ => None,
            }
        };
        assert_eq!(check_disposable_gate_from(valid), Ok(()));
        assert_eq!(check_disposable_gate_from(|_| None), Err(DISPOSABLE_GATE_ERROR));
    }

    #[test]
    fn parses_known_scenarios_only() {
        assert_eq!(
            parse_scenario([OsString::from("confirmation-only")]),
            Ok(Scenario::ConfirmationOnly)
        );
        assert_eq!(
            parse_scenario([OsString::from("unexpected-data")]),
            Ok(Scenario::UnexpectedData)
        );
        assert!(parse_scenario(Vec::<OsString>::new()).is_err());
        assert!(parse_scenario([OsString::from("other")]).is_err());
    }

    #[test]
    fn maps_message_box_flags_and_exit_codes() {
        let mut calls = Vec::new();
        let exit = run_scenario(Scenario::ConfirmationOnly, |text, title, flags| {
            calls.push((text.to_string(), title.to_string(), flags));
            IDOK
        });
        assert_eq!(exit, 0);
        assert_eq!(
            calls,
            vec![(CONFIRM_TEXT.into(), PROBE_TITLE.into(), 0x0005_0001)]
        );

        let rejected = run_scenario(Scenario::ConfirmationOnly, |_, _, _| 2);
        assert_eq!(rejected, 99);

        let mut data_calls = Vec::new();
        let data_exit = run_scenario(Scenario::UnexpectedData, |text, title, flags| {
            data_calls.push((text.to_string(), title.to_string(), flags));
            if data_calls.len() == 1 { IDOK } else { 7 }
        });
        assert_eq!(data_exit, 7);
        assert_eq!(
            data_calls,
            vec![
                (CONFIRM_TEXT.into(), PROBE_TITLE.into(), 0x0005_0001),
                (DATA_TEXT.into(), PROBE_TITLE.into(), 0x0005_0123),
            ]
        );
    }
}
