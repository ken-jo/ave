#![cfg(windows)]

use std::ffi::{OsStr, OsString, c_void};
use std::io::{self, BufRead, BufReader, Write};
use std::os::windows::ffi::OsStrExt;
use std::path::PathBuf;
use std::process::ExitCode;
use std::ptr::{null, null_mut};

type Raw = *mut c_void;

const INVALID_HANDLE_VALUE: Raw = -1_isize as Raw;
const GENERIC_READ: u32 = 0x8000_0000;
const GENERIC_WRITE: u32 = 0x4000_0000;
const DELETE: u32 = 0x0001_0000;
const FILE_SHARE_READ: u32 = 1;
const FILE_SHARE_ALL: u32 = 7;
const OPEN_EXISTING: u32 = 3;
const FILE_ATTRIBUTE_NORMAL: u32 = 0x80;
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const FSCTL_SET_REPARSE_POINT: u32 = 0x0009_00a4;
const ERROR_FILE_NOT_FOUND: u32 = 2;
const DDD_RAW_TARGET_PATH: u32 = 1;
const DDD_REMOVE_DEFINITION: u32 = 2;
const DDD_EXACT_MATCH_ON_REMOVE: u32 = 4;
const DDD_NO_BROADCAST_SYSTEM: u32 = 8;
const TOKEN_QUERY: u32 = 0x0008;
const TOKEN_USER_CLASS: u32 = 1;
const WIN_LOCAL_SYSTEM_SID: i32 = 22;
const WIN_BUILTIN_ADMINISTRATORS_SID: i32 = 26;
const SECURITY_MAX_SID_SIZE: u32 = 68;

// Tag 0x42, data length 0, reserved 0, GUID db26d866-5321-4f43-977f-4591ca0bf0ee (mixed-endian).
const UNFAMILIAR_REPARSE_BUFFER: [u8; 24] = [
    0x42, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x66, 0xd8, 0x26, 0xdb, 0x21, 0x53, 0x43, 0x4f,
    0x97, 0x7f, 0x45, 0x91, 0xca, 0x0b, 0xf0, 0xee,
];

#[repr(C)]
struct TokenUserHeader {
    sid: Raw,
    attributes: u32,
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateFileW(
        name: *const u16,
        access: u32,
        share: u32,
        security: *const c_void,
        disposition: u32,
        flags: u32,
        template: Raw,
    ) -> Raw;
    fn CloseHandle(handle: Raw) -> i32;
    fn DeviceIoControl(
        device: Raw,
        code: u32,
        in_buffer: *const c_void,
        in_size: u32,
        out_buffer: *mut c_void,
        out_size: u32,
        returned: *mut u32,
        overlapped: *mut c_void,
    ) -> i32;
    fn DefineDosDeviceW(flags: u32, device_name: *const u16, target_path: *const u16) -> i32;
    fn QueryDosDeviceW(device_name: *const u16, target_path: *mut u16, max: u32) -> u32;
    fn GetShortPathNameW(long_path: *const u16, short_path: *mut u16, buffer_len: u32) -> u32;
    fn LoadLibraryW(file_name: *const u16) -> Raw;
    fn GetCurrentProcess() -> Raw;
    fn GetLastError() -> u32;
}

#[link(name = "advapi32")]
unsafe extern "system" {
    fn OpenProcessToken(process: Raw, access: u32, token: *mut Raw) -> i32;
    fn GetTokenInformation(
        token: Raw,
        class: u32,
        info: *mut c_void,
        length: u32,
        returned: *mut u32,
    ) -> i32;
    fn CreateWellKnownSid(
        sid_type: i32,
        domain_sid: Raw,
        sid: *mut c_void,
        sid_size: *mut u32,
    ) -> i32;
    fn EqualSid(first: Raw, second: Raw) -> i32;
    fn CheckTokenMembership(token: Raw, sid: Raw, is_member: *mut i32) -> i32;
}

