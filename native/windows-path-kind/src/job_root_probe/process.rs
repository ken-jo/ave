//! Process references: image, command-line operands and current directory.

use super::format::{file_time_text, is_round_trip_time, json_optional, json_text, limit_process_path};
use super::win32::*;
use super::{EvidenceWriter, OUTPUT_LIMIT, PROCESS_MATCH_RESERVE, ProbeHooks, RESULT_LIMIT, Root, STATUS_RESERVE};
use crate::windows::{GetFullPathNameW, Handle, OpenProcess, ascii, c_wide, last_error};
use std::ptr::null_mut;

const MAX_CWD_BYTES: usize = 4 * 1024;
const PROCESS_PROGRESS_LIMIT: u32 = 256;

pub(crate) struct RawProcessRow {
    pub pid: Option<u32>,
    pub parent_pid: u32,
    pub exe_name: String,
}

pub(crate) struct RawProcessSnapshot {
    pub rows: Vec<RawProcessRow>,
    pub walk_end_error: u32,
}

pub(crate) struct SnapshotOpenError {
    pub win32_error: u32,
    // Never written to the report.
    #[allow(dead_code)]
    pub internal_detail: Option<String>,
}

pub(crate) enum RawCwd {
    OpenProcessFailed,
    NtQueryFailed,
    ReadProcessMemoryFailed,
    Bytes(Vec<u8>),
}

/// Decoded OS values only. Every comparison and reason lives in this module's generic code.
pub(crate) trait ProcessProvider {
    fn snapshot(&self) -> Result<RawProcessSnapshot, SnapshotOpenError>;
    fn read_image(&self, pid: u32) -> Option<String>;
    fn read_cmdline(&self, pid: u32) -> Option<String>;
    fn read_created(&self, pid: u32) -> Option<String>;
    fn read_cwd(&self, pid: u32) -> RawCwd;
}

pub(crate) struct LiveProcessProvider;

fn open_process(access: u32, pid: u32) -> Option<Handle> {
    unsafe { Handle::from_raw(OpenProcess(access, 0, pid)) }.ok()
}

fn read_pointer(bytes: &[u8], offset: usize, size: usize) -> Option<usize> {
    let bytes = bytes.get(offset..offset + size)?;
    Some(if size == 4 {
        u32::from_le_bytes(bytes.try_into().ok()?) as usize
    } else {
        u64::from_le_bytes(bytes.try_into().ok()?) as usize
    })
}

fn query_process(process: &Handle, class: i32, buffer: &mut [u8]) -> bool {
    unsafe {
        NtQueryInformationProcess(process.raw(), class, buffer.as_mut_ptr().cast(), buffer.len() as u32, null_mut()) == 0
    }
}

fn read_memory(process: &Handle, address: usize, buffer: &mut [u8]) -> bool {
    unsafe { ReadProcessMemory(process.raw(), address, buffer.as_mut_ptr().cast(), buffer.len(), null_mut()) != 0 }
}

pub(crate) fn image_of(process: &Handle) -> Option<String> {
    let mut image = vec![0u16; 32768];
    let mut length = image.len() as u32;
    (unsafe { QueryFullProcessImageNameW(process.raw(), 0, image.as_mut_ptr(), &mut length) } != 0)
        .then(|| String::from_utf16_lossy(&image[..length as usize]))
}

pub(crate) fn created_of(process: &Handle) -> Option<String> {
    let (mut created, mut exited, mut kernel, mut user) = (0i64, 0i64, 0i64, 0i64);
    if unsafe { GetProcessTimes(process.raw(), &mut created, &mut exited, &mut kernel, &mut user) } == 0 {
        return None;
    }
    file_time_text(created)
}

/// ProcessBasicInformation.InheritedFromUniqueProcessId.
pub(crate) fn parent_of(process: &Handle) -> Option<usize> {
    let size = size_of::<usize>();
    let mut info = vec![0u8; 6 * size];
    query_process(process, 0, &mut info).then(|| read_pointer(&info, 5 * size, size)).flatten()
}

