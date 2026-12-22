// Raw Win32 bindings. Layouts follow the LLP64 SDK headers on x64 and ARM64.
#![allow(non_snake_case, clippy::upper_case_acronyms, dead_code)]

use core::ffi::c_void;
use core::mem::size_of;
use core::ptr::{null, null_mut};

pub type Handle = *mut c_void;
pub const INVALID_HANDLE_VALUE: Handle = -1_isize as Handle;
pub const CURRENT_PROCESS: Handle = -1_isize as Handle;
pub const CURRENT_PROCESS_TOKEN: Handle = -4_isize as Handle;

pub const STD_INPUT_HANDLE: u32 = -10_i32 as u32;
pub const STD_OUTPUT_HANDLE: u32 = -11_i32 as u32;
pub const STD_ERROR_HANDLE: u32 = -12_i32 as u32;

pub const FILE_TYPE_PIPE: u32 = 3;
pub const GENERIC_READ: u32 = 0x8000_0000;
pub const FILE_APPEND_DATA: u32 = 4;
pub const FILE_EXECUTE: u32 = 0x20;
pub const FILE_READ_ATTRIBUTES: u32 = 0x80;
pub const SYNCHRONIZE: u32 = 0x0010_0000;
pub const FILE_SHARE_READ: u32 = 1;
pub const FILE_SHARE_WRITE: u32 = 2;
pub const OPEN_EXISTING: u32 = 3;
pub const FILE_ATTRIBUTE_NORMAL: u32 = 0x80;
pub const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
pub const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
pub const INVALID_FILE_ATTRIBUTES: u32 = u32::MAX;
pub const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
pub const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
pub const FILE_ID_INFO_CLASS: i32 = 18;

pub const DUPLICATE_SAME_ACCESS: u32 = 2;
pub const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
pub const PROCESS_NAME_NATIVE: u32 = 1;
pub const STARTF_USESTDHANDLES: u32 = 0x100;
pub const CREATE_SUSPENDED: u32 = 4;
pub const EXTENDED_STARTUPINFO_PRESENT: u32 = 0x0008_0000;
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;
pub const PROC_THREAD_ATTRIBUTE_HANDLE_LIST: usize = 0x0002_0002;
pub const PROC_THREAD_ATTRIBUTE_JOB_LIST: usize = 0x0002_000D;

pub const JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION: i32 = 1;
pub const JOB_OBJECT_BASIC_PROCESS_ID_LIST: i32 = 3;
pub const JOB_OBJECT_ASSOCIATE_COMPLETION_PORT_INFORMATION: i32 = 7;
pub const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: i32 = 9;
pub const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x2000;
pub const TOKEN_IS_APP_CONTAINER: i32 = 29;
pub const TOKEN_CAPABILITIES: i32 = 30;

pub const WAIT_OBJECT_0: u32 = 0;
pub const WAIT_TIMEOUT: u32 = 258;
pub const INFINITE: u32 = u32::MAX;

pub const ERROR_SUCCESS: u32 = 0;
pub const ERROR_ACCESS_DENIED: u32 = 5;
pub const ERROR_INVALID_HANDLE: u32 = 6;
pub const ERROR_INVALID_ENVIRONMENT: u32 = 10;
pub const ERROR_GEN_FAILURE: u32 = 31;
pub const ERROR_INVALID_PARAMETER: u32 = 87;
pub const ERROR_BROKEN_PIPE: u32 = 109;
pub const ERROR_INSUFFICIENT_BUFFER: u32 = 122;
pub const ERROR_INVALID_NAME: u32 = 123;
pub const ERROR_NO_DATA: u32 = 232;
pub const ERROR_PIPE_NOT_CONNECTED: u32 = 233;
pub const ERROR_FILE_INVALID: u32 = 1006;

pub const CT_CTYPE1: u32 = 1;
pub const C1_SPACE: u16 = 0x8;
pub const C1_ALPHA: u16 = 0x100;
pub const C1_UPPER: u16 = 0x1;
pub const C1_LOWER: u16 = 0x2;

#[repr(C)]
pub struct SecurityAttributes {
    pub length: u32,
    pub descriptor: *mut c_void,
    pub inherit: i32,
}

#[repr(C)]
pub struct StartupInfo {
    pub cb: u32,
    pub reserved: *mut u16,
    pub desktop: *mut u16,
    pub title: *mut u16,
    pub x: u32,
    pub y: u32,
    pub x_size: u32,
    pub y_size: u32,
    pub x_count_chars: u32,
    pub y_count_chars: u32,
    pub fill_attribute: u32,
    pub flags: u32,
    pub show_window: u16,
    pub cb_reserved2: u16,
    pub reserved2: *mut u8,
    pub std_input: Handle,
    pub std_output: Handle,
    pub std_error: Handle,
}

