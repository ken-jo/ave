use std::collections::HashMap;
use std::ffi::OsString;
use std::mem::size_of;

use super::win32::{Msg, Overlapped};
use super::*;

#[derive(Clone)]
struct FakeProcess {
    image: Option<String>,
    owner_sid: Result<String, String>,
}

impl ProcessInspector for FakeProcess {
    fn query_image_path(&self) -> Option<String> {
        self.image.clone()
    }

    fn query_owner_sid(&self) -> Result<String, String> {
        self.owner_sid.clone()
    }
}

#[derive(Clone, Default)]
struct FakeWindow {
    root: Option<usize>,
    class_name: String,
    visible: bool,
    enabled: bool,
    process_id: u32,
    text: String,
    ex_style: isize,
    children: Vec<usize>,
    dlg_items: HashMap<i32, usize>,
}

#[derive(Default)]
struct FakeWindowSystem {
    windows: HashMap<usize, FakeWindow>,
    sessions: HashMap<u32, Option<u32>>,
    processes: HashMap<u32, Option<FakeProcess>>,
    clicked: Vec<usize>,
    finished_posts: usize,
}

impl FakeWindowSystem {
    fn add_window(&mut self, hwnd: usize, win: FakeWindow) {
        self.windows.insert(hwnd, win);
    }

    fn add_button(&mut self, dialog: usize, id: i32, hwnd: usize, class_name: &str, visible: bool, enabled: bool) {
        self.add_window(
            hwnd,
            FakeWindow {
                class_name: class_name.to_string(),
                visible,
                enabled,
                ..FakeWindow::default()
            },
        );
        self.windows.get_mut(&dialog).unwrap().dlg_items.insert(id, hwnd);
    }

    fn add_static(&mut self, dialog: usize, hwnd: usize, text: &str, visible: bool) {
        self.add_window(
            hwnd,
            FakeWindow {
                class_name: "Static".to_string(),
                visible,
                enabled: true,
                text: text.to_string(),
                ..FakeWindow::default()
            },
        );
        self.windows.get_mut(&dialog).unwrap().children.push(hwnd);
    }
}

impl WindowSystem for FakeWindowSystem {
    type Process = FakeProcess;

    fn get_ancestor_root(&self, window: usize) -> usize {
        self.windows
            .get(&window)
            .and_then(|win| win.root)
            .unwrap_or(window)
    }

    fn get_class_name(&self, window: usize) -> String {
        self.windows
            .get(&window)
            .map(|win| win.class_name.clone())
            .unwrap_or_default()
    }

    fn is_window_visible(&self, window: usize) -> bool {
        self.windows.get(&window).is_some_and(|win| win.visible)
    }

    fn is_window_enabled(&self, window: usize) -> bool {
        self.windows.get(&window).is_some_and(|win| win.enabled)
    }

    fn get_window_process_id(&self, window: usize) -> u32 {
        self.windows.get(&window).map_or(0, |win| win.process_id)
    }

    fn process_session_id(&self, process_id: u32) -> Option<u32> {
        self.sessions.get(&process_id).copied().flatten()
    }

    fn open_process(&self, process_id: u32) -> Option<Self::Process> {
        self.processes.get(&process_id).cloned().flatten()
    }

    fn enum_child_windows(&self, window: usize) -> Vec<usize> {
        self.windows
            .get(&window)
            .map(|win| win.children.clone())
            .unwrap_or_default()
    }

    fn get_window_text(&self, window: usize) -> String {
        self.windows
            .get(&window)
            .map(|win| win.text.clone())
            .unwrap_or_default()
    }

    fn get_dlg_item(&self, dialog: usize, control_id: i32) -> usize {
        self.windows
            .get(&dialog)
            .and_then(|win| win.dlg_items.get(&control_id).copied())
            .unwrap_or(0)
    }

    fn get_window_ex_style(&self, window: usize) -> isize {
        self.windows.get(&window).map_or(0, |win| win.ex_style)
    }

    fn click_button(&mut self, button: usize) {
        self.clicked.push(button);
    }

    fn post_finished(&mut self) {
        self.finished_posts += 1;
    }
}

const TARGET_EXE: &str = r"C:\Temp\Uninstall Ave.exe";
const TARGET_SID: &str = "S-1-5-21-100-200-300-1001";

fn setup_confirmation_system(topmost: bool) -> FakeWindowSystem {
    let mut sys = FakeWindowSystem::default();
    sys.sessions.insert(42, Some(1));
    sys.processes.insert(
        42,
        Some(FakeProcess {
            image: Some(r"c:\temp\UNINSTALL AVE.EXE".to_string()),
            owner_sid: Ok(TARGET_SID.to_string()),
        }),
    );
    sys.add_window(
        100,
        FakeWindow {
            class_name: "#32770".to_string(),
            visible: true,
            enabled: true,
            process_id: 42,
            ex_style: if topmost { WS_EX_TOPMOST } else { 0 },
            ..FakeWindow::default()
        },
    );
    sys.add_static(100, 101, "Remove Ave?", true);
    sys.add_button(100, IDOK, 201, "Button", true, true);
    sys.add_button(100, IDCANCEL, 202, "Button", true, true);
    sys
}

