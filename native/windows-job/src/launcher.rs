// Host launcher modes: plain job, CI receipt, extension stdio, held cwd and held policy.

use crate::cmdline::{self, absolute_path, equals, skip_argument};
use crate::mxc_holder;
use crate::token::{self, Route};
#[cfg(feature = "fixture-policy-reader")]
use crate::policy_fixture;
use crate::win32::{self, Handle};
use core::ffi::c_void;
use core::mem::size_of;
use core::ptr::{null, null_mut};
use core::sync::atomic::{AtomicBool, AtomicPtr, AtomicU8, Ordering};

const HOST_MODE_REFUSED: u32 = 126;
const LOST: &[u8] = b"AVJ1 lost\n";
const UNCONFIRMED: &[u8] = b"AVJ1 unconfirmed\n";

/// The process-global state the fail-closed panic hook reads.
pub mod panic_state {
    use super::*;

    pub const PLAIN: u8 = 0;
    pub const SILENT: u8 = 1;
    pub const HELD: u8 = 2;
    pub const HOLDER: u8 = 3;

    pub static MODE: AtomicU8 = AtomicU8::new(PLAIN);
    pub static HELD_JOB: AtomicPtr<c_void> = AtomicPtr::new(null_mut());
    pub static HOLDER_CHILD: AtomicPtr<c_void> = AtomicPtr::new(null_mut());
    pub static HOLDER_REPORTED: AtomicBool = AtomicBool::new(false);
    pub static HOLDER_STDERR: AtomicPtr<c_void> = AtomicPtr::new(null_mut());

    /// Ends the process with 125 on any panic, on any thread, before unwinding can run.
    pub fn install() {
        std::panic::set_hook(Box::new(|_| match MODE.load(Ordering::SeqCst) {
            HELD => end_held(UNCONFIRMED, 125, HELD_JOB.load(Ordering::SeqCst)),
            HOLDER => {
                if !HOLDER_REPORTED.swap(true, Ordering::SeqCst) {
                    let child = HOLDER_CHILD.load(Ordering::SeqCst);
                    if !child.is_null() {
                        // SAFETY: terminates the suspended workload this process created.
                        unsafe { win32::TerminateProcess(child, 125) };
                    }
                    mxc_holder::write_record(HOLDER_STDERR.load(Ordering::SeqCst), win32::ERROR_GEN_FAILURE);
                }
                win32::terminate_self(125)
            }
            SILENT => win32::terminate_self(125),
            _ => {
                win32::write_text(win32::STD_ERROR_HANDLE, "Windows job launcher: internal failure\n");
                win32::terminate_self(125)
            }
        }));
    }
}

struct SrwCell(core::cell::UnsafeCell<*mut c_void>);
// SAFETY: the cell is only passed to the SRW lock and condition variable APIs, which synchronize it.
unsafe impl Sync for SrwCell {}
impl SrwCell {
    fn get(&self) -> *mut *mut c_void {
        self.0.get()
    }
}

static STARTUP_LOCK: SrwCell = SrwCell(core::cell::UnsafeCell::new(null_mut()));
static STARTUP_CHANGED: SrwCell = SrwCell(core::cell::UnsafeCell::new(null_mut()));
static SUSPENDED_JOB: AtomicPtr<c_void> = AtomicPtr::new(null_mut());
static VERDICT_PIPE: AtomicPtr<c_void> = AtomicPtr::new(win32::INVALID_HANDLE_VALUE);
static ENDING: AtomicBool = AtomicBool::new(false);

fn is_pipe_open_and_empty(pipe: Handle) -> bool {
    let mut available = 0u32;
    // SAFETY: queries only the byte count.
    unsafe { win32::PeekNamedPipe(pipe, null_mut(), 0, null_mut(), &mut available, null_mut()) != 0 && available == 0 }
}

/// Prints `<operation> failed (<last error>)` and returns 125.
fn fail(operation: &str) -> u32 {
    fail_with(operation, win32::last_error())
}

fn fail_with(operation: &str, error: u32) -> u32 {
    win32::write_text(win32::STD_ERROR_HANDLE, &format!("Windows job launcher: {operation} failed ({error})\n"));
    125
}

fn duplicate_output(id: u32, output: &mut Handle) -> bool {
    // SAFETY: duplicates this process's own standard handle into an inheritable copy.
    unsafe {
        win32::DuplicateHandle(win32::CURRENT_PROCESS, win32::std_handle(id), win32::CURRENT_PROCESS, output, 0, 1, win32::DUPLICATE_SAME_ACCESS)
            != 0
    }
}

/// Handles the host passed beyond the three standard ones, read from the startup block.
pub fn inherited_handle(fd: usize) -> Handle {
    // SAFETY: STARTUPINFOW is plain data and the system fills it.
    let mut startup: win32::StartupInfo = unsafe { core::mem::zeroed() };
    // SAFETY: writes the startup block into `startup`.
    unsafe { win32::GetStartupInfoW(&mut startup) };
    let block = startup.reserved2;
    let size = usize::from(startup.cb_reserved2);
    if block.is_null() || size < size_of::<i32>() {
        return win32::INVALID_HANDLE_VALUE;
    }
    // SAFETY: the block holds at least four bytes.
    let count = unsafe { block.cast::<i32>().read_unaligned() };
    if count <= 0 || fd >= count as usize || size < size_of::<i32>() + count as usize * (1 + size_of::<Handle>()) {
        return win32::INVALID_HANDLE_VALUE;
    }
    // SAFETY: the size check covers the flags and every handle slot.
    unsafe { block.add(size_of::<i32>() + count as usize + fd * size_of::<Handle>()).cast::<Handle>().read_unaligned() }
}