impl ProcessProvider for LiveProcessProvider {
    fn snapshot(&self) -> Result<RawProcessSnapshot, SnapshotOpenError> {
        // TH32CS_SNAPPROCESS copies the whole process list in one kernel call.
        let snapshot = unsafe { Handle::from_raw(CreateToolhelp32Snapshot(SNAPSHOT_PROCESSES, 0)) }
            .map_err(|win32_error| SnapshotOpenError { win32_error, internal_detail: None })?;
        let mut entry: ProcessEntry = unsafe { std::mem::zeroed() };
        entry.size = size_of::<ProcessEntry>() as u32;
        if unsafe { Process32FirstW(snapshot.raw(), &mut entry) } == 0 {
            return Err(SnapshotOpenError { win32_error: last_error(), internal_detail: None });
        }
        let mut rows = Vec::new();
        loop {
            let end = entry.exe.iter().position(|unit| *unit == 0).unwrap_or(entry.exe.len());
            rows.push(RawProcessRow {
                pid: Some(entry.pid),
                parent_pid: entry.parent,
                exe_name: String::from_utf16_lossy(&entry.exe[..end]),
            });
            if unsafe { Process32NextW(snapshot.raw(), &mut entry) } == 0 {
                break;
            }
        }
        Ok(RawProcessSnapshot { rows, walk_end_error: last_error() })
    }

    fn read_image(&self, pid: u32) -> Option<String> {
        image_of(&open_process(QUERY_LIMITED, pid)?)
    }

    fn read_cmdline(&self, pid: u32) -> Option<String> {
        let process = open_process(QUERY_LIMITED, pid)?;
        // ProcessCommandLineInformation: a UNICODE_STRING whose text follows it in the same buffer.
        let size = size_of::<usize>();
        let bytes = 2 * size + 65536;
        let mut buffer = vec![0usize; bytes.div_ceil(size)];
        let base = buffer.as_mut_ptr() as usize;
        let status =
            unsafe { NtQueryInformationProcess(process.raw(), 60, buffer.as_mut_ptr().cast(), bytes as u32, null_mut()) };
        if status != 0 {
            return None;
        }
        let raw = unsafe { std::slice::from_raw_parts(buffer.as_ptr().cast::<u8>(), bytes) };
        let length = usize::from(u16::from_le_bytes([raw[0], raw[1]]));
        let offset = read_pointer(raw, size, size)?.wrapping_sub(base);
        if length == 0 || length % 2 != 0 || offset < 2 * size || offset.checked_add(length)? > bytes {
            return None;
        }
        let text: Vec<u16> = raw[offset..offset + length].chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect();
        Some(String::from_utf16_lossy(&text))
    }

    fn read_created(&self, pid: u32) -> Option<String> {
        created_of(&open_process(QUERY_LIMITED, pid)?)
    }

