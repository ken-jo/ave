#![cfg(windows)]

mod job_root_probe;
mod job_root_probe_faults;
#[allow(dead_code)]
mod security;
#[allow(dead_code)]
mod windows;

use job_root_probe::{LiveProcessProvider, NoopHooks};
use job_root_probe_faults::{FaultHooks, FaultProcessProvider, split_faults};
use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Option<Vec<String>> = std::env::args_os().skip(1).map(|arg| arg.into_string().ok()).collect();
    let Some(Ok((faults, args))) = args.as_deref().map(split_faults) else {
        return ExitCode::from(2);
    };
    let Ok(args) = job_root_probe::parse_cli_args(&args) else {
        return ExitCode::from(2);
    };
    let hooks = FaultHooks { inner: NoopHooks, faults: &faults };
    let provider = FaultProcessProvider { inner: LiveProcessProvider, faults: &faults, root: args.root.clone() };
    job_root_probe::run(&args, &hooks, &provider);
    ExitCode::SUCCESS
}
