//! Win32 runtime adapter for the Windows uninstall-dialog observer.

use std::cell::RefCell;
use std::ffi::c_void;
use std::fs::OpenOptions;
use std::io::Write;
use std::marker::PhantomData;
use std::path::Path;
use std::ptr::{null, null_mut};
use std::sync::mpsc;
use std::thread::{self, JoinHandle};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::paths::{directory_name, file_name, full_path, wide};
use crate::token::token_user_sid;

use super::{
    BM_CLICK, Config, DEADLINE_EXCEEDED_ERROR, FINISHED_MESSAGE, GA_ROOT, GWL_EXSTYLE, Observer,
    ProcessInspector, READY_MARKER, Report, WM_TIMER, WindowSystem, notify_buffer_matches_file,
    remaining_deadline_ms,
};

type Raw = *mut c_void;

const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
const TOKEN_QUERY: u32 = 8;
const EVENT_SYSTEM_DIALOGSTART: u32 = 0x0010;
const EVENT_OBJECT_SHOW: u32 = 0x8002;
const EVENT_OBJECT_NAMECHANGE: u32 = 0x800C;
const WINEVENT_SKIPOWNPROCESS: u32 = 2;
const PM_NOREMOVE: u32 = 0;
const FILE_LIST_DIRECTORY: u32 = 1;
const FILE_SHARE_ALL: u32 = 7;
const OPEN_EXISTING: u32 = 3;
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;
const FILE_NOTIFY_CHANGE_FILE_NAME: u32 = 1;
const ERROR_IO_PENDING: u32 = 997;
const WAIT_IO_EVENT: u32 = 1; // WAIT_OBJECT_0 + index in the stop-first wait set.
const INFINITE: u32 = u32::MAX;
const INVALID_HANDLE: Raw = -1_isize as Raw;
const NOTIFY_BUFFER_BYTES: usize = 8192;

#[repr(C)]
#[derive(Default)]
pub(super) struct Point {
    pub x: i32,
    pub y: i32,
}

#[repr(C)]
pub(super) struct Msg {
    pub hwnd: Raw,
    pub message: u32,
    pub w_param: usize,
    pub l_param: isize,
    pub time: u32,
    pub pt: Point,
    pub l_private: u32,
}

impl Default for Msg {
    fn default() -> Self {
        Self {
            hwnd: null_mut(),
            message: 0,
            w_param: 0,
            l_param: 0,
            time: 0,
            pt: Point::default(),
            l_private: 0,
        }
    }
}

#[repr(C)]
pub(super) struct Overlapped {
    pub internal: usize,
    pub internal_high: usize,
    pub offset: u32,
    pub offset_high: u32,
    pub h_event: Raw,
}

impl Default for Overlapped {
    fn default() -> Self {
        Self {
            internal: 0,
            internal_high: 0,
            offset: 0,
            offset_high: 0,
            h_event: null_mut(),
        }
    }
}

type EnumWindowsProc = unsafe extern "system" fn(hwnd: Raw, l_param: isize) -> i32;
type WinEventProc = unsafe extern "system" fn(
    hook: Raw,
    event_id: u32,
    hwnd: Raw,
    object_id: i32,
    child_id: i32,
    thread_id: u32,
    event_time: u32,
);

