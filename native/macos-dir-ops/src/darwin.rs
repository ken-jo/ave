// The arm64 macOS SDK ABI, isolated here so the transaction code uses owned descriptors
// and byte-preserving names. No registry dependencies are needed to build.
use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::mem::MaybeUninit;
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, IntoRawFd, OwnedFd};

pub type SysResult<T> = Result<T, i32>;
pub const O_RDONLY: i32 = 0;
pub const O_WRONLY: i32 = 1;
pub const O_RDWR: i32 = 2;
pub const O_NONBLOCK: i32 = 4;
pub const O_NOFOLLOW: i32 = 0x100;
pub const O_CREAT: i32 = 0x200;
pub const O_EXCL: i32 = 0x800;
pub const O_EVTONLY: i32 = 0x8000;
pub const O_DIRECTORY: i32 = 0x10_0000;
pub const O_SYMLINK: i32 = 0x20_0000;
pub const O_CLOEXEC: i32 = 0x100_0000;
pub const REGULAR_FLAGS: i32 = O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC;
pub const S_IFMT: u16 = 0o170000;
pub const S_IFREG: u16 = 0o100000;
pub const S_IFDIR: u16 = 0o040000;
pub const S_IFLNK: u16 = 0o120000;
const AT_SYMLINK_NOFOLLOW: i32 = 0x20;
const RENAME_EXCL: u32 = 4;

macro_rules! errno_codes {
    ($($name:ident = $value:literal),* $(,)?) => {
        $(pub const $name: i32 = $value;)*
        pub fn errno_name(code: i32) -> &'static str {
            match code { $($name => stringify!($name),)* _ => "EUNKNOWN" }
        }
    };
}
errno_codes! {
    EPERM = 1, ENOENT = 2, EIO = 5, ENOMEM = 12, EACCES = 13, EBUSY = 16, EEXIST = 17,
    EXDEV = 18, ENOTDIR = 20, EISDIR = 21, EINVAL = 22, ENFILE = 23, EMFILE = 24,
    ETXTBSY = 26, EFBIG = 27, ENOSPC = 28, EROFS = 30, ELOOP = 62, ENAMETOOLONG = 63,
    ENOTEMPTY = 66, EDQUOT = 69,
}
pub const EINTR: i32 = 4;
pub const ENOTSUP: i32 = 45;
pub const ESTALE: i32 = 70;

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct Timespec {
    pub sec: i64,
    pub nsec: i64,
}

