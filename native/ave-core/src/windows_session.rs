//! Per-logon core. The small stdio client owns the host's lifetime pipe,
//! never the profile, pending grants or SQLite writer. Only election may
//! retry. After sending the first credential no request can be replayed.
use crate::windows_pipe::{self, Connection};
use std::io::{self, BufReader, BufWriter, ErrorKind, Read, Write};
use std::thread;
use std::time::{Duration, Instant};

const STARTUP: Duration = Duration::from_secs(4);
const IDLE: Duration = Duration::from_millis(500);
const MAX_CLIENTS: usize = 16;

// The daemon can outlive any one host. In particular, inheriting a CRT
// descriptor or stderr from the electing relay keeps that host waiting for
// ChildProcess "close" even after the relay has exited.
fn launch_host(path: &std::path::Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::*;

    let wide = |s: &std::ffi::OsStr| s.encode_wide().chain([0]).collect::<Vec<_>>();
    let image = wide(path.as_os_str());
    let directory = wide(path.parent().ok_or(ErrorKind::InvalidInput)?.as_os_str());
    let mut command = "ave-core.exe --session-host\0"
        .encode_utf16()
        .collect::<Vec<_>>();
    let mut root = std::ffi::OsString::from("SystemRoot=");
    root.push(std::env::var_os("SystemRoot").ok_or(ErrorKind::NotFound)?);
    let mut environment = wide(&root);
    environment.push(0);
    let startup = STARTUPINFOW {
        cb: std::mem::size_of::<STARTUPINFOW>() as u32,
        ..Default::default()
    };
    let mut child = PROCESS_INFORMATION::default();
    // SAFETY: the pinned image and terminated UTF-16 buffers remain live
    // throughout the call. No relay handle is inheritable by this launch.
    let ok = unsafe {
        CreateProcessW(
            image.as_ptr(),
            command.as_mut_ptr(),
            null(),
            null(),
            0,
            CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
            environment.as_ptr().cast(),
            directory.as_ptr(),
            &startup,
            &mut child,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: successful creation returns two handles owned by this caller.
    unsafe {
        CloseHandle(child.hThread);
        CloseHandle(child.hProcess);
    }
    Ok(())
}

fn join() -> io::Result<Connection> {
    let start = Instant::now();
    let mut launch = None;
    loop {
        match windows_pipe::connect() {
            Ok(mut channel) => {
                // The OS can complete CreateFile just as the last owner is
                // retiring. Wait for admission before disclosing the key.
                let mut hello = [0];
                match channel.read_timeout(&mut hello, 1000)? {
                    1 if hello == [1] => return Ok(channel),
                    0 => {}
                    _ => return Err(ErrorKind::InvalidData.into()),
                }
            }
            Err(e) if e.kind() == ErrorKind::NotFound => {
                if launch.is_none() {
                    // Keep the loaded section and all parent directories pinned
                    // until the independent pipe owner has identified itself.
                    let image = windows_pipe::pin_executable()?;
                    launch_host(image.path())?;
                    launch = Some(image);
                }
            }
            Err(e) if e.kind() == ErrorKind::WouldBlock => {}
            Err(e) => return Err(e),
        }
        if start.elapsed() >= STARTUP {
            return Err(ErrorKind::TimedOut.into());
        }
        thread::sleep(Duration::from_millis(8));
    }
}

pub(crate) fn relay(mut key: [u8; 32]) -> io::Result<()> {
    // A supervisor may offer a new input after a failed automatic replacement.
    // Only a timeout before sending the key is eligible. Never classify a
    // rejected handshake or an uncertain write by its eventual exit status.
    let mut channel = match join() {
        Err(error) if error.kind() == ErrorKind::TimedOut => std::process::exit(75),
        result => result?,
    };
    channel.write_all(&key)?;
    key.fill(0);
    let mut writer = channel.try_clone()?;
    thread::Builder::new()
        .name("to-core".into())
        .spawn(move || {
            // No stdin is valid after EOF, even if the separate owner pipe is
            // still open. Exit drops both handles and cancels this client only.
            // Match the pipe quota so a bulk upload does not fragment into
            // 8 KiB writes. Forward each short read immediately for RPCs.
            let mut input = io::stdin().lock();
            let mut block = [0; 65536];
            while let Ok(n) = input.read(&mut block) {
                if n == 0 || writer.write_all(&block[..n]).is_err() {
                    break;
                }
            }
            if !crate::STOPPED.load(std::sync::atomic::Ordering::Acquire) {
                std::process::exit(1);
            }
        })?;
    // The host sends only JSON on this direction. A terminal NUL is the
    // daemon's acknowledgement after it has released this profile. Bare EOF
    // always indicates loss, even if a request was pending at that instant.
    let mut out = io::stdout().lock();
    let mut bytes = [0; 32 * 1024];
    loop {
        let n = channel.read(&mut bytes)?;
        if n == 0 {
            return Err(ErrorKind::UnexpectedEof.into());
        }
        if let Some(end) = bytes[..n].iter().position(|&b| b == 0) {
            // Receiving the receipt lets Electron immediately close stdin.
            // Disarm the EOF watcher before forwarding any receipt bytes.
            crate::STOPPED.store(true, std::sync::atomic::Ordering::Release);
            out.write_all(&bytes[..end])?;
            out.write_all(&bytes[end + 1..n])?;
            io::copy(&mut channel, &mut out)?;
            return out.flush();
        }
        out.write_all(&bytes[..n])?;
        out.flush()?;
    }
}

fn serve(mut connection: Connection) -> io::Result<()> {
    let mut key = [0; 32];
    connection.write_all(&[1])?;
    let mut remaining = &mut key[..];
    while !remaining.is_empty() {
        let n = connection.read_timeout(remaining, 1000)?;
        if n == 0 {
            return Err(ErrorKind::UnexpectedEof.into());
        }
        remaining = &mut remaining[n..];
    }
    let input = BufReader::with_capacity(32 * 1024, connection.try_clone()?);
    let mut output = BufWriter::new(connection.try_clone()?);
    let receipt = crate::protocol::dispatch(
        input,
        &mut output,
        key,
        || connection.peer_alive(),
        Some(Connection::read_or_complete),
    )?;
    output.write_all(&[0])?;
    crate::protocol::send(&mut output, receipt)
}

pub(crate) fn host() -> io::Result<()> {
    let mut listener = windows_pipe::Listener::bind()?;
    let mut clients: Vec<thread::JoinHandle<()>> = Vec::new();
    let mut stop = Instant::now() + STARTUP;
    loop {
        clients.retain(|c| !c.is_finished());
        if clients.is_empty() && Instant::now() >= stop {
            return Ok(());
        }
        if !clients.is_empty() {
            stop = Instant::now() + IDLE;
        }
        match listener.accept() {
            Ok(Some(connection)) if clients.len() < MAX_CLIENTS => {
                let thread = thread::Builder::new()
                    .name(format!("profile-{}", connection.peer_pid()))
                    .spawn(move || {
                        let _ = serve(connection);
                    });
                if let Ok(worker) = thread {
                    stop = Instant::now() + IDLE;
                    clients.push(worker);
                }
            }
            Ok(Some(mut busy)) => {
                let _ = busy.write_all(&[2]);
            }
            Ok(None) => {
                listener.wait_ready(100)?;
            }
            // Authentication failure is scoped to that peer. Existing
            // profiles must survive a refused connection or listener error.
            Err(e) if e.kind() == ErrorKind::PermissionDenied || !clients.is_empty() => {
                thread::sleep(Duration::from_millis(12))
            }
            Err(e) => return Err(e),
        }
    }
}
