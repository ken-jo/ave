#![cfg(windows)]

mod job_root_probe;
#[allow(dead_code)]
mod security;
#[allow(dead_code)]
mod windows;

use job_root_probe::{LiveProcessProvider, NoopHooks};
use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Option<Vec<String>> = std::env::args_os().skip(1).map(|arg| arg.into_string().ok()).collect();
    match args.as_deref().map(job_root_probe::parse_cli_args) {
        Some(Ok(args)) => {
            job_root_probe::run(&args, &NoopHooks, &LiveProcessProvider);
            ExitCode::SUCCESS
        }
        _ => ExitCode::from(2),
    }
}