struct OwnedHandle(Raw);

impl OwnedHandle {
    fn new(raw: Raw) -> Result<Self, u32> {
        if raw.is_null() || raw == INVALID_HANDLE_VALUE {
            Err(unsafe { GetLastError() })
        } else {
            Ok(Self(raw))
        }
    }

    fn raw(&self) -> Raw {
        self.0
    }
}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum DosDeviceOp {
    Add,
    Unmap,
}

#[derive(Debug, Eq, PartialEq)]
enum Command {
    SetReparse(OsString),
    DosDevice {
        op: DosDeviceOp,
        drive: String,
        target: OsString,
    },
    PendingDelete(OsString),
    ShortPath(OsString),
    LoadLibrary,
    HoldTempFile,
}

fn wide_os(value: &OsStr) -> Result<Vec<u16>, &'static str> {
    let mut units: Vec<u16> = value.encode_wide().collect();
    if units.contains(&0) {
        return Err("path contains interior NUL");
    }
    units.push(0);
    Ok(units)
}

fn wide_str(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(Some(0)).collect()
}

fn is_valid_drive(drive: &str) -> bool {
    let bytes = drive.as_bytes();
    bytes.len() == 2 && bytes[0].is_ascii_uppercase() && bytes[1] == b':'
}

fn parse_command(args: &[OsString]) -> Result<Command, &'static str> {
    let Some(subcommand) = args.get(1).and_then(|value| value.to_str()) else {
        return Err("missing subcommand");
    };
    match subcommand {
        "set-reparse" => {
            if args.len() != 3 || args[2].is_empty() {
                return Err("usage: set-reparse <path>");
            }
            Ok(Command::SetReparse(args[2].clone()))
        }
        "dos-device" => {
            if args.len() != 5 {
                return Err("usage: dos-device <add|remove> <drive> <target>");
            }
            let op = match args[2].to_str() {
                Some("add") => DosDeviceOp::Add,
                Some("remove") => DosDeviceOp::Unmap,
                _ => return Err("dos-device operation must be add or remove"),
            };
            let Some(drive) = args[3].to_str() else {
                return Err("dos-device drive must be ASCII");
            };
            if !is_valid_drive(drive) {
                return Err("dos-device drive must match ^[A-Z]:$");
            }
            if args[4].is_empty() {
                return Err("dos-device target must not be empty");
            }
            Ok(Command::DosDevice {
                op,
                drive: drive.to_string(),
                target: args[4].clone(),
            })
        }
        "pending-delete" => {
            if args.len() != 3 || args[2].is_empty() {
                return Err("usage: pending-delete <path>");
            }
            Ok(Command::PendingDelete(args[2].clone()))
        }
        "short-path" => {
            if args.len() != 3 || args[2].is_empty() {
                return Err("usage: short-path <path>");
            }
            Ok(Command::ShortPath(args[2].clone()))
        }
        "load-library" => {
            if args.len() != 2 {
                return Err("usage: load-library");
            }
            Ok(Command::LoadLibrary)
        }
        "hold-temp-file" => {
            if args.len() != 2 {
                return Err("usage: hold-temp-file");
            }
            Ok(Command::HoldTempFile)
        }
        _ => Err("unknown subcommand"),
    }
}

fn is_disposable_hosted_ci(github_actions: Option<&str>, runner_environment: Option<&str>) -> bool {
    github_actions.is_some_and(|value| value.eq_ignore_ascii_case("true"))
        && runner_environment.is_some_and(|value| value.eq_ignore_ascii_case("github-hosted"))
}

fn allow_dos_device_execution(
    elevated: bool,
    github_actions: Option<&str>,
    runner_environment: Option<&str>,
) -> bool {
    !elevated || is_disposable_hosted_ci(github_actions, runner_environment)
}