#[repr(C)]
pub struct StartupInfoEx {
    pub startup: StartupInfo,
    pub attributes: *mut c_void,
}

impl StartupInfoEx {
    pub fn zeroed() -> Self {
        // SAFETY: STARTUPINFOEXW is plain data; all-zero is its documented initial state.
        let mut value: Self = unsafe { core::mem::zeroed() };
        value.startup.cb = size_of::<Self>() as u32;
        value
    }
}

#[repr(C)]
#[derive(Default)]
pub struct ProcessInformation {
    pub process: usize,
    pub thread: usize,
    pub process_id: u32,
    pub thread_id: u32,
}

impl ProcessInformation {
    pub fn process(&self) -> Handle {
        self.process as Handle
    }
    pub fn thread(&self) -> Handle {
        self.thread as Handle
    }
}

#[repr(C)]
#[derive(Default)]
pub struct BasicLimitInformation {
    pub per_process_user_time_limit: i64,
    pub per_job_user_time_limit: i64,
    pub limit_flags: u32,
    pub minimum_working_set_size: usize,
    pub maximum_working_set_size: usize,
    pub active_process_limit: u32,
    pub affinity: usize,
    pub priority_class: u32,
    pub scheduling_class: u32,
}

#[repr(C)]
#[derive(Default)]
pub struct IoCounters {
    pub read_operation_count: u64,
    pub write_operation_count: u64,
    pub other_operation_count: u64,
    pub read_transfer_count: u64,
    pub write_transfer_count: u64,
    pub other_transfer_count: u64,
}

#[repr(C)]
#[derive(Default)]
pub struct ExtendedLimitInformation {
    pub basic: BasicLimitInformation,
    pub io: IoCounters,
    pub process_memory_limit: usize,
    pub job_memory_limit: usize,
    pub peak_process_memory_used: usize,
    pub peak_job_memory_used: usize,
}

#[repr(C)]
#[derive(Default)]
pub struct BasicAccountingInformation {
    pub total_user_time: i64,
    pub total_kernel_time: i64,
    pub this_period_total_user_time: i64,
    pub this_period_total_kernel_time: i64,
    pub total_page_fault_count: u32,
    pub total_processes: u32,
    pub active_processes: u32,
    pub total_terminated_processes: u32,
}

#[repr(C)]
pub struct AssociateCompletionPort {
    pub key: *mut c_void,
    pub port: Handle,
}

#[repr(C)]
#[derive(Default)]
pub struct FileIdInfo {
    pub volume_serial_number: u64,
    pub file_id: [u8; 16],
}

/// JOBOBJECT_BASIC_PROCESS_ID_LIST: two DWORD counts, then the ULONG_PTR ids.
pub const PROCESS_ID_LIST_OFFSET: usize = 8;

// The x64 and ARM64 SDK sizes of every structure passed to the system.
const _: () = {
    assert!(size_of::<usize>() == 8);
    assert!(size_of::<SecurityAttributes>() == 24);
    assert!(size_of::<StartupInfo>() == 104);
    assert!(size_of::<StartupInfoEx>() == 112);
    assert!(size_of::<ProcessInformation>() == 24);
    assert!(size_of::<BasicLimitInformation>() == 64);
    assert!(size_of::<IoCounters>() == 48);
    assert!(size_of::<ExtendedLimitInformation>() == 144);
    assert!(size_of::<BasicAccountingInformation>() == 48);
    assert!(size_of::<AssociateCompletionPort>() == 16);
    assert!(size_of::<FileIdInfo>() == 24);
};

pub type ThreadStart = unsafe extern "system" fn(*mut c_void) -> u32;