impl Timespec {
    pub fn nanos(self) -> u64 {
        (self.sec as u64)
            .wrapping_mul(1_000_000_000)
            .wrapping_add(self.nsec as u64)
    }
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct Stat {
    pub dev: i32,
    pub mode: u16,
    links: u16,
    pub ino: u64,
    uid: u32,
    gid: u32,
    rdev: i32,
    atime: Timespec,
    pub mtime: Timespec,
    pub ctime: Timespec,
    pub birth: Timespec,
    pub size: i64,
    blocks: i64,
    block_size: i32,
    flags: u32,
    generation: u32,
    spare: i32,
    reserved: [i64; 2],
}

impl Stat {
    pub fn kind(&self) -> u16 {
        self.mode & S_IFMT
    }
}

#[repr(C)]
struct Dirent {
    ino: u64,
    offset: u64,
    record_length: u16,
    name_length: u16,
    kind: u8,
    name: [c_char; 1024],
}

#[repr(C)]
struct PollFd {
    fd: i32,
    events: i16,
    revents: i16,
}

#[repr(C)]
struct AttrList {
    bitmap_count: u16,
    reserved: u16,
    common: u32,
    volume: u32,
    directory: u32,
    file: u32,
    fork: u32,
}

#[repr(C)]
#[derive(Default)]
struct VolumeReply {
    length: u32,
    capabilities: [u32; 4],
    valid_capabilities: [u32; 4],
    valid_attributes: [u32; 5],
    native_attributes: [u32; 5],
}

unsafe extern "C" {
    fn __error() -> *mut c_int;
    fn open(path: *const c_char, flags: c_int, ...) -> c_int;
    fn openat(fd: c_int, name: *const c_char, flags: c_int, ...) -> c_int;
    fn close(fd: c_int) -> c_int;
    fn dup(fd: c_int) -> c_int;
    fn fstat(fd: c_int, out: *mut Stat) -> c_int;
    fn fstatat(fd: c_int, name: *const c_char, out: *mut Stat, flags: c_int) -> c_int;
    fn fdopendir(fd: c_int) -> *mut c_void;
    fn readdir(dir: *mut c_void) -> *const Dirent;
    fn closedir(dir: *mut c_void) -> c_int;
    fn renameat(from: c_int, name: *const c_char, to: c_int, target: *const c_char) -> c_int;
    fn renameatx_np(
        from: c_int,
        name: *const c_char,
        to: c_int,
        target: *const c_char,
        flags: u32,
    ) -> c_int;
    fn unlinkat(fd: c_int, name: *const c_char, flags: c_int) -> c_int;
    fn fsync(fd: c_int) -> c_int;
    fn poll(fds: *mut PollFd, count: u32, timeout: c_int) -> c_int;
    fn read(fd: c_int, bytes: *mut u8, length: usize) -> isize;
    fn pread(fd: c_int, bytes: *mut u8, length: usize, offset: i64) -> isize;
    fn write(fd: c_int, bytes: *const u8, length: usize) -> isize;
    fn fgetattrlist(
        fd: c_int,
        list: *mut AttrList,
        reply: *mut VolumeReply,
        length: usize,
        options: u32,
    ) -> c_int;
    fn arc4random_buf(bytes: *mut u8, length: usize);
    fn CC_SHA256(bytes: *const u8, length: u32, hash: *mut u8) -> *mut u8;
}

fn errno() -> i32 {
    // Darwin returns the calling thread's errno slot.
    unsafe { *__error() }
}

fn checked(value: i32) -> SysResult<()> {
    if value == 0 { Ok(()) } else { Err(errno()) }
}

fn owned(value: i32) -> SysResult<OwnedFd> {
    if value < 0 {
        Err(errno())
    } else {
        // Only called with newly acquired descriptors.
        Ok(unsafe { OwnedFd::from_raw_fd(value) })
    }
}

pub fn open_dir(path: &CStr) -> SysResult<OwnedFd> {
    owned(unsafe {
        open(
            path.as_ptr(),
            O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC,
        )
    })
}

pub fn open_entry(dir: BorrowedFd<'_>, name: &CStr, flags: i32, mode: u16) -> SysResult<OwnedFd> {
    owned(unsafe { openat(dir.as_raw_fd(), name.as_ptr(), flags, i32::from(mode)) })
}

pub fn open_regular(dir: BorrowedFd<'_>, name: &CStr) -> SysResult<OwnedFd> {
    open_entry(dir, name, REGULAR_FLAGS, 0)
}

pub fn close_checked(fd: OwnedFd) -> SysResult<()> {
    checked(unsafe { close(fd.into_raw_fd()) })
}

pub fn duplicate(fd: BorrowedFd<'_>) -> SysResult<OwnedFd> {
    owned(unsafe { dup(fd.as_raw_fd()) })
}

pub fn stat(fd: BorrowedFd<'_>) -> SysResult<Stat> {
    let mut out = MaybeUninit::uninit();
    checked(unsafe { fstat(fd.as_raw_fd(), out.as_mut_ptr()) })?;
    Ok(unsafe { out.assume_init() })
}

pub fn named_stat(dir: BorrowedFd<'_>, name: &CStr) -> SysResult<Stat> {
    let mut out = MaybeUninit::uninit();
    checked(unsafe {
        fstatat(
            dir.as_raw_fd(),
            name.as_ptr(),
            out.as_mut_ptr(),
            AT_SYMLINK_NOFOLLOW,
        )
    })?;
    Ok(unsafe { out.assume_init() })
}

pub struct Entries(*mut c_void);

impl Entries {
    pub fn open(fd: OwnedFd) -> SysResult<Self> {
        let dir = unsafe { fdopendir(fd.as_raw_fd()) };
        if dir.is_null() {
            Err(errno())
        } else {
            // fdopendir took ownership; closedir closes the descriptor.
            let _ = fd.into_raw_fd();
            Ok(Self(dir))
        }
    }

