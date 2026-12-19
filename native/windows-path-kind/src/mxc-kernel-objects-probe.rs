#![cfg(windows)]

use std::ffi::{c_char, c_void};
use std::io::{self, BufRead, BufReader, Write};
use std::mem::{size_of, transmute};
use std::process::ExitCode;
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

type Raw = *mut c_void;

const INVALID_HANDLE_VALUE: Raw = -1_isize as Raw;
const GENERIC_READ: u32 = 0x8000_0000;
const GENERIC_WRITE: u32 = 0x4000_0000;
const OPEN_EXISTING: u32 = 3;
const PIPE_ACCESS_DUPLEX: u32 = 3;
const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;
const PIPE_TYPE_BYTE: u32 = 0;
const PIPE_READMODE_BYTE: u32 = 0;
const PIPE_WAIT: u32 = 0;
const SECURITY_SQOS_PRESENT: u32 = 0x0010_0000;
const SECURITY_IDENTIFICATION: u32 = 0x0001_0000;
const PAGE_READWRITE: u32 = 0x04;
const FILE_MAP_READ: u32 = 0x0004;
const SECTION_SIZE_BYTES: u32 = 4 * 1024;
const OBJ_CASE_INSENSITIVE: u32 = 0x40;
const SECURITY_IMPERSONATION_IDENTIFICATION: i32 = 1;
const ALPC_MAX_MESSAGE_LENGTH: usize = 512;
const LPC_CONNECTION_REQUEST: u16 = 10;
const STATUS_TIMEOUT: i32 = 0x102;
const ERROR_FILE_NOT_FOUND: u32 = 2;
const ERROR_ALREADY_EXISTS: u32 = 183;
const ERROR_PIPE_BUSY: u32 = 231;
const ERROR_PIPE_CONNECTED: u32 = 535;
const ERROR_IO_PENDING: u32 = 997;
const WAIT_OBJECT_0: u32 = 0;
const INFINITE: u32 = 0xffff_ffff;
const TOKEN_QUERY: u32 = 0x0008;
const TOKEN_USER_CLASS: u32 = 1;
const HKEY_LOCAL_MACHINE: Raw = 0x8000_0002_usize as Raw;
const KEY_READ: u32 = 0x0002_0019;

#[repr(C)]
struct UnicodeString {
    length: u16,
    maximum_length: u16,
    buffer: *const u16,
}

