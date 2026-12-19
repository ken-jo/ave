//! Filesystem primitives: attributes, enumeration, the install marker and the
//! current-user cleanup lock. These run against the real filesystem in every
//! build; only their directories differ between production and fixtures.

use std::ffi::c_void;
use std::ptr::{null, null_mut};

use super::paths::{join, wide};

pub type Handle = *mut c_void;
const INVALID_HANDLE: Handle = -1_isize as Handle;

pub const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
pub const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
pub const NON_REGULAR: u32 = FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT;

const ERROR_FILE_NOT_FOUND: u32 = 2;
const ERROR_PATH_NOT_FOUND: u32 = 3;
const ERROR_NOT_READY: u32 = 21;
const ERROR_SHARING_VIOLATION: u32 = 32;
const ERROR_FILE_EXISTS: u32 = 80;
const ERROR_NO_MORE_FILES: u32 = 18;
const ERROR_ALREADY_EXISTS: u32 = 183;
const GENERIC_READ: u32 = 0x8000_0000;
const GENERIC_WRITE: u32 = 0x4000_0000;
const FILE_SHARE_READ: u32 = 1;
const FILE_SHARE_DELETE: u32 = 4;
const CREATE_NEW: u32 = 1;

#[repr(C)]
struct AttributeData {
    attributes: u32,
    creation: [u32; 2],
    access: [u32; 2],
    write: [u32; 2],
    size_high: u32,
    size_low: u32,
}

#[repr(C)]
struct FindData {
    attributes: u32,
    creation: [u32; 2],
    access: [u32; 2],
    write: [u32; 2],
    size_high: u32,
    size_low: u32,
    reserved0: u32,
    reserved1: u32,
    file_name: [u16; 260],
    alternate: [u16; 14],
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetFileAttributesExW(name: *const u16, level: u32, data: *mut AttributeData) -> i32;
    fn FindFirstFileW(name: *const u16, data: *mut FindData) -> Handle;
    fn FindNextFileW(find: Handle, data: *mut FindData) -> i32;
    fn FindClose(find: Handle) -> i32;
    fn GetLastError() -> u32;
    fn CreateFileW(name: *const u16, access: u32, share: u32, security: *const c_void, disposition: u32, flags: u32, template: Handle) -> Handle;
    fn CloseHandle(handle: Handle) -> i32;
    fn LockFile(file: Handle, offset_low: u32, offset_high: u32, length_low: u32, length_high: u32) -> i32;
    fn WriteFile(file: Handle, buffer: *const u8, length: u32, written: *mut u32, overlapped: *mut c_void) -> i32;
}

pub fn os_error(code: u32) -> String {
    std::io::Error::from_raw_os_error(code as i32).to_string()
}

fn find_attributes(path: &str) -> Result<u32, u32> {
    let name = wide(path);
    // FindData is plain old data; FindFirstFileW fills it on success.
    let mut data: FindData = unsafe { std::mem::zeroed() };
    let find = unsafe { FindFirstFileW(name.as_ptr(), &mut data) };
    if find == INVALID_HANDLE {
        return Err(unsafe { GetLastError() });
    }
    unsafe { FindClose(find) };
    Ok(data.attributes)
}

/// `File.GetAttributes`, as the framework implements it: a failed attribute
/// query other than not-found or not-ready retries through directory listing.
/// Missing file and missing directory are `None`; everything else is an error.
pub fn attributes(path: &str) -> Result<Option<u32>, String> {
    let name = wide(path);
    let mut data = AttributeData { attributes: 0, creation: [0; 2], access: [0; 2], write: [0; 2], size_high: 0, size_low: 0 };
    if unsafe { GetFileAttributesExW(name.as_ptr(), 0, &mut data) } != 0 {
        return Ok(Some(data.attributes));
    }
    let mut code = unsafe { GetLastError() };
    if !matches!(code, ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND | ERROR_NOT_READY) {
        match find_attributes(path) {
            Ok(attributes) => return Ok(Some(attributes)),
            Err(error) => code = error,
        }
    }
    match code {
        ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND => Ok(None),
        code => Err(format!("could not read attributes of {path}: {}", os_error(code))),
    }
}

/// `Directory.EnumerateFileSystemEntries`; a missing directory has no entries.
pub fn entries(directory: &str) -> Result<Vec<String>, String> {
    let pattern = wide(&join(directory, "*"));
    let mut data: FindData = unsafe { std::mem::zeroed() };
    let find = unsafe { FindFirstFileW(pattern.as_ptr(), &mut data) };
    if find == INVALID_HANDLE {
        return match unsafe { GetLastError() } {
            ERROR_FILE_NOT_FOUND | ERROR_NO_MORE_FILES | ERROR_PATH_NOT_FOUND => Ok(Vec::new()),
            code => Err(format!("could not enumerate {directory}: {}", os_error(code))),
        };
    }
    let mut names = Vec::new();
    let result = loop {
        let length = data.file_name.iter().position(|&unit| unit == 0).unwrap_or(data.file_name.len());
        let name = String::from_utf16_lossy(&data.file_name[..length]);
        if name != "." && name != ".." {
            names.push(join(directory, &name));
        }
        if unsafe { FindNextFileW(find, &mut data) } == 0 {
            break match unsafe { GetLastError() } {
                ERROR_NO_MORE_FILES => Ok(names),
                code => Err(format!("could not enumerate {directory}: {}", os_error(code))),
            };
        }
    };
    unsafe { FindClose(find) };
    result
}