    fn read_cwd(&self, pid: u32) -> RawCwd {
        let Some(process) = open_process(QUERY_AND_READ, pid) else {
            return RawCwd::OpenProcessFailed;
        };
        let mut size = size_of::<usize>();
        let mut peb = 0usize;
        if size == 8 {
            // ProcessWow64Information supplies the 32-bit PEB for a WOW64 process.
            let mut info = [0u8; 8];
            if !query_process(&process, 26, &mut info) {
                return RawCwd::NtQueryFailed;
            }
            peb = u64::from_le_bytes(info) as usize;
            if peb != 0 {
                size = 4;
            }
        }
        if peb == 0 {
            // ProcessBasicInformation.
            let mut info = vec![0u8; 6 * size];
            if !query_process(&process, 0, &mut info) {
                return RawCwd::NtQueryFailed;
            }
            peb = read_pointer(&info, size, size).unwrap_or(0);
        }
        // Read only PEB.ProcessParameters and the CurrentDirectory UNICODE_STRING.
        let (parameters_offset, directory_offset) = if size == 8 { (0x20, 0x38) } else { (0x10, 0x24) };
        let mut pointer = vec![0u8; size];
        if !read_memory(&process, peb.wrapping_add(parameters_offset), &mut pointer) {
            return RawCwd::ReadProcessMemoryFailed;
        }
        let parameters = read_pointer(&pointer, 0, size).unwrap_or(0);
        let mut directory = vec![0u8; 2 * size];
        if !read_memory(&process, parameters.wrapping_add(directory_offset), &mut directory) {
            return RawCwd::ReadProcessMemoryFailed;
        }
        let length = usize::from(u16::from_le_bytes([directory[0], directory[1]]));
        if length == 0 || length % 2 != 0 || length > MAX_CWD_BYTES {
            // The generic checks name the length fault; no text read is needed.
            return RawCwd::Bytes(vec![0u8; length]);
        }
        let buffer = read_pointer(&directory, size, size).unwrap_or(0);
        let mut bytes = vec![0u8; length];
        if !read_memory(&process, buffer, &mut bytes) {
            return RawCwd::ReadProcessMemoryFailed;
        }
        RawCwd::Bytes(bytes)
    }
}

/// The Toolhelp image name for a PID, used when the process cannot be opened.
pub(crate) fn snapshot_exe_name(pid: u32) -> Option<String> {
    let snapshot = LiveProcessProvider.snapshot().ok()?;
    snapshot.rows.into_iter().find(|row| row.pid == Some(pid)).map(|row| row.exe_name).filter(|name| !name.is_empty())
}

fn has_invalid_path_text(path: &[u16]) -> bool {
    path.iter().enumerate().any(|(index, &unit)| {
        unit < 0x20 || matches!(unit, 34 | 60 | 62 | 124) || (unit == 58 && index != 1)
    })
}

/// [IO.Path]::GetFullPath through GetFullPathNameW, with .NET's invalid-text refusal.
fn full_path(path: &[u16]) -> Option<Vec<u16>> {
    if has_invalid_path_text(path) {
        return None;
    }
    let path = c_wide(path);
    let mut buffer = vec![0u16; 32768];
    let length = unsafe { GetFullPathNameW(path.as_ptr(), buffer.len() as u32, buffer.as_mut_ptr(), null_mut()) } as usize;
    if length == 0 || length >= buffer.len() {
        return None;
    }
    buffer.truncate(length);
    Some(buffer)
}

fn is_drive_start(text: &[u16]) -> bool {
    matches!(text, [letter, 58, 92, ..] if *letter < 128 && (*letter as u8).is_ascii_alphabetic())
}