#[repr(C)]
struct ObjectAttributes {
    length: u32,
    root_directory: Raw,
    object_name: *const UnicodeString,
    attributes: u32,
    security_descriptor: Raw,
    security_quality_of_service: Raw,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct SecurityQualityOfService {
    length: u32,
    impersonation_level: i32,
    context_tracking_mode: u8,
    effective_only: u8,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct AlpcPortAttributes {
    flags: u32,
    security_qos: SecurityQualityOfService,
    max_message_length: usize,
    memory_bandwidth: usize,
    max_pool_usage: usize,
    max_section_size: usize,
    max_view_size: usize,
    max_total_section_size: usize,
    dup_object_types: u32,
    reserved: u32,
}

#[repr(C)]
struct Overlapped {
    internal: usize,
    internal_high: usize,
    offset: u32,
    offset_high: u32,
    event: Raw,
}

#[repr(C)]
struct TokenUserHeader {
    sid: Raw,
    attributes: u32,
}

type NtAlpcCreatePortFn = unsafe extern "system" fn(
    port: *mut Raw,
    attributes: *const ObjectAttributes,
    port_attributes: *mut AlpcPortAttributes,
) -> i32;

type NtAlpcConnectPortFn = unsafe extern "system" fn(
    port: *mut Raw,
    port_name: *const UnicodeString,
    attributes: *const ObjectAttributes,
    port_attributes: *mut AlpcPortAttributes,
    flags: u32,
    required_server_sid: Raw,
    connection_message: Raw,
    buffer_length: *mut usize,
    out_message_attributes: Raw,
    in_message_attributes: Raw,
    timeout: *const i64,
) -> i32;

type NtAlpcSendWaitReceivePortFn = unsafe extern "system" fn(
    port: Raw,
    flags: u32,
    send_message: Raw,
    send_message_attributes: Raw,
    receive_message: Raw,
    buffer_length: *mut usize,
    receive_message_attributes: Raw,
    timeout: *const i64,
) -> i32;

type NtAlpcAcceptConnectPortFn = unsafe extern "system" fn(
    port: *mut Raw,
    connection_port: Raw,
    flags: u32,
    object_attributes: *const ObjectAttributes,
    port_attributes: *mut AlpcPortAttributes,
    port_context: Raw,
    connection_request: Raw,
    connection_message_attributes: Raw,
    accept_connection: u8,
) -> i32;

struct AlpcApi {
    create_port: NtAlpcCreatePortFn,
    connect_port: NtAlpcConnectPortFn,
    send_wait_receive_port: NtAlpcSendWaitReceivePortFn,
    accept_connect_port: NtAlpcAcceptConnectPortFn,
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateNamedPipeW(
        name: *const u16,
        open_mode: u32,
        pipe_mode: u32,
        max_instances: u32,
        out_buffer_size: u32,
        in_buffer_size: u32,
        default_timeout: u32,
        security_attributes: *const c_void,
    ) -> Raw;
    fn ConnectNamedPipe(named_pipe: Raw, overlapped: *mut Overlapped) -> i32;
    fn DisconnectNamedPipe(named_pipe: Raw) -> i32;
    fn WaitNamedPipeW(name: *const u16, timeout: u32) -> i32;
    fn CreateEventW(
        security: *const c_void,
        manual_reset: i32,
        initial_state: i32,
        name: *const u16,
    ) -> Raw;
    fn ResetEvent(event: Raw) -> i32;
    fn SetEvent(event: Raw) -> i32;
    fn WaitForMultipleObjects(
        count: u32,
        handles: *const Raw,
        wait_all: i32,
        milliseconds: u32,
    ) -> u32;
    fn GetOverlappedResult(
        file: Raw,
        overlapped: *const Overlapped,
        transferred: *mut u32,
        wait: i32,
    ) -> i32;
    fn CancelIoEx(file: Raw, overlapped: *const Overlapped) -> i32;
    fn CreateFileW(
        name: *const u16,
        access: u32,
        share: u32,
        security: *const c_void,
        disposition: u32,
        flags: u32,
        template: Raw,
    ) -> Raw;
    fn CreateFileMappingW(
        file: Raw,
        attributes: *const c_void,
        protect: u32,
        max_size_high: u32,
        max_size_low: u32,
        name: *const u16,
    ) -> Raw;
    fn OpenFileMappingW(desired_access: u32, inherit_handle: i32, name: *const u16) -> Raw;
    fn CloseHandle(handle: Raw) -> i32;
    fn GetModuleHandleW(module_name: *const u16) -> Raw;
    fn GetProcAddress(module: Raw, proc_name: *const c_char) -> Raw;
    fn GetCurrentProcess() -> Raw;
    fn GetLastError() -> u32;
    fn LocalFree(mem: Raw) -> Raw;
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
    fn ConvertSidToStringSidW(sid: Raw, string_sid: *mut *mut u16) -> i32;
    fn RegOpenKeyExW(
        key: Raw,
        sub_key: *const u16,
        options: u32,
        sam_desired: u32,
        result: *mut Raw,
    ) -> u32;
    fn RegQueryValueExW(
        key: Raw,
        value_name: *const u16,
        reserved: *mut u32,
        value_type: *mut u32,
        data: *mut u8,
        data_len: *mut u32,
    ) -> u32;
    fn RegCloseKey(key: Raw) -> u32;
}

struct SendHandle(Raw);

// Windows kernel handles are process-global values safe to pass across threads.
unsafe impl Send for SendHandle {}

impl SendHandle {
    fn into_raw(self) -> Raw {
        self.0
    }
}

struct OwnedHandle(Raw);

impl OwnedHandle {
    fn from_non_null(raw: Raw) -> Result<Self, u32> {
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
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

struct OwnedRegKey(Raw);

impl Drop for OwnedRegKey {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                RegCloseKey(self.0);
            }
        }
    }
}

fn wide_str(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(Some(0)).collect()
}

fn make_unicode_string(wide_with_nul: &[u16]) -> UnicodeString {
    let char_units = wide_with_nul.len().saturating_sub(1);
    UnicodeString {
        length: (char_units * 2) as u16,
        maximum_length: (wide_with_nul.len() * 2) as u16,
        buffer: wide_with_nul.as_ptr(),
    }
}

fn default_port_attributes() -> AlpcPortAttributes {
    AlpcPortAttributes {
        flags: 0,
        security_qos: SecurityQualityOfService {
            length: size_of::<SecurityQualityOfService>() as u32,
            impersonation_level: SECURITY_IMPERSONATION_IDENTIFICATION,
            context_tracking_mode: 0,
            effective_only: 0,
        },
        max_message_length: ALPC_MAX_MESSAGE_LENGTH,
        memory_bandwidth: 0,
        max_pool_usage: 0,
        max_section_size: 0,
        max_view_size: 0,
        max_total_section_size: 0,
        dup_object_types: 0,
        reserved: 0,
    }
}

fn resolve_alpc_api() -> Result<AlpcApi, String> {
    let module_name = wide_str("ntdll.dll");
    let ntdll = unsafe { GetModuleHandleW(module_name.as_ptr()) };
    if ntdll.is_null() {
        return Err("GetModuleHandleW(ntdll.dll) failed".to_string());
    }
    let create_raw = unsafe { GetProcAddress(ntdll, c"NtAlpcCreatePort".as_ptr()) };
    let connect_raw = unsafe { GetProcAddress(ntdll, c"NtAlpcConnectPort".as_ptr()) };
    let send_wait_raw = unsafe { GetProcAddress(ntdll, c"NtAlpcSendWaitReceivePort".as_ptr()) };
    let accept_raw = unsafe { GetProcAddress(ntdll, c"NtAlpcAcceptConnectPort".as_ptr()) };
    if create_raw.is_null()
        || connect_raw.is_null()
        || send_wait_raw.is_null()
        || accept_raw.is_null()
    {
        return Err("Failed to resolve NtAlpc* exports from ntdll.dll".to_string());
    }
    Ok(AlpcApi {
        create_port: unsafe { transmute::<Raw, NtAlpcCreatePortFn>(create_raw) },
        connect_port: unsafe { transmute::<Raw, NtAlpcConnectPortFn>(connect_raw) },
        send_wait_receive_port: unsafe {
            transmute::<Raw, NtAlpcSendWaitReceivePortFn>(send_wait_raw)
        },
        accept_connect_port: unsafe { transmute::<Raw, NtAlpcAcceptConnectPortFn>(accept_raw) },
    })
}

fn format_status(status: i32) -> String {
    format!("0x{:08X}", status as u32)
}

fn format_win32_error(error: u32) -> String {
    format!("unknown:Win32Error:0x{error:08X}")
}

fn escape_json(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\r' | '\n' => out.push(' '),
            other => out.push(other),
        }
    }
    out
}

