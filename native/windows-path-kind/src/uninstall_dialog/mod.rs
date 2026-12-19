//! Windows uninstall-dialog observer core logic, independent of live Win32 calls.

pub mod win32;
#[cfg(test)]
mod tests;

use std::collections::BTreeSet;
use std::ffi::OsString;
use std::fmt::Write as _;

use crate::events::json_string;
use crate::paths::{equals_ignore_case, full_path};

pub const DISPOSABLE_GATE_ERROR: &str =
    "Dialog automation requires an explicitly authorized disposable hosted runner";
pub const READY_MARKER: &str = "AVE_UNINSTALL_DIALOG_OBSERVER_READY";
pub const DATA_QUESTION: &str = "Ave 사용자 데이터를 함께 삭제하시겠습니까?";
pub const DEADLINE_EXPIRED_ERROR: &str = "Dialog observation deadline expired";
pub const DEADLINE_EXCEEDED_ERROR: &str = "Dialog observation exceeded the uninstall deadline";
pub const FINISHED_MESSAGE: u32 = 0x8001;
pub const WM_TIMER: u32 = 0x0113;
pub const GA_ROOT: u32 = 2;
pub const IDOK: i32 = 1;
pub const IDCANCEL: i32 = 2;
pub const IDYES: i32 = 6;
pub const IDNO: i32 = 7;
pub const BM_CLICK: u32 = 0x00F5;
pub const GWL_EXSTYLE: i32 = -20;
pub const WS_EX_TOPMOST: isize = 8;
pub const FILE_ACTION_ADDED: u32 = 1;
pub const FILE_ACTION_RENAMED_NEW_NAME: u32 = 5;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub executable: String,
    pub owner_sid: String,
    pub finished_path: String,
    pub deadline_unix_ms: i64,
    pub report_path: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Observation {
    pub process_id: u32,
    pub kind: &'static str,
    pub text: String,
    pub visible: bool,
    pub topmost: bool,
    pub answer: &'static str,
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Report {
    pub dialogs: Vec<Observation>,
    pub error: Option<String>,
}

impl Report {
    pub fn to_json(&self) -> String {
        let mut out = String::from("{\"dialogs\":[");
        for (index, dialog) in self.dialogs.iter().enumerate() {
            if index > 0 {
                out.push(',');
            }
            let _ = write!(
                out,
                "{{\"processId\":{},\"kind\":{},\"text\":{},\"visible\":{},\"topmost\":{},\"answer\":{}}}",
                dialog.process_id,
                json_string(dialog.kind),
                json_string(&dialog.text),
                dialog.visible,
                dialog.topmost,
                json_string(dialog.answer),
            );
        }
        out.push_str("],\"error\":");
        match &self.error {
            Some(message) => out.push_str(&json_string(message)),
            None => out.push_str("null"),
        }
        out.push('}');
        out
    }
}

pub fn check_disposable_gate_from<F>(get: F) -> Result<(), &'static str>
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

pub fn check_disposable_gate() -> Result<(), &'static str> {
    check_disposable_gate_from(|name| std::env::var(name).ok())
}

