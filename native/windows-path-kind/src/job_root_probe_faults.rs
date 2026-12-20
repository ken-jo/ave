//! Test faults for `ave-job-root-probe-fixture.exe`. Each fault wraps the live provider or hooks and
//! replaces one decoded OS value after the live read, so the probe's comparisons run unchanged.

use crate::job_root_probe::process::{RawCwd, RawProcessRow, RawProcessSnapshot, SnapshotOpenError};
use crate::job_root_probe::win32::GetCurrentProcessId;
use crate::job_root_probe::{LiveProcessProvider, NoopHooks, ProbeHooks, ProcessProvider};
use std::collections::BTreeMap;
use std::io::{BufRead, Write};
use std::time::Duration;

#[derive(Clone, Copy)]
enum CwdFault {
    OpenProcess,
    NtQuery,
    ReadMemory,
    TooLong,
}

#[derive(Default)]
pub(crate) struct Faults {
    cwd_errors: BTreeMap<u32, CwdFault>,
    clear_image: Vec<u32>,
    clear_cmdline: Vec<u32>,
    clear_pid: Vec<u32>,
    invalid_image: Vec<u32>,
    invalid_created: Vec<u32>,
    self_cmdline_null: bool,
    walk_error: Option<u32>,
    force_processes_limited: bool,
    prepend_idle: usize,
    prepend_matches: usize,
    process_stall_ms: Option<u64>,
    process_throw: bool,
    near_capacity: Option<(usize, bool)>,
    skip_process_scan: bool,
    before_open: Vec<String>,
    before_pin: Vec<String>,
    unpinnable: Vec<String>,
    during_holder_query: Vec<String>,
}

fn pid_and(value: &str) -> Result<(u32, &str), ()> {
    let (pid, rest) = value.split_once(':').ok_or(())?;
    Ok((pid.parse().map_err(|_| ())?, rest))
}

fn nonempty(value: &str) -> Result<String, ()> {
    if value.is_empty() { Err(()) } else { Ok(value.to_owned()) }
}

impl Faults {
    fn add(&mut self, spec: &str) -> Result<(), ()> {
        let (name, value) = match spec.split_once('=') {
            Some((name, value)) => (name, Some(value)),
            None => (spec, None),
        };
        match (name, value) {
            ("cwd-error", Some(value)) => {
                let (pid, kind) = pid_and(value)?;
                let kind = match kind {
                    "open-process" => CwdFault::OpenProcess,
                    "nt-query" => CwdFault::NtQuery,
                    "rpm" => CwdFault::ReadMemory,
                    "cwd-too-long" => CwdFault::TooLong,
                    _ => return Err(()),
                };
                self.cwd_errors.insert(pid, kind);
            }
            ("clear-field", Some(value)) => match pid_and(value)? {
                (pid, "image") => self.clear_image.push(pid),
                (pid, "cmdline") => self.clear_cmdline.push(pid),
                (pid, "pid") => self.clear_pid.push(pid),
                _ => return Err(()),
            },
            ("invalid-image", Some(value)) => self.invalid_image.push(value.parse().map_err(|_| ())?),
            ("invalid-created", Some(value)) => self.invalid_created.push(value.parse().map_err(|_| ())?),
            ("self-cmdline-null", None) => self.self_cmdline_null = true,
            ("walk-error", Some(value)) => self.walk_error = Some(value.parse().map_err(|_| ())?),
            ("force-processes-limited", None) => self.force_processes_limited = true,
            ("prepend-idle", Some(value)) => self.prepend_idle = value.parse().map_err(|_| ())?,
            ("prepend-matches", Some(value)) => self.prepend_matches = value.parse().map_err(|_| ())?,
            ("process-stall", Some(value)) => self.process_stall_ms = Some(value.parse().map_err(|_| ())?),
            ("process-throw", None) => self.process_throw = true,
            ("near-capacity", Some(value)) => {
                let (rows, progress) = value.split_once(':').ok_or(())?;
                let progress = match progress {
                    "0" => false,
                    "1" => true,
                    _ => return Err(()),
                };
                self.near_capacity = Some((rows.parse().map_err(|_| ())?, progress));
            }
            ("skip-process-scan", None) => self.skip_process_scan = true,
            ("hook-before-open", Some(value)) => self.before_open.push(nonempty(value)?),
            ("hook-before-pin", Some(value)) => self.before_pin.push(nonempty(value)?),
            ("unpinnable", Some(value)) => self.unpinnable.push(nonempty(value)?),
            ("hook-during-holder-query", Some(value)) => self.during_holder_query.push(nonempty(value)?),
            _ => return Err(()),
        }
        Ok(())
    }
}

