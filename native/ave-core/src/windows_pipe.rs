//! Private full-duplex rendezvous. No endpoint name or peer identity comes
//! from a protocol frame. Keep image and process handles for the connection.
use std::cell::UnsafeCell;
use std::fs::{File, OpenOptions};
use std::io::{self, ErrorKind, Read, Write};
use std::os::windows::{
    ffi::OsStringExt,
    fs::{MetadataExt, OpenOptionsExt},
    io::{AsHandle, AsRawHandle, FromRawHandle, OwnedHandle},
};
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use windows_sys::Win32::{
    Foundation::*,
    Security::{Authorization::*, *},
    Storage::FileSystem::*,
    System::{IO::*, Pipes::*, Threading::*},
};

fn require(ok: bool) -> io::Result<()> {
    if ok {
        Ok(())
    } else {
        Err(ErrorKind::PermissionDenied.into())
    }
}

fn check(ok: i32) -> io::Result<()> {
    if ok != 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

// All callers transfer a newly owned kernel handle, never a pseudo-handle.
unsafe fn owned(h: HANDLE) -> io::Result<OwnedHandle> {
    if h == INVALID_HANDLE_VALUE || h.is_null() {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { OwnedHandle::from_raw_handle(h) })
}

fn process(pid: u32) -> io::Result<OwnedHandle> {
    // SAFETY: asks for a non-inheritable query/wait handle.
    unsafe {
        owned(OpenProcess(
            PROCESS_QUERY_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            pid,
        ))
    }
}

fn alive(process: &OwnedHandle) -> bool {
    // SAFETY: the process handle has SYNCHRONIZE rights.
    unsafe { WaitForSingleObject(process.as_raw_handle(), 0) == WAIT_TIMEOUT }
}

pub(crate) struct Executable {
    path: PathBuf,
    image: File,
    _parents: Vec<File>,
    id: FILE_ID_INFO,
}

impl Executable {
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    fn matches(&self, process: &OwnedHandle) -> bool {
        ave_job::image_section_matches(process.as_handle(), self.image.as_handle())
    }
}

pub(crate) fn pin_executable() -> io::Result<Executable> {
    // Both DOS and GLOBALROOT launches must pin the real volume root,
    // never the GLOBALROOT or Device namespace directories or a drive alias.
    let current = process(std::process::id())?;
    let mut name = vec![0u16; 32768];
    let mut size = name.len() as u32;
    check(unsafe {
        QueryFullProcessImageNameW(
            current.as_raw_handle(),
            PROCESS_NAME_NATIVE,
            name.as_mut_ptr(),
            &mut size,
        )
    })?;
    let prefix: Vec<_> = r"\Device\HarddiskVolume".encode_utf16().collect();
    let tail = name[..size as usize]
        .strip_prefix(prefix.as_slice())
        .ok_or(ErrorKind::PermissionDenied)?;
    let mut parts = tail.split(|&ch| ch == 92);
    let volume = parts.next().ok_or(ErrorKind::PermissionDenied)?;
    require(
        !volume.is_empty()
            && volume.len() < tail.len()
            && volume.iter().all(|ch| (48..=57).contains(ch)),
    )?;
    let mut root = std::ffi::OsString::from(r"\\?\GLOBALROOT");
    root.push(std::ffi::OsString::from_wide(
        &name[..prefix.len() + volume.len() + 1],
    ));
    let mut path = PathBuf::from(root);
    let mut parents = Vec::new();
    for part in parts {
        require(
            !part.is_empty()
                && !matches!(part, [46] | [46, 46])
                && !part.iter().any(|u| matches!(u, 0 | 47 | 58)),
        )?;
        let directory = OpenOptions::new()
            .access_mode(FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&path)?;
        let meta = directory.metadata()?;
        require(meta.is_dir() && meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0)?;
        parents.push(directory);
        path.push(std::ffi::OsString::from_wide(part));
    }
    require(!parents.is_empty())?;
    let image = OpenOptions::new()
        .access_mode(FILE_EXECUTE | FILE_READ_ATTRIBUTES | SYNCHRONIZE)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&path)?;
    let meta = image.metadata()?;
    require(meta.is_file() && meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0)?;
    let mut id = FILE_ID_INFO::default();
    // SAFETY: output matches the file info class and has its exact size.
    check(unsafe {
        GetFileInformationByHandleEx(
            image.as_raw_handle(),
            FileIdInfo,
            (&raw mut id).cast(),
            size_of::<FILE_ID_INFO>() as u32,
        )
    })?;
    let executable = Executable {
        path,
        image,
        _parents: parents,
        id,
    };
    require(executable.matches(&current))?;
    Ok(executable)
}

