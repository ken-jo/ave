//! Read-only Win32 and NT declarations for the job-root probe.

use crate::windows::Raw;

const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
// OBJ_DONT_REPARSE | OBJ_CASE_INSENSITIVE: open the final link itself.
const OBJ_CASE_INSENSITIVE_DONT_REPARSE: u32 = 0x1040;

pub(crate) const QUERY_LIMITED: u32 = PROCESS_QUERY_LIMITED_INFORMATION;
// PROCESS_QUERY_INFORMATION | PROCESS_VM_READ.
pub(crate) const QUERY_AND_READ: u32 = 0x410;
pub(crate) const OBJECT_FLAGS: u32 = OBJ_CASE_INSENSITIVE_DONT_REPARSE;
// FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT.
pub(crate) const OPEN_OPTIONS: u32 = 0x0020_0020;
pub(crate) const SHARE_WITHOUT_DELETE: u32 = 3;
pub(crate) const NO_MORE_FILES: i32 = -2147483642;
pub(crate) const ERROR_NO_MORE_FILES: u32 = 18;
pub(crate) const SNAPSHOT_PROCESSES: u32 = 2;

#[repr(C)]
pub(crate) struct Unicode {
    pub len: u16,
    pub capacity: u16,
    pub text: *const u16,
}

#[repr(C)]
pub(crate) struct ObjectAttributes {
    pub len: u32,
    pub root: Raw,
    pub name: *const Unicode,
    pub flags: u32,
    pub security: Raw,
    pub quality: Raw,
}

#[repr(C)]
#[derive(Default)]
pub(crate) struct IoStatus(pub usize, pub usize);

#[repr(C)]
pub(crate) struct ProcessEntry {
    pub size: u32,
    pub usage: u32,
    pub pid: u32,
    pub heap: usize,
    pub module: u32,
    pub threads: u32,
    pub parent: u32,
    pub priority: i32,
    pub flags: u32,
    pub exe: [u16; 260],
}

const _: () = assert!(size_of::<ProcessEntry>() == 568);
const _: () = assert!(std::mem::offset_of!(ProcessEntry, parent) == 32);
const _: () = assert!(std::mem::offset_of!(ProcessEntry, exe) == 44);
const _: () = assert!(size_of::<ObjectAttributes>() == 48);
const _: () = assert!(size_of::<IoStatus>() == 16);

#[link(name = "ntdll")]
unsafe extern "system" {
    pub(crate) fn NtOpenFile(
        file: *mut Raw,
        access: u32,
        attributes: *const ObjectAttributes,
        status: *mut IoStatus,
        share: u32,
        options: u32,
    ) -> i32;
    pub(crate) fn NtQueryInformationFile(
        handle: Raw,
        status: *mut IoStatus,
        buffer: Raw,
        length: u32,
        class: i32,
    ) -> i32;
    pub(crate) fn NtQueryDirectoryFile(
        handle: Raw,
        event: Raw,
        apc: Raw,
        context: Raw,
        status: *mut IoStatus,
        buffer: Raw,
        length: u32,
        class: i32,
        single: u8,
        name: Raw,
        restart: u8,
    ) -> i32;
    pub(crate) fn NtQueryInformationProcess(
        process: Raw,
        class: i32,
        buffer: Raw,
        length: u32,
        returned: *mut u32,
    ) -> i32;
}

#[link(name = "kernel32")]
unsafe extern "system" {
    pub(crate) fn GetCurrentProcessId() -> u32;
    pub(crate) fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> Raw;
    pub(crate) fn Process32FirstW(snapshot: Raw, entry: *mut ProcessEntry) -> i32;
    pub(crate) fn Process32NextW(snapshot: Raw, entry: *mut ProcessEntry) -> i32;
    pub(crate) fn QueryFullProcessImageNameW(
        process: Raw,
        flags: u32,
        name: *mut u16,
        len: *mut u32,
    ) -> i32;
    pub(crate) fn GetProcessTimes(
        process: Raw,
        created: *mut i64,
        exited: *mut i64,
        kernel: *mut i64,
        user: *mut i64,
    ) -> i32;
    pub(crate) fn ReadProcessMemory(
        process: Raw,
        address: usize,
        buffer: Raw,
        size: usize,
        read: *mut usize,
    ) -> i32;
    pub(crate) fn CompareStringOrdinal(
        left: *const u16,
        left_len: i32,
        right: *const u16,
        right_len: i32,
        ignore_case: i32,
    ) -> i32;
}

/// Ordinal case-insensitive equality of two UTF-16 strings.
pub(crate) fn same_text(left: &[u16], right: &[u16]) -> bool {
    let (Ok(left_len), Ok(right_len)) = (i32::try_from(left.len()), i32::try_from(right.len())) else {
        return false;
    };
    unsafe { CompareStringOrdinal(left.as_ptr(), left_len, right.as_ptr(), right_len, 1) == 2 }
}

/// Ordinal case-insensitive prefix test.
pub(crate) fn starts_with_text(text: &[u16], prefix: &[u16]) -> bool {
    text.len() >= prefix.len() && same_text(&text[..prefix.len()], prefix)
}

/// Ordinal case-insensitive substring search.
pub(crate) fn contains_text(text: &[u16], needle: &[u16]) -> bool {
    if needle.is_empty() {
        return true;
    }
    text.len() >= needle.len()
        && (0..=text.len() - needle.len()).any(|start| same_text(&text[start..start + needle.len()], needle))
}