/// Splits repeated `--fault <spec>` pairs from the arguments the probe parser accepts.
pub(crate) fn split_faults(args: &[String]) -> Result<(Faults, Vec<String>), ()> {
    let mut faults = Faults::default();
    let mut rest = Vec::new();
    let mut items = args.iter();
    while let Some(arg) = items.next() {
        if arg == "--fault" {
            faults.add(items.next().ok_or(())?)?;
        } else {
            rest.push(arg.clone());
        }
    }
    Ok((faults, rest))
}

// Kernel PIDs are multiples of four, so synthetic PIDs cannot name a live process.
const NEAR_CAPACITY_PID: u32 = 42;
const LIMITED_BASE: u32 = 800_002;
const MATCH_BASE: u32 = 900_002;
const LIMITED_ROWS: u32 = 1000;

#[derive(Clone, Copy, PartialEq)]
enum Synthetic {
    CwdLimit,
    Match,
}

pub(crate) struct FaultProcessProvider<'a> {
    pub inner: LiveProcessProvider,
    pub faults: &'a Faults,
    pub root: String,
}

impl FaultProcessProvider<'_> {
    fn synthetic(&self, pid: u32) -> Option<Synthetic> {
        let in_run = |base: u32, count: u32| pid >= base && (pid - base) % 4 == 0 && (pid - base) / 4 < count;
        if pid == NEAR_CAPACITY_PID && self.faults.near_capacity.is_some() {
            return Some(Synthetic::CwdLimit);
        }
        if self.faults.force_processes_limited && in_run(LIMITED_BASE, LIMITED_ROWS) {
            return Some(Synthetic::CwdLimit);
        }
        if in_run(MATCH_BASE, self.faults.prepend_matches as u32) {
            return Some(Synthetic::Match);
        }
        None
    }
}

fn synthetic_row(pid: u32) -> RawProcessRow {
    RawProcessRow { pid: Some(pid), parent_pid: 0, exe_name: "idle.exe".to_owned() }
}

impl ProcessProvider for FaultProcessProvider<'_> {
    fn snapshot(&self) -> Result<RawProcessSnapshot, SnapshotOpenError> {
        if self.faults.process_throw {
            return Err(SnapshotOpenError { win32_error: 5, internal_detail: Some("SYNTHETIC-PRIVATE".to_owned()) });
        }
        if let Some(ms) = self.faults.process_stall_ms {
            std::thread::sleep(Duration::from_millis(ms));
        }
        if self.faults.skip_process_scan {
            return Ok(RawProcessSnapshot { rows: Vec::new(), walk_end_error: 18 });
        }
        let mut live = self.inner.snapshot()?;
        if let Some(code) = self.faults.walk_error {
            live.walk_end_error = code;
        }
        for row in &mut live.rows {
            if row.pid.is_some_and(|pid| self.faults.clear_pid.contains(&pid)) {
                row.pid = None;
            }
        }
        let mut rows = Vec::new();
        if let Some((count, _)) = self.faults.near_capacity {
            let current = unsafe { GetCurrentProcessId() };
            live.rows.retain(|row| row.pid == Some(current));
            rows.extend((0..count).map(|_| synthetic_row(NEAR_CAPACITY_PID)));
        }
        rows.extend((0..self.faults.prepend_idle).map(|_| synthetic_row(0)));
        rows.extend((0..self.faults.prepend_matches as u32).map(|index| synthetic_row(MATCH_BASE + 4 * index)));
        if self.faults.force_processes_limited {
            rows.extend((0..LIMITED_ROWS).map(|index| synthetic_row(LIMITED_BASE + 4 * index)));
        }
        rows.append(&mut live.rows);
        Ok(RawProcessSnapshot { rows, walk_end_error: live.walk_end_error })
    }

    fn read_image(&self, pid: u32) -> Option<String> {
        match self.synthetic(pid) {
            Some(Synthetic::CwdLimit) => return Some(r"C:\ave-synthetic\idle.exe".to_owned()),
            Some(Synthetic::Match) => return Some(format!(r"{}\example.exe", self.root.trim_end_matches('\\'))),
            None => {}
        }
        let image = self.inner.read_image(pid);
        if self.faults.clear_image.contains(&pid) {
            return None;
        }
        if self.faults.invalid_image.contains(&pid) {
            return Some("C:\\example\0.exe".to_owned());
        }
        image
    }

    fn read_cmdline(&self, pid: u32) -> Option<String> {
        if self.synthetic(pid).is_some() {
            return Some("idle.exe".to_owned());
        }
        let line = self.inner.read_cmdline(pid);
        if self.faults.clear_cmdline.contains(&pid)
            || (self.faults.self_cmdline_null && pid == unsafe { GetCurrentProcessId() })
        {
            return None;
        }
        line
    }

    fn read_created(&self, pid: u32) -> Option<String> {
        if self.synthetic(pid).is_some() {
            return None;
        }
        let created = self.inner.read_created(pid);
        if self.faults.invalid_created.contains(&pid) {
            return Some("invalid timestamp".to_owned());
        }
        created
    }

    fn read_cwd(&self, pid: u32) -> RawCwd {
        match self.synthetic(pid) {
            Some(Synthetic::CwdLimit) => return RawCwd::Bytes(vec![0u8; 4098]),
            Some(Synthetic::Match) => {
                return RawCwd::Bytes(r"C:\ave-synthetic\".encode_utf16().flat_map(u16::to_le_bytes).collect());
            }
            None => {}
        }
        let cwd = self.inner.read_cwd(pid);
        match self.faults.cwd_errors.get(&pid) {
            Some(CwdFault::OpenProcess) => RawCwd::OpenProcessFailed,
            Some(CwdFault::NtQuery) => RawCwd::NtQueryFailed,
            Some(CwdFault::ReadMemory) => RawCwd::ReadProcessMemoryFailed,
            Some(CwdFault::TooLong) => RawCwd::Bytes(vec![0u8; 4098]),
            None => cwd,
        }
    }
}