fn is_valid_probe_id(id: &str) -> bool {
    id.strip_prefix("ave-mxc-probe-").is_some_and(|suffix| {
        !suffix.is_empty()
            && suffix
                .bytes()
                .all(|byte| matches!(byte, b'a'..=b'f' | b'0'..=b'9' | b'-'))
    })
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Mode {
    Serve,
    Read,
}

#[derive(Debug, Eq, PartialEq)]
struct Config {
    mode: Mode,
    id: String,
    wait_ms: i32,
}

fn parse_args(args: &[String]) -> Result<Config, &'static str> {
    if args.len() != 4 {
        return Err("usage: <serve|read> <id> <waitMs>");
    }
    let mode = match args[1].as_str() {
        "serve" => Mode::Serve,
        "read" => Mode::Read,
        _ => return Err("mode must be serve or read"),
    };
    if !is_valid_probe_id(&args[2]) {
        return Err("invalid probe id");
    }
    let wait_ms = args[3].parse::<i32>().map_err(|_| "invalid waitMs")?;
    if wait_ms < 0 {
        return Err("waitMs must be non-negative");
    }
    Ok(Config {
        mode,
        id: args[2].clone(),
        wait_ms,
    })
}

fn current_user_sid() -> Result<String, String> {
    let mut raw_token = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw_token) } == 0 {
        return Err(format!("OpenProcessToken failed (error {})", unsafe { GetLastError() }));
    }
    let token = OwnedHandle::from_non_null(raw_token)
        .map_err(|code| format!("OpenProcessToken returned invalid handle (error {code})"))?;
    let mut length = 0u32;
    unsafe {
        GetTokenInformation(token.raw(), TOKEN_USER_CLASS, null_mut(), 0, &mut length);
    }
    if length < size_of::<TokenUserHeader>() as u32 {
        return Err(format!("GetTokenInformation sizing failed (error {})", unsafe {
            GetLastError()
        }));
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
        return Err(format!("GetTokenInformation failed (error {})", unsafe {
            GetLastError()
        }));
    }
    let header = unsafe { &*(buffer.as_ptr().cast::<TokenUserHeader>()) };
    if header.sid.is_null() {
        return Err("TokenUser SID was null".to_string());
    }
    let mut wide_ptr: *mut u16 = null_mut();
    if unsafe { ConvertSidToStringSidW(header.sid, &mut wide_ptr) } == 0 || wide_ptr.is_null() {
        return Err(format!("ConvertSidToStringSidW failed (error {})", unsafe {
            GetLastError()
        }));
    }
    let sid = unsafe {
        let mut count = 0usize;
        while *wide_ptr.add(count) != 0 {
            count += 1;
        }
        let slice = std::slice::from_raw_parts(wide_ptr, count);
        let text = String::from_utf16_lossy(slice);
        LocalFree(wide_ptr.cast());
        text
    };
    Ok(sid)
}