pub fn parse_args(args: impl IntoIterator<Item = OsString>) -> Result<Config, String> {
    let mut executable: Option<String> = None;
    let mut owner_sid: Option<String> = None;
    let mut finished_path: Option<String> = None;
    let mut deadline_unix_ms: Option<i64> = None;
    let mut report_path: Option<String> = None;

    let mut iter = args.into_iter();
    while let Some(raw_flag) = iter.next() {
        let flag = raw_flag
            .into_string()
            .map_err(|_| "observer arguments must be valid Unicode".to_string())?;
        let raw_value = iter
            .next()
            .ok_or_else(|| format!("missing value for {flag}"))?;
        let value = raw_value
            .into_string()
            .map_err(|_| format!("value for {flag} must be valid Unicode"))?;
        if value.is_empty() {
            return Err(format!("value for {flag} must not be empty"));
        }
        match flag.as_str() {
            "--executable" => set_once(&mut executable, value, "--executable")?,
            "--owner-sid" => set_once(&mut owner_sid, value, "--owner-sid")?,
            "--finished-path" => set_once(&mut finished_path, value, "--finished-path")?,
            "--deadline-unix-ms" => {
                let parsed = value
                    .parse::<i64>()
                    .map_err(|_| format!("invalid --deadline-unix-ms value: {value}"))?;
                set_once(&mut deadline_unix_ms, parsed, "--deadline-unix-ms")?;
            }
            "--report-path" => set_once(&mut report_path, value, "--report-path")?,
            _ => return Err(format!("unknown observer argument: {flag}")),
        }
    }

    Ok(Config {
        executable: executable.ok_or_else(|| "missing --executable".to_string())?,
        owner_sid: owner_sid.ok_or_else(|| "missing --owner-sid".to_string())?,
        finished_path: finished_path.ok_or_else(|| "missing --finished-path".to_string())?,
        deadline_unix_ms: deadline_unix_ms
            .ok_or_else(|| "missing --deadline-unix-ms".to_string())?,
        report_path: report_path.ok_or_else(|| "missing --report-path".to_string())?,
    })
}

fn set_once<T>(slot: &mut Option<T>, value: T, flag: &str) -> Result<(), String> {
    if slot.is_some() {
        return Err(format!("duplicate argument: {flag}"));
    }
    *slot = Some(value);
    Ok(())
}

pub fn remaining_deadline_ms(deadline_unix_ms: i64, now_unix_ms: i64) -> Result<u32, &'static str> {
    let remaining = deadline_unix_ms
        .checked_sub(now_unix_ms)
        .ok_or(DEADLINE_EXPIRED_ERROR)?;
    if remaining <= 0 || remaining > i64::from(i32::MAX) {
        return Err(DEADLINE_EXPIRED_ERROR);
    }
    Ok(remaining as u32)
}

pub fn notify_buffer_matches_file(
    buffer: &[u8],
    bytes_returned: usize,
    expected_name: &str,
) -> bool {
    let limit = bytes_returned.min(buffer.len());
    let mut offset = 0usize;
    while offset + 12 <= limit {
        let next_offset =
            u32::from_le_bytes(buffer[offset..offset + 4].try_into().unwrap()) as usize;
        let action = u32::from_le_bytes(buffer[offset + 4..offset + 8].try_into().unwrap());
        let name_bytes =
            u32::from_le_bytes(buffer[offset + 8..offset + 12].try_into().unwrap()) as usize;
        let name_start = offset + 12;
        if let Some(name_end) = name_start.checked_add(name_bytes)
            && name_end <= limit
            && (action == FILE_ACTION_ADDED || action == FILE_ACTION_RENAMED_NEW_NAME)
            && name_bytes % 2 == 0
        {
            let units: Vec<u16> = buffer[name_start..name_end]
                .chunks_exact(2)
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                .collect();
            let name = String::from_utf16_lossy(&units);
            if equals_ignore_case(&name, expected_name) {
                return true;
            }
        }
        if next_offset == 0 {
            break;
        }
        let Some(next) = offset.checked_add(next_offset) else {
            break;
        };
        offset = next;
    }
    false
}

pub trait ProcessInspector {
    fn query_image_path(&self) -> Option<String>;
    fn query_owner_sid(&self) -> Result<String, String>;
}

pub trait WindowSystem {
    type Process: ProcessInspector;

    fn get_ancestor_root(&self, window: usize) -> usize;
    fn get_class_name(&self, window: usize) -> String;
    fn is_window_visible(&self, window: usize) -> bool;
    fn is_window_enabled(&self, window: usize) -> bool;
    fn get_window_process_id(&self, window: usize) -> u32;
    fn process_session_id(&self, process_id: u32) -> Option<u32>;
    fn open_process(&self, process_id: u32) -> Option<Self::Process>;
    fn enum_child_windows(&self, window: usize) -> Vec<usize>;
    fn get_window_text(&self, window: usize) -> String;
    fn get_dlg_item(&self, dialog: usize, control_id: i32) -> usize;
    fn get_window_ex_style(&self, window: usize) -> isize;
    fn click_button(&mut self, button: usize);
    fn post_finished(&mut self);
}