#[link(name = "kernel32")]
unsafe extern "system" {
    pub fn GetLastError() -> u32;
    pub fn GetStdHandle(id: u32) -> Handle;
    pub fn GetFileType(handle: Handle) -> u32;
    pub fn PeekNamedPipe(pipe: Handle, buffer: *mut c_void, size: u32, read: *mut u32, available: *mut u32, left: *mut u32) -> i32;
    pub fn ReadFile(handle: Handle, buffer: *mut c_void, size: u32, read: *mut u32, overlapped: *mut c_void) -> i32;
    pub fn WriteFile(handle: Handle, buffer: *const c_void, size: u32, written: *mut u32, overlapped: *mut c_void) -> i32;
    pub fn CloseHandle(handle: Handle) -> i32;
    pub fn DuplicateHandle(source_process: Handle, source: Handle, target_process: Handle, target: *mut Handle, access: u32, inherit: i32, options: u32) -> i32;
    pub fn GetCurrentProcessId() -> u32;
    pub fn GetStartupInfoW(startup: *mut StartupInfo);
    pub fn GetCommandLineW() -> *const u16;
    pub fn CreateFileW(path: *const u16, access: u32, share: u32, security: *const SecurityAttributes, disposition: u32, flags: u32, template: Handle) -> Handle;
    pub fn CreateJobObjectW(security: *const SecurityAttributes, name: *const u16) -> Handle;
    pub fn SetInformationJobObject(job: Handle, class: i32, info: *const c_void, size: u32) -> i32;
    pub fn QueryInformationJobObject(job: Handle, class: i32, info: *mut c_void, size: u32, returned: *mut u32) -> i32;
    pub fn TerminateJobObject(job: Handle, code: u32) -> i32;
    pub fn IsProcessInJob(process: Handle, job: Handle, result: *mut i32) -> i32;
    pub fn CreateIoCompletionPort(file: Handle, existing: Handle, key: usize, threads: u32) -> Handle;
    pub fn GetQueuedCompletionStatus(port: Handle, bytes: *mut u32, key: *mut usize, overlapped: *mut *mut c_void, milliseconds: u32) -> i32;
    pub fn GetTickCount64() -> u64;
    pub fn InitializeProcThreadAttributeList(list: *mut c_void, count: u32, flags: u32, size: *mut usize) -> i32;
    pub fn UpdateProcThreadAttribute(list: *mut c_void, flags: u32, attribute: usize, value: *const c_void, size: usize, previous: *mut c_void, returned: *mut usize) -> i32;
    pub fn DeleteProcThreadAttributeList(list: *mut c_void);
    pub fn CreateProcessW(
        application: *const u16,
        command: *mut u16,
        process_security: *const SecurityAttributes,
        thread_security: *const SecurityAttributes,
        inherit: i32,
        flags: u32,
        environment: *const c_void,
        directory: *const u16,
        startup: *const StartupInfo,
        information: *mut ProcessInformation,
    ) -> i32;
    pub fn ResumeThread(thread: Handle) -> u32;
    pub fn TerminateProcess(process: Handle, code: u32) -> i32;
    pub fn ExitProcess(code: u32) -> !;
    pub fn WaitForSingleObject(handle: Handle, milliseconds: u32) -> u32;
    pub fn WaitForMultipleObjects(count: u32, handles: *const Handle, all: i32, milliseconds: u32) -> u32;
    pub fn GetExitCodeProcess(process: Handle, code: *mut u32) -> i32;
    pub fn GetExitCodeThread(thread: Handle, code: *mut u32) -> i32;
    pub fn CreateThread(security: *const SecurityAttributes, stack: usize, start: ThreadStart, parameter: *mut c_void, flags: u32, id: *mut u32) -> Handle;
    pub fn CreateEventW(security: *const SecurityAttributes, manual: i32, initial: i32, name: *const u16) -> Handle;
    pub fn SetEvent(event: Handle) -> i32;
    pub fn Sleep(milliseconds: u32);
    pub fn AcquireSRWLockExclusive(lock: *mut *mut c_void);
    pub fn ReleaseSRWLockExclusive(lock: *mut *mut c_void);
    pub fn TryAcquireSRWLockExclusive(lock: *mut *mut c_void) -> u8;
    pub fn SleepConditionVariableSRW(condition: *mut *mut c_void, lock: *mut *mut c_void, milliseconds: u32, flags: u32) -> i32;
    pub fn WakeConditionVariable(condition: *mut *mut c_void);
    pub fn GetEnvironmentVariableW(name: *const u16, buffer: *mut u16, size: u32) -> u32;
    pub fn SetEnvironmentVariableW(name: *const u16, value: *const u16) -> i32;
    pub fn GetFileAttributesW(path: *const u16) -> u32;
    pub fn OpenProcess(access: u32, inherit: i32, id: u32) -> Handle;
    pub fn QueryFullProcessImageNameW(process: Handle, flags: u32, name: *mut u16, size: *mut u32) -> i32;
    pub fn GetFileInformationByHandleEx(file: Handle, class: i32, info: *mut c_void, size: u32) -> i32;
    pub fn GetModuleHandleW(name: *const u16) -> Handle;
    pub fn GetProcAddress(module: Handle, name: *const u8) -> *mut c_void;
    pub fn GetStringTypeW(kind: u32, source: *const u16, count: i32, types: *mut u16) -> i32;
    pub fn LocalFree(memory: *mut c_void) -> *mut c_void;
}

#[link(name = "advapi32")]
unsafe extern "system" {
    pub fn GetTokenInformation(token: Handle, class: i32, info: *mut c_void, size: u32, returned: *mut u32) -> i32;
    pub fn IsValidSid(sid: *const c_void) -> i32;
    pub fn ConvertSidToStringSidW(sid: *const c_void, text: *mut *mut u16) -> i32;
    pub fn ConvertStringSidToSidW(text: *const u16, sid: *mut *mut c_void) -> i32;
}