trait RegistryReader {
    fn read_current_build_number(&self) -> String;
}

struct Win32RegistryReader;

impl RegistryReader for Win32RegistryReader {
    fn read_current_build_number(&self) -> String {
        let sub_key = wide_str(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion");
        let value_name = wide_str("CurrentBuildNumber");
        let mut raw_key = null_mut();
        let open_status =
            unsafe { RegOpenKeyExW(HKEY_LOCAL_MACHINE, sub_key.as_ptr(), 0, KEY_READ, &mut raw_key) };
        if open_status == ERROR_FILE_NOT_FOUND {
            return "unreachable".to_string();
        }
        if open_status != 0 {
            return format_win32_error(open_status);
        }
        let key = OwnedRegKey(raw_key);
        let mut size = 0u32;
        let query_status = unsafe {
            RegQueryValueExW(
                key.0,
                value_name.as_ptr(),
                null_mut(),
                null_mut(),
                null_mut(),
                &mut size,
            )
        };
        if query_status == 0 {
            "reachable".to_string()
        } else if query_status == ERROR_FILE_NOT_FOUND {
            "unreachable".to_string()
        } else {
            format_win32_error(query_status)
        }
    }
}

fn create_alpc_port(api: &AlpcApi, name: &str) -> (Raw, i32) {
    let wide = wide_str(name);
    let unicode = make_unicode_string(&wide);
    let attrs = ObjectAttributes {
        length: size_of::<ObjectAttributes>() as u32,
        root_directory: null_mut(),
        object_name: &unicode,
        attributes: OBJ_CASE_INSENSITIVE,
        security_descriptor: null_mut(),
        security_quality_of_service: null_mut(),
    };
    let mut port_attrs = default_port_attributes();
    let mut port = null_mut();
    let status = unsafe { (api.create_port)(&mut port, &attrs, &mut port_attrs) };
    (port, status)
}

fn connect_alpc_port(api: &AlpcApi, name: &str, wait_ticks: i64) -> String {
    let wide = wide_str(name);
    let unicode = make_unicode_string(&wide);
    let mut port_attrs = default_port_attributes();
    let mut port = null_mut();
    let mut msg_size = 0usize;
    let timeout = -wait_ticks;
    let status = unsafe {
        (api.connect_port)(
            &mut port,
            &unicode,
            null(),
            &mut port_attrs,
            0,
            null_mut(),
            null_mut(),
            &mut msg_size,
            null_mut(),
            null_mut(),
            &timeout,
        )
    };
    if !port.is_null() {
        unsafe {
            CloseHandle(port);
        }
    }
    if status == 0 {
        "reachable".to_string()
    } else {
        format!("unknown:{}", format_status(status))
    }
}

fn probe_pipe_read(id: &str, wait_ms: i32) -> String {
    let pipe_path = wide_str(&format!(r"\\.\pipe\{id}"));
    let deadline = Instant::now() + Duration::from_millis(wait_ms as u64);
    loop {
        let handle = unsafe {
            CreateFileW(
                pipe_path.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                null(),
                OPEN_EXISTING,
                SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                null_mut(),
            )
        };
        if !handle.is_null() && handle != INVALID_HANDLE_VALUE {
            unsafe {
                CloseHandle(handle);
            }
            return "reachable".to_string();
        }
        let error = unsafe { GetLastError() };
        if error == ERROR_PIPE_BUSY {
            let now = Instant::now();
            if now >= deadline {
                return "unknown:Timeout:0x00000102".to_string();
            }
            let remaining_ms = deadline.duration_since(now).as_millis().clamp(1, u32::MAX as u128) as u32;
            unsafe {
                WaitNamedPipeW(pipe_path.as_ptr(), remaining_ms);
            }
            continue;
        }
        if error == ERROR_FILE_NOT_FOUND {
            let now = Instant::now();
            if now >= deadline {
                return "unknown:Timeout:0x00000102".to_string();
            }
            let pause = deadline.duration_since(now).min(Duration::from_millis(10));
            thread::sleep(pause);
            continue;
        }
        return format_win32_error(error);
    }
}

fn probe_section_read(id: &str) -> String {
    let section_name = wide_str(&format!(r"Local\{id}"));
    let handle = unsafe { OpenFileMappingW(FILE_MAP_READ, 0, section_name.as_ptr()) };
    if !handle.is_null() {
        unsafe {
            CloseHandle(handle);
        }
        "reachable".to_string()
    } else {
        format_win32_error(unsafe { GetLastError() })
    }
}

struct ServerGuard {
    pipe_handle: OwnedHandle,
    _section_handle: OwnedHandle,
    shutdown_event: OwnedHandle,
    pipe_thread: Option<thread::JoinHandle<()>>,
    alpc_stop: Arc<AtomicBool>,
    alpc_port: Raw,
    alpc_connections: Arc<Mutex<Vec<SendHandle>>>,
    alpc_thread: Option<thread::JoinHandle<()>>,
    ready_json: String,
}

impl ServerGuard {
    fn start(id: &str, wait_ms: i32) -> Result<Self, String> {
        let api = resolve_alpc_api()?;
        let user_sid = current_user_sid()?;
        let pipe_name = wide_str(&format!(r"\\.\pipe\{id}"));
        let pipe_raw = unsafe {
            CreateNamedPipeW(
                pipe_name.as_ptr(),
                PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                1,
                0,
                0,
                0,
                null(),
            )
        };
        let pipe_handle = OwnedHandle::from_non_null(pipe_raw)
            .map_err(|code| format!("CreateNamedPipeW failed (error {code})"))?;

        let section_name = wide_str(&format!(r"Local\{id}"));
        let section_raw = unsafe {
            CreateFileMappingW(
                INVALID_HANDLE_VALUE,
                null(),
                PAGE_READWRITE,
                0,
                SECTION_SIZE_BYTES,
                section_name.as_ptr(),
            )
        };
        let create_err = unsafe { GetLastError() };
        let section_handle = OwnedHandle::from_non_null(section_raw)
            .map_err(|code| format!("CreateFileMappingW failed (error {code})"))?;
        if create_err == ERROR_ALREADY_EXISTS {
            return Err(format!("Section Local\\{id} already exists"));
        }

        let shutdown_raw = unsafe { CreateEventW(null(), 1, 0, null()) };
        let shutdown_event = OwnedHandle::from_non_null(shutdown_raw)
            .map_err(|code| format!("CreateEventW failed (error {code})"))?;

        let pipe_for_thread = SendHandle(pipe_handle.raw());
        let shutdown_for_thread = SendHandle(shutdown_event.raw());
        let pipe_thread = thread::spawn(move || {
            let pipe_raw = pipe_for_thread.into_raw();
            let shutdown_raw = shutdown_for_thread.into_raw();
            let io_raw = unsafe { CreateEventW(null(), 1, 0, null()) };
            let Ok(io_event) = OwnedHandle::from_non_null(io_raw) else {
                return;
            };
            let handles = [io_event.raw(), shutdown_raw];
            loop {
                unsafe {
                    ResetEvent(io_event.raw());
                }
                let mut overlapped = Overlapped {
                    internal: 0,
                    internal_high: 0,
                    offset: 0,
                    offset_high: 0,
                    event: io_event.raw(),
                };
                let ok = unsafe { ConnectNamedPipe(pipe_raw, &mut overlapped) };
                let connected = if ok != 0 {
                    true
                } else {
                    match unsafe { GetLastError() } {
                        ERROR_PIPE_CONNECTED => true,
                        ERROR_IO_PENDING => {
                            let waited = unsafe {
                                WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE)
                            };
                            if waited == WAIT_OBJECT_0 {
                                let mut transferred = 0u32;
                                unsafe {
                                    GetOverlappedResult(
                                        pipe_raw,
                                        &overlapped,
                                        &mut transferred,
                                        0,
                                    ) != 0
                                }
                            } else {
                                unsafe {
                                    CancelIoEx(pipe_raw, &overlapped);
                                }
                                let mut transferred = 0u32;
                                unsafe {
                                    GetOverlappedResult(
                                        pipe_raw,
                                        &overlapped,
                                        &mut transferred,
                                        1,
                                    );
                                }
                                break;
                            }
                        }
                        _ => break,
                    }
                };
                if connected {
                    unsafe {
                        DisconnectNamedPipe(pipe_raw);
                    }
                } else {
                    break;
                }
            }
        });

