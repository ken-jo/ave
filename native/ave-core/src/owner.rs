//! The parent supplies three pipes. Reject TTYs, regular files and missing
//! descriptors before touching input or returning any protocol bytes.
use std::{fs::File, io};

#[cfg(unix)]
pub fn open() -> io::Result<File> {
    use std::os::unix::{fs::FileTypeExt, io::FromRawFd};

    fn pipe(fd: i32) -> io::Result<File> {
        // SAFETY: fcntl validates the fd. Only a successful duplicate is owned.
        let copy = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 4) };
        if copy == -1 {
            return Err(io::Error::last_os_error());
        }
        let file = unsafe { File::from_raw_fd(copy) };
        // Node uses a local socket pair for a child stdio pipe on Unix.
        let kind = file.metadata()?.file_type();
        if !kind.is_fifo() && !kind.is_socket() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        Ok(file)
    }

    pipe(0)?;
    pipe(1)?;
    pipe(3)
}

#[cfg(windows)]
pub fn open() -> io::Result<File> {
    use std::os::windows::io::{AsRawHandle, BorrowedHandle, RawHandle};
    use windows_sys::Win32::Storage::FileSystem::{FILE_TYPE_PIPE, GetFileType};

    // Node sets up fd 3 in the inherited CRT descriptor table. An invocation
    // without that descriptor must return failure rather than abort in the CRT.
    type Handler = extern "C" fn(*const u16, *const u16, *const u16, u32, usize);
    extern "C" fn invalid(_: *const u16, _: *const u16, _: *const u16, _: u32, _: usize) {}
    unsafe extern "C" {
        fn _set_thread_local_invalid_parameter_handler(handler: Option<Handler>)
        -> Option<Handler>;
        fn _get_osfhandle(fd: i32) -> isize;
    }

    // SAFETY: the handler is set only on this thread, for this one CRT call.
    let raw = unsafe {
        let previous = _set_thread_local_invalid_parameter_handler(Some(invalid));
        let handle = _get_osfhandle(3);
        _set_thread_local_invalid_parameter_handler(previous);
        handle
    };
    if raw == -1 || raw == -2 || raw == 0 {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let handle = raw as RawHandle;
    for h in [
        io::stdin().as_raw_handle(),
        io::stdout().as_raw_handle(),
        handle,
    ] {
        // SAFETY: GetFileType inspects the inherited handle without consuming it.
        if unsafe { GetFileType(h) } != FILE_TYPE_PIPE {
            return Err(io::ErrorKind::InvalidInput.into());
        }
    }
    // SAFETY: the CRT still owns fd 3. Clone it before passing it to the monitor.
    let owner = unsafe { BorrowedHandle::borrow_raw(handle) };
    Ok(File::from(owner.try_clone_to_owned()?))
}