#[link(name = "user32")]
unsafe extern "system" {
    fn EnumWindows(callback: EnumWindowsProc, l_param: isize) -> i32;
    fn EnumChildWindows(parent: Raw, callback: EnumWindowsProc, l_param: isize) -> i32;
    fn GetWindowTextW(hwnd: Raw, buffer: *mut u16, capacity: i32) -> i32;
    fn GetClassNameW(hwnd: Raw, buffer: *mut u16, capacity: i32) -> i32;
    fn GetWindowThreadProcessId(hwnd: Raw, process_id: *mut u32) -> u32;
    fn GetAncestor(hwnd: Raw, flags: u32) -> Raw;
    fn IsWindowVisible(hwnd: Raw) -> i32;
    fn IsWindowEnabled(hwnd: Raw) -> i32;
    fn GetWindowLongPtrW(hwnd: Raw, index: i32) -> isize;
    fn GetDlgItem(dialog: Raw, id: i32) -> Raw;
    fn SendMessageW(hwnd: Raw, message: u32, w_param: usize, l_param: isize) -> isize;
    fn SetWinEventHook(
        event_min: u32,
        event_max: u32,
        module: Raw,
        callback: WinEventProc,
        process_id: u32,
        thread_id: u32,
        flags: u32,
    ) -> Raw;
    fn UnhookWinEvent(hook: Raw) -> i32;
    fn GetMessageW(msg: *mut Msg, hwnd: Raw, filter_min: u32, filter_max: u32) -> i32;
    fn PeekMessageW(msg: *mut Msg, hwnd: Raw, filter_min: u32, filter_max: u32, flag: u32) -> i32;
    fn TranslateMessage(msg: *const Msg) -> i32;
    fn DispatchMessageW(msg: *const Msg) -> isize;
    fn PostThreadMessageW(thread_id: u32, message: u32, w_param: usize, l_param: isize) -> i32;
    fn SetTimer(hwnd: Raw, event_id: usize, elapse_ms: u32, timer_func: Raw) -> usize;
    fn KillTimer(hwnd: Raw, event_id: usize) -> i32;
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetCurrentProcessId() -> u32;
    fn GetCurrentThreadId() -> u32;
    fn ProcessIdToSessionId(process_id: u32, session_id: *mut u32) -> i32;
    fn OpenProcess(access: u32, inherit: i32, process_id: u32) -> Raw;
    fn QueryFullProcessImageNameW(
        process: Raw,
        flags: u32,
        buffer: *mut u16,
        size: *mut u32,
    ) -> i32;
    fn CreateFileW(
        name: *const u16,
        access: u32,
        share: u32,
        security: Raw,
        disposition: u32,
        flags: u32,
        template: Raw,
    ) -> Raw;
    fn ReadDirectoryChangesW(
        directory: Raw,
        buffer: *mut u8,
        length: u32,
        watch_subtree: i32,
        notify_filter: u32,
        bytes_returned: *mut u32,
        overlapped: *mut Overlapped,
        completion: Raw,
    ) -> i32;
    fn GetOverlappedResult(
        file: Raw,
        overlapped: *mut Overlapped,
        transferred: *mut u32,
        wait: i32,
    ) -> i32;
    fn CancelIoEx(file: Raw, overlapped: *mut Overlapped) -> i32;
    fn CreateEventW(security: Raw, manual_reset: i32, initial_state: i32, name: *const u16) -> Raw;
    fn SetEvent(event: Raw) -> i32;
    fn ResetEvent(event: Raw) -> i32;
    fn WaitForMultipleObjects(count: u32, handles: *const Raw, wait_all: i32, timeout: u32) -> u32;
    fn CloseHandle(handle: Raw) -> i32;
    fn GetLastError() -> u32;
}

#[link(name = "advapi32")]
unsafe extern "system" {
    fn OpenProcessToken(process: Raw, access: u32, token: *mut Raw) -> i32;
}

fn os_error(code: u32) -> String {
    std::io::Error::from_raw_os_error(code as i32).to_string()
}

struct OwnedHandle(Raw);

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE {
            unsafe { CloseHandle(self.0) };
        }
    }
}

struct WinEventHook(Raw);

impl Drop for WinEventHook {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { UnhookWinEvent(self.0) };
        }
    }
}

struct TimerGuard(usize);

impl Drop for TimerGuard {
    fn drop(&mut self) {
        if self.0 != 0 {
            unsafe { KillTimer(null_mut(), self.0) };
        }
    }
}

struct Win32Process(OwnedHandle);