        let alpc_name = format!(r"\RPC Control\{id}");
        let (alpc_port, alpc_status) = create_alpc_port(&api, &alpc_name);
        let alpc_stop = Arc::new(AtomicBool::new(false));
        let alpc_connections = Arc::new(Mutex::new(Vec::<SendHandle>::new()));
        let alpc_thread = if alpc_status == 0 && !alpc_port.is_null() {
            let port_send = SendHandle(alpc_port);
            let stop_flag = Arc::clone(&alpc_stop);
            let connections = Arc::clone(&alpc_connections);
            let wait_ticks = i64::from(wait_ms) * 10_000;
            let slice_ticks = if wait_ticks <= 0 {
                50 * 10_000
            } else {
                wait_ticks.min(50 * 10_000)
            };
            Some(thread::spawn(move || {
                let port_raw = port_send.into_raw();
                let mut buffer = [0u64; 128];
                while !stop_flag.load(Ordering::Acquire) {
                    let mut size = buffer.len() * size_of::<u64>();
                    let timeout = -slice_ticks;
                    let status = unsafe {
                        (api.send_wait_receive_port)(
                            port_raw,
                            0,
                            null_mut(),
                            null_mut(),
                            buffer.as_mut_ptr().cast(),
                            &mut size,
                            null_mut(),
                            &timeout,
                        )
                    };
                    if status == STATUS_TIMEOUT {
                        continue;
                    }
                    if status != 0 {
                        break;
                    }
                    let msg_type =
                        unsafe { *(buffer.as_ptr().cast::<u8>().add(4).cast::<u16>()) } & 0x00ff;
                    if msg_type != LPC_CONNECTION_REQUEST {
                        continue;
                    }
                    let mut port_attrs = default_port_attributes();
                    let mut connection = null_mut();
                    let accepted = unsafe {
                        (api.accept_connect_port)(
                            &mut connection,
                            port_raw,
                            0,
                            null(),
                            &mut port_attrs,
                            null_mut(),
                            buffer.as_mut_ptr().cast(),
                            null_mut(),
                            1,
                        )
                    };
                    if accepted == 0 && !connection.is_null() {
                        if let Ok(mut guard) = connections.lock() {
                            guard.push(SendHandle(connection));
                        } else {
                            unsafe {
                                CloseHandle(connection);
                            }
                        }
                    }
                }
            }))
        } else {
            None
        };