#[derive(PartialEq, Eq)]
struct Identity {
    user: Vec<u8>,
    logon: Vec<u8>,
    auth: u64,
    session: u32,
    integrity: u32,
    elevation: u32,
    filtered: u8,
}

fn identity(p: &OwnedHandle) -> io::Result<Identity> {
    let mut raw = null_mut();
    // SAFETY: p is live and the token out-pointer refers to local storage.
    check(unsafe { OpenProcessToken(p.as_raw_handle(), TOKEN_QUERY, &mut raw) })?;
    let token = unsafe { owned(raw)? };
    // These classes contain at most one SID or a fixed-size struct. A short
    // or oversized class is refused. Keep SID pointers within their buffer.
    let mut data = [0u64; 128];
    let mut query = |class, minimum: usize| -> io::Result<*const u64> {
        let mut returned = 0;
        // SAFETY: data is aligned and writable for its declared byte count.
        check(unsafe {
            GetTokenInformation(
                token.as_raw_handle(),
                class,
                data.as_mut_ptr().cast(),
                size_of_val(&data) as u32,
                &mut returned,
            )
        })?;
        require((minimum..=size_of_val(&data)).contains(&(returned as usize)))?;
        Ok(data.as_ptr())
    };
    // SAFETY: each query names its corresponding native class. Every result
    // is consumed before the next call reuses the aligned storage.
    unsafe {
        for class in [TokenIsAppContainer, TokenIsRestricted, TokenRestrictedSids] {
            require(*query(class, 4)?.cast::<u32>() == 0)?;
        }
        // Filter history alone does not mean a token still has restricting
        // SIDs. Require the same history and elevation on both endpoints.
        let filtered = *query(TokenHasRestrictions, 1)?.cast::<u8>();
        let elevation = *query(TokenElevationType, 4)?.cast::<u32>();
        let session = *query(TokenSessionId, 4)?.cast::<u32>();
        let luid = (*query(TokenStatistics, size_of::<TOKEN_STATISTICS>())?
            .cast::<TOKEN_STATISTICS>())
        .AuthenticationId;
        let auth = (luid.HighPart as u64) << 32 | luid.LowPart as u64;
        let sid = |p: PSID| -> io::Result<Vec<u8>> {
            require(!p.is_null() && IsValidSid(p) != 0)?;
            Ok(std::slice::from_raw_parts(p.cast::<u8>(), GetLengthSid(p) as usize).to_owned())
        };
        let user = sid(
            (*query(TokenUser, size_of::<TOKEN_USER>())?.cast::<TOKEN_USER>())
                .User
                .Sid,
        )?;
        let groups = &*query(TokenLogonSid, size_of::<TOKEN_GROUPS>())?.cast::<TOKEN_GROUPS>();
        require(groups.GroupCount == 1)?;
        let logon = sid(groups.Groups[0].Sid)?;
        require(logon.starts_with(&[1, 3, 0, 0, 0, 0, 0, 5, 5, 0, 0, 0]) && logon.len() == 20)?;
        let label = (*query(TokenIntegrityLevel, size_of::<TOKEN_MANDATORY_LABEL>())?
            .cast::<TOKEN_MANDATORY_LABEL>())
        .Label
        .Sid;
        require(
            !label.is_null() && IsValidSid(label) != 0 && *GetSidSubAuthorityCount(label) == 1,
        )?;
        let integrity = *GetSidSubAuthority(label, 0);
        require(integrity >= 0x2000)?;
        Ok(Identity {
            user,
            logon,
            auth,
            session,
            integrity,
            elevation,
            filtered,
        })
    }
}