impl ProcessInspector for Win32Process {
    fn query_image_path(&self) -> Option<String> {
        let mut buffer = vec![0u16; 32768];
        let mut size = buffer.len() as u32;
        if unsafe { QueryFullProcessImageNameW(self.0.0, 0, buffer.as_mut_ptr(), &mut size) } == 0
        {
            return None;
        }
        Some(String::from_utf16_lossy(&buffer[..size as usize]))
    }

    fn query_owner_sid(&self) -> Result<String, String> {
        let mut raw_token = null_mut();
        if unsafe { OpenProcessToken(self.0.0, TOKEN_QUERY, &mut raw_token) } == 0 {
            return Err(format!(
                "OpenProcessToken failed: {}",
                os_error(unsafe { GetLastError() })
            ));
        }
        let token = OwnedHandle(raw_token);
        token_user_sid(token.0)
    }
}

struct Win32WindowSystem {
    observer_thread: u32,
}

impl WindowSystem for Win32WindowSystem {
    type Process = Win32Process;

    fn get_ancestor_root(&self, window: usize) -> usize {
        unsafe { GetAncestor(window as Raw, GA_ROOT) as usize }
    }

    fn get_class_name(&self, window: usize) -> String {
        let mut buffer = [0u16; 256];
        let len = unsafe { GetClassNameW(window as Raw, buffer.as_mut_ptr(), buffer.len() as i32) };
        if len <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buffer[..len as usize])
    }

    fn is_window_visible(&self, window: usize) -> bool {
        unsafe { IsWindowVisible(window as Raw) != 0 }
    }

    fn is_window_enabled(&self, window: usize) -> bool {
        unsafe { IsWindowEnabled(window as Raw) != 0 }
    }

    fn get_window_process_id(&self, window: usize) -> u32 {
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(window as Raw, &mut pid) };
        pid
    }

    fn process_session_id(&self, process_id: u32) -> Option<u32> {
        let mut session = 0u32;
        if unsafe { ProcessIdToSessionId(process_id, &mut session) } == 0 {
            return None;
        }
        Some(session)
    }

    fn open_process(&self, process_id: u32) -> Option<Self::Process> {
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, process_id) };
        if handle.is_null() {
            return None;
        }
        Some(Win32Process(OwnedHandle(handle)))
    }

    fn enum_child_windows(&self, window: usize) -> Vec<usize> {
        unsafe extern "system" fn collect_child(child: Raw, l_param: isize) -> i32 {
            let children = unsafe { &mut *(l_param as *mut Vec<usize>) };
            children.push(child as usize);
            1
        }
        let mut children = Vec::new();
        unsafe {
            EnumChildWindows(
                window as Raw,
                collect_child,
                (&mut children as *mut Vec<usize>) as isize,
            );
        }
        children
    }

    fn get_window_text(&self, window: usize) -> String {
        let mut buffer = vec![0u16; 32768];
        let len = unsafe { GetWindowTextW(window as Raw, buffer.as_mut_ptr(), buffer.len() as i32) };
        if len <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buffer[..len as usize])
    }

    fn get_dlg_item(&self, dialog: usize, control_id: i32) -> usize {
        unsafe { GetDlgItem(dialog as Raw, control_id) as usize }
    }

    fn get_window_ex_style(&self, window: usize) -> isize {
        unsafe { GetWindowLongPtrW(window as Raw, GWL_EXSTYLE) }
    }

    fn click_button(&mut self, button: usize) {
        unsafe { SendMessageW(button as Raw, BM_CLICK, 0, 0) };
    }

    fn post_finished(&mut self) {
        unsafe { PostThreadMessageW(self.observer_thread, FINISHED_MESSAGE, 0, 0) };
    }
}

struct ObserverState {
    observer: Observer,
    sys: Win32WindowSystem,
}

thread_local! {
    static ACTIVE_STATE: RefCell<Option<ObserverState>> = const { RefCell::new(None) };
}