        let ready_json = format!(
            "{{\"ready\":true,\"alpcCreate\":\"{}\",\"userSid\":\"{}\"}}",
            format_status(alpc_status),
            escape_json(&user_sid),
        );

        Ok(Self {
            pipe_handle,
            _section_handle: section_handle,
            shutdown_event,
            pipe_thread: Some(pipe_thread),
            alpc_stop,
            alpc_port,
            alpc_connections,
            alpc_thread,
            ready_json,
        })
    }

    fn shutdown(&mut self) {
        // Join before closing: the receive loop wakes within its 50 ms slice,
        // so the port handle is never closed while the thread may still use it.
        self.alpc_stop.store(true, Ordering::Release);
        if let Some(handle) = self.alpc_thread.take() {
            let _ = handle.join();
        }
        if !self.alpc_port.is_null() {
            unsafe {
                CloseHandle(self.alpc_port);
            }
            self.alpc_port = null_mut();
        }
        if let Ok(mut guard) = self.alpc_connections.lock() {
            for conn in guard.drain(..) {
                unsafe {
                    CloseHandle(conn.0);
                }
            }
        }
        unsafe {
            SetEvent(self.shutdown_event.raw());
        }
        if let Some(handle) = self.pipe_thread.take() {
            let _ = handle.join();
        }
        let _ = &self.pipe_handle;
    }
}