struct Endpoint {
    image: Executable,
    identity: Identity,
    name: Vec<u16>,
}

impl Endpoint {
    fn local() -> io::Result<Self> {
        let image = pin_executable()?;
        let identity = identity(&process(std::process::id())?)?;
        let name = format!(
            r"\\.\pipe\ave-core-v1-{}-{:016x}-{:016x}-{:032x}",
            identity.session,
            identity.auth,
            image.id.VolumeSerialNumber,
            u128::from_le_bytes(image.id.FileId.Identifier)
        );
        Ok(Self {
            image,
            identity,
            name: name.encode_utf16().chain([0]).collect(),
        })
    }

    fn server(&self, first: bool) -> io::Result<OwnedHandle> {
        // Only this logon SID may open the instance. A user SID alone would
        // also admit a different sign-in by the same account.
        let group = &self.identity.logon;
        let hi = u32::from_le_bytes(group[12..16].try_into().unwrap());
        let lo = u32::from_le_bytes(group[16..20].try_into().unwrap());
        let sddl: Vec<_> = format!("D:P(A;;GA;;;S-1-5-5-{hi}-{lo})")
            .encode_utf16()
            .chain([0])
            .collect();
        let mut descriptor = null_mut();
        // SAFETY: SDDL is terminated. The non-inheritable descriptor stays
        // allocated through CreateNamedPipe and is then released with LocalFree.
        unsafe {
            check(ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut descriptor,
                null_mut(),
            ))?;
            let sa = SECURITY_ATTRIBUTES {
                nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: descriptor,
                bInheritHandle: 0,
            };
            let flags = PIPE_ACCESS_DUPLEX
                | FILE_FLAG_OVERLAPPED
                | if first {
                    FILE_FLAG_FIRST_PIPE_INSTANCE
                } else {
                    0
                };
            let result = owned(CreateNamedPipeW(
                self.name.as_ptr(),
                flags,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                PIPE_UNLIMITED_INSTANCES,
                65536,
                65536,
                0,
                &sa,
            ));
            LocalFree(descriptor);
            result
        }
    }
}

fn event() -> io::Result<OwnedHandle> {
    // SAFETY: no inherited handles or named object. Manual reset, initially idle.
    unsafe { owned(CreateEventW(null(), 1, 0, null())) }
}

struct Peer {
    write_failed: AtomicBool,
    _endpoint: Arc<Endpoint>,
    process: OwnedHandle,
    pid: u32,
}

pub(crate) struct Connection {
    pipe: OwnedHandle,
    event: OwnedHandle,
    peer: Arc<Peer>,
}

fn pipe_peer(pipe: &OwnedHandle, server: bool) -> io::Result<(u32, u32)> {
    let mut pid = 0;
    let mut session = 0;
    // SAFETY: the OS supplies both IDs directly from this open pipe end.
    unsafe {
        if server {
            check(GetNamedPipeClientProcessId(pipe.as_raw_handle(), &mut pid))?;
            check(GetNamedPipeClientSessionId(
                pipe.as_raw_handle(),
                &mut session,
            ))?;
        } else {
            check(GetNamedPipeServerProcessId(pipe.as_raw_handle(), &mut pid))?;
            check(GetNamedPipeServerSessionId(
                pipe.as_raw_handle(),
                &mut session,
            ))?;
        }
    }
    Ok((pid, session))
}

impl Connection {
    fn authenticate(pipe: OwnedHandle, endpoint: Arc<Endpoint>, server: bool) -> io::Result<Self> {
        let (pid, session) = pipe_peer(&pipe, server)?;
        require(pid != 0 && pid != std::process::id() && session == endpoint.identity.session)?;
        let process = process(pid)?;
        require(
            endpoint.identity == identity(&process)?
                && endpoint.image.matches(&process)
                && pipe_peer(&pipe, server)? == (pid, session)
                && alive(&process),
        )?;
        Ok(Self {
            pipe,
            event: event()?,
            peer: Arc::new(Peer {
                write_failed: AtomicBool::new(false),
                _endpoint: endpoint,
                process,
                pid,
            }),
        })
    }