/// TestJobPath: the path is the root or lies under it. None when the path cannot be converted.
pub(crate) fn test_job_path(root: &Root, path: &str) -> Option<bool> {
    let mut path: Vec<u16> = path.encode_utf16().map(|unit| if unit == 47 { 92 } else { unit }).collect();
    if path.starts_with(&ascii(r"\\?\")) {
        path.drain(..4);
    }
    if !is_drive_start(&path) {
        return None;
    }
    let mut full = full_path(&path)?;
    while full.last() == Some(&92) {
        full.pop();
    }
    Some(same_text(&full, &root.path) || starts_with_text(&full, &root.prefix))
}

/// TestArgumentPath: resolve dot segments and trim trailing dots and spaces, then test the prefix.
pub(crate) fn test_argument_path(root: &Root, path: &[u16]) -> bool {
    let mut segments: Vec<&[u16]> = Vec::new();
    for segment in path[3..].split(|unit| *unit == 92) {
        if segment == [46, 46] {
            segments.pop();
        } else if segment != [46] {
            let end = segment.iter().rposition(|unit| !matches!(unit, 32 | 46)).map_or(0, |index| index + 1);
            if end > 0 {
                segments.push(&segment[..end]);
            }
        }
    }
    let mut full = path[..3].to_vec();
    for (index, segment) in segments.iter().enumerate() {
        if index > 0 {
            full.push(92);
        }
        full.extend_from_slice(segment);
    }
    full.push(92);
    starts_with_text(&full, &root.prefix)
}

fn is_regex_space(unit: u16) -> bool {
    char::from_u32(u32::from(unit)).is_some_and(char::is_whitespace)
}

/// FindArgumentReference: every drive-path start is an operand. The first candidate ends at a
/// delimiter, the second only at a quote or a character Win32 file names cannot hold.
pub(crate) fn find_argument_reference(root: &Root, command_line: &str) -> bool {
    let line: Vec<u16> = command_line.encode_utf16().map(|unit| if unit == 47 { 92 } else { unit }).collect();
    if !contains_text(&line, &root.leaf) {
        return false;
    }
    let first_end = |unit: u16| is_regex_space(unit) || matches!(unit, 34 | 39 | 60 | 62 | 124 | 42 | 63 | 58 | 59 | 44 | 38 | 61 | 41);
    let second_end = |unit: u16| matches!(unit, 34 | 39 | 60 | 62 | 124 | 42 | 63 | 58);
    (0..line.len()).any(|start| {
        let text = &line[start..];
        if !is_drive_start(text) {
            return false;
        }
        let span = |end: &dyn Fn(u16) -> bool| 3 + text[3..].iter().position(|unit| end(*unit)).unwrap_or(text.len() - 3);
        test_argument_path(root, &text[..span(&first_end)]) || test_argument_path(root, &text[..span(&second_end)])
    })
}

struct Reference {
    reason: Option<&'static str>,
    image: Option<String>,
}

fn add_failure(failures: &mut Vec<String>, failure: &str) {
    if !failures.iter().any(|known| known == failure) {
        failures.push(failure.to_owned());
    }
}

/// FindProcessReference: image, then command line, then current directory.
fn find_process_reference<P: ProcessProvider>(root: &Root, provider: &P, pid: u32, failures: &mut Vec<String>) -> Reference {
    let image = provider.read_image(pid).filter(|image| !image.is_empty());
    match image.as_deref() {
        None => failures.push("missing process image path".to_owned()),
        Some(path) => match test_job_path(root, path) {
            Some(true) => return Reference { reason: Some("image"), image },
            Some(false) => {}
            None => add_failure(failures, "path conversion failed (image)"),
        },
    }
    match provider.read_cmdline(pid).filter(|line| !line.is_empty()) {
        None => failures.push("missing process command line".to_owned()),
        Some(line) if find_argument_reference(root, &line) => return Reference { reason: Some("argument"), image },
        Some(_) => {}
    }
    match provider.read_cwd(pid) {
        RawCwd::OpenProcessFailed => failures.push("OpenProcess failed".to_owned()),
        RawCwd::NtQueryFailed => failures.push("NtQueryInformationProcess failed".to_owned()),
        RawCwd::ReadProcessMemoryFailed => failures.push("ReadProcessMemory failed".to_owned()),
        RawCwd::Bytes(bytes) if bytes.len() > MAX_CWD_BYTES => {
            failures.push(format!("cwd exceeds {MAX_CWD_BYTES} bytes"));
        }
        RawCwd::Bytes(bytes) if bytes.is_empty() || bytes.len() % 2 != 0 => failures.push("invalid cwd length".to_owned()),
        RawCwd::Bytes(bytes) => {
            let units: Vec<u16> = bytes.chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect();
            match test_job_path(root, &String::from_utf16_lossy(&units)) {
                Some(true) => return Reference { reason: Some("cwd"), image },
                Some(false) => {}
                None => add_failure(failures, "path conversion failed (cwd)"),
            }
        }
    }
    Reference { reason: None, image }
}

// Leave room for a positive match even when unreadable references fill the report.
fn record(writer: &mut EvidenceWriter, scan: &mut ProcessScan, line: String, unreadable: bool) {
    let limit = OUTPUT_LIMIT - STATUS_RESERVE - if unreadable { PROCESS_MATCH_RESERVE } else { 0 };
    if !writer.write(&line, limit) {
        scan.byte_limited = true;
    }
}

pub(crate) struct ProcessScan {
    pub failure: Option<String>,
    pub match_limited: bool,
    pub byte_limited: bool,
    pub inspected: u32,
}

/// FindJobProcesses, streaming each record through the writer as it is found.
pub(crate) fn find_job_processes<P: ProcessProvider, H: ProbeHooks>(
    root: &Root,
    preflight: bool,
    provider: &P,
    hooks: &H,
    writer: &mut EvidenceWriter,
) -> ProcessScan {
    let mut scan = ProcessScan { failure: None, match_limited: false, byte_limited: false, inspected: 0 };
    let snapshot = match provider.snapshot() {
        Ok(snapshot) => snapshot,
        Err(error) => {
            scan.failure = Some(format!("process snapshot failed with error {}", error.win32_error));
            return scan;
        }
    };
    if snapshot.walk_end_error != ERROR_NO_MORE_FILES {
        scan.failure = Some(format!("process snapshot walk failed with error {}", snapshot.walk_end_error));
    }
    let current = unsafe { GetCurrentProcessId() };
    let mut matched = 0usize;
    let mut saw_query_process = false;
    for row in &snapshot.rows {
        scan.inspected += 1;
        let inspected = scan.inspected;
        if hooks.allow_process_progress()
            && (inspected == 1 || (inspected <= PROCESS_PROGRESS_LIMIT && inspected % 32 == 0))
        {
            writer.write_progress(&format!("{{\"kind\":\"processProgress\",\"inspected\":{inspected}}}"));
        }
        if row.pid == Some(current) {
            saw_query_process = true;
            // Working control: the native reads must see this query's own image and arguments.
            if preflight {
                let image = provider.read_image(current).filter(|image| !image.is_empty());
                let line: Vec<u16> = provider.read_cmdline(current).unwrap_or_default().encode_utf16().collect();
                if image.is_none() || !contains_text(&line, &ascii("--mode")) || !contains_text(&line, &ascii("preflight")) {
                    scan.failure = Some("query process image or command line unreadable".to_owned());
                }
            }
            continue;
        }
        if matched > RESULT_LIMIT {
            continue;
        }
        let Some(pid) = row.pid else {
            scan.failure = Some("process row without ProcessId".to_owned());
            continue;
        };
        // The idle pseudo-process has no user-mode process to inspect.
        if pid == 0 {
            continue;
        }
        let mut failures = Vec::new();
        let reference = find_process_reference(root, provider, pid, &mut failures);
        if let Some(reason) = reference.reason {
            matched += 1;
            if matched > RESULT_LIMIT {
                scan.match_limited = true;
                continue;
            }
            let image = limit_process_path(reference.image.as_deref()).or_else(|| limit_process_path(Some(&row.exe_name)));
            let mut line = format!(
                "{{\"kind\":\"process\",\"pid\":{pid},\"reason\":{},\"unresolvedParentPid\":{},\"image\":{}",
                json_text(reason),
                row.parent_pid,
                json_optional(image.as_deref()),
            );
            // An unconvertible creation time leaves the field off, so the report marks the match metadata unavailable.
            match provider.read_created(pid) {
                Some(created) if !is_round_trip_time(&created) => {
                    scan.failure = Some("process match metadata unavailable".to_owned());
                }
                created => line.push_str(&format!(",\"created\":{}", json_optional(created.as_deref()))),
            }
            line.push('}');
            record(writer, &mut scan, line, false);
        }
        if !failures.is_empty() {
            record(
                writer,
                &mut scan,
                format!("{{\"kind\":\"processUnreadable\",\"pid\":{pid},\"reason\":{}}}", json_text(&failures.join("; "))),
                true,
            );
        }
    }
    if preflight && !saw_query_process && scan.failure.is_none() {
        scan.failure = Some("query process missing from process rows".to_owned());
    }
    scan
}