impl Drop for ServerGuard {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn read_probe_json(id: &str, wait_ms: i32, registry: &dyn RegistryReader) -> Result<String, String> {
    let api = resolve_alpc_api()?;
    let user_sid = current_user_sid()?;
    let pipe_result = probe_pipe_read(id, wait_ms);
    let section_result = probe_section_read(id);
    let alpc_name = format!(r"\RPC Control\{id}");
    let alpc_result = connect_alpc_port(&api, &alpc_name, i64::from(wait_ms) * 10_000);
    let registry_result = registry.read_current_build_number();
    Ok(format!(
        "{{\"pipe\":\"{}\",\"section\":\"{}\",\"alpc\":\"{}\",\"registryRead\":\"{}\",\"registryWrite\":\"unmeasured-read-only-probe\",\"userSid\":\"{}\"}}",
        escape_json(&pipe_result),
        escape_json(&section_result),
        escape_json(&alpc_result),
        escape_json(&registry_result),
        escape_json(&user_sid),
    ))
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    let config = match parse_args(&args) {
        Ok(config) => config,
        Err(message) => {
            eprintln!("{message}");
            return ExitCode::from(2);
        }
    };
    match config.mode {
        Mode::Serve => {
            let mut server = match ServerGuard::start(&config.id, config.wait_ms) {
                Ok(server) => server,
                Err(message) => {
                    eprintln!("{message}");
                    return ExitCode::from(1);
                }
            };
            {
                let mut stdout = io::stdout().lock();
                if writeln!(stdout, "{}", server.ready_json).is_err() || stdout.flush().is_err() {
                    return ExitCode::from(1);
                }
            }
            let mut line = String::new();
            let _ = BufReader::new(io::stdin().lock()).read_line(&mut line);
            server.shutdown();
            ExitCode::SUCCESS
        }
        Mode::Read => match read_probe_json(&config.id, config.wait_ms, &Win32RegistryReader) {
            Ok(json) => {
                let mut stdout = io::stdout().lock();
                if writeln!(stdout, "{json}").is_err() {
                    return ExitCode::from(1);
                }
                ExitCode::SUCCESS
            }
            Err(message) => {
                eprintln!("{message}");
                ExitCode::from(1)
            }
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::mem::offset_of;

    struct StubRegistryReader(&'static str);

    impl RegistryReader for StubRegistryReader {
        fn read_current_build_number(&self) -> String {
            self.0.to_string()
        }
    }

    #[test]
    fn alpc_struct_layouts_match_windows_abi() {
        assert_eq!(size_of::<UnicodeString>(), 16);
        assert_eq!(offset_of!(UnicodeString, length), 0);
        assert_eq!(offset_of!(UnicodeString, maximum_length), 2);
        assert_eq!(offset_of!(UnicodeString, buffer), 8);

        assert_eq!(size_of::<ObjectAttributes>(), 48);
        assert_eq!(offset_of!(ObjectAttributes, length), 0);
        assert_eq!(offset_of!(ObjectAttributes, root_directory), 8);
        assert_eq!(offset_of!(ObjectAttributes, object_name), 16);
        assert_eq!(offset_of!(ObjectAttributes, attributes), 24);
        assert_eq!(offset_of!(ObjectAttributes, security_descriptor), 32);
        assert_eq!(offset_of!(ObjectAttributes, security_quality_of_service), 40);

        assert_eq!(size_of::<SecurityQualityOfService>(), 12);
        assert_eq!(offset_of!(SecurityQualityOfService, length), 0);
        assert_eq!(offset_of!(SecurityQualityOfService, impersonation_level), 4);
        assert_eq!(offset_of!(SecurityQualityOfService, context_tracking_mode), 8);
        assert_eq!(offset_of!(SecurityQualityOfService, effective_only), 9);

        assert_eq!(size_of::<AlpcPortAttributes>(), 72);
        assert_eq!(offset_of!(AlpcPortAttributes, flags), 0);
        assert_eq!(offset_of!(AlpcPortAttributes, security_qos), 4);
        assert_eq!(offset_of!(AlpcPortAttributes, max_message_length), 16);
        assert_eq!(offset_of!(AlpcPortAttributes, memory_bandwidth), 24);
        assert_eq!(offset_of!(AlpcPortAttributes, max_pool_usage), 32);
        assert_eq!(offset_of!(AlpcPortAttributes, max_section_size), 40);
        assert_eq!(offset_of!(AlpcPortAttributes, max_view_size), 48);
        assert_eq!(offset_of!(AlpcPortAttributes, max_total_section_size), 56);
        assert_eq!(offset_of!(AlpcPortAttributes, dup_object_types), 64);
        assert_eq!(offset_of!(AlpcPortAttributes, reserved), 68);
    }

    #[test]
    fn probe_id_and_argument_validation_fail_closed() {
        assert!(is_valid_probe_id("ave-mxc-probe-0123456789abcdef-deadbeef"));
        for invalid in [
            "",
            "ave-mxc-probe-",
            "ave-mxc-probe-UPPER",
            "ave-mxc-probe-g",
            "ave-mxc-control-1234",
            r"ave-mxc-probe-1234\..\foo",
        ] {
            assert!(!is_valid_probe_id(invalid), "expected invalid id {invalid}");
        }

        let str_args = |items: &[&str]| items.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(
            parse_args(&str_args(&["bin", "serve", "ave-mxc-probe-abc0", "250"])),
            Ok(Config {
                mode: Mode::Serve,
                id: "ave-mxc-probe-abc0".to_string(),
                wait_ms: 250,
            })
        );
        for invalid in [
            &["bin"][..],
            &["bin", "serve", "ave-mxc-probe-abc0"][..],
            &["bin", "other", "ave-mxc-probe-abc0", "100"][..],
            &["bin", "read", "ave-mxc-other", "100"][..],
            &["bin", "read", "ave-mxc-probe-abc0", "-1"][..],
            &["bin", "read", "ave-mxc-probe-abc0", "notanumber"][..],
        ] {
            assert!(parse_args(&str_args(invalid)).is_err(), "expected error for {invalid:?}");
        }
    }

    #[test]
    fn json_escaping_and_status_formatting_match_contract() {
        assert_eq!(format_status(0), "0x00000000");
        assert_eq!(format_status(0x102), "0x00000102");
        assert_eq!(format_status(-1073741790), "0xC0000022");
        assert_eq!(escape_json("a\\b\"c\r\nd"), "a\\\\b\\\"c  d");
    }

    #[test]
    fn serve_and_read_round_trip_without_real_registry() {
        let pid = std::process::id();
        let id = format!("ave-mxc-probe-{pid:x}-01");
        let mut server = ServerGuard::start(&id, 500).expect("server should start");
        assert!(server.ready_json.contains("\"ready\":true"));
        assert!(server.ready_json.contains("\"alpcCreate\":\"0x00000000\""));
        assert!(server.ready_json.contains("\"userSid\":\"S-1-"));

        // First read with reachable stubbed registry.
        let first = read_probe_json(&id, 500, &StubRegistryReader("reachable")).expect("read 1");
        assert!(first.contains("\"pipe\":\"reachable\""), "{first}");
        assert!(first.contains("\"section\":\"reachable\""), "{first}");
        assert!(first.contains("\"alpc\":\"reachable\""), "{first}");
        assert!(first.contains("\"registryRead\":\"reachable\""), "{first}");
        assert!(first.contains("\"registryWrite\":\"unmeasured-read-only-probe\""), "{first}");
        assert!(first.contains("\"userSid\":\"S-1-"), "{first}");

        // Second sequential read verifies pipe disconnect/reconnect loop and missing-key -> unreachable.
        let second =
            read_probe_json(&id, 500, &StubRegistryReader("unreachable")).expect("read 2");
        assert!(second.contains("\"pipe\":\"reachable\""), "{second}");
        assert!(second.contains("\"section\":\"reachable\""), "{second}");
        assert!(second.contains("\"alpc\":\"reachable\""), "{second}");
        assert!(second.contains("\"registryRead\":\"unreachable\""), "{second}");

        server.shutdown();

        // After shutdown, an absent pipe retries until wait_ms and reports timeout.
        let absent_id = format!("ave-mxc-probe-{pid:x}-02");
        let start = Instant::now();
        let absent = read_probe_json(&absent_id, 40, &StubRegistryReader("unreachable")).expect("absent");
        assert!(start.elapsed() >= Duration::from_millis(30));
        assert!(absent.contains("\"pipe\":\"unknown:Timeout:0x00000102\""), "{absent}");
        assert!(absent.contains("\"section\":\"unknown:Win32Error:"), "{absent}");
        assert!(absent.contains("\"alpc\":\"unknown:0x"), "{absent}");
    }
}