fn well_known_sid(sid_type: i32) -> Result<Vec<u8>, u32> {
    let mut size = SECURITY_MAX_SID_SIZE;
    let mut buffer = vec![0u8; size as usize];
    let ok = unsafe { CreateWellKnownSid(sid_type, null_mut(), buffer.as_mut_ptr().cast(), &mut size) };
    if ok == 0 {
        return Err(unsafe { GetLastError() });
    }
    buffer.truncate(size as usize);
    Ok(buffer)
}

fn is_local_system_token_user() -> Result<bool, u32> {
    let mut raw_token = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw_token) } == 0 {
        return Err(unsafe { GetLastError() });
    }
    let token = OwnedHandle::new(raw_token)?;
    let mut length = 0u32;
    unsafe {
        GetTokenInformation(token.raw(), TOKEN_USER_CLASS, null_mut(), 0, &mut length);
    }
    if length < std::mem::size_of::<TokenUserHeader>() as u32 {
        return Err(unsafe { GetLastError() });
    }
    let mut buffer = vec![0u64; (length as usize).div_ceil(8)];
    if unsafe {
        GetTokenInformation(
            token.raw(),
            TOKEN_USER_CLASS,
            buffer.as_mut_ptr().cast(),
            length,
            &mut length,
        )
    } == 0
    {
        return Err(unsafe { GetLastError() });
    }
    let header = unsafe { &*(buffer.as_ptr().cast::<TokenUserHeader>()) };
    if header.sid.is_null() {
        return Err(1);
    }
    let mut system_sid = well_known_sid(WIN_LOCAL_SYSTEM_SID)?;
    Ok(unsafe { EqualSid(header.sid, system_sid.as_mut_ptr().cast()) } != 0)
}

fn is_builtin_administrator() -> Result<bool, u32> {
    let mut admin_sid = well_known_sid(WIN_BUILTIN_ADMINISTRATORS_SID)?;
    let mut is_member = 0i32;
    if unsafe { CheckTokenMembership(null_mut(), admin_sid.as_mut_ptr().cast(), &mut is_member) } == 0 {
        return Err(unsafe { GetLastError() });
    }
    Ok(is_member != 0)
}

fn mark_delete_pending(handle: Raw) -> Result<(), u32> {
    const FILE_DISPOSITION_INFO: u32 = 4;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn SetFileInformationByHandle(
            file: Raw,
            class: u32,
            information: *const c_void,
            size: u32,
        ) -> i32;
    }
    let delete: u8 = 1;
    if unsafe {
        SetFileInformationByHandle(handle, FILE_DISPOSITION_INFO, (&delete as *const u8).cast(), 1)
    } == 0
    {
        return Err(unsafe { GetLastError() });
    }
    Ok(())
}

fn run_set_reparse(path: &OsStr) -> Result<(), String> {
    let wide = wide_os(path).map_err(str::to_string)?;
    let handle = OwnedHandle::new(unsafe {
        CreateFileW(
            wide.as_ptr(),
            GENERIC_WRITE,
            FILE_SHARE_ALL,
            null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            null_mut(),
        )
    })
    .map_err(|code| format!("CreateFileW failed (error {code})"))?;
    let mut returned = 0u32;
    let ok = unsafe {
        DeviceIoControl(
            handle.raw(),
            FSCTL_SET_REPARSE_POINT,
            UNFAMILIAR_REPARSE_BUFFER.as_ptr().cast(),
            UNFAMILIAR_REPARSE_BUFFER.len() as u32,
            null_mut(),
            0,
            &mut returned,
            null_mut(),
        )
    };
    if ok == 0 {
        return Err(format!("DeviceIoControl failed (error {})", unsafe { GetLastError() }));
    }
    Ok(())
}