fn setup_data_system() -> FakeWindowSystem {
    let mut sys = FakeWindowSystem::default();
    sys.sessions.insert(42, Some(1));
    sys.processes.insert(
        42,
        Some(FakeProcess {
            image: Some(TARGET_EXE.to_string()),
            owner_sid: Ok(TARGET_SID.to_string()),
        }),
    );
    sys.add_window(
        300,
        FakeWindow {
            class_name: "#32770".to_string(),
            visible: true,
            enabled: true,
            process_id: 42,
            ex_style: WS_EX_TOPMOST,
            ..FakeWindow::default()
        },
    );
    sys.add_static(300, 301, DATA_QUESTION, true);
    sys.add_button(300, IDYES, 406, "Button", true, true);
    sys.add_button(300, IDNO, 407, "Button", true, true);
    sys
}

#[test]
fn win32_struct_sizes_match_64bit_windows_abi() {
    assert_eq!(size_of::<Msg>(), 48);
    assert_eq!(size_of::<Overlapped>(), 32);
}

#[test]
fn accepts_confirmation_dialog_clicks_ok_and_deduplicates() {
    let mut sys = setup_confirmation_system(true);
    let mut observer = Observer::new(TARGET_EXE.into(), TARGET_SID.into(), 1).unwrap();

    // Child event resolves through GetAncestor(GA_ROOT) to dialog 100.
    sys.windows.get_mut(&101).unwrap().root = Some(100);
    observer.on_event(&mut sys, 101);
    observer.on_event(&mut sys, 100);

    assert_eq!(sys.clicked, vec![201]);
    assert_eq!(sys.finished_posts, 0);
    assert_eq!(observer.report.error, None);
    assert_eq!(
        observer.report.dialogs,
        vec![Observation {
            process_id: 42,
            kind: "confirmation",
            text: "Remove Ave?\r\n".to_string(),
            visible: true,
            topmost: true,
            answer: "OK",
        }]
    );
}

#[test]
fn records_topmost_false_when_exstyle_bit_clear() {
    let mut sys = setup_confirmation_system(false);
    let mut observer = Observer::new(TARGET_EXE.into(), TARGET_SID.into(), 1).unwrap();
    observer.on_event(&mut sys, 100);
    assert_eq!(observer.report.dialogs.len(), 1);
    assert!(!observer.report.dialogs[0].topmost);
}

#[test]
fn accepts_data_question_and_clicks_no_never_yes() {
    let mut sys = setup_data_system();
    let mut observer = Observer::new(TARGET_EXE.into(), TARGET_SID.into(), 1).unwrap();
    observer.on_event(&mut sys, 300);

    assert_eq!(sys.clicked, vec![407]);
    assert!(!sys.clicked.contains(&406));
    assert_eq!(observer.report.error, None);
    assert_eq!(
        observer.report.dialogs,
        vec![Observation {
            process_id: 42,
            kind: "data",
            text: format!("{DATA_QUESTION}\r\n"),
            visible: true,
            topmost: true,
            answer: "No",
        }]
    );
}