pub(crate) struct FaultHooks<'a> {
    pub inner: NoopHooks,
    pub faults: &'a Faults,
}

/// Announces the stage on stderr and waits for one input line, so the test can change the tree.
fn pause(stage: &str) {
    let mut error = std::io::stderr();
    let _ = write!(error, "HOOK:{stage}\n");
    let _ = error.flush();
    let mut line = String::new();
    let _ = std::io::stdin().lock().read_line(&mut line);
}

impl ProbeHooks for FaultHooks<'_> {
    fn before_open(&self, path: &str) {
        if self.faults.before_open.iter().any(|known| known == path) {
            pause("before-open");
        }
        self.inner.before_open(path);
    }

    fn before_pin(&self, path: &str) {
        if self.faults.before_pin.iter().any(|known| known == path) {
            pause("before-pin");
        }
        self.inner.before_pin(path);
    }

    fn allow_pin(&self, path: &str) -> bool {
        self.inner.allow_pin(path) && !self.faults.unpinnable.iter().any(|known| known == path)
    }

    fn during_holder_query(&self, path: &str) {
        if self.faults.during_holder_query.iter().any(|known| known == path) {
            pause("during-holder-query");
        }
        self.inner.during_holder_query(path);
    }

    fn allow_process_progress(&self) -> bool {
        self.inner.allow_process_progress() && self.faults.near_capacity.is_none_or(|(_, progress)| progress)
    }
}

#[cfg(test)]
mod tests {
    use super::split_faults;

    fn split(items: &[&str]) -> Result<Vec<String>, ()> {
        split_faults(&items.iter().map(|item| (*item).to_owned()).collect::<Vec<_>>()).map(|(_, rest)| rest)
    }

    #[test]
    fn fault_names_are_closed() {
        assert_eq!(split(&["--fault", "cwd-error=8:rpm", "--mode", "full"]), Ok(vec!["--mode".to_owned(), "full".to_owned()]));
        assert!(split(&["--fault", "near-capacity=3:1", "--fault", "process-throw"]).is_ok());
        for rejected in [
            &["--fault"][..],
            &["--fault", "unknown"],
            &["--fault", "cwd-error=8:other"],
            &["--fault", "cwd-error=x:rpm"],
            &["--fault", "process-throw=1"],
            &["--fault", "near-capacity=3:2"],
            &["--fault", "hook-before-open="],
            &["--fault", "walk-error"],
        ] {
            assert_eq!(split(rejected), Err(()), "{rejected:?}");
        }
    }
}
