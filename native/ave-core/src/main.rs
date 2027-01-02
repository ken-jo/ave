// The host supplies the pipes. Neither the relay nor the shared owner needs a console.
#![cfg_attr(all(windows, not(test)), windows_subsystem = "windows")]

//! Private core services and a separate per-command Windows job role.
#[cfg(windows)]
mod journal;
mod owner;
#[cfg(any(windows, test))]
mod policy;
mod protocol;
mod session_control;
#[cfg(windows)]
mod session_search;
#[cfg(test)]
mod tests;
#[cfg(windows)]
mod windows_configuration;
#[cfg(windows)]
mod windows_pipe;
#[cfg(windows)]
mod windows_profile;
#[cfg(windows)]
mod windows_queries;
#[cfg(windows)]
mod windows_session;

use std::io::{self, Read};
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, Ordering};

// The parent can close fd 3 even if another process holds a copy of stdin.
// Keep the monitor active until the shutdown receipt has actually flushed.
static STOPPED: AtomicBool = AtomicBool::new(false);

fn run() -> io::Result<()> {
    let args = || std::env::args_os().skip(1);
    #[cfg(windows)]
    if !ave_job::has_host_token() {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    #[cfg(windows)]
    if args().eq(["--session-host"]) {
        return windows_session::host();
    }
    let shared = cfg!(windows) && args().eq(["--shared-stdio"]);
    if !shared && !args().eq(["--stdio"]) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut owner = owner::open()?;
    let mut key = [0; 32];
    owner.read_exact(&mut key)?;
    std::thread::Builder::new()
        .name("owner".into())
        .spawn(move || {
            // No other data is valid. A write, EOF or read failure ends this session.
            let _ = owner.read_exact(&mut [0]);
            if !STOPPED.load(Ordering::Acquire) {
                std::process::exit(1);
            }
        })?;
    #[cfg(windows)]
    if shared {
        windows_session::relay(key)?;
    }
    if !shared {
        protocol::serve(io::stdin().lock(), io::stdout().lock(), key)?;
    }
    STOPPED.store(true, Ordering::Release);
    Ok(())
}

fn main() -> ExitCode {
    #[cfg(windows)]
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--windows-job")) {
        ave_job::run_windows_job()
    }
    if run().is_ok() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}