#[test]
fn refuses_every_mismatched_dialog_without_clicking() {
    let cases: Vec<(&str, Box<dyn Fn(&mut FakeWindowSystem)>)> = vec![
        ("null hwnd", Box::new(|_| {})),
        (
            "non-dialog class",
            Box::new(|s| s.windows.get_mut(&100).unwrap().class_name = "Notepad".into()),
        ),
        (
            "hidden dialog",
            Box::new(|s| s.windows.get_mut(&100).unwrap().visible = false),
        ),
        (
            "foreign session",
            Box::new(|s| {
                s.sessions.insert(42, Some(2));
            }),
        ),
        (
            "session lookup failed (exited or access denied)",
            Box::new(|s| {
                s.sessions.insert(42, None);
            }),
        ),
        (
            "null OpenProcess handle",
            Box::new(|s| {
                s.processes.insert(42, None);
            }),
        ),
        (
            "wrong executable path",
            Box::new(|s| {
                s.processes.insert(
                    42,
                    Some(FakeProcess {
                        image: Some(r"C:\Temp\Other.exe".into()),
                        owner_sid: Err("must not be queried on unrelated exe".into()),
                    }),
                );
            }),
        ),
        (
            "wrong owner sid",
            Box::new(|s| {
                s.processes.insert(
                    42,
                    Some(FakeProcess {
                        image: Some(TARGET_EXE.into()),
                        owner_sid: Ok("S-1-5-21-999-999-999-9999".into()),
                    }),
                );
            }),
        ),
        (
            "missing Ave text",
            Box::new(|s| s.windows.get_mut(&101).unwrap().text = "Remove other?".into()),
        ),
        (
            "hidden Static child",
            Box::new(|s| s.windows.get_mut(&101).unwrap().visible = false),
        ),
        (
            "non-Static child with Ave",
            Box::new(|s| s.windows.get_mut(&101).unwrap().class_name = "Edit".into()),
        ),
        (
            "missing IDOK button",
            Box::new(|s| {
                s.windows.get_mut(&100).unwrap().dlg_items.clear();
                s.windows.get_mut(&100).unwrap().dlg_items.insert(IDCANCEL, 202);
            }),
        ),
        (
            "hidden IDCANCEL button",
            Box::new(|s| s.windows.get_mut(&202).unwrap().visible = false),
        ),
        (
            "disabled IDOK button",
            Box::new(|s| s.windows.get_mut(&201).unwrap().enabled = false),
        ),
        (
            "wrong button class",
            Box::new(|s| s.windows.get_mut(&201).unwrap().class_name = "Static".into()),
        ),
    ];

    for (label, mutate) in cases {
        let mut sys = setup_confirmation_system(true);
        mutate(&mut sys);
        let mut observer = Observer::new(TARGET_EXE.into(), TARGET_SID.into(), 1).unwrap();
        let hwnd = if label == "null hwnd" { 0 } else { 100 };
        observer.on_event(&mut sys, hwnd);
        assert!(sys.clicked.is_empty(), "{label}: unexpected click");
        assert!(observer.report.dialogs.is_empty(), "{label}: unexpected observation");
        assert_eq!(observer.report.error, None, "{label}: unexpected error");
        assert_eq!(sys.finished_posts, 0, "{label}: unexpected finished post");
    }
}

#[test]
fn refuses_data_dialog_when_yes_or_no_button_is_unavailable() {
    for missing in [IDYES, IDNO] {
        let mut sys = setup_data_system();
        let target_hwnd = if missing == IDYES { 406 } else { 407 };
        sys.windows.get_mut(&target_hwnd).unwrap().enabled = false;
        let mut observer = Observer::new(TARGET_EXE.into(), TARGET_SID.into(), 1).unwrap();
        observer.on_event(&mut sys, 300);
        assert!(sys.clicked.is_empty());
        assert!(observer.report.dialogs.is_empty());
    }
}

#[test]
fn records_error_and_posts_finished_on_token_failure_for_matching_executable() {
    let mut sys = setup_confirmation_system(true);
    sys.processes.insert(
        42,
        Some(FakeProcess {
            image: Some(TARGET_EXE.into()),
            owner_sid: Err("OpenProcessToken failed: access denied".into()),
        }),
    );
    let mut observer = Observer::new(TARGET_EXE.into(), TARGET_SID.into(), 1).unwrap();
    observer.on_event(&mut sys, 100);
    assert!(sys.clicked.is_empty());
    assert!(observer.report.dialogs.is_empty());
    assert_eq!(
        observer.report.error.as_deref(),
        Some("OpenProcessToken failed: access denied")
    );
    assert_eq!(sys.finished_posts, 1);
}

#[test]
fn disposable_gate_requires_all_three_env_vars() {
    let valid = |name: &str| -> Option<String> {
        match name {
            "AVE_ALLOW_DISPOSABLE_WINDOWS_INSTALLER_SMOKE" => Some("1".into()),
            "GITHUB_ACTIONS" => Some("true".into()),
            "RUNNER_ENVIRONMENT" => Some("github-hosted".into()),
            _ => None,
        }
    };
    assert_eq!(check_disposable_gate_from(valid), Ok(()));

    for drop_key in [
        "AVE_ALLOW_DISPOSABLE_WINDOWS_INSTALLER_SMOKE",
        "GITHUB_ACTIONS",
        "RUNNER_ENVIRONMENT",
    ] {
        let result = check_disposable_gate_from(|name| {
            if name == drop_key {
                None
            } else {
                valid(name)
            }
        });
        assert_eq!(result, Err(DISPOSABLE_GATE_ERROR), "missing {drop_key}");
    }

    let wrong = check_disposable_gate_from(|name| match name {
        "AVE_ALLOW_DISPOSABLE_WINDOWS_INSTALLER_SMOKE" => Some("0".into()),
        other => valid(other),
    });
    assert_eq!(wrong, Err(DISPOSABLE_GATE_ERROR));
}