pub struct Observer {
    executable: String,
    owner_sid: String,
    observer_session: u32,
    handled: BTreeSet<(u32, usize, &'static str)>,
    pub report: Report,
}

impl Observer {
    pub fn new(
        executable: String,
        owner_sid: String,
        observer_session: u32,
    ) -> Result<Self, String> {
        let normalized_executable = full_path(&executable)?;
        Ok(Self {
            executable: normalized_executable,
            owner_sid,
            observer_session,
            handled: BTreeSet::new(),
            report: Report::default(),
        })
    }

    pub fn on_event(&mut self, sys: &mut impl WindowSystem, window: usize) {
        let root = sys.get_ancestor_root(window);
        if let Err(error) = self.inspect(sys, root) {
            self.report.error = Some(error);
            sys.post_finished();
        }
    }

    pub fn inspect(&mut self, sys: &mut impl WindowSystem, window: usize) -> Result<(), String> {
        if window == 0 {
            return Ok(());
        }
        if sys.get_class_name(window) != "#32770" || !sys.is_window_visible(window) {
            return Ok(());
        }
        let process_id = sys.get_window_process_id(window);
        if !self.is_owned(sys, process_id)? {
            return Ok(());
        }
        let mut text = String::new();
        for child in sys.enum_child_windows(window) {
            if sys.get_class_name(child) == "Static" && sys.is_window_visible(child) {
                text.push_str(&sys.get_window_text(child));
                text.push_str("\r\n");
            }
        }
        let data = text.contains(DATA_QUESTION);
        let confirmation = !data
            && text.contains("Ave")
            && visible_button(sys, window, IDOK)
            && visible_button(sys, window, IDCANCEL);
        if !data && !confirmation {
            return Ok(());
        }
        if data && (!visible_button(sys, window, IDYES) || !visible_button(sys, window, IDNO)) {
            return Ok(());
        }
        let kind = if data { "data" } else { "confirmation" };
        if !self.handled.insert((process_id, window, kind)) {
            return Ok(());
        }
        let topmost = (sys.get_window_ex_style(window) & WS_EX_TOPMOST) != 0;
        let answer = if data { "No" } else { "OK" };
        self.report.dialogs.push(Observation {
            process_id,
            kind,
            text,
            visible: true,
            topmost,
            answer,
        });
        // An unexpected data question must fail the assertion, but choose No so
        // the observer never authorizes deletion while collecting that evidence.
        let button = sys.get_dlg_item(window, if data { IDNO } else { IDOK });
        sys.click_button(button);
        Ok(())
    }

    fn is_owned(&self, sys: &impl WindowSystem, process_id: u32) -> Result<bool, String> {
        let Some(session) = sys.process_session_id(process_id) else {
            return Ok(false);
        };
        if session != self.observer_session {
            return Ok(false);
        }
        let Some(process) = sys.open_process(process_id) else {
            return Ok(false);
        };
        let Some(image) = process.query_image_path() else {
            return Ok(false);
        };
        let Ok(full_image) = full_path(&image) else {
            return Ok(false);
        };
        if !equals_ignore_case(&full_image, &self.executable) {
            return Ok(false);
        }
        let sid = process.query_owner_sid()?;
        Ok(sid == self.owner_sid)
    }
}

fn visible_button(sys: &impl WindowSystem, dialog: usize, id: i32) -> bool {
    let button = sys.get_dlg_item(dialog, id);
    button != 0
        && sys.get_class_name(button) == "Button"
        && sys.is_window_visible(button)
        && sys.is_window_enabled(button)
}
