use std::fs::File;
use std::io;
use std::os::fd::{BorrowedFd, FromRawFd};
use std::os::unix::net::UnixStream;

unsafe extern "C" {
    fn getppid() -> i32;
    fn getpgrp() -> i32;
    fn fcntl(fd: i32, cmd: i32, ...) -> i32;
}

const F_GETFD: i32 = 1;
const F_SETFD: i32 = 2;
const FD_CLOEXEC: i32 = 1;

fn validate_endpoint(fd: BorrowedFd<'_>) -> io::Result<()> {
    use std::os::fd::AsRawFd;

    unsafe extern "C" {
        fn getsockopt(fd: i32, level: i32, name: i32, value: *mut i32, size: *mut u32) -> i32;
    }
    #[cfg(target_os = "linux")]
    const SOCKET_TYPE: (i32, i32) = (1, 3);
    #[cfg(target_os = "macos")]
    const SOCKET_TYPE: (i32, i32) = (0xffff, 0x1008);
    const SOCK_STREAM: i32 = 1;

    let mut kind = 0;
    let mut size = size_of::<i32>() as u32;
    // SO_TYPE writes one int. Both targets use a 32-bit socklen_t.
    if unsafe {
        getsockopt(
            fd.as_raw_fd(),
            SOCKET_TYPE.0,
            SOCKET_TYPE.1,
            &mut kind,
            &mut size,
        )
    } != 0
        || size != size_of::<i32>() as u32
        || kind != SOCK_STREAM
    {
        return Err(io::Error::other("Invalid helper descriptor type"));
    }
    // Address decoding checks the family. Check both ends since a client
    // connecting to a pathname can itself have an unnamed address.
    let stream = UnixStream::from(fd.try_clone_to_owned()?);
    if !stream.local_addr()?.is_unnamed() || !stream.peer_addr()?.is_unnamed() {
        return Err(io::Error::other("Invalid helper descriptor address"));
    }
    Ok(())
}

// Do this before opening the image or starting any threads. Drop the directory
// iterator before testing the entries so its own descriptor is excluded.
fn check_descriptors() -> io::Result<()> {
    let descriptors = std::fs::read_dir("/dev/fd")?
        .map(|entry| {
            entry?
                .file_name()
                .to_string_lossy()
                .parse::<i32>()
                .map_err(io::Error::other)
        })
        .collect::<io::Result<Vec<_>>>()?;
    for fd in descriptors {
        if fd > 3 && unsafe { fcntl(fd, F_GETFD) } >= 0 {
            return Err(io::Error::other("Unexpected inherited descriptor"));
        }
    }
    for fd in 0..=3 {
        if unsafe { fcntl(fd, F_SETFD, FD_CLOEXEC) } < 0 {
            return Err(io::Error::other("Missing inherited descriptor"));
        }
        // The successful flag update confirms this inherited fd is open.
        validate_endpoint(unsafe { BorrowedFd::borrow_raw(fd) })?;
    }
    Ok(())
}

pub fn owner_pipe() -> io::Result<UnixStream> {
    check_descriptors()?;
    let mut args = std::env::args_os().skip(1);
    let parent = args.next().and_then(|s| s.to_str()?.parse::<i32>().ok());
    // A new process group belongs to this daemon. Never attach to a reparented process.
    let parent = parent
        .filter(|&pid| pid > 0 && pid == unsafe { getppid() })
        .ok_or_else(|| io::Error::other("Missing helper parent"))?;
    if args.next().is_some() || unsafe { getpgrp() } as u32 != std::process::id() {
        return Err(io::Error::other("Invalid helper launch"));
    }
    watch_parent(parent)?;
    if unsafe { getppid() } != parent {
        return Err(io::Error::other("Helper parent changed"));
    }
    // Main passed a dedicated socketpair endpoint at 3. No other object owns it.
    Ok(unsafe { UnixStream::from_raw_fd(3) })
}

pub fn hold_image() -> io::Result<File> {
    #[cfg(target_os = "linux")]
    let image = "/proc/self/exe";
    #[cfg(target_os = "macos")]
    let image = std::env::current_exe()?;
    File::open(image)
}

#[cfg(target_os = "linux")]
fn watch_parent(_: i32) -> io::Result<()> {
    unsafe extern "C" {
        fn prctl(option: i32, ...) -> i32;
    }
    const PR_SET_PDEATHSIG: i32 = 1;
    const SIGKILL: usize = 9;
    if unsafe { prctl(PR_SET_PDEATHSIG, SIGKILL, 0usize, 0usize, 0usize) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn watch_parent(parent: i32) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    #[repr(C)]
    #[derive(Default)]
    struct Event {
        ident: u64,
        filter: i16,
        flags: u16,
        fflags: u32,
        data: i64,
        udata: u64,
        ext: [u64; 2],
    }
    unsafe extern "C" {
        fn kqueue() -> i32;
        fn kevent64(
            queue: i32,
            changes: *const Event,
            count: i32,
            events: *mut Event,
            size: i32,
            flags: u32,
            timeout: *const std::ffi::c_void,
        ) -> i32;
    }
    const EVFILT_PROC: i16 = -5;
    const EV_ADD: u16 = 1;
    const EV_ONESHOT: u16 = 0x10;
    const NOTE_EXIT: u32 = 0x80000000;
    let fd = unsafe { kqueue() };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // The new queue is private to the monitor and registration completes before ready.
    let queue = unsafe { File::from_raw_fd(fd) };
    let change = Event {
        ident: parent as u64,
        filter: EVFILT_PROC,
        flags: EV_ADD | EV_ONESHOT,
        fflags: NOTE_EXIT,
        ..Event::default()
    };
    if unsafe { fcntl(fd, F_SETFD, FD_CLOEXEC) } < 0
        || unsafe { kevent64(fd, &change, 1, std::ptr::null_mut(), 0, 0, std::ptr::null()) } != 0
    {
        return Err(io::Error::last_os_error());
    }
    std::thread::Builder::new().spawn(move || {
        let mut event = Event::default();
        loop {
            let result = unsafe {
                kevent64(
                    queue.as_raw_fd(),
                    std::ptr::null(),
                    0,
                    &mut event,
                    1,
                    0,
                    std::ptr::null(),
                )
            };
            if result == -1 && io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                continue;
            }
            std::process::exit(if result == 1 && event.fflags & NOTE_EXIT != 0 {
                0
            } else {
                1
            });
        }
    })?;
    Ok(())
}

