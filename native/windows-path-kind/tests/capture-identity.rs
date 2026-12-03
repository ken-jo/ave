#![cfg(all(windows, feature = "fixture"))]

use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

struct TestDirectory(PathBuf);

impl TestDirectory {
    fn new() -> Self {
        let id = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = fs::canonicalize(std::env::temp_dir()).unwrap();
        // Child arguments need the regular DOS spelling.
        let root = root.to_str().unwrap().strip_prefix(r"\\?\").unwrap();
        let directory =
            PathBuf::from(root).join(format!("ave-capture-{}-{id}", std::process::id()));
        fs::create_dir(&directory).unwrap();
        Self(directory)
    }
}

impl Drop for TestDirectory {
    fn drop(&mut self) {
        // These are the only names the fixtures create; missing ones are skipped.
        for name in ["selected", "original", "._kit.zip"] {
            actor(&["--actor-remove", self.0.join(name).to_str().unwrap()]);
        }
        assert!(actor(&["--actor-remove", self.0.to_str().unwrap()]).status.success());
    }
}

/// Fixture changes run in the test-only actor binary, outside the helper's sources.
fn actor(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_ave-path-pin-test"))
        .args(args)
        .output()
        .unwrap()
}

fn fixture(fault: &str, mode: &str, path: &str, args: &[&str], input: &[u8]) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_ave-path-pin-test"))
        .args([fault, mode, path])
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(input).unwrap();
    child.wait_with_output().unwrap()
}

fn status(output: &Output, code: i32) {
    assert_eq!(
        output.status.code(),
        Some(code),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

const MISSING_IDS: [&str; 2] = ["capture-file-id-unavailable", "capture-file-id-zero"];

#[test]
fn missing_identity_refuses_admission_and_same_kind_replacement() {
    for fault in MISSING_IDS {
        for (kind, mode) in [
            ("file", "--dir-capture-read"),
            ("directory", "--dir-capture-list"),
        ] {
            let root = TestDirectory::new();
            let selected = root.0.join("selected");
            let create = |bytes: &[u8]| {
                if kind == "file" {
                    fs::write(&selected, bytes).unwrap();
                } else {
                    fs::create_dir(&selected).unwrap();
                }
            };
            create(b"original");
            let path = selected.to_str().unwrap();
            let stat = Command::new(env!("CARGO_BIN_EXE_ave-path-kind"))
                .args(["--dir-capture-stat", path])
                .output()
                .unwrap();
            status(&stat, 0);
            let stat = String::from_utf8(stat.stdout).unwrap();
            let volume = if fault.ends_with("unavailable") {
                "0"
            } else {
                stat.split_whitespace().nth(1).unwrap()
            };

            status(&fixture(fault, "--dir-capture-stat", path, &[], &[]), 7);
            let original = root.0.join("original");
            status(&actor(&["--actor-rename", path, original.to_str().unwrap()]), 0);
            create(b"replaced");
            let args = if kind == "file" {
                vec![volume, "0", "16"]
            } else {
                vec![volume, "0"]
            };
            let output = fixture(fault, mode, path, &args, &[]);
            status(&output, 7);
            assert!(output.stdout.is_empty());
        }
    }
}

#[test]
fn missing_identity_reads_bytes_on_the_held_handle() {
    let root = TestDirectory::new();
    let file = root.0.join("selected");
    let contents = [0x50, 0x4b, 0, 10, 0xff];
    fs::write(&file, contents).unwrap();
    for fault in MISSING_IDS {
        for limit in [0_u32, contents.len() as u32] {
            let mut request = [2, 0, 0, 0, 0, 1];
            request[1..5].copy_from_slice(&limit.to_le_bytes());
            let output = fixture(
                fault,
                "--dir-capture-hold",
                file.to_str().unwrap(),
                &[],
                &request,
            );
            status(&output, 0);
            let newline = output
                .stdout
                .iter()
                .position(|byte| *byte == b'\n')
                .unwrap();
            // "selected" as UTF-16LE hex: the on-disk name of the held handle.
            assert!(output.stdout[..newline].ends_with(b" 0 5 730065006c0065006300740065006400"));
            let expected = &contents[..contents.len().min(limit as usize + 1)];
            assert_eq!(
                output.stdout[newline + 1..newline + 5],
                (expected.len() as u32).to_le_bytes()
            );
            assert_eq!(&output.stdout[newline + 5..], expected);
        }
    }
}

#[test]
fn held_capture_reports_the_on_disk_leaf_name() {
    let root = TestDirectory::new();
    fs::write(root.0.join("._kit.zip"), b"PK").unwrap();
    let entered = root.0.join("._KIT.ZIP");
    let mut child = Command::new(env!("CARGO_BIN_EXE_ave-path-kind"))
        .args(["--dir-capture-hold", entered.to_str().unwrap()])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(&[1]).unwrap();
    let output = child.wait_with_output().unwrap();
    status(&output, 0);
    // "._kit.zip" as UTF-16LE hex: the name read from the held handle, not the entered spelling.
    assert!(output.stdout.ends_with(b" 2e005f006b00690074002e007a0069007000\n"));
}

#[test]
fn held_watch_parent_reports_a_reopenable_volume_path() {
    let root = TestDirectory::new();
    let mut child = Command::new(env!("CARGO_BIN_EXE_ave-path-kind"))
        .args(["--dir-capture-watch", root.0.to_str().unwrap()])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(&[1]).unwrap();
    let output = child.wait_with_output().unwrap();
    status(&output, 0);
    let reply = String::from_utf8(output.stdout).unwrap();
    let spelling = reply.split_whitespace().last().unwrap().as_bytes();
    let units: Vec<_> = spelling.chunks_exact(4).map(|chunk| {
        let decode = |digits| u8::from_str_radix(std::str::from_utf8(digits).unwrap(), 16).unwrap();
        u16::from_le_bytes([decode(&chunk[..2]), decode(&chunk[2..])])
    }).collect();
    let path = String::from_utf16(&units).unwrap();
    assert!(path.starts_with(r"\\?\Volume{"));
    assert!(path.ends_with(root.0.file_name().unwrap().to_str().unwrap()));
    assert!(fs::metadata(path).unwrap().is_dir());
}

#[test]
fn comparison_checks_high_word_with_a_u64_input() {
    let root = TestDirectory::new();
    let file = root.0.join("selected");
    fs::write(&file, "pinned bytes").unwrap();
    let path = file.to_str().unwrap();
    let fault = "capture-file-id-high";
    let output = fixture(fault, "--dir-capture-stat", path, &[], &[]);
    status(&output, 0);
    let stat = String::from_utf8(output.stdout).unwrap();
    let fields: Vec<_> = stat.split_whitespace().collect();
    let full = fields[2].parse::<u128>().unwrap();
    let low = full as u64;
    assert_ne!(full, u128::from(low));

    let mismatch = fixture(
        fault,
        "--dir-capture-read",
        path,
        &[fields[1], &low.to_string(), "64"],
        &[],
    );
    status(&mismatch, 3);
    assert!(mismatch.stdout.is_empty());
    let matched = fixture(
        fault,
        "--dir-capture-read",
        path,
        &[fields[1], fields[2], "64"],
        &[],
    );
    status(&matched, 0);
    assert_eq!(matched.stdout, b"pinned bytes");
}
