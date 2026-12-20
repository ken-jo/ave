use super::format::*;
use super::process::{find_argument_reference, test_argument_path, test_job_path};
use super::{Args, Mode, Root, parse_cli_args};

fn args(items: &[&str]) -> Result<Args, ()> {
    parse_cli_args(&items.iter().map(|item| (*item).to_owned()).collect::<Vec<_>>())
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

#[test]
fn parser_accepts_only_mode_and_root() {
    assert_eq!(args(&["--mode", "full", "--root", r"C:\job"]), Ok(Args { mode: Mode::Full, root: r"C:\job".to_owned() }));
    assert_eq!(args(&["--root", r"C:\job", "--mode", "preflight"]).map(|args| args.mode), Ok(Mode::Preflight));
    for rejected in [
        &[][..],
        &["--mode", "full"],
        &["--root", r"C:\job"],
        &["--mode", "other", "--root", r"C:\job"],
        &["--mode", "full", "--root", ""],
        &["--mode", "full", "--root", r"C:\job", "--mode", "full"],
        &["--mode", "full", "--root", r"C:\job", "--unknown", "x"],
        &["--mode", "full", "--root"],
        &["extra", "--mode", "full", "--root", r"C:\job"],
    ] {
        assert_eq!(args(rejected), Err(()), "{rejected:?}");
    }
}

#[test]
fn enum_text_matches_dotnet_formatting() {
    assert_eq!(rights_text(3), "ReadData, CreateFiles");
    assert_eq!(rights_text(RIGHT_DELETE_CHILD | RIGHT_DELETE), "DeleteSubdirectoriesAndFiles, Delete");
    assert_eq!(rights_text(0x0011_0000), "Delete, Synchronize");
    assert_eq!(rights_text(0x0013_01bf), "Modify, Synchronize");
    assert_eq!(rights_text(0x001f_01ff), "FullControl");
    assert_eq!(rights_text(0), "0");
    assert_eq!(rights_text(0x1000_0000), "268435456");
    assert_eq!(rights_text(0x800), "2048");
    assert_eq!(attributes_text(8), "8");
    assert_eq!(attributes_text(0x80000), "524288");
    assert_eq!(attributes_text(FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT), "Directory, ReparsePoint");
    assert_eq!(attributes_text(0x27), "ReadOnly, Hidden, System, Archive");
}

#[test]
fn file_times_use_round_trip_utc_text() {
    assert_eq!(file_time_text(0).as_deref(), Some("1601-01-01T00:00:00.0000000Z"));
    assert_eq!(file_time_text(133_000_000_000_000_001).as_deref(), Some("2022-06-18T04:26:40.0000001Z"));
    assert_eq!(file_time_text(-1), None);
    assert!(is_round_trip_time(&file_time_text(133_000_000_000_000_001).unwrap()));
    for text in ["invalid timestamp", "2022-06-18T04:26:40.000000Z", "2022-06-18T04:26:40.0000001", "2022-06-18 04:26:40.0000001Z"] {
        assert!(!is_round_trip_time(text), "{text}");
    }
}

#[test]
fn json_and_process_path_limits() {
    assert_eq!(json_text("a\"b\\c\u{1}"), r#""a\"b\\c\u0001""#);
    assert_eq!(json_optional(None), "null");
    let long = "x".repeat(PROCESS_PATH_LIMIT + 4);
    assert_eq!(limit_process_path(Some(&long)).map(|text| text.len()), Some(PROCESS_PATH_LIMIT));
    let split = format!("{}\u{1f600}", "x".repeat(PROCESS_PATH_LIMIT - 1));
    assert_eq!(limit_process_path(Some(&split)).map(|text| text.len()), Some(PROCESS_PATH_LIMIT - 1));
    assert_eq!(limit_process_path(Some("")), None);
    assert_eq!(file_name(r"C:\a\b.exe"), "b.exe");
}

#[test]
fn root_prefix_and_leaf() {
    let root = Root::new(r"C:\work\job\");
    assert_eq!(root.prefix, wide(r"C:\work\job\"));
    assert_eq!(root.leaf, wide("job"));
}

#[test]
fn job_paths_match_root_and_descendants_only() {
    let root = Root::new(r"C:\work\job");
    assert_eq!(test_job_path(&root, r"C:\work\job"), Some(true));
    assert_eq!(test_job_path(&root, r"c:/WORK/job/bin/tool.exe"), Some(true));
    assert_eq!(test_job_path(&root, r"\\?\C:\work\job\x"), Some(true));
    assert_eq!(test_job_path(&root, r"C:\work\job\..\other"), Some(false));
    assert_eq!(test_job_path(&root, r"C:\work\jobs\x"), Some(false));
    assert_eq!(test_job_path(&root, r"relative\x"), None);
    assert_eq!(test_job_path(&root, "C:\\work\\job\\a\0.exe"), None);
    assert_eq!(test_job_path(&root, r"C:\work\job\a:b"), None);
}

#[test]
fn argument_references_resolve_dot_segments() {
    let root = Root::new(r"C:\work\job");
    assert!(test_argument_path(&root, &wide(r"C:\work\job\x")));
    assert!(test_argument_path(&root, &wide(r"C:\work\job. \x")));
    assert!(!test_argument_path(&root, &wide(r"C:\work\job\..\x")));
    assert!(find_argument_reference(&root, r#"tool.exe --cwd="C:/work/job/sub" -x"#));
    assert!(find_argument_reference(&root, r"tool.exe C:\work\other\..\job\file"));
    assert!(find_argument_reference(&root, r#"tool.exe "C:\work\job with space\..\job\f""#));
    assert!(!find_argument_reference(&root, r"tool.exe C:\work\jobs\file"));
    assert!(!find_argument_reference(&root, r"tool.exe C:\work\other"));
}
