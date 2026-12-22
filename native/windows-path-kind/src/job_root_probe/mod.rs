//! CI job-root probe: a bounded, read-only report of what can still reach an isolated job root,
//! streamed as one JSON record per line for `.github/scripts/job-root-diagnostic.mjs`.

pub(crate) mod format;
pub(crate) mod fs_walk;
pub(crate) mod process;
#[cfg(test)]
mod tests;
pub(crate) mod win32;

pub(crate) use fs_walk::{NoopHooks, ProbeHooks};
pub(crate) use process::{LiveProcessProvider, ProcessProvider};

use crate::windows::{GetStdHandle, STDOUT, write_all};
use std::time::Instant;

pub(crate) const OUTPUT_LIMIT: usize = 64 * 1024;
pub(crate) const RESULT_LIMIT: usize = 20;
pub(crate) const DENY_LIMIT: usize = 8;
pub(crate) const FILE_OUTPUT_LIMIT: usize = 32 * 1024;
pub(crate) const HOLDER_OUTPUT_LIMIT: usize = 52 * 1024;
pub(crate) const STATUS_RESERVE: usize = 1024;
pub(crate) const PROCESS_MATCH_RESERVE: usize = 2048;
// Each progress milestone is a small numeric record with its own wire allowance.
const PROCESS_PROGRESS_OUTPUT_LIMIT: usize = 512;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Mode {
    Preflight,
    Full,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Args {
    pub mode: Mode,
    pub root: String,
}

/// Accepts exactly `--mode <preflight|full>` and `--root <path>`, each once, in either order.
pub(crate) fn parse_cli_args(args: &[String]) -> Result<Args, ()> {
    let (mut mode, mut root) = (None, None);
    let mut items = args.iter();
    while let Some(flag) = items.next() {
        let value = items.next().ok_or(())?;
        match flag.as_str() {
            "--mode" if mode.is_none() => {
                mode = Some(match value.as_str() {
                    "preflight" => Mode::Preflight,
                    "full" => Mode::Full,
                    _ => return Err(()),
                });
            }
            "--root" if root.is_none() && !value.is_empty() => root = Some(value.clone()),
            _ => return Err(()),
        }
    }
    Ok(Args { mode: mode.ok_or(())?, root: root.ok_or(())? })
}

/// The root as given, its prefix with one trailing separator, and its final name.
pub(crate) struct Root {
    pub text: String,
    pub path: Vec<u16>,
    pub prefix: Vec<u16>,
    pub leaf: Vec<u16>,
}

impl Root {
    pub(crate) fn new(text: &str) -> Self {
        let path: Vec<u16> = text.encode_utf16().collect();
        let mut trimmed = path.as_slice();
        while let [rest @ .., 92] = trimmed {
            trimmed = rest;
        }
        let mut prefix = trimmed.to_vec();
        prefix.push(92);
        let start = trimmed.iter().rposition(|unit| matches!(unit, 92 | 47 | 58)).map_or(0, |index| index + 1);
        Self { text: text.to_owned(), leaf: trimmed[start..].to_vec(), path, prefix }
    }
}

/// Line writer with the report's byte budgets: `line + CRLF` counts against the caller's limit,
/// progress milestones against their own allowance.
pub(crate) struct EvidenceWriter {
    output_bytes: usize,
    progress_bytes: usize,
}

impl EvidenceWriter {
    pub(crate) fn new() -> Self {
        Self { output_bytes: 0, progress_bytes: 0 }
    }

    fn emit(line: &str) {
        let _ = write_all(unsafe { GetStdHandle(STDOUT) }, format!("{line}\r\n").as_bytes());
    }

    pub(crate) fn write(&mut self, line: &str, limit: usize) -> bool {
        let size = line.len() + 2;
        if self.output_bytes + size > limit {
            return false;
        }
        self.output_bytes += size;
        Self::emit(line);
        true
    }

    pub(crate) fn write_progress(&mut self, line: &str) -> bool {
        let size = line.len() + 2;
        if self.progress_bytes + size > PROCESS_PROGRESS_OUTPUT_LIMIT {
            return false;
        }
        self.progress_bytes += size;
        Self::emit(line);
        true
    }
}

/// Writes the report. The full mode reports surviving entries and holders before the process scan.
pub(crate) fn run<H: ProbeHooks, P: ProcessProvider>(args: &Args, hooks: &H, provider: &P) {
    let root = Root::new(&args.root);
    let preflight = args.mode == Mode::Preflight;
    let mut writer = EvidenceWriter::new();
    if !preflight {
        fs_walk::report_files_and_holders(&root, hooks, &mut writer);
    }
    writer.write("{\"kind\":\"processScanStarted\"}", OUTPUT_LIMIT - STATUS_RESERVE);
    let started = Instant::now();
    let scan = process::find_job_processes(&root, preflight, provider, hooks, &mut writer);
    let elapsed = started.elapsed().as_millis();
    writer.write(
        &format!(
            "{{\"kind\":\"processes\",\"failed\":{},\"limited\":{},\"reason\":{},\"matchLimited\":{},\"byteLimited\":{},\
             \"inspected\":{},\"elapsedMs\":{elapsed}}}",
            scan.failure.is_some(),
            scan.match_limited || scan.byte_limited,
            format::json_optional(scan.failure.as_deref()),
            scan.match_limited,
            scan.byte_limited,
            scan.inspected,
        ),
        OUTPUT_LIMIT,
    );
}