unsafe extern "system" fn win_event_callback(
    _hook: Raw,
    _event_id: u32,
    window: Raw,
    _object_id: i32,
    _child_id: i32,
    _thread_id: u32,
    _event_time: u32,
) {
    let _ = ACTIVE_STATE.try_with(|cell| {
        if let Ok(mut guard) = cell.try_borrow_mut()
            && let Some(state) = guard.as_mut()
        {
            state.observer.on_event(&mut state.sys, window as usize);
        }
    });
}

unsafe extern "system" fn enum_top_window(window: Raw, _l_param: isize) -> i32 {
    unsafe { win_event_callback(null_mut(), 0, window, 0, 0, 0, 0) };
    1
}

struct FinishedWatcher {
    dir_handle: usize,
    stop_event: usize,
    io_event: usize,
    thread: Option<JoinHandle<()>>,
}

impl FinishedWatcher {
    fn start(finished_path: &str, observer_thread: u32) -> Result<Self, String> {
        let full_finished = full_path(finished_path)?;
        let dir = directory_name(&full_finished)
            .ok_or_else(|| "finished path has no parent directory".to_string())?;
        let name = file_name(&full_finished).to_string();
        if name.is_empty() {
            return Err("finished path has no filename".to_string());
        }
        let dir_wide = wide(&dir);
        let dir_raw = unsafe {
            CreateFileW(
                dir_wide.as_ptr(),
                FILE_LIST_DIRECTORY,
                FILE_SHARE_ALL,
                null_mut(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
                null_mut(),
            )
        };
        if dir_raw.is_null() || dir_raw == INVALID_HANDLE {
            return Err(format!(
                "could not watch finished directory: {}",
                os_error(unsafe { GetLastError() })
            ));
        }
        let io_raw = unsafe { CreateEventW(null_mut(), 1, 0, null()) };
        if io_raw.is_null() {
            let err = unsafe { GetLastError() };
            unsafe { CloseHandle(dir_raw) };
            return Err(format!(
                "could not create watcher event: {}",
                os_error(err)
            ));
        }
        let stop_raw = unsafe { CreateEventW(null_mut(), 1, 0, null()) };
        if stop_raw.is_null() {
            let err = unsafe { GetLastError() };
            unsafe {
                CloseHandle(io_raw);
                CloseHandle(dir_raw);
            }
            return Err(format!(
                "could not create watcher stop event: {}",
                os_error(err)
            ));
        }

        let dir_handle = dir_raw as usize;
        let io_event = io_raw as usize;
        let stop_event = stop_raw as usize;
        let (armed_tx, armed_rx) = mpsc::sync_channel::<Result<(), String>>(1);

        let handle = thread::Builder::new()
            .name("ave-finished-watch".to_string())
            .spawn(move || {
                watch_loop(
                    dir_handle as Raw,
                    io_event as Raw,
                    stop_event as Raw,
                    &full_finished,
                    &name,
                    observer_thread,
                    armed_tx,
                );
            })
            .map_err(|err| {
                unsafe {
                    CloseHandle(stop_raw);
                    CloseHandle(io_raw);
                    CloseHandle(dir_raw);
                }
                format!("could not spawn finished watcher: {err}")
            })?;

        let watcher = Self {
            dir_handle,
            stop_event,
            io_event,
            thread: Some(handle),
        };
        match armed_rx.recv() {
            Ok(Ok(())) => Ok(watcher),
            Ok(Err(message)) => Err(message),
            Err(_) => Err("finished watcher exited before arming".to_string()),
        }
    }
}

impl Drop for FinishedWatcher {
    fn drop(&mut self) {
        unsafe { SetEvent(self.stop_event as Raw) };
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
        unsafe {
            CloseHandle(self.stop_event as Raw);
            CloseHandle(self.io_event as Raw);
            CloseHandle(self.dir_handle as Raw);
        }
    }
}

// ReadDirectoryChangesW requires DWORD alignment.
#[repr(align(4))]
struct NotifyBuffer([u8; NOTIFY_BUFFER_BYTES]);

// Keep both destinations exclusively borrowed until the kernel completes the read.
// The watcher owns the handles until after this thread joins.
struct PendingRead<'a> {
    directory: Raw,
    overlapped: *mut Overlapped,
    storage: PhantomData<&'a mut (Overlapped, NotifyBuffer)>,
}