/// Moves exactly `size` bytes through `channel`.
pub fn hold_transfer(channel: Handle, write: bool, target: *mut c_void, size: u32) -> bool {
    let mut cursor = target.cast::<u8>();
    let mut size = size;
    while size != 0 {
        let mut count = 0u32;
        // SAFETY: `cursor` addresses the remaining `size` bytes of the caller's buffer.
        let ok = unsafe {
            if write {
                win32::WriteFile(channel, cursor.cast(), size, &mut count, null_mut())
            } else {
                win32::ReadFile(channel, cursor.cast(), size, &mut count, null_mut())
            }
        };
        if ok == 0 || count == 0 {
            return false;
        }
        // SAFETY: the system moved `count <= size` bytes.
        cursor = unsafe { cursor.add(count as usize) };
        size -= count;
    }
    true
}

fn transfer_bytes(channel: Handle, write: bool, bytes: &mut [u8]) -> bool {
    hold_transfer(channel, write, bytes.as_mut_ptr().cast(), bytes.len() as u32)
}

/// A held run ends here and nowhere else: one verdict record on the host's private handle, then the
/// exit. Ending this process closes its job, which stops the command's tree.
pub fn end_held(record: &[u8], code: u32, job_to_close: Handle) -> ! {
    if ENDING.swap(true, Ordering::SeqCst) {
        loop {
            // SAFETY: parks this thread while the first ending terminates the process.
            unsafe { win32::Sleep(win32::INFINITE) };
        }
    }
    if !job_to_close.is_null() {
        win32::close(job_to_close);
    }
    let mut written = 0u32;
    // SAFETY: `record` outlives the synchronous write.
    unsafe { win32::WriteFile(VERDICT_PIPE.load(Ordering::SeqCst), record.as_ptr().cast(), record.len() as u32, &mut written, null_mut()) };
    win32::terminate_self(code)
}

// The owner pipe is private to the launcher. EOF means its owner died or released the job.
unsafe extern "system" fn watch_owner(pipe: *mut c_void) -> u32 {
    let owner_pipe: Handle = pipe;
    #[cfg(feature = "fixture-policy-reader")]
    let contend_startup = policy_fixture::fault("contend startup lock");
    // SAFETY: the lock is a process-global SRWLOCK.
    unsafe { win32::AcquireSRWLockExclusive(STARTUP_LOCK.get()) };
    #[cfg(feature = "fixture-policy-reader")]
    if !SUSPENDED_JOB.load(Ordering::SeqCst).is_null() && contend_startup && !policy_fixture::wait(b'L') {
        end_held(UNCONFIRMED, 125, null_mut());
    }
    loop {
        let job = SUSPENDED_JOB.load(Ordering::SeqCst);
        if job.is_null() {
            break;
        }
        if !is_pipe_open_and_empty(owner_pipe) {
            end_held(UNCONFIRMED, 125, job);
        }
        // A blocking read on the synchronous handle could stall the final resume probe.
        // SAFETY: this thread holds the lock the condition variable releases while it sleeps.
        unsafe { win32::SleepConditionVariableSRW(STARTUP_CHANGED.get(), STARTUP_LOCK.get(), 25, 0) };
    }
    // SAFETY: releases the lock this thread holds.
    unsafe { win32::ReleaseSRWLockExclusive(STARTUP_LOCK.get()) };
    let mut byte = 0u8;
    let mut count = 0u32;
    // SAFETY: reads one byte at a time into `byte`.
    while unsafe { win32::ReadFile(owner_pipe, (&raw mut byte).cast(), 1, &mut count, null_mut()) } != 0 && count != 0 {}
    0
}