#[cfg(target_os = "macos")]
pub fn authenticate(key: &[u8; 32], data: &[u8]) -> io::Result<[u8; 32]> {
    unsafe extern "C" {
        fn CCHmac(
            algorithm: u32,
            key: *const u8,
            key_len: usize,
            data: *const u8,
            len: usize,
            output: *mut u8,
        );
    }
    const SHA256: u32 = 2;
    let mut output = [0; 32];
    // The digest is 32 bytes. The inputs remain live for this synchronous call.
    unsafe {
        CCHmac(
            SHA256,
            key.as_ptr(),
            key.len(),
            data.as_ptr(),
            data.len(),
            output.as_mut_ptr(),
        )
    };
    Ok(output)
}

#[cfg(target_os = "linux")]
pub fn authenticate(key: &[u8; 32], data: &[u8]) -> io::Result<[u8; 32]> {
    use std::ffi::{c_char, c_void};
    use std::ptr::null;
    use std::sync::OnceLock;

    // Resolve the system MAC provider at runtime so a cross build needs no
    // host copy of the target's library. Keep it loaded for the process lifetime.
    type Mac = unsafe extern "C" fn(
        *mut c_void,
        *const c_char,
        *const c_char,
        *const c_char,
        *const c_void,
        *const u8,
        usize,
        *const u8,
        usize,
        *mut u8,
        usize,
        *mut usize,
    ) -> *mut u8;
    #[link(name = "dl")]
    unsafe extern "C" {
        fn dlopen(name: *const c_char, flags: i32) -> *mut c_void;
        fn dlsym(handle: *mut c_void, name: *const c_char) -> *mut c_void;
    }
    static MAC: OnceLock<Option<Mac>> = OnceLock::new();
    let mac = MAC
        .get_or_init(|| {
            const RTLD_NOW: i32 = 2;
            let handle = unsafe { dlopen(c"libcrypto.so.3".as_ptr(), RTLD_NOW) };
            if handle.is_null() {
                return None;
            }
            let symbol = unsafe { dlsym(handle, c"EVP_Q_mac".as_ptr()) };
            // The versioned library exports this symbol with the exact ABI above.
            (!symbol.is_null()).then(|| unsafe { std::mem::transmute::<*mut c_void, Mac>(symbol) })
        })
        .ok_or_else(|| io::Error::other("HMAC provider unavailable"))?;
    let mut output = [0; 32];
    let mut size = 0;
    // Inputs and the bounded result live until the synchronous call returns.
    let result = unsafe {
        mac(
            std::ptr::null_mut(),
            c"HMAC".as_ptr(),
            null(),
            c"SHA256".as_ptr(),
            null(),
            key.as_ptr(),
            key.len(),
            data.as_ptr(),
            data.len(),
            output.as_mut_ptr(),
            output.len(),
            &mut size,
        )
    };
    if result.is_null() || size != 32 {
        return Err(io::Error::other("HMAC failed"));
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::fd::AsFd;
    use std::os::unix::net::{UnixDatagram, UnixListener};

    #[test]
    fn accepts_connected_unnamed_streams_only() -> io::Result<()> {
        let (left, right) = UnixStream::pair()?;
        validate_endpoint(left.as_fd())?;
        validate_endpoint(right.as_fd())?;
        let (datagram, _peer) = UnixDatagram::pair()?;
        assert!(validate_endpoint(datagram.as_fd()).is_err());
        assert!(validate_endpoint(File::open("/dev/null")?.as_fd()).is_err());
        let (reader, writer) = std::io::pipe()?;
        assert!(validate_endpoint(reader.as_fd()).is_err());
        assert!(validate_endpoint(writer.as_fd()).is_err());
        Ok(())
    }

    #[test]
    fn rejects_both_ends_of_a_named_connection() -> io::Result<()> {
        let path = std::env::temp_dir().join(format!("ave-{}.sock", std::process::id()));
        let listener = UnixListener::bind(&path)?;
        let client = UnixStream::connect(&path)?;
        let (server, _) = listener.accept()?;
        std::fs::remove_file(path)?;
        assert!(validate_endpoint(listener.as_fd()).is_err());
        assert!(validate_endpoint(client.as_fd()).is_err());
        assert!(validate_endpoint(server.as_fd()).is_err());
        Ok(())
    }
}