impl<'a> PendingRead<'a> {
    fn queue(
        directory: Raw,
        overlapped: &'a mut Overlapped,
        buffer: &'a mut NotifyBuffer,
    ) -> Result<Self, u32> {
        let overlapped = std::ptr::from_mut(overlapped);
        let queued = unsafe {
            ReadDirectoryChangesW(
                directory,
                buffer.0.as_mut_ptr(),
                NOTIFY_BUFFER_BYTES as u32,
                0,
                FILE_NOTIFY_CHANGE_FILE_NAME,
                null_mut(),
                overlapped,
                null_mut(),
            )
        };
        if queued == 0 {
            let error = unsafe { GetLastError() };
            if error != ERROR_IO_PENDING {
                return Err(error);
            }
        }
        Ok(Self {
            directory,
            overlapped,
            storage: PhantomData,
        })
    }

    fn complete(mut self) -> Option<u32> {
        let mut bytes = 0;
        let ok = unsafe { GetOverlappedResult(self.directory, self.overlapped, &mut bytes, 1) };
        self.overlapped = null_mut();
        (ok != 0).then_some(bytes)
    }
}

impl Drop for PendingRead<'_> {
    fn drop(&mut self) {
        if !self.overlapped.is_null() {
            // Cancellation only requests completion. Even if the read won the
            // race, wait for its terminal result before releasing either buffer.
            let mut bytes = 0;
            unsafe {
                CancelIoEx(self.directory, self.overlapped);
                GetOverlappedResult(self.directory, self.overlapped, &mut bytes, 1);
            }
        }
    }
}

fn watch_loop(
    dir_handle: Raw,
    io_event: Raw,
    stop_event: Raw,
    finished_path: &str,
    finished_name: &str,
    observer_thread: u32,
    armed_tx: mpsc::SyncSender<Result<(), String>>,
) {
    let mut buffer = NotifyBuffer([0; NOTIFY_BUFFER_BYTES]);
    let mut armed = Some(armed_tx);
    let waits = [stop_event, io_event];

    loop {
        unsafe { ResetEvent(io_event) };
        let mut overlapped = Overlapped {
            h_event: io_event,
            ..Overlapped::default()
        };
        let read = match PendingRead::queue(dir_handle, &mut overlapped, &mut buffer) {
            Ok(read) => read,
            Err(code) => {
                if let Some(tx) = armed.take() {
                    let err = os_error(code);
                    let _ = tx.send(Err(format!("ReadDirectoryChangesW failed: {err}")));
                }
                return;
            }
        };

        if let Some(tx) = armed.take() {
            let already_exists = Path::new(finished_path).exists();
            let _ = tx.send(Ok(()));
            if already_exists {
                unsafe { PostThreadMessageW(observer_thread, FINISHED_MESSAGE, 0, 0) };
                return;
            }
        }

        let wait_result = unsafe { WaitForMultipleObjects(2, waits.as_ptr(), 0, INFINITE) };
        if wait_result != WAIT_IO_EVENT {
            return;
        }
        let Some(bytes_returned) = read.complete() else {
            return;
        };
        let matched = if bytes_returned == 0 {
            // Buffer overflow: re-check sentinel existence directly.
            Path::new(finished_path).exists()
        } else {
            notify_buffer_matches_file(&buffer.0, bytes_returned as usize, finished_name)
        };
        if matched {
            unsafe { PostThreadMessageW(observer_thread, FINISHED_MESSAGE, 0, 0) };
            return;
        }
    }
}

fn now_unix_ms() -> Result<i64, String> {
    let duration = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "system clock precedes UNIX epoch".to_string())?;
    i64::try_from(duration.as_millis()).map_err(|_| "system clock overflow".to_string())
}

