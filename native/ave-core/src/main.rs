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

// Darwin cannot execute a descriptor path. Check the name again inside the
// child before reading any credential. This is a development consistency
// check, not a substitute for signature verification in a shipped bundle.
#[cfg(target_os = "macos")]
fn verify_image() -> io::Result<()> {
    use std::os::unix::{fs::MetadataExt, io::FromRawFd};
    // SAFETY: only the successful duplicate of the host's descriptor is owned.
    let copy = unsafe { libc::fcntl(4, libc::F_DUPFD_CLOEXEC, 5) };
    if copy == -1 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: the new descriptor has no other owner.
    let file = unsafe { std::fs::File::from_raw_fd(copy) };
    let pin = file.metadata()?;
    let image = std::fs::symlink_metadata(std::env::current_exe()?)?;
    if !image.is_file()
        || image.dev() != pin.dev()
        || image.ino() != pin.ino()
        || image.nlink() != 1
        || image.mode() & 0o7222 != 0
        || image.mode() & 0o500 != 0o500
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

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
    #[cfg(target_os = "macos")]
    let verified = args().eq(["--verified-stdio"]);
    #[cfg(not(target_os = "macos"))]
    let verified = false;
    #[cfg(target_os = "macos")]
    if verified {
        verify_image()?;
    }
    if !shared && !verified && !args().eq(["--stdio"]) {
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