// Completion messages only wake the wait; the job query alone decides.
fn wait_for_empty_job(job: Handle, port: Handle, diagnose: bool) -> bool {
    // SAFETY: reads the system tick count.
    let deadline = unsafe { win32::GetTickCount64() } + 5000;
    loop {
        let mut accounting = win32::BasicAccountingInformation::default();
        // SAFETY: `accounting` matches JOBOBJECT_BASIC_ACCOUNTING_INFORMATION.
        if unsafe {
            win32::QueryInformationJobObject(
                job,
                win32::JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION,
                (&raw mut accounting).cast(),
                size_of::<win32::BasicAccountingInformation>() as u32,
                null_mut(),
            )
        } == 0
        {
            fail("QueryInformationJobObject");
            return false;
        }
        if accounting.active_processes == 0 {
            return true;
        }
        // SAFETY: reads the system tick count.
        let now = unsafe { win32::GetTickCount64() };
        if now >= deadline {
            win32::write_text(
                win32::STD_ERROR_HANDLE,
                &format!("Windows job launcher: {} job processes did not exit\n", accounting.active_processes),
            );
            if diagnose {
                report_remaining_images(job);
            }
            return false;
        }
        let mut message = 0u32;
        let mut key = 0usize;
        let mut overlapped: *mut c_void = null_mut();
        // SAFETY: the port is this function's caller's completion port.
        if unsafe { win32::GetQueuedCompletionStatus(port, &mut message, &mut key, &mut overlapped, (deadline - now) as u32) } == 0
            && win32::last_error() != win32::WAIT_TIMEOUT
        {
            fail("GetQueuedCompletionStatus");
            return false;
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum JobCleanup {
    Failed,
    Terminated,
    AlreadyEmpty,
}

fn empty_job(job: Handle, require_clean_exit: bool) -> JobCleanup {
    // SAFETY: creates an unassociated completion port.
    let port = unsafe { win32::CreateIoCompletionPort(win32::INVALID_HANDLE_VALUE, null_mut(), 0, 1) };
    if port.is_null() {
        fail("CreateIoCompletionPort");
        return JobCleanup::Failed;
    }
    let association = win32::AssociateCompletionPort { key: job, port };
    let mut cleanup = JobCleanup::Failed;
    #[cfg(feature = "fixture-unqueryable-job")]
    let queried = win32::INVALID_HANDLE_VALUE;
    #[cfg(not(feature = "fixture-unqueryable-job"))]
    let queried = job;
    // SAFETY: `association` matches JOBOBJECT_ASSOCIATE_COMPLETION_PORT.
    if unsafe {
        win32::SetInformationJobObject(
            job,
            win32::JOB_OBJECT_ASSOCIATE_COMPLETION_PORT_INFORMATION,
            (&raw const association).cast(),
            size_of::<win32::AssociateCompletionPort>() as u32,
        )
    } == 0
    {
        fail("job completion port");
    } else if require_clean_exit && wait_for_empty_job(queried, port, true) {
        cleanup = JobCleanup::AlreadyEmpty;
    // SAFETY: terminates the job this launcher owns.
    } else if unsafe { win32::TerminateJobObject(job, 1) } == 0 {
        fail("TerminateJobObject");
    } else if wait_for_empty_job(queried, port, false) {
        cleanup = JobCleanup::Terminated;
    }
    win32::close(port);
    cleanup
}

#[repr(C)]
struct PolicyReport {
    kind: u32,
    pid: u32,
    admission: u64,
}
const _: () = assert!(size_of::<PolicyReport>() == 16);

struct PolicyControl {
    hold: Handle,
    channel: Handle,
    report_pipe: Handle,
    pid: u32,
    admission: u64,
}

unsafe extern "system" fn confirm_policy_reader(context: *mut c_void) -> u32 {
    // SAFETY: the main thread keeps the control block alive until this thread is resolved.
    let control = unsafe { &*context.cast::<PolicyControl>() };
    let mut report = PolicyReport { kind: 0x3150_5641, pid: control.pid, admission: control.admission }; // AVP1
    let mut reply = [0u32; 2];
    if !is_pipe_open_and_empty(control.channel)
        || !hold_transfer(control.report_pipe, true, (&raw mut report).cast(), size_of::<PolicyReport>() as u32)
    {
        return 1;
    }
    #[cfg(feature = "fixture-policy-reader")]
    if policy_fixture::fault("delayed trailer") {
        let mut extra = b'+';
        if !policy_fixture::wait(b'T') || !hold_transfer(control.report_pipe, true, (&raw mut extra).cast(), 1) {
            return 1;
        }
    }
    if !win32::close(control.report_pipe)
        || !hold_transfer(control.channel, false, reply.as_mut_ptr().cast(), 8)
        || reply[0] != 0x3152_5641
        || reply[1] != control.pid
    {
        return 1; // AVR1
    }
    // The reply is the only host frame. Anything after it is invalid, including a duplicate.
    let mut extra = 0u8;
    let mut count = 0u32;
    // SAFETY: reads at most one byte into `extra`.
    let eof = if unsafe { win32::ReadFile(control.channel, (&raw mut extra).cast(), 1, &mut count, null_mut()) } != 0 {
        count == 0
    } else {
        matches!(win32::last_error(), win32::ERROR_BROKEN_PIPE | win32::ERROR_PIPE_NOT_CONNECTED)
    };
    if !eof {
        return 1;
    }
    // The child is suspended. The launcher's startup deadline and stop watcher
    // cover the directory recheck as well as the private policy exchange.
    confirm_held_directory(control.hold);
    0
}

// One frame to the hold helper and its 9-byte reply; returns the reply kind, 0 on failure.
fn hold_ask(channel: Handle, kind: u32, value: u32, answer: Option<&mut u64>) -> u8 {
    let mut frame = [0u8; 8];
    frame[..4].copy_from_slice(&kind.to_le_bytes());
    frame[4..].copy_from_slice(&value.to_le_bytes());
    let mut reply = [0u8; 9];
    if !transfer_bytes(channel, true, &mut frame) || !transfer_bytes(channel, false, &mut reply) {
        return 0;
    }
    if let Some(answer) = answer {
        *answer = u64::from_le_bytes(reply[1..9].try_into().unwrap_or_default());
    }
    reply[0]
}

fn confirm_held_directory(hold: Handle) {
    let pinned = hold_ask(hold, 0x5148_5641, 0, None); // AVHQ
    if pinned != b'P' {
        end_held(if pinned == b'X' { LOST } else { UNCONFIRMED }, 125, null_mut());
    }
}

// A phase that outlasts its deadline ends the run with that phase's verdict, whatever is stalled.
struct Deadline {
    met: Handle,
    milliseconds: u32,
    record: &'static [u8],
}

unsafe extern "system" fn enforce_deadline(context: *mut c_void) -> u32 {
    // SAFETY: deadlines are leaked for the life of the process.
    let deadline = unsafe { &*context.cast::<Deadline>() };
    #[cfg(feature = "fixture-policy-reader")]
    if policy_fixture::fault("panic in deadline") {
        panic!("fixture deadline fault");
    }
    // SAFETY: waits on the deadline's own event.
    if unsafe { win32::WaitForSingleObject(deadline.met, deadline.milliseconds) } == win32::WAIT_TIMEOUT {
        end_held(deadline.record, 125, null_mut());
    }
    0
}

fn start_deadline(milliseconds: u32, record: &'static [u8]) -> Option<&'static Deadline> {
    let deadline: &'static Deadline = Box::leak(Box::new(Deadline { met: win32::create_event(), milliseconds, record }));
    if deadline.met.is_null() {
        return None;
    }
    let thread = win32::spawn_thread(enforce_deadline, (deadline as *const Deadline).cast_mut().cast(), 0);
    if thread.is_null() { None } else { Some(deadline) }
}

// Only inspect a still-live member of this exact job, even if a PID was
// reused after taking the snapshot. Stop when the visitor returns true.
fn visit_job_images(job: Handle, root: u32, image: &mut [u16], mut visit: impl FnMut(&[u16]) -> bool) -> bool {
    const CAPACITY: usize = 1024 + 1;
    let mut buffer = vec![0usize; win32::PROCESS_ID_LIST_OFFSET / size_of::<usize>() + CAPACITY];
    let bytes = buffer.len() * size_of::<usize>();
    // SAFETY: `buffer` has `bytes` bytes for JOBOBJECT_BASIC_PROCESS_ID_LIST.
    if unsafe { win32::QueryInformationJobObject(job, win32::JOB_OBJECT_BASIC_PROCESS_ID_LIST, buffer.as_mut_ptr().cast(), bytes as u32, null_mut()) }
        == 0
    {
        return false;
    }
    let listed = (buffer[0] >> 32).min(CAPACITY);
    let ids = &buffer[win32::PROCESS_ID_LIST_OFFSET / size_of::<usize>()..];
    for &id in &ids[..listed] {
        // The exited root can still be listed while the system retires it.
        if id == root as usize {
            continue;
        }
        // The snapshot can contain a process that exited or whose id was reused before we opened it.
        // SAFETY: opens a process by id for query and wait access only.
        let member = unsafe { win32::OpenProcess(win32::PROCESS_QUERY_LIMITED_INFORMATION | win32::SYNCHRONIZE, 0, id as u32) };
        if member.is_null() {
            continue;
        }
        let mut size = (image.len() - 1) as u32;
        let mut belongs = 0i32;
        // SAFETY: `size` is the writable UTF-16 capacity, less one spare unit.
        let live = unsafe {
            win32::IsProcessInJob(member, job, &mut belongs) != 0
                && belongs != 0
                && win32::QueryFullProcessImageNameW(member, 0, image.as_mut_ptr(), &mut size) != 0
                && win32::WaitForSingleObject(member, 0) == win32::WAIT_TIMEOUT
        };
        win32::close(member);
        if live && visit(&image[..size as usize]) {
            return true;
        }
    }
    false
}

// Members still running when the root exits, other than console hosts the system attaches.
fn job_has_live_descendants(job: Handle, root: u32) -> bool {
    visit_job_images(job, root, &mut [0u16; 261], |path| {
        path.len() < 12 || !cmdline::equals_ignore_case(&path[path.len() - 12..], "\\conhost.exe")
    })
}

// Strict CI only, before termination. Keep diagnostics bounded and omit
// paths, PIDs and names that could inject terminal or workflow commands.
fn report_remaining_images(job: Handle) {
    let mut reported = 0;
    visit_job_images(job, 0, &mut vec![0u16; 32_768], |path| {
        let Some(last) = path.iter().rposition(|&c| c == u16::from(b'\\') || c == u16::from(b'/')) else {
            return false;
        };
        let name = &path[last + 1..];
        if !(5..=128).contains(&name.len()) || !cmdline::equals_ignore_case(&name[name.len() - 4..], ".exe") {
            return false;
        }
        let Ok(name) = String::from_utf16(name) else {
            return false;
        };
        if !name.bytes().all(|c| c.is_ascii_alphanumeric() || b"._-+ ".contains(&c)) {
            return false;
        }
        stderr_line(&format!("Windows job launcher: remaining image {name}\n"));
        reported += 1;
        reported == 8
    });
}

fn report_extension_job(pipe: Handle, kind: u32, pid: u32, code: u32) -> bool {
    let mut report = [0u8; 16];
    for (index, value) in [0x314A_5641u32, kind, pid, code].into_iter().enumerate() {
        report[4 * index..4 * index + 4].copy_from_slice(&value.to_le_bytes());
    }
    win32::write_all(pipe, &report)
}

fn stderr_line(text: &str) {
    win32::write_text(win32::STD_ERROR_HANDLE, text);
}

fn std_input() -> Handle {
    win32::std_handle(win32::STD_INPUT_HANDLE)
}

pub fn main<const CORE: bool>() -> ! {
    panic_state::install();
    let argv = cmdline::arguments();
    let argc = argv.len();
    let flag = |index: usize, name: &str| argc > index && equals(&argv[index], name);
    if CORE {
        // Keep process-global owner state, the job and its inherited pipes in
        // this single-use role. No holder, receipt or token-query dispatch.
        if !flag(1, "--windows-job")
            || !matches!(token::route(false, argc, token::token_dword(win32::TOKEN_IS_APP_CONTAINER)), Route::Host)
        {
            win32::exit_process(HOST_MODE_REFUSED);
        }
        if !(argv.get(2).is_some_and(|value| absolute_path(value))
            || flag(2, "--hold") || flag(2, "--hold-policy-v1") || flag(2, "--extension-stdio-v2"))
        {
            win32::exit_process(125);
        }
        win32::exit_process(run_host(&argv[1..], true));
    }
    if let Some(mode) = ["--mxc-holder", "--mxc-mcp-holder", "--mxc-profile-holder"]
        .into_iter()
        .find(|mode| flag(1, mode))
    {
        panic_state::MODE.store(panic_state::HOLDER, Ordering::SeqCst);
        win32::exit_process(mxc_holder::run(mode));
    }
    // Only the holder bootstrap and the capabilities query may run with a container token.
    // Route before interpreting arguments, accepting inherited handles, or opening paths.
    let token_flag = flag(1, "--mxc-token-capabilities");
    if token_flag {
        panic_state::MODE.store(panic_state::SILENT, Ordering::SeqCst);
    }
    match token::route(token_flag, argc, token::token_dword(win32::TOKEN_IS_APP_CONTAINER)) {
        Route::TokenCapabilities => win32::exit_process(token::run()),
        Route::Refused => win32::exit_process(token::REFUSED),
        Route::HostRefused => win32::exit_process(HOST_MODE_REFUSED),
        Route::Host => {}
    }
    #[cfg(feature = "fixture-policy-reader")]
    if argc == 3 && equals(&argv[1], "--test-policy-reader") {
        win32::exit_process(policy_fixture::policy_bytes(&argv[2]));
    }
    win32::exit_process(run_host(&argv, false))
}

fn run_host(argv: &[Vec<u16>], core_role: bool) -> u32 {
    let argc = argv.len();
    let flag = |name: &str| argc >= 2 && equals(&argv[1], name);
    // `--receipt <absolute path>` appends "0" to an existing registered receipt only
    // after the closed job is proven empty.
    let contained = flag("--receipt");
    let extension_stdio = flag("--extension-stdio-v2");
    // `--hold`: the fourth standard handle reaches a working-directory hold helper and the fifth takes
    // the verdict. This launcher joins the helper's kill-on-close job before it starts the command, so
    // the helper's exit stops both. It alone decides the run: `AVJ1 ok <exit code> <stopped>` once its
    // own job is proven empty and the helper confirms the held directory, `AVJ1 lost` (exit 125) when
    // the hold was refused or the directory changed, `AVJ1 unconfirmed` (exit 125) otherwise.
    let held_policy = flag("--hold-policy-v1");
    let held = held_policy || flag("--hold");
    if held {
        panic_state::MODE.store(panic_state::HELD, Ordering::SeqCst);
    } else if extension_stdio {
        panic_state::MODE.store(panic_state::SILENT, Ordering::SeqCst);
    }
    let first = if contained { 3 } else if held || extension_stdio { 2 } else { 1 };
    let extension_report = if extension_stdio { inherited_handle(4) } else { win32::INVALID_HANDLE_VALUE };
    if extension_stdio
        && (win32::file_type(extension_report) != win32::FILE_TYPE_PIPE
            || win32::file_type(inherited_handle(3)) != win32::FILE_TYPE_PIPE
            || !is_pipe_open_and_empty(std_input()))
    {
        return fail("extension stdio pipes");
    }
    if contained && (argc < 3 || !absolute_path(&argv[2])) {
        stderr_line("Windows job launcher requires an absolute receipt path\n");
        return 125;
    }
    let mut hold = win32::INVALID_HANDLE_VALUE;
    if held {
        hold = inherited_handle(3);
        VERDICT_PIPE.store(inherited_handle(4), Ordering::SeqCst);
        if hold == win32::INVALID_HANDLE_VALUE || VERDICT_PIPE.load(Ordering::SeqCst) == win32::INVALID_HANDLE_VALUE {
            stderr_line("Windows job launcher requires the hold and verdict handles\n");
            return 125;
        }
    }
    let policy_channel = if held_policy { inherited_handle(5) } else { win32::INVALID_HANDLE_VALUE };
    let policy_report = if held_policy { inherited_handle(6) } else { win32::INVALID_HANDLE_VALUE };
    if held_policy
        && (win32::file_type(std_input()) != win32::FILE_TYPE_PIPE
            || !is_pipe_open_and_empty(policy_channel)
            || win32::file_type(policy_report) != win32::FILE_TYPE_PIPE)
    {
        end_held(UNCONFIRMED, 125, null_mut());
    }
    if argc <= first || !absolute_path(&argv[first]) {
        stderr_line("Windows job launcher requires an absolute executable path\n");
        return 125;
    }
    if held && !held_policy {
        for index in first + 1..argc.saturating_sub(1) {
            if equals(&argv[index], "--config") && cmdline::starts_with_ignore_case(&argv[index + 1], "\\\\.\\pipe\\") {
                end_held(UNCONFIRMED, 125, null_mut());
            }
        }
    }
    // Strip only this launcher's own arguments. Forward the original command tail
    // so arguments undergo precisely the same quoting as a direct pipe spawn.
    let command = cmdline::command_line();
    let mut same = true;
    let mut cursor = skip_argument(command, 0, None, &mut same);
    if core_role {
        cursor = skip_argument(command, cursor, Some(&argv[0]), &mut same);
    }
    for argument in &argv[1..first] {
        cursor = skip_argument(command, cursor, Some(argument), &mut same);
    }
    if !same {
        stderr_line("Windows job launcher could not separate its own arguments\n");
        return 125;
    }
    let mut command_line = win32::terminated(&command[cursor..]);

    // SAFETY: creates an unnamed job object.
    let job = unsafe { win32::CreateJobObjectW(null(), null()) };
    if job.is_null() {
        return fail("CreateJobObject");
    }
    if held {
        panic_state::HELD_JOB.store(job, Ordering::SeqCst);
    }
    let mut limits = win32::ExtendedLimitInformation::default();
    limits.basic.limit_flags = win32::JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: `limits` matches JOBOBJECT_EXTENDED_LIMIT_INFORMATION.
    if unsafe {
        win32::SetInformationJobObject(
            job,
            win32::JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
            (&raw const limits).cast(),
            size_of::<win32::ExtendedLimitInformation>() as u32,
        )
    } == 0
    {
        return fail("SetInformationJobObject");
    }
    let mut receipt = win32::INVALID_HANDLE_VALUE;
    if contained {
        let path = win32::terminated(&argv[2]);
        // SAFETY: `path` is NUL-terminated.
        receipt = unsafe {
            win32::CreateFileW(
                path.as_ptr(),
                win32::FILE_APPEND_DATA,
                win32::FILE_SHARE_READ,
                null(),
                win32::OPEN_EXISTING,
                win32::FILE_ATTRIBUTE_NORMAL,
                null_mut(),
            )
        };
        if receipt == win32::INVALID_HANDLE_VALUE {
            return fail("receipt open");
        }
    }

    let mut inherited: [Handle; 3] = [null_mut(); 3];
    let security = win32::SecurityAttributes { length: size_of::<win32::SecurityAttributes>() as u32, descriptor: null_mut(), inherit: 1 };
    inherited[0] = if extension_stdio {
        inherited_handle(3)
    } else {
        let nul = win32::wide("NUL");
        // SAFETY: opens the null device with an inheritable handle.
        unsafe {
            win32::CreateFileW(
                nul.as_ptr(),
                win32::GENERIC_READ,
                win32::FILE_SHARE_READ | win32::FILE_SHARE_WRITE,
                &security,
                win32::OPEN_EXISTING,
                0,
                null_mut(),
            )
        }
    };
    if inherited[0] == win32::INVALID_HANDLE_VALUE
        || !duplicate_output(win32::STD_OUTPUT_HANDLE, &mut inherited[1])
        || !duplicate_output(win32::STD_ERROR_HANDLE, &mut inherited[2])
    {
        return fail("stdio handles");
    }
    let mut attributes = match win32::AttributeList::new(2) {
        Ok(attributes) => attributes,
        Err(error) => return fail_with("attribute list", error),
    };
    if !attributes.update(win32::PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited.as_ptr(), size_of::<[Handle; 3]>()) {
        return fail("handle list");
    }
    // The separately built failure fixture proves creation fails before user code runs.
    #[cfg(feature = "fixture-invalid-job")]
    let assigned_job: Handle = win32::INVALID_HANDLE_VALUE;
    #[cfg(not(feature = "fixture-invalid-job"))]
    let assigned_job: Handle = job;
    if !attributes.update(win32::PROC_THREAD_ATTRIBUTE_JOB_LIST, &raw const assigned_job, size_of::<Handle>()) {
        return fail("job list");
    }
    let mut startup = win32::StartupInfoEx::zeroed();
    startup.startup.flags = win32::STARTF_USESTDHANDLES;
    startup.startup.std_input = inherited[0];
    startup.startup.std_output = inherited[1];
    startup.startup.std_error = inherited[2];
    startup.attributes = attributes.as_ptr();
    let mut admission_proof = 0u64;
    #[cfg(feature = "fixture-policy-reader")]
    if held_policy && policy_fixture::fault("early report") {
        // SAFETY: reads the current process id.
        let mut report = PolicyReport { kind: 0x3150_5641, pid: unsafe { win32::GetCurrentProcessId() } + 1, admission: 0 };
        if !hold_transfer(policy_report, true, (&raw mut report).cast(), size_of::<PolicyReport>() as u32)
            || !win32::close(policy_report)
            || !policy_fixture::wait(b'E')
        {
            end_held(UNCONFIRMED, 125, null_mut());
        }
        end_held(UNCONFIRMED, 125, null_mut());
    }
    if held {
        // The helper challenges the process named on the private channel. 'A' follows once that process
        // signals the duplicated event and joins the helper's job.
        let Some(admission) = start_deadline(10_000, LOST) else {
            end_held(LOST, 125, null_mut());
        };
        let mut proof = 0u64;
        // SAFETY: reads the current process id.
        let admitted = hold_ask(hold, 0x3248_5641, unsafe { win32::GetCurrentProcessId() }, Some(&mut proof)) == b'C'
            // SAFETY: the helper duplicated this event handle into this process.
            && unsafe { win32::SetEvent(proof as usize as Handle) } != 0
            && win32::close(proof as usize as Handle);
        let mut reply = [0u8; 9];
        if !admitted || !transfer_bytes(hold, false, &mut reply) || reply[0] != b'A' {
            stderr_line("Windows job launcher: the working directory hold is not available\n");
            end_held(LOST, 125, null_mut());
        }
        admission_proof = u64::from_le_bytes(reply[1..9].try_into().unwrap_or_default());
        // Joining the job proves the launcher, not the directory. Reopen the
        // held chain before execution. Suspended launches do this at resume.
        if !held_policy {
            confirm_held_directory(hold);
            // A stop may have arrived during the challenge or the directory walk.
            let owner = std_input();
            if win32::file_type(owner) == win32::FILE_TYPE_PIPE && !is_pipe_open_and_empty(owner) {
                end_held(UNCONFIRMED, 125, null_mut());
            }
        }
        // SAFETY: signals the deadline's own event.
        unsafe { win32::SetEvent(admission.met) };
    }
    let mut child = win32::ProcessInformation::default();
    if extension_stdio {
        let owner_pipe = std_input();
        let mut instruction = [0u8; 4];
        if !is_pipe_open_and_empty(owner_pipe)
            || !report_extension_job(extension_report, 3, 0, 0)
            || !transfer_bytes(owner_pipe, false, &mut instruction)
            || &instruction != b"AVJC"
            || !is_pipe_open_and_empty(owner_pipe)
        {
            if empty_job(job, false) != JobCleanup::Failed {
                report_extension_job(extension_report, 2, 0, 125);
            }
            return 125;
        }
    }
    // Assignment is atomic with creation, eliminating even an abandoned suspended
    // process if this launcher is terminated between creation and assignment.
    let application = win32::terminated(&argv[first]);
    let flags = win32::EXTENDED_STARTUPINFO_PRESENT | win32::CREATE_NO_WINDOW | if held_policy { win32::CREATE_SUSPENDED } else { 0 };
    // SAFETY: every pointer stays alive for the call and the attribute list values are still in place.
    if unsafe {
        win32::CreateProcessW(
            application.as_ptr(),
            command_line.as_mut_ptr(),
            null(),
            null(),
            1,
            flags,
            null(),
            null(),
            &startup.startup,
            &mut child,
        )
    } == 0
    {
        fail("CreateProcess in job");
        if held {
            end_held(UNCONFIRMED, 125, null_mut());
        }
        if extension_stdio && empty_job(job, false) != JobCleanup::Failed {
            report_extension_job(extension_report, 2, 0, 125);
        }
        return 125;
    }
    let close_startup = |attributes: &mut win32::AttributeList, inherited: &[Handle; 3]| {
        attributes.delete();
        for &handle in inherited {
            win32::close(handle);
        }
    };
    #[cfg(not(feature = "fixture-policy-reader"))]
    close_startup(&mut attributes, &inherited);
    if !held_policy {
        win32::close(child.thread());
    }
    // A NUL stdin has no owner to watch; a held command is then bound to the hold helper alone.
    let watched = !held || win32::file_type(std_input()) == win32::FILE_TYPE_PIPE;
    let owner_pipe = std_input();
    #[allow(unused_mut)]
    let mut watcher_flags = 0u32;
    #[cfg(feature = "fixture-policy-reader")]
    let delay_watcher = held_policy && policy_fixture::fault("delay owner watcher");
    #[cfg(feature = "fixture-policy-reader")]
    if delay_watcher {
        watcher_flags = win32::CREATE_SUSPENDED;
    }
    if held_policy {
        SUSPENDED_JOB.store(job, Ordering::SeqCst);
    }
    let owner = if watched { win32::spawn_thread(watch_owner, owner_pipe, watcher_flags) } else { null_mut() };
    if watched && owner.is_null() {
        fail("owner watcher");
        if held {
            end_held(UNCONFIRMED, 125, null_mut());
        }
        return 125;
    }
    if extension_stdio && !report_extension_job(extension_report, 1, child.process_id, 0) {
        empty_job(job, false);
        return 125;
    }
    if held_policy {
        let control = PolicyControl { hold, channel: policy_channel, report_pipe: policy_report, pid: child.process_id, admission: admission_proof };
        let confirm = win32::spawn_thread(confirm_policy_reader, (&raw const control).cast_mut().cast(), 0);
        let startup_waits = [owner, child.process(), confirm];
        const STARTUP_TIMEOUT_MS: u32 = 10_000;
        // SAFETY: reads the system tick count.
        let startup_deadline = unsafe { win32::GetTickCount64() } + u64::from(STARTUP_TIMEOUT_MS);
        let mut result = 1u32;
        // SAFETY: waits on handles this thread owns and reads the confirmer's exit code.
        let confirmed = !confirm.is_null()
            && unsafe { win32::WaitForMultipleObjects(3, startup_waits.as_ptr(), 0, STARTUP_TIMEOUT_MS) } == win32::WAIT_OBJECT_0 + 2
            && unsafe { win32::GetExitCodeThread(confirm, &mut result) } != 0
            && result == 0;
        if !confirmed {
            end_held(UNCONFIRMED, 125, job);
        }
        #[cfg(feature = "fixture-policy-reader")]
        {
            policy_fixture::measure_other_readers(&argv[0], &startup);
            // Holds the resume decision until a stop requested at the gate reaches the owner watcher.
            let stop_before_resume = policy_fixture::fault("stop before resume");
            if stop_before_resume && policy_fixture::wait(b'R') {
                // SAFETY: waits on the watcher thread handle.
                unsafe { win32::WaitForSingleObject(owner, 5000) };
            }
            if delay_watcher {
                if !policy_fixture::wait(b'D') {
                    return fail("fixture gate");
                }
                // SAFETY: probes the owner pipe without reading.
                if unsafe { win32::PeekNamedPipe(owner_pipe, null_mut(), 0, null_mut(), null_mut(), null_mut()) } != 0 {
                    return fail("fixture owner still connected");
                }
                let error = win32::last_error();
                if error != win32::ERROR_BROKEN_PIPE && error != win32::ERROR_PIPE_NOT_CONNECTED {
                    return fail("fixture owner pipe");
                }
            }
        }
        // SAFETY: the startup lock is a process-global SRWLOCK.
        while unsafe { win32::TryAcquireSRWLockExclusive(STARTUP_LOCK.get()) } == 0 {
            // SAFETY: reads the system tick count.
            if unsafe { win32::GetTickCount64() } >= startup_deadline {
                end_held(UNCONFIRMED, 125, job);
            }
            // SAFETY: yields this thread.
            unsafe { win32::Sleep(1) };
        }
        // SAFETY: reads the tick count and resumes the suspended command this launcher created.
        if unsafe { win32::GetTickCount64() } >= startup_deadline
            || !is_pipe_open_and_empty(owner_pipe)
            || unsafe { win32::GetTickCount64() } >= startup_deadline
            || unsafe { win32::ResumeThread(child.thread()) } != 1
        {
            end_held(UNCONFIRMED, 125, job);
        }
        SUSPENDED_JOB.store(null_mut(), Ordering::SeqCst);
        // SAFETY: wakes the watcher and releases the lock this thread holds.
        unsafe {
            win32::WakeConditionVariable(STARTUP_CHANGED.get());
            win32::ReleaseSRWLockExclusive(STARTUP_LOCK.get());
        }
        #[cfg(feature = "fixture-policy-reader")]
        {
            // A child resumed despite that stop gets time to show that it ran.
            if policy_fixture::fault("stop before resume") {
                // SAFETY: waits on the command this launcher created.
                unsafe { win32::WaitForSingleObject(child.process(), 5000) };
            }
            if delay_watcher {
                // SAFETY: waits on the command and resumes the suspended watcher.
                unsafe { win32::WaitForSingleObject(child.process(), 5000) };
                if unsafe { win32::ResumeThread(owner) } != 1 {
                    return fail("fixture owner watcher");
                }
            }
        }
        win32::close(confirm);
        win32::close(policy_channel);
        win32::close(child.thread());
    }
    #[cfg(feature = "fixture-policy-reader")]
    close_startup(&mut attributes, &inherited);
    let waits = [child.process(), owner];
    // SAFETY: waits on the command and, when watched, the owner watcher.
    let result = unsafe { win32::WaitForMultipleObjects(if watched { 2 } else { 1 }, waits.as_ptr(), 0, win32::INFINITE) };
    let mut code = 125u32;
    if result == win32::WAIT_OBJECT_0 {
        // SAFETY: reads the exit code of the command this launcher created.
        if unsafe { win32::GetExitCodeProcess(child.process(), &mut code) } == 0 {
            code = fail("GetExitCodeProcess");
        }
    } else if result == win32::WAIT_OBJECT_0 + 1 {
        code = 130;
    } else {
        code = fail("WaitForMultipleObjects");
    }
    if contained {
        let (length, strict) = win32::environment_into("AVE_CI_REQUIRE_EMPTY_JOB", 2);
        let require_clean_exit = code == 0 && length == 1 && strict[0] == u16::from(b'1');
        let cleanup = empty_job(job, require_clean_exit);
        if cleanup == JobCleanup::Failed {
            code = 125;
        } else if !win32::write_all(receipt, b"0") {
            code = fail("receipt write");
        } else if require_clean_exit && cleanup != JobCleanup::AlreadyEmpty {
            code = 125;
        }
        win32::close(receipt);
    }
    if held {
        // Teardown is bounded as a whole; a stalled helper or job query ends the run unconfirmed.
        if start_deadline(10_000, UNCONFIRMED).is_none() {
            end_held(UNCONFIRMED, 125, null_mut());
        }
        let stopped = result == win32::WAIT_OBJECT_0 && job_has_live_descendants(job, child.process_id);
        // Every process the command started is in this job, so its emptiness is the whole reap.
        if result > win32::WAIT_OBJECT_0 + 1 || empty_job(job, false) == JobCleanup::Failed {
            end_held(UNCONFIRMED, 125, null_mut());
        }
        confirm_held_directory(hold);
        let record = format!("AVJ1 ok {code} {}\n", u8::from(stopped));
        end_held(Box::leak(record.into_boxed_str()).as_bytes(), code, null_mut());
    }
    if extension_stdio
        && (result > win32::WAIT_OBJECT_0 + 1
            || empty_job(job, false) == JobCleanup::Failed
            || !report_extension_job(extension_report, 2, child.process_id, code))
    {
        code = 125;
    }
    // A completed root command must not leave descendants retaining its pipes.
    win32::close(job);
    win32::close(child.process());
    if !owner.is_null() {
        win32::close(owner);
    }
    // ExitProcess also stops the blocking owner reader on normal command exit.
    code
}