pub fn run(config: &Config) -> Result<Report, String> {
    let observer_thread = unsafe { GetCurrentThreadId() };
    let mut observer_session = 0u32;
    if unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut observer_session) } == 0 {
        return Err(format!(
            "ProcessIdToSessionId failed: {}",
            os_error(unsafe { GetLastError() })
        ));
    }

    let observer = Observer::new(
        config.executable.clone(),
        config.owner_sid.clone(),
        observer_session,
    )?;

    ACTIVE_STATE.with(|cell| {
        *cell.borrow_mut() = Some(ObserverState {
            observer,
            sys: Win32WindowSystem { observer_thread },
        });
    });

    let outcome = run_message_loop(config, observer_thread);

    let report = ACTIVE_STATE.with(|cell| {
        cell.borrow_mut()
            .take()
            .map(|state| state.observer.report)
            .unwrap_or_default()
    });

    outcome?;
    Ok(report)
}

fn run_message_loop(config: &Config, observer_thread: u32) -> Result<(), String> {
    let mut msg = Msg::default();
    unsafe { PeekMessageW(&mut msg, null_mut(), 0, 0, PM_NOREMOVE) };

    let dialog_raw = unsafe {
        SetWinEventHook(
            EVENT_SYSTEM_DIALOGSTART,
            EVENT_SYSTEM_DIALOGSTART,
            null_mut(),
            win_event_callback,
            0,
            0,
            WINEVENT_SKIPOWNPROCESS,
        )
    };
    if dialog_raw.is_null() {
        return Err(format!(
            "Dialog observation could not start: {}",
            os_error(unsafe { GetLastError() })
        ));
    }
    let _dialog_hook = WinEventHook(dialog_raw);

    let object_raw = unsafe {
        SetWinEventHook(
            EVENT_OBJECT_SHOW,
            EVENT_OBJECT_NAMECHANGE,
            null_mut(),
            win_event_callback,
            0,
            0,
            WINEVENT_SKIPOWNPROCESS,
        )
    };
    if object_raw.is_null() {
        return Err(format!(
            "Dialog observation could not start: {}",
            os_error(unsafe { GetLastError() })
        ));
    }
    let _object_hook = WinEventHook(object_raw);

    let remaining = remaining_deadline_ms(config.deadline_unix_ms, now_unix_ms()?)?;
    let timer_id = unsafe { SetTimer(null_mut(), 0, remaining, null_mut()) };
    if timer_id == 0 {
        return Err(format!(
            "Dialog deadline could not be registered: {}",
            os_error(unsafe { GetLastError() })
        ));
    }
    let _timer = TimerGuard(timer_id);

    let _watcher = FinishedWatcher::start(&config.finished_path, observer_thread)?;

    let mut stdout = std::io::stdout().lock();
    writeln!(stdout, "{READY_MARKER}").map_err(|err| format!("failed to signal ready: {err}"))?;
    stdout
        .flush()
        .map_err(|err| format!("failed to flush ready signal: {err}"))?;
    drop(stdout);

    unsafe { EnumWindows(enum_top_window, 0) };

    loop {
        let received = unsafe { GetMessageW(&mut msg, null_mut(), 0, 0) };
        if received < 0 {
            return Err(format!(
                "Dialog message loop failed: {}",
                os_error(unsafe { GetLastError() })
            ));
        }
        if received == 0 || msg.message == FINISHED_MESSAGE {
            break;
        }
        if msg.message == WM_TIMER && msg.w_param == timer_id {
            ACTIVE_STATE.with(|cell| {
                if let Some(state) = cell.borrow_mut().as_mut() {
                    state.observer.report.error = Some(DEADLINE_EXCEEDED_ERROR.to_string());
                }
            });
            break;
        }
        unsafe {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }

    Ok(())
}

pub fn write_report(path: &str, report: &Report) -> Result<(), String> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|err| format!("could not create report file: {err}"))?;
    file.write_all(report.to_json().as_bytes())
        .map_err(|err| format!("could not write report file: {err}"))?;
    file.flush()
        .map_err(|err| format!("could not flush report file: {err}"))?;
    Ok(())
}