fn run_dos_device(op: DosDeviceOp, drive: &str, target: &OsStr) -> Result<(), String> {
    let elevated = is_local_system_token_user()
        .map_err(|code| format!("Could not query process token user (error {code})"))?
        || is_builtin_administrator()
            .map_err(|code| format!("Could not check administrator membership (error {code})"))?;
    let github_actions = std::env::var("GITHUB_ACTIONS").ok();
    let runner_env = std::env::var("RUNNER_ENVIRONMENT").ok();
    if !allow_dos_device_execution(elevated, github_actions.as_deref(), runner_env.as_deref()) {
        return Err("DOS device fixtures require a non-elevated user".to_string());
    }

    let drive_wide = wide_str(drive);
    let mut raw_target: Vec<u16> = r"\??\".encode_utf16().collect();
    let target_wide = wide_os(target).map_err(str::to_string)?;
    raw_target.extend_from_slice(&target_wide);

    let mut flags = DDD_RAW_TARGET_PATH | DDD_NO_BROADCAST_SYSTEM;
    match op {
        DosDeviceOp::Add => {
            let mut buffer = vec![0u16; 1024];
            if unsafe { QueryDosDeviceW(drive_wide.as_ptr(), buffer.as_mut_ptr(), buffer.len() as u32) } != 0 {
                return Err(format!("Fixture drive is already in use: {drive}"));
            }
            if unsafe { GetLastError() } != ERROR_FILE_NOT_FOUND {
                return Err(format!("Could not verify fixture drive: {drive}"));
            }
        }
        DosDeviceOp::Unmap => {
            flags |= DDD_REMOVE_DEFINITION | DDD_EXACT_MATCH_ON_REMOVE;
        }
    }

    if unsafe { DefineDosDeviceW(flags, drive_wide.as_ptr(), raw_target.as_ptr()) } == 0 {
        let error = unsafe { GetLastError() };
        if op != DosDeviceOp::Unmap || error != ERROR_FILE_NOT_FOUND {
            return Err(format!("DefineDosDeviceW failed (error {error})"));
        }
    }
    Ok(())
}

fn run_pending_delete(path: &OsStr) -> Result<(), String> {
    let wide = wide_os(path).map_err(str::to_string)?;
    let handle = OwnedHandle::new(unsafe {
        CreateFileW(
            wide.as_ptr(),
            DELETE,
            FILE_SHARE_ALL,
            null(),
            OPEN_EXISTING,
            0,
            null_mut(),
        )
    })
    .map_err(|code| format!("CreateFileW failed (error {code})"))?;
    mark_delete_pending(handle.raw())
        .map_err(|code| format!("SetFileInformationByHandle failed (error {code})"))?;
    let mut stdout = io::stdout().lock();
    stdout
        .write_all(b"ready\n")
        .and_then(|()| stdout.flush())
        .map_err(|error| format!("stdout failed: {error}"))?;
    drop(stdout);
    let mut line = String::new();
    let _ = BufReader::new(io::stdin().lock()).read_line(&mut line);
    drop(handle);
    Ok(())
}

fn run_short_path(path: &OsStr) -> Result<(), String> {
    let wide = wide_os(path).map_err(str::to_string)?;
    let mut buffer = vec![0u16; 32_768];
    let size = unsafe { GetShortPathNameW(wide.as_ptr(), buffer.as_mut_ptr(), buffer.len() as u32) };
    if size == 0 || (size as usize) >= buffer.len() {
        return Err(format!("GetShortPathNameW failed (error {})", unsafe { GetLastError() }));
    }
    let text = String::from_utf16(&buffer[..size as usize])
        .map_err(|_| "GetShortPathNameW returned invalid UTF-16".to_string())?;
    let mut stdout = io::stdout().lock();
    writeln!(stdout, "{text}").map_err(|error| format!("stdout failed: {error}"))?;
    Ok(())
}