    pub(crate) fn try_clone(&self) -> io::Result<Self> {
        Ok(Self {
            pipe: self.pipe.try_clone()?,
            event: event()?,
            peer: self.peer.clone(),
        })
    }

    pub(crate) fn peer_pid(&self) -> u32 {
        self.peer.pid
    }
    pub(crate) fn peer_alive(&self) -> bool {
        // Never reopen a PID, which Windows might have reassigned.
        let pid = unsafe { GetProcessId(self.peer.process.as_raw_handle()) };
        pid == self.peer_pid() && alive(&self.peer.process)
    }

    fn transfer(
        &mut self,
        length: usize,
        timeout_ms: u32,
        interrupt: Option<std::os::windows::io::BorrowedHandle<'_>>,
        begin: impl FnOnce(HANDLE, u32, *mut OVERLAPPED) -> i32,
    ) -> io::Result<usize> {
        if length == 0 {
            return Ok(0);
        }
        let mut operation = OVERLAPPED {
            hEvent: self.event.as_raw_handle(),
            ..Default::default()
        };
        let handle = self.pipe.as_raw_handle();
        if begin(
            handle,
            length.min(u32::MAX as usize) as u32,
            &raw mut operation,
        ) == 0
        {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(ERROR_IO_PENDING as i32) {
                return Err(error);
            }
            if let Some(thread) = interrupt {
                // Only the single-byte prefetch at a frame boundary is
                // interruptible. Normal reads and writes keep their deadlines.
                let handles = [self.event.as_raw_handle(), thread.as_raw_handle()];
                // SAFETY: both handles remain borrowed throughout this wait.
                let wait = unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE) };
                if wait != WAIT_OBJECT_0 {
                    let failure = (wait != WAIT_OBJECT_0 + 1).then(io::Error::last_os_error);
                    let mut count = 0;
                    // SAFETY: cancel only our overlapped read and drain it
                    // before releasing the buffer, including on wait failure.
                    let completed = unsafe {
                        CancelIoEx(handle, &raw const operation);
                        GetOverlappedResult(handle, &raw const operation, &mut count, 1)
                    };
                    if let Some(error) = failure {
                        return Err(error);
                    }
                    if completed != 0 {
                        // Input won the cancellation race. Preserve every byte.
                        return Ok(count as usize);
                    }
                    let error = io::Error::last_os_error();
                    if error.raw_os_error() == Some(ERROR_OPERATION_ABORTED as i32) {
                        return Err(ErrorKind::Interrupted.into());
                    }
                    return Err(error);
                }
            } else if timeout_ms != INFINITE {
                let wait = unsafe { WaitForSingleObject(self.event.as_raw_handle(), timeout_ms) };
                if wait != WAIT_OBJECT_0 {
                    let reason = if wait == WAIT_TIMEOUT {
                        ErrorKind::TimedOut.into()
                    } else {
                        io::Error::last_os_error()
                    };
                    // Cancel just this operation and reap it even if completion
                    // raced the timeout. The caller must retire this channel.
                    unsafe {
                        CancelIoEx(handle, &raw const operation);
                        GetOverlappedResult(handle, &raw const operation, &mut 0, 1);
                    }
                    return Err(reason);
                }
            }
        }
        let mut count = 0;
        // SAFETY: block until completion. Neither the operation nor its
        // borrowed byte buffer can move or be freed before the result.
        check(unsafe { GetOverlappedResult(handle, &raw const operation, &mut count, 1) })?;
        Ok(count as usize)
    }

    pub(crate) fn read_or_complete(
        input: &mut std::io::BufReader<Self>,
        bytes: &mut [u8],
        worker: std::os::windows::io::BorrowedHandle<'_>,
    ) -> io::Result<Option<usize>> {
        if !input.buffer().is_empty() {
            return input.read(bytes).map(Some);
        }
        // SAFETY: transfer reaps the read even when the worker finishes first.
        match input
            .get_mut()
            .transfer(bytes.len(), INFINITE, Some(worker), |h, len, op| unsafe {
                ReadFile(h, bytes.as_mut_ptr(), len, null_mut(), op)
            }) {
            Ok(0) => Err(ErrorKind::UnexpectedEof.into()),
            Ok(n) => Ok(Some(n)),
            Err(error) if error.kind() == ErrorKind::Interrupted => Ok(None),
            Err(error) => Err(error),
        }
    }

    fn write_timeout(&mut self, bytes: &[u8], timeout_ms: u32) -> io::Result<usize> {
        if self.peer.write_failed.load(Ordering::Acquire) {
            return Err(ErrorKind::BrokenPipe.into());
        }
        // SAFETY: transfer reaps cancellation before releasing this slice.
        let result = self.transfer(bytes.len(), timeout_ms, None, |h, len, op| unsafe {
            WriteFile(h, bytes.as_ptr(), len, null_mut(), op)
        });
        // Cancellation can race the delivery of a frame prefix. Even a
        // BufWriter flushing during drop must never retry it on this channel.
        if result.is_err() {
            self.peer.write_failed.store(true, Ordering::Release);
        }
        result
    }

    pub(crate) fn read_timeout(&mut self, bytes: &mut [u8], timeout_ms: u32) -> io::Result<usize> {
        // SAFETY: transfer keeps the exclusive buffer borrow through completion.
        match self.transfer(bytes.len(), timeout_ms, None, |h, len, op| unsafe {
            ReadFile(h, bytes.as_mut_ptr(), len, null_mut(), op)
        }) {
            Err(e) if e.kind() == ErrorKind::BrokenPipe => Ok(0),
            result => result,
        }
    }
}

