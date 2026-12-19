#![cfg(windows)]

#[allow(dead_code)]
#[path = "notification/events.rs"]
mod events;
#[allow(dead_code)]
#[path = "notification/paths.rs"]
mod paths;
#[allow(dead_code)]
#[path = "notification/token.rs"]
mod token;
mod uninstall_dialog;

use std::io::Write;
use std::process::ExitCode;

fn run_main() -> Result<(), String> {
    uninstall_dialog::check_disposable_gate().map_err(str::to_string)?;
    let config = uninstall_dialog::parse_args(std::env::args_os().skip(1))?;
    let report = uninstall_dialog::win32::run(&config)?;
    uninstall_dialog::win32::write_report(&config.report_path, &report)?;
    Ok(())
}

fn main() -> ExitCode {
    match run_main() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            let _ = writeln!(std::io::stderr(), "{message}");
            ExitCode::FAILURE
        }
    }
}