/// A NUL-terminated UTF-16 copy of `text`.
pub fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}

/// A NUL-terminated copy of `units`.
pub fn terminated(units: &[u16]) -> Vec<u16> {
    units.iter().copied().chain(Some(0)).collect()
}

pub fn last_error() -> u32 {
    // SAFETY: reads the calling thread's last-error slot.
    unsafe { GetLastError() }
}

pub fn std_handle(id: u32) -> Handle {
    // SAFETY: returns the process's standard handle value without dereferencing it.
    unsafe { GetStdHandle(id) }
}

pub fn file_type(handle: Handle) -> u32 {
    // SAFETY: an invalid handle only reports FILE_TYPE_UNKNOWN.
    unsafe { GetFileType(handle) }
}

/// Writes `bytes` once and reports whether every byte was written.
pub fn write_all(handle: Handle, bytes: &[u8]) -> bool {
    let mut written = 0u32;
    // SAFETY: `bytes` outlives the synchronous call.
    unsafe { WriteFile(handle, bytes.as_ptr().cast(), bytes.len() as u32, &mut written, null_mut()) != 0 && written as usize == bytes.len() }
}

/// Writes CRT text-mode output: each LF becomes CRLF, matching the MSVC runtime streams.
pub fn write_text(id: u32, text: &str) {
    let translated = text.replace('\n', "\r\n");
    write_all(std_handle(id), translated.as_bytes());
}

pub fn close(handle: Handle) -> bool {
    // SAFETY: closes a handle this process owns.
    unsafe { CloseHandle(handle) != 0 }
}

pub fn terminate_self(code: u32) -> ! {
    // SAFETY: terminates the current process; Sleep covers the documented asynchronous return.
    unsafe {
        TerminateProcess(CURRENT_PROCESS, code);
        loop {
            Sleep(INFINITE);
        }
    }
}

pub fn exit_process(code: u32) -> ! {
    // SAFETY: ends the process with `code`, stopping every other thread.
    unsafe { ExitProcess(code) }
}

/// GetEnvironmentVariableW into a fixed buffer; returns the API result and the buffer.
pub fn environment_into(name: &str, capacity: usize) -> (u32, Vec<u16>) {
    let key = wide(name);
    let mut buffer = vec![0u16; capacity];
    // SAFETY: the buffer holds `capacity` units.
    let length = unsafe { GetEnvironmentVariableW(key.as_ptr(), buffer.as_mut_ptr(), capacity as u32) };
    (length, buffer)
}

/// The NUL-terminated prefix of `buffer`.
pub fn until_nul(buffer: &[u16]) -> &[u16] {
    &buffer[..buffer.iter().position(|&unit| unit == 0).unwrap_or(buffer.len())]
}

pub fn create_event() -> Handle {
    // SAFETY: creates an unnamed manual-reset event.
    unsafe { CreateEventW(null(), 1, 0, null()) }
}

pub fn spawn_thread(start: ThreadStart, parameter: *mut c_void, flags: u32) -> Handle {
    // SAFETY: `parameter` outlives the thread by each caller's contract.
    unsafe { CreateThread(null(), 0, start, parameter, flags, null_mut()) }
}

/// A process-thread attribute list in suitably aligned storage.
pub struct AttributeList {
    storage: Vec<u64>,
}

impl AttributeList {
    /// Sizes and initializes a list for `count` attributes; the error is the API's last error.
    pub fn new(count: u32) -> Result<Self, u32> {
        let mut bytes = 0usize;
        // SAFETY: the sizing call writes only `bytes`.
        unsafe { InitializeProcThreadAttributeList(null_mut(), count, 0, &mut bytes) };
        let mut list = Self { storage: vec![0u64; bytes.div_ceil(8).max(1)] };
        // SAFETY: storage holds at least `bytes` bytes.
        if unsafe { InitializeProcThreadAttributeList(list.as_ptr(), count, 0, &mut bytes) } == 0 {
            return Err(last_error());
        }
        Ok(list)
    }

    pub fn as_ptr(&mut self) -> *mut c_void {
        self.storage.as_mut_ptr().cast()
    }

    /// Adds `value`, which must stay at its address until the list is no longer used.
    pub fn update<T>(&mut self, attribute: usize, value: *const T, size: usize) -> bool {
        // SAFETY: the caller keeps `value` alive for the list's use.
        unsafe { UpdateProcThreadAttribute(self.as_ptr(), 0, attribute, value.cast(), size, null_mut(), null_mut()) != 0 }
    }

    pub fn delete(&mut self) {
        // SAFETY: the list was initialized by `new`.
        unsafe { DeleteProcThreadAttributeList(self.as_ptr()) };
    }
}