impl Read for Connection {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        self.read_timeout(bytes, INFINITE)
    }
}

impl Write for Connection {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        // An idle client may wait indefinitely for its next request, but
        // an active frame must make progress within the write budget.
        self.write_timeout(bytes, 15_000)
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub(crate) fn connect() -> io::Result<Connection> {
    let endpoint = Arc::new(Endpoint::local()?);
    // SAFETY: local name is NUL terminated. Identification only; a listener
    // cannot impersonate the client even while authentication is pending.
    let file = unsafe {
        owned(CreateFileW(
            endpoint.name.as_ptr(),
            FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
            0,
            null(),
            OPEN_EXISTING,
            FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
            null_mut(),
        ))
    };
    match file {
        Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => {
            Err(ErrorKind::WouldBlock.into())
        }
        Err(e) => Err(e),
        Ok(pipe) => Connection::authenticate(pipe, endpoint, false)
            .map_err(|_| ErrorKind::PermissionDenied.into()),
    }
}

pub(crate) struct Listener {
    endpoint: Arc<Endpoint>,
    pipe: OwnedHandle,
    event: OwnedHandle,
    waiting: Option<Box<UnsafeCell<OVERLAPPED>>>,
}

// SAFETY: the only pointer in the boxed operation refers to our own event.
// Moving the listener does not move the allocation. Only &mut self polls it.
unsafe impl Send for Listener {}

impl Listener {
    /// Only a pending ConnectNamedPipe owns the event. Otherwise accept()
    /// must run now to arm it or collect a client that arrived early.
    pub(crate) fn wait_ready(&self, timeout_ms: u32) -> io::Result<bool> {
        if self.waiting.is_none() {
            return Ok(true);
        }
        // SAFETY: the event and pending operation outlive this wait.
        match unsafe { WaitForSingleObject(self.event.as_raw_handle(), timeout_ms) } {
            WAIT_OBJECT_0 => Ok(true),
            WAIT_TIMEOUT => Ok(false),
            _ => Err(io::Error::last_os_error()),
        }
    }