/// The exact zero-byte regular NSIS marker.
pub fn is_zero_byte_regular_file(path: &str) -> bool {
    let name = wide(path);
    let mut data = AttributeData { attributes: 0, creation: [0; 2], access: [0; 2], write: [0; 2], size_high: 0, size_low: 0 };
    if unsafe { GetFileAttributesExW(name.as_ptr(), 0, &mut data) } == 0 {
        return false;
    }
    data.attributes & NON_REGULAR == 0 && data.size_high == 0 && data.size_low == 0
}

pub const LOCK_NAME: &str = ".ave-notification-cleanup.lock";
pub const LOCK_MARKER: &[u8] = b"Ave notification cleanup v1";

/// The per-user cleanup lock: created exclusively by name, deleted on close,
/// byte zero locked and the marker published before any process inspection.
pub struct CleanupLock(Handle);

impl Drop for CleanupLock {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

pub fn acquire_lock(directory: &str) -> Result<CleanupLock, String> {
    const FILE_FLAG_DELETE_ON_CLOSE: u32 = 0x0400_0000;
    let path = join(directory, LOCK_NAME);
    let name = wide(&path);
    let handle = unsafe {
        CreateFileW(
            name.as_ptr(),
            GENERIC_READ | GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_DELETE,
            null(),
            CREATE_NEW,
            FILE_FLAG_DELETE_ON_CLOSE,
            null_mut(),
        )
    };
    if handle == INVALID_HANDLE {
        return Err(match unsafe { GetLastError() } {
            ERROR_FILE_EXISTS | ERROR_ALREADY_EXISTS | ERROR_SHARING_VIOLATION => {
                "the current user's Ave notification cleanup lock path is occupied".into()
            }
            code => format!("could not create the cleanup lock {path}: {}", os_error(code)),
        });
    }
    let lock = CleanupLock(handle);
    if unsafe { LockFile(handle, 0, 0, 1, 0) } == 0 {
        return Err(format!("could not lock {path}: {}", os_error(unsafe { GetLastError() })));
    }
    let mut contents = vec![0u8];
    contents.extend_from_slice(LOCK_MARKER);
    let mut written = 0;
    if unsafe { WriteFile(handle, contents.as_ptr(), contents.len() as u32, &mut written, null_mut()) } == 0
        || written as usize != contents.len()
    {
        return Err(format!("could not publish {path}: {}", os_error(unsafe { GetLastError() })));
    }
    Ok(lock)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notification::tests::TempDir;

    #[test]
    fn classifies_missing_paths() {
        let dir = TempDir::new("attrs");
        assert_eq!(attributes(&join(&dir.path, "missing")).unwrap(), None);
        assert_eq!(attributes(&join(&dir.path, "missing\\deeper")).unwrap(), None);
        assert!(attributes(&dir.path).unwrap().unwrap() & FILE_ATTRIBUTE_DIRECTORY != 0);
        assert!(entries(&join(&dir.path, "missing")).unwrap().is_empty());
        std::fs::write(join(&dir.path, "a"), b"").unwrap();
        assert_eq!(entries(&dir.path).unwrap(), vec![join(&dir.path, "a")]);
    }

    #[test]
    fn checks_the_marker_shape() {
        let dir = TempDir::new("marker");
        let marker = join(&dir.path, "m");
        assert!(!is_zero_byte_regular_file(&marker));
        std::fs::write(&marker, b"").unwrap();
        assert!(is_zero_byte_regular_file(&marker));
        std::fs::write(&marker, b"x").unwrap();
        assert!(!is_zero_byte_regular_file(&marker));
        assert!(!is_zero_byte_regular_file(&dir.path));
    }

    #[test]
    fn publishes_and_releases_the_lock() {
        let dir = TempDir::new("lock");
        let path = join(&dir.path, LOCK_NAME);
        let lock = acquire_lock(&dir.path).unwrap();
        assert_eq!(acquire_lock(&dir.path).err().unwrap(), "the current user's Ave notification cleanup lock path is occupied");
        // Shared read: the application probe opens the file and reads the marker after byte zero.
        let mut file = std::fs::File::open(&path).unwrap();
        use std::io::{Read, Seek, SeekFrom};
        file.seek(SeekFrom::Start(1)).unwrap();
        let mut marker = Vec::new();
        file.read_to_end(&mut marker).unwrap();
        assert_eq!(marker, LOCK_MARKER);
        file.seek(SeekFrom::Start(0)).unwrap();
        assert!(file.read(&mut [0u8; 1]).is_err(), "byte zero must be locked");
        drop(file);
        drop(lock);
        assert!(!std::path::Path::new(&path).exists());
    }

    #[test]
    fn preserves_an_existing_lock_file() {
        let dir = TempDir::new("foreign-lock");
        let path = join(&dir.path, LOCK_NAME);
        std::fs::write(&path, b"foreign").unwrap();
        assert!(acquire_lock(&dir.path).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"foreign");
    }
}