#[test]
fn parses_and_rejects_cli_arguments() {
    let valid = [
        "--executable",
        r"C:\Temp\uninst.exe",
        "--owner-sid",
        TARGET_SID,
        "--finished-path",
        r"C:\Temp\finished",
        "--deadline-unix-ms",
        "1700000000000",
        "--report-path",
        r"C:\Temp\report.json",
    ];
    let parsed = parse_args(valid.iter().map(OsString::from)).unwrap();
    assert_eq!(parsed.executable, r"C:\Temp\uninst.exe");
    assert_eq!(parsed.owner_sid, TARGET_SID);
    assert_eq!(parsed.finished_path, r"C:\Temp\finished");
    assert_eq!(parsed.deadline_unix_ms, 1_700_000_000_000);
    assert_eq!(parsed.report_path, r"C:\Temp\report.json");

    // Unknown flag
    let mut unknown = valid.to_vec();
    unknown.extend(["--extra", "1"]);
    assert!(parse_args(unknown.iter().map(OsString::from)).is_err());

    // Duplicate flag
    let mut dup = valid.to_vec();
    dup.extend(["--owner-sid", TARGET_SID]);
    assert!(parse_args(dup.iter().map(OsString::from)).is_err());

    // Missing required flag
    assert!(parse_args(valid[2..].iter().map(OsString::from)).is_err());

    // Empty value
    let mut empty = valid.to_vec();
    empty[1] = "";
    assert!(parse_args(empty.iter().map(OsString::from)).is_err());

    // Invalid integer
    let mut bad_int = valid.to_vec();
    bad_int[7] = "not-a-number";
    assert!(parse_args(bad_int.iter().map(OsString::from)).is_err());
}

#[test]
fn validates_deadline_bounds() {
    assert_eq!(remaining_deadline_ms(1000, 1000), Err(DEADLINE_EXPIRED_ERROR));
    assert_eq!(remaining_deadline_ms(999, 1000), Err(DEADLINE_EXPIRED_ERROR));
    assert_eq!(
        remaining_deadline_ms(1000 + i64::from(i32::MAX) + 1, 1000),
        Err(DEADLINE_EXPIRED_ERROR)
    );
    assert_eq!(remaining_deadline_ms(1000 + i64::from(i32::MAX), 1000), Ok(i32::MAX as u32));
    assert_eq!(remaining_deadline_ms(2500, 1000), Ok(1500));
}

#[test]
fn formats_report_json_with_korean_and_escapes() {
    let empty = Report::default();
    assert_eq!(empty.to_json(), r#"{"dialogs":[],"error":null}"#);

    let full = Report {
        dialogs: vec![Observation {
            process_id: 77,
            kind: "data",
            text: format!("{DATA_QUESTION}\r\n\"quoted\"\t\\"),
            visible: true,
            topmost: false,
            answer: "No",
        }],
        error: Some("line1\nline2".into()),
    };
    assert_eq!(
        full.to_json(),
        format!(
            "{{\"dialogs\":[{{\"processId\":77,\"kind\":\"data\",\"text\":\"{DATA_QUESTION}\\r\\n\\\"quoted\\\"\\t\\\\\",\"visible\":true,\"topmost\":false,\"answer\":\"No\"}}],\"error\":\"line1\\nline2\"}}"
        )
    );
}

#[test]
fn parses_multi_record_file_notify_buffer() {
    fn encode_record(next_offset: u32, action: u32, name: &str) -> Vec<u8> {
        let utf16: Vec<u8> = name
            .encode_utf16()
            .flat_map(|unit| unit.to_le_bytes())
            .collect();
        let mut rec = Vec::new();
        rec.extend_from_slice(&next_offset.to_le_bytes());
        rec.extend_from_slice(&action.to_le_bytes());
        rec.extend_from_slice(&(utf16.len() as u32).to_le_bytes());
        rec.extend_from_slice(&utf16);
        while rec.len() % 4 != 0 {
            rec.push(0);
        }
        rec
    }

    let mut rec1 = encode_record(0, 3 /* FILE_ACTION_MODIFIED */, "finished");
    let rec1_len = rec1.len() as u32;
    rec1[0..4].copy_from_slice(&rec1_len.to_le_bytes());

    let mut rec2 = encode_record(0, FILE_ACTION_ADDED, "other.tmp");
    let rec2_len = rec2.len() as u32;
    rec2[0..4].copy_from_slice(&rec2_len.to_le_bytes());

    let rec3 = encode_record(0, FILE_ACTION_RENAMED_NEW_NAME, "FINISHED");

    let mut combined = Vec::new();
    combined.extend_from_slice(&rec1);
    combined.extend_from_slice(&rec2);
    combined.extend_from_slice(&rec3);

    assert!(notify_buffer_matches_file(&combined, combined.len(), "finished"));
    assert!(!notify_buffer_matches_file(&combined, rec1.len() + rec2.len(), "finished"));
    assert!(!notify_buffer_matches_file(&combined, 0, "finished"));
}