    pub(crate) fn bind() -> io::Result<Self> {
        let endpoint = Arc::new(Endpoint::local()?);
        Ok(Self {
            pipe: endpoint.server(true)?,
            endpoint,
            event: event()?,
            waiting: None,
        })
    }

    fn connected(&mut self) -> io::Result<bool> {
        let handle = self.pipe.as_raw_handle();
        if self.waiting.is_none() {
            let op = Box::new(UnsafeCell::new(OVERLAPPED {
                hEvent: self.event.as_raw_handle(),
                ..Default::default()
            }));
            // SAFETY: pending operations retain stable storage until reaped.
            if unsafe { ConnectNamedPipe(handle, op.get()) } != 0 {
                return Ok(true);
            }
            let error = io::Error::last_os_error();
            match error.raw_os_error().map(|v| v as u32) {
                Some(ERROR_PIPE_CONNECTED) => return Ok(true),
                Some(ERROR_IO_PENDING) => self.waiting = Some(op),
                _ => return Err(error),
            }
        }
        let mut count = 0;
        // SAFETY: the operation belongs to this live listener.
        let result = check(unsafe {
            GetOverlappedResult(handle, self.waiting.as_ref().unwrap().get(), &mut count, 0)
        });
        if result.as_ref().err().and_then(io::Error::raw_os_error)
            == Some(ERROR_IO_INCOMPLETE as i32)
        {
            return Ok(false);
        }
        self.waiting = None;
        result.map(|_| true)
    }