fn run_load_library() -> Result<(), (u8, String)> {
    let Some(dll) = std::env::var_os("EXAMPLE_DLL") else {
        return Err((2, "EXAMPLE_DLL is not set".to_string()));
    };
    if dll.is_empty() {
        return Err((2, "EXAMPLE_DLL is empty".to_string()));
    }
    let wide = wide_os(&dll).map_err(|msg| (2, msg.to_string()))?;
    let module = unsafe { LoadLibraryW(wide.as_ptr()) };
    if module.is_null() {
        return Err((1, format!("LoadLibraryW failed (error {})", unsafe { GetLastError() })));
    }
    let mut stdout = io::stdout().lock();
    stdout
        .write_all(b"ready\n")
        .and_then(|()| stdout.flush())
        .map_err(|error| (1, format!("stdout failed: {error}")))?;
    drop(stdout);
    let _ = io::copy(&mut io::stdin().lock(), &mut io::sink());
    Ok(())
}

fn run_hold_temp_file() -> Result<(), (u8, String)> {
    let Some(temp) = std::env::var_os("TEMP") else {
        return Err((2, "TEMP is not set".to_string()));
    };
    if temp.is_empty() {
        return Err((2, "TEMP is empty".to_string()));
    }
    let path = PathBuf::from(temp).join("held.log");
    let wide = wide_os(path.as_os_str()).map_err(|msg| (2, msg.to_string()))?;
    let handle = OwnedHandle::new(unsafe {
        CreateFileW(
            wide.as_ptr(),
            GENERIC_READ,
            FILE_SHARE_READ,
            null(),
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            null_mut(),
        )
    })
    .map_err(|code| (1, format!("CreateFileW failed (error {code})")))?;
    let mut stdout = io::stdout().lock();
    stdout
        .write_all(b"ready\n")
        .and_then(|()| stdout.flush())
        .map_err(|error| (1, format!("stdout failed: {error}")))?;
    drop(stdout);
    let mut line = String::new();
    let _ = BufReader::new(io::stdin().lock()).read_line(&mut line);
    drop(handle);
    Ok(())
}