    pub fn next(&mut self) -> SysResult<Option<&CStr>> {
        unsafe {
            *__error() = 0;
            let entry = readdir(self.0);
            if entry.is_null() {
                return match errno() {
                    0 => Ok(None),
                    code => Err(code),
                };
            }
            // readdir guarantees a NUL-terminated entry name, valid until the next call.
            Ok(Some(CStr::from_ptr((&raw const (*entry).name).cast())))
        }
    }
}

impl Drop for Entries {
    fn drop(&mut self) {
        unsafe { closedir(self.0) };
    }
}

pub fn rename_exclusive(
    from: BorrowedFd<'_>,
    name: &CStr,
    to: BorrowedFd<'_>,
    target: &CStr,
) -> SysResult<()> {
    checked(unsafe {
        renameatx_np(
            from.as_raw_fd(),
            name.as_ptr(),
            to.as_raw_fd(),
            target.as_ptr(),
            RENAME_EXCL,
        )
    })
}

pub fn unlink(dir: BorrowedFd<'_>, name: &CStr) {
    unsafe { unlinkat(dir.as_raw_fd(), name.as_ptr(), 0) };
}

pub fn sync(fd: BorrowedFd<'_>) -> SysResult<()> {
    checked(unsafe { fsync(fd.as_raw_fd()) })
}

fn retry_io(mut call: impl FnMut() -> isize) -> SysResult<usize> {
    loop {
        let count = call();
        if count >= 0 {
            return Ok(count as usize);
        }
        let code = errno();
        if code != EINTR {
            return Err(code);
        }
    }
}

pub fn read_input() -> bool {
    let mut answer = [0];
    retry_io(|| unsafe { read(0, answer.as_mut_ptr(), 1) }) == Ok(1) && answer[0] == b'c'
}

pub fn input_pending() -> bool {
    if cfg!(feature = "ignores-eof") {
        std::thread::sleep(std::time::Duration::from_millis(100));
        return false;
    }
    // POLLIN; any returned event or non-interrupted error requests cancellation.
    let mut input = PollFd {
        fd: 0,
        events: 1,
        revents: 0,
    };
    loop {
        let ready = unsafe { poll(&mut input, 1, 0) };
        if ready >= 0 || errno() != EINTR {
            return ready != 0;
        }
    }
}

pub fn read_once(fd: BorrowedFd<'_>, bytes: &mut [u8]) -> SysResult<usize> {
    let count = unsafe { read(fd.as_raw_fd(), bytes.as_mut_ptr(), bytes.len()) };
    if count < 0 {
        Err(errno())
    } else {
        Ok(count as usize)
    }
}

pub fn read_some(fd: BorrowedFd<'_>, bytes: &mut [u8]) -> SysResult<usize> {
    retry_io(|| unsafe { read(fd.as_raw_fd(), bytes.as_mut_ptr(), bytes.len()) })
}

pub fn read_at(fd: BorrowedFd<'_>, mut bytes: &mut [u8], mut offset: i64) -> SysResult<()> {
    while !bytes.is_empty() {
        let count =
            retry_io(|| unsafe { pread(fd.as_raw_fd(), bytes.as_mut_ptr(), bytes.len(), offset) })?;
        if count == 0 {
            return Err(EIO);
        }
        bytes = &mut bytes[count..];
        offset += count as i64;
    }
    Ok(())
}

pub fn write_all(fd: BorrowedFd<'_>, mut bytes: &[u8]) -> SysResult<()> {
    while !bytes.is_empty() {
        let length = if cfg!(feature = "short-writes") {
            bytes.len().min(4093)
        } else {
            bytes.len()
        };
        let count = if cfg!(feature = "stalled-writes") {
            0
        } else {
            retry_io(|| unsafe { write(fd.as_raw_fd(), bytes.as_ptr(), length) })?
        };
        if count == 0 {
            return Err(EIO);
        }
        bytes = &bytes[count..];
    }
    Ok(())
}

pub fn volume_supported(dir: BorrowedFd<'_>) -> Option<bool> {
    if cfg!(feature = "volume-unknown") {
        return None;
    }
    const ATTR_VOL_INFO: u32 = 0x8000_0000;
    const ATTR_VOL_ATTRIBUTES: u32 = 0x4000_0000;
    const ATTR_VOL_CAPABILITIES: u32 = 0x2_0000;
    const VOL_CAP_FMT_PERSISTENT_OBJECT_IDS: u32 = 1;
    const VOL_CAP_INT_RENAME_EXCL: u32 = 0x8_0000;
    const ATTR_CMN_CRTIME: u32 = 0x200;
    let mut attrs = AttrList {
        bitmap_count: 5,
        reserved: 0,
        common: 0,
        volume: ATTR_VOL_INFO | ATTR_VOL_ATTRIBUTES | ATTR_VOL_CAPABILITIES,
        directory: 0,
        file: 0,
        fork: 0,
    };
    let mut reply = VolumeReply::default();
    let length = size_of::<VolumeReply>();
    checked(unsafe { fgetattrlist(dir.as_raw_fd(), &mut attrs, &mut reply, length, 0) }).ok()?;
    if (reply.length as usize) < length {
        return None;
    }
    let format = reply.valid_capabilities[0] & reply.capabilities[0];
    let interfaces = reply.valid_capabilities[1] & reply.capabilities[1];
    Some(
        interfaces & VOL_CAP_INT_RENAME_EXCL != 0
            && format & VOL_CAP_FMT_PERSISTENT_OBJECT_IDS != 0
            && reply.valid_attributes[0] & ATTR_CMN_CRTIME != 0,
    )
}

pub fn sha256(bytes: &[u8]) -> [u8; 32] {
    let mut hash = [0; 32];
    let length = u32::try_from(bytes.len()).expect("digest input exceeds the native length");
    unsafe { CC_SHA256(bytes.as_ptr(), length, hash.as_mut_ptr()) };
    hash
}

pub fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8] = b"0123456789abcdef";
    let mut text = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        text.push(DIGITS[(byte >> 4) as usize] as char);
        text.push(DIGITS[(byte & 15) as usize] as char);
    }
    text
}

pub fn fresh_hidden_name() -> CString {
    let mut random = [0; 16];
    unsafe { arc4random_buf(random.as_mut_ptr(), random.len()) };
    CString::new(format!(".{}.removing", hex(&random))).expect("hex name has no NUL")
}

// These calls are reachable only in fault builds.
pub fn create_fixture(dir: BorrowedFd<'_>, name: &CStr, content: &[u8]) {
    if let Ok(file) = open_entry(
        dir,
        name,
        O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC,
        0o600,
    ) {
        let _ = write_all(file.as_fd(), content);
    }
}

pub fn swap_fixture(dir: BorrowedFd<'_>, name: &CStr, saved: &CStr, content: &[u8]) {
    let raw = dir.as_raw_fd();
    if unsafe { renameat(raw, name.as_ptr(), raw, saved.as_ptr()) } == 0 {
        create_fixture(dir, name, content);
    }
}