    pub(crate) fn accept(&mut self) -> io::Result<Option<Connection>> {
        match self.connected() {
            Ok(false) => return Ok(None),
            Ok(true) => (),
            Err(e)
                if matches!(
                    e.raw_os_error().map(|v| v as u32),
                    Some(ERROR_NO_DATA | ERROR_BROKEN_PIPE)
                ) =>
            {
                self.pipe = self.endpoint.server(false)?;
                return Ok(None);
            }
            Err(e) => return Err(e),
        }
        // Never leave a gap in ownership. Rejected peers get no protocol bytes.
        let connected = std::mem::replace(&mut self.pipe, self.endpoint.server(false)?);
        Ok(Connection::authenticate(connected, self.endpoint.clone(), true).ok())
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        if let Some(op) = self.waiting.take() {
            // SAFETY: wait for the completion or cancellation before releasing
            // the box. Established connections own independent pipe instances.
            unsafe {
                let pipe = self.pipe.as_raw_handle();
                CancelIoEx(pipe, op.get());
                GetOverlappedResult(pipe, op.get(), &mut 0, 1);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::BufReader;
    use std::process::Command;
    use std::thread;
    use std::time::{Duration, Instant};

    const FRAMES: u8 = 16;

    fn check_prefetch(connection: &Connection, output: &mut Connection) -> io::Result<()> {
        let mut input = BufReader::new(connection.try_clone()?);
        let mut byte = [0xff];
        let worker = thread::spawn(|| {});
        assert_eq!(
            Connection::read_or_complete(&mut input, &mut byte, worker.as_handle())?,
            None
        );
        worker.join().unwrap();

        // The peer splits the first reply and waits for the completion
        // acknowledgement before sending the rest of the frame.
        let idle = event()?;
        output.write_all(&[0])?;
        assert_eq!(
            Connection::read_or_complete(&mut input, &mut byte, idle.as_handle())?,
            Some(1)
        );
        assert_eq!(byte, [0]);
        let ready = thread::spawn(|| {});
        assert_eq!(
            Connection::read_or_complete(&mut input, &mut byte, ready.as_handle())?,
            None
        );
        ready.join().unwrap();
        output.write_all(b"!")?;
        input.read_exact(&mut byte)?;
        assert_eq!(byte, [0]);

        // Race a worker exit against each reply. A partial completion must
        // never lose or duplicate a byte.
        for n in 1..FRAMES {
            let mut prompt = output.try_clone()?;
            let worker = thread::spawn(move || prompt.write_all(&[n]));
            let mut frame = [0xff; 2];
            let count = Connection::read_or_complete(&mut input, &mut frame, worker.as_handle())?
                .unwrap_or(0);
            worker.join().unwrap()?;
            input.read_exact(&mut frame[count..])?;
            assert_eq!(frame, [n, 0]);
        }
        Ok(())
    }

    #[test]
    fn session_transport() -> io::Result<()> {
        const PARENT: &str = "AVE_TEST_PIPE_PARENT";
        if let Ok(parent) = std::env::var(PARENT) {
            let mut connection = connect()?;
            assert_eq!(connection.peer_pid().to_string(), parent);
            assert!(connection.peer_alive());
            let mut reader = connection.try_clone()?;
            let reply = thread::spawn(move || {
                for n in 0..FRAMES {
                    let mut prompt = [0];
                    assert_eq!(reader.read_timeout(&mut prompt, 10_000).unwrap(), 1);
                    assert_eq!(prompt, [n]);
                    if n == 0 {
                        reader.write_all(&[0]).unwrap();
                        assert_eq!(reader.read_timeout(&mut prompt, 10_000).unwrap(), 1);
                        assert_eq!(prompt, [b'!']);
                        reader.write_all(&[0]).unwrap();
                    } else {
                        reader.write_all(&[n, 0]).unwrap();
                    }
                }
                let mut bytes = [0; 4];
                assert_eq!(reader.read_timeout(&mut bytes[..1], 10_000).unwrap(), 1);
                reader.read_exact(&mut bytes[1..]).unwrap();
                assert_eq!(&bytes, b"ack\0");
            });
            // A pending read must not serialize writes on the same pipe.
            thread::sleep(Duration::from_millis(20));
            connection.write_all(b"request")?;
            reply.join().unwrap();
            // The server waits for this process and never reads again.
            let mut second = connection.try_clone()?;
            let block = vec![0; 1024 * 1024];
            assert_eq!(
                connection.write_timeout(&block, 20).unwrap_err().kind(),
                ErrorKind::TimedOut
            );
            assert_eq!(
                second.write(b"x").unwrap_err().kind(),
                ErrorKind::BrokenPipe
            );
            return Ok(());
        }
        let mut listener = Listener::bind()?;
        assert!(Listener::bind().is_err());
        assert!(listener.wait_ready(0)?);
        assert!(listener.accept()?.is_none());
        assert!(!listener.wait_ready(1)?);
        // Both sides must reject a loopback to our own PID, even when all
        // security and image facts match. A refused client cannot poison
        // the following election.
        assert!(matches!(connect(), Err(e) if e.kind() == ErrorKind::PermissionDenied));
        assert!(listener.accept()?.is_none());
        let image = pin_executable()?;
        for _ in 0..2 {
            let mut child = Command::new(image.path())
                .args(["--exact", "windows_pipe::tests::session_transport"])
                .env(PARENT, std::process::id().to_string())
                .spawn()?;
            let start = Instant::now();
            let mut connection = loop {
                listener.wait_ready(25)?;
                if let Some(accepted) = listener.accept()? {
                    break accepted;
                }
                assert!(child.try_wait()?.is_none());
                assert!(start.elapsed() < Duration::from_secs(10));
            };
            assert_eq!(connection.peer_pid(), child.id());
            let mut output = connection.try_clone()?;
            let mut input = [0; 7];
            connection.read_exact(&mut input)?;
            assert_eq!(&input, b"request");
            // The peer cannot send any more bytes until it receives the
            // reply, regardless of how slowly the test runner is scheduled.
            assert_eq!(
                connection.read_timeout(&mut [0], 1).unwrap_err().kind(),
                ErrorKind::TimedOut
            );
            check_prefetch(&connection, &mut output)?;
            output.write_all(b"ack\0")?;
            assert!(child.wait()?.success());
            assert!(!connection.peer_alive());
            assert!(!output.peer_alive());
        }
        assert!(listener.accept()?.is_none());
        drop(listener); // Reap an outstanding accept, then re-elect.
        drop(Listener::bind()?);
        Ok(())
    }
}