fn main() -> ExitCode {
    let args: Vec<OsString> = std::env::args_os().collect();
    let command = match parse_command(&args) {
        Ok(command) => command,
        Err(message) => {
            eprintln!("{message}");
            return ExitCode::from(2);
        }
    };
    let result: Result<(), (u8, String)> = match command {
        Command::SetReparse(path) => run_set_reparse(&path).map_err(|msg| (1, msg)),
        Command::DosDevice { op, drive, target } => run_dos_device(op, &drive, &target).map_err(|msg| (1, msg)),
        Command::PendingDelete(path) => run_pending_delete(&path).map_err(|msg| (1, msg)),
        Command::ShortPath(path) => run_short_path(&path).map_err(|msg| (1, msg)),
        Command::LoadLibrary => run_load_library(),
        Command::HoldTempFile => run_hold_temp_file(),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err((code, message)) => {
            eprintln!("{message}");
            ExitCode::from(code)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn os_args(values: &[&str]) -> Vec<OsString> {
        values.iter().map(OsString::from).collect()
    }

    #[test]
    fn unfamiliar_reparse_buffer_matches_guid_byte_layout() {
        assert_eq!(UNFAMILIAR_REPARSE_BUFFER.len(), 24);
        assert_eq!(u32::from_le_bytes(UNFAMILIAR_REPARSE_BUFFER[0..4].try_into().unwrap()), 0x42);
        assert_eq!(u16::from_le_bytes(UNFAMILIAR_REPARSE_BUFFER[4..6].try_into().unwrap()), 0);
        assert_eq!(u16::from_le_bytes(UNFAMILIAR_REPARSE_BUFFER[6..8].try_into().unwrap()), 0);
        assert_eq!(u32::from_le_bytes(UNFAMILIAR_REPARSE_BUFFER[8..12].try_into().unwrap()), 0xdb26_d866);
        assert_eq!(u16::from_le_bytes(UNFAMILIAR_REPARSE_BUFFER[12..14].try_into().unwrap()), 0x5321);
        assert_eq!(u16::from_le_bytes(UNFAMILIAR_REPARSE_BUFFER[14..16].try_into().unwrap()), 0x4f43);
        assert_eq!(&UNFAMILIAR_REPARSE_BUFFER[16..24], &[0x97, 0x7f, 0x45, 0x91, 0xca, 0x0b, 0xf0, 0xee]);
    }

    #[test]
    fn dos_device_drive_validation_accepts_uppercase_only() {
        for valid in ["A:", "C:", "W:", "X:", "Y:", "Z:"] {
            assert!(is_valid_drive(valid), "expected valid drive {valid}");
        }
        for invalid in ["", "x:", "c:", "X", "X:\\", "XX:", "1:", ":X"] {
            assert!(!is_valid_drive(invalid), "expected invalid drive {invalid}");
        }
    }

    #[test]
    fn dos_device_elevation_gate_matches_baseline() {
        assert!(allow_dos_device_execution(false, None, None));
        assert!(allow_dos_device_execution(false, Some("false"), Some("self-hosted")));
        assert!(!allow_dos_device_execution(true, None, None));
        assert!(!allow_dos_device_execution(true, Some("true"), None));
        assert!(!allow_dos_device_execution(true, None, Some("github-hosted")));
        assert!(!allow_dos_device_execution(true, Some("true"), Some("self-hosted")));
        assert!(allow_dos_device_execution(true, Some("true"), Some("github-hosted")));
        assert!(allow_dos_device_execution(true, Some("TRUE"), Some("GitHub-Hosted")));
    }

    #[test]
    fn command_parser_enforces_closed_subcommands_and_arity() {
        assert_eq!(
            parse_command(&os_args(&["bin", "set-reparse", r"C:\a"])),
            Ok(Command::SetReparse(OsString::from(r"C:\a")))
        );
        assert_eq!(
            parse_command(&os_args(&["bin", "dos-device", "add", "X:", r"C:\dir"])),
            Ok(Command::DosDevice {
                op: DosDeviceOp::Add,
                drive: "X:".to_string(),
                target: OsString::from(r"C:\dir"),
            })
        );
        assert_eq!(
            parse_command(&os_args(&["bin", "dos-device", "remove", "Z:", r"C:\dir"])),
            Ok(Command::DosDevice {
                op: DosDeviceOp::Unmap,
                drive: "Z:".to_string(),
                target: OsString::from(r"C:\dir"),
            })
        );
        assert_eq!(
            parse_command(&os_args(&["bin", "pending-delete", r"C:\a"])),
            Ok(Command::PendingDelete(OsString::from(r"C:\a")))
        );
        assert_eq!(
            parse_command(&os_args(&["bin", "short-path", r"C:\a"])),
            Ok(Command::ShortPath(OsString::from(r"C:\a")))
        );
        assert_eq!(parse_command(&os_args(&["bin", "load-library"])), Ok(Command::LoadLibrary));
        assert_eq!(parse_command(&os_args(&["bin", "hold-temp-file"])), Ok(Command::HoldTempFile));

        for invalid in [
            &["bin"][..],
            &["bin", "unknown"][..],
            &["bin", "set-reparse"][..],
            &["bin", "set-reparse", r"C:\a", "extra"][..],
            &["bin", "dos-device", "add", "x:", r"C:\dir"][..],
            &["bin", "dos-device", "query", "X:", r"C:\dir"][..],
            &["bin", "dos-device", "add", "X:", ""][..],
            &["bin", "pending-delete"][..],
            &["bin", "pending-delete", ""][..],
            &["bin", "short-path"][..],
            &["bin", "short-path", r"C:\a", "extra"][..],
            &["bin", "load-library", "extra"][..],
            &["bin", "hold-temp-file", "extra"][..],
        ] {
            assert!(parse_command(&os_args(invalid)).is_err(), "expected error for {invalid:?}");
        }
    }
}
