//! Shortcut ownership and no-follow handle operations for quarantine.

use std::ffi::c_void;
use std::mem::{offset_of, size_of};
use std::ptr::{null, null_mut};

use super::files::{attributes, entries, os_error, Handle, NON_REGULAR};
use super::paths::{file_name, format_guid, is_quarantine_name, parse_guid, same_path, wide};
use super::{Platform, ShortcutRecord};

const INVALID_HANDLE: Handle = -1_isize as Handle;
const GENERIC_READ: u32 = 0x8000_0000;
const DELETE: u32 = 0x0001_0000;
const FILE_SHARE_READ: u32 = 1;
const OPEN_EXISTING: u32 = 3;
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const FILE_RENAME_INFO: u32 = 3;
const FILE_DISPOSITION_INFO: u32 = 4;
const FILE_ATTRIBUTE_TAG_INFO: u32 = 9;
const FILE_ID_INFO: u32 = 18;

#[repr(C)]
#[derive(Default)]
struct AttributeTag {
    attributes: u32,
    reparse_tag: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct FileIdentity {
    volume: u64,
    id: [u8; 16],
}

#[repr(C)]
struct RenameInfo {
    flags: u32,
    root_directory: Handle,
    file_name_length: u32,
    file_name: u16,
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateFileW(name: *const u16, access: u32, share: u32, security: *const c_void, disposition: u32, flags: u32, template: Handle) -> Handle;
    fn CloseHandle(handle: Handle) -> i32;
    fn GetLastError() -> u32;
    fn GetFileInformationByHandleEx(file: Handle, class: u32, information: *mut c_void, size: u32) -> i32;
    fn SetFileInformationByHandle(file: Handle, class: u32, information: *const c_void, size: u32) -> i32;
    fn ReadFile(file: Handle, buffer: *mut u8, length: u32, read: *mut u32, overlapped: *mut c_void) -> i32;
}

#[link(name = "bcrypt")]
unsafe extern "system" {
    fn BCryptOpenAlgorithmProvider(out: *mut Handle, algorithm: *const u16, implementation: *const u16, flags: u32) -> i32;
    fn BCryptCloseAlgorithmProvider(algorithm: Handle, flags: u32) -> i32;
    fn BCryptCreateHash(algorithm: Handle, hash: *mut Handle, object: *mut u8, object_size: u32, secret: *mut u8, secret_size: u32, flags: u32) -> i32;
    fn BCryptHashData(hash: Handle, data: *const u8, length: u32, flags: u32) -> i32;
    fn BCryptFinishHash(hash: Handle, output: *mut u8, length: u32, flags: u32) -> i32;
    fn BCryptDestroyHash(hash: Handle) -> i32;
    fn BCryptGenRandom(algorithm: Handle, buffer: *mut u8, length: u32, flags: u32) -> i32;
}

fn last_error() -> String {
    os_error(unsafe { GetLastError() })
}

/// An open shortcut. Sharing grants only read, so the file cannot be written,
/// renamed or deleted by anyone else while this handle is open.
pub struct ShortcutFile {
    handle: Handle,
    identity: FileIdentity,
}

impl Drop for ShortcutFile {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.handle) };
    }
}

impl ShortcutFile {
    pub fn open(path: &str, for_mutation: bool) -> Result<Self, String> {
        let name = wide(path);
        let access = GENERIC_READ | if for_mutation { DELETE } else { 0 };
        let handle = unsafe {
            CreateFileW(name.as_ptr(), access, FILE_SHARE_READ, null(), OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, null_mut())
        };
        if handle == INVALID_HANDLE {
            return Err(last_error());
        }
        let mut file = Self { handle, identity: FileIdentity::default() };
        let mut tag = AttributeTag::default();
        // Each information buffer has exactly the size passed with it.
        if unsafe { GetFileInformationByHandleEx(handle, FILE_ATTRIBUTE_TAG_INFO, (&mut tag as *mut AttributeTag).cast(), size_of::<AttributeTag>() as u32) } == 0 {
            return Err(last_error());
        }
        if tag.attributes & NON_REGULAR != 0 {
            return Err("The quarantined shortcut is not a regular file".into());
        }
        if unsafe { GetFileInformationByHandleEx(handle, FILE_ID_INFO, (&mut file.identity as *mut FileIdentity).cast(), size_of::<FileIdentity>() as u32) } == 0 {
            return Err(last_error());
        }
        Ok(file)
    }

    pub fn identity(&self) -> FileIdentity {
        self.identity
    }

    /// SHA-256 of the contents read through this handle from its current position.
    pub fn digest(&mut self) -> Result<[u8; 32], String> {
        let handle = self.handle;
        sha256(|buffer| {
            let mut read = 0;
            if unsafe { ReadFile(handle, buffer.as_mut_ptr(), buffer.len() as u32, &mut read, null_mut()) } == 0 {
                return Err(last_error());
            }
            Ok(read as usize)
        })
    }

    /// Same volume and 128-bit file identity, and the same contents.
    pub fn matches(&mut self, identity: FileIdentity, digest: &[u8; 32]) -> Result<bool, String> {
        Ok(self.identity == identity && &self.digest()? == digest)
    }

    /// Renames by handle to an absolute path. An occupied destination fails.
    pub fn rename_to(&self, path: &str) -> Result<(), String> {
        let (information, size) = rename_information(path)?;
        let size = u32::try_from(size).map_err(|_| "rename target is too long")?;
        if unsafe { SetFileInformationByHandle(self.handle, FILE_RENAME_INFO, information.as_ptr().cast(), size) } == 0 {
            return Err(last_error());
        }
        Ok(())
    }

    /// Marks the file for deletion when this handle closes.
    pub fn delete(&self) -> Result<(), String> {
        let delete: u8 = 1;
        if unsafe { SetFileInformationByHandle(self.handle, FILE_DISPOSITION_INFO, (&delete as *const u8).cast(), 1) } == 0 {
            return Err(last_error());
        }
        Ok(())
    }
}

/// `FILE_RENAME_INFO` with zero flags, the absolute name and its terminator.
/// Returns 8-byte aligned storage and the exact byte size to pass with it.
pub fn rename_information(path: &str) -> Result<(Vec<u64>, usize), String> {
    let name: Vec<u16> = path.encode_utf16().chain(Some(0)).collect();
    let name_bytes = name.len().checked_mul(2).ok_or("rename target is too long")?;
    let length = u32::try_from(name_bytes - 2).map_err(|_| "rename target is too long")?;
    let name_offset = offset_of!(RenameInfo, file_name);
    let total = name_offset.checked_add(name_bytes).ok_or("rename target is too long")?.max(size_of::<RenameInfo>());
    let mut storage = vec![0u64; total.div_ceil(8)];
    let bytes = unsafe { std::slice::from_raw_parts_mut(storage.as_mut_ptr().cast::<u8>(), total) };
    let length_offset = offset_of!(RenameInfo, file_name_length);
    bytes[length_offset..length_offset + 4].copy_from_slice(&length.to_ne_bytes());
    for (index, unit) in name.iter().enumerate() {
        let offset = name_offset + index * 2;
        bytes[offset..offset + 2].copy_from_slice(&unit.to_ne_bytes());
    }
    Ok((storage, total))
}

pub fn sha256(mut read: impl FnMut(&mut [u8]) -> Result<usize, String>) -> Result<[u8; 32], String> {
    struct Provider(Handle);
    impl Drop for Provider {
        fn drop(&mut self) {
            unsafe { BCryptCloseAlgorithmProvider(self.0, 0) };
        }
    }
    struct Hash(Handle);
    impl Drop for Hash {
        fn drop(&mut self) {
            unsafe { BCryptDestroyHash(self.0) };
        }
    }
    let failed = || "SHA-256 digest failed".to_string();
    let algorithm = wide("SHA256");
    let mut provider = null_mut();
    if unsafe { BCryptOpenAlgorithmProvider(&mut provider, algorithm.as_ptr(), null(), 0) } < 0 {
        return Err(failed());
    }
    let provider = Provider(provider);
    let mut hash = null_mut();
    // The provider allocates the hash object when no buffer is supplied.
    if unsafe { BCryptCreateHash(provider.0, &mut hash, null_mut(), 0, null_mut(), 0, 0) } < 0 {
        return Err(failed());
    }
    let hash = Hash(hash);
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let count = read(&mut buffer)?;
        if count == 0 {
            break;
        }
        if unsafe { BCryptHashData(hash.0, buffer.as_ptr(), count as u32, 0) } < 0 {
            return Err(failed());
        }
    }
    let mut output = [0u8; 32];
    if unsafe { BCryptFinishHash(hash.0, output.as_mut_ptr(), 32, 0) } < 0 {
        return Err(failed());
    }
    Ok(output)
}

/// `Guid.NewGuid().ToString("N")`: 32 lowercase hexadecimal characters.
pub fn new_quarantine_id() -> Result<String, String> {
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 2;
    let mut bytes = [0u8; 16];
    if unsafe { BCryptGenRandom(null_mut(), bytes.as_mut_ptr(), 16, BCRYPT_USE_SYSTEM_PREFERRED_RNG) } < 0 {
        return Err("could not generate a quarantine name".into());
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// What the shortcut must be to belong to this installation.
pub struct Expected {
    pub executable: String,
    pub directory: String,
    pub name: String,
    pub app_user_model_id: String,
}

/// `Get-ShortcutOwnershipMismatches`.
pub fn ownership_mismatches(record: &ShortcutRecord, expected: &Expected) -> Vec<&'static str> {
    let mut mismatches = Vec::new();
    if !same_path(&record.target, &expected.executable) {
        mismatches.push("target");
    }
    if !same_path(&record.working_directory, &expected.directory) {
        mismatches.push("workingDirectory");
    }
    if !record.arguments.is_empty() {
        mismatches.push("arguments");
    }
    if record.description != expected.name {
        mismatches.push("description");
    }
    if record.app_user_model_id != expected.app_user_model_id {
        mismatches.push("appUserModelId");
    }
    if parse_guid(&record.toast_clsid).is_none_or(|guid| guid == [0; 16]) {
        mismatches.push("toastClsid");
    }
    mismatches
}

/// `Get-OwnedShortcutClsid`: the B-format CLSID of an exact owned shortcut.
pub fn owned_clsid<P: Platform>(platform: &mut P, path: &str, expected: &Expected) -> Result<String, String> {
    match attributes(path)? {
        Some(attributes) if attributes & NON_REGULAR == 0 => {}
        _ => return Err("the quarantined shortcut is missing or is no longer a regular file".into()),
    }
    let record = platform.shortcut_record(path)?;
    let mismatches = ownership_mismatches(&record, expected);
    if !mismatches.is_empty() {
        return Err(format!(
            "the quarantined shortcut is not the exact owned shortcut; mismatched fields: {}",
            mismatches.join(",")
        ));
    }
    let guid = parse_guid(&record.toast_clsid).ok_or("invalid toast activator CLSID")?;
    Ok(format_guid(&guid))
}

/// A quarantine entry left by an earlier cleanup. `clsid` is set only for an
/// exact owned shortcut; anything else is unattributable.
pub struct QuarantineEntry {
    pub path: String,
    pub clsid: Option<String>,
}

/// `Get-QuarantinedShortcuts`.
pub fn collect_quarantine<P: Platform>(platform: &mut P, programs: &str, expected: &Expected) -> Result<Vec<QuarantineEntry>, String> {
    let mut found = Vec::new();
    for path in entries(programs)? {
        if !is_quarantine_name(file_name(&path), &expected.name) {
            continue;
        }
        let clsid = owned_clsid(platform, &path, expected).ok();
        found.push(QuarantineEntry { path, clsid });
    }
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notification::paths::join;
    use crate::notification::tests::TempDir;

    #[test]
    fn lays_out_the_rename_buffer() {
        let (storage, total) = rename_information(r"C:\x\é.lnk").unwrap();
        let bytes = unsafe { std::slice::from_raw_parts(storage.as_ptr().cast::<u8>(), total) };
        let length_offset = offset_of!(RenameInfo, file_name_length);
        let name_offset = offset_of!(RenameInfo, file_name);
        let units = r"C:\x\é.lnk".encode_utf16().count();
        assert_eq!(u32::from_ne_bytes(bytes[length_offset..length_offset + 4].try_into().unwrap()) as usize, units * 2);
        assert_eq!(total, (name_offset + (units + 1) * 2).max(size_of::<RenameInfo>()));
        assert_eq!(&bytes[0..4], &[0, 0, 0, 0], "replacement stays disabled");
        assert_eq!(u16::from_ne_bytes([bytes[name_offset], bytes[name_offset + 1]]), 'C' as u16);
        if cfg!(target_pointer_width = "64") {
            assert_eq!((length_offset, name_offset, size_of::<RenameInfo>()), (16, 20, 24));
        } else {
            assert_eq!((length_offset, name_offset, size_of::<RenameInfo>()), (8, 12, 16));
        }
        assert_eq!(size_of::<FileIdentity>(), 24);
    }

    #[test]
    fn holds_identity_and_refuses_occupied_rename() {
        let dir = TempDir::new("shortcut");
        let (source, target) = (join(&dir.path, "a.lnk"), join(&dir.path, "b.lnk"));
        std::fs::write(&source, b"one").unwrap();
        std::fs::write(&target, b"two").unwrap();
        let mut first = ShortcutFile::open(&source, false).unwrap();
        let digest = first.digest().unwrap();
        assert!(std::fs::write(&source, b"changed").is_err(), "the held file denies writes");
        assert!(std::fs::remove_file(&source).is_err(), "the held file denies deletion");
        drop(first);
        let mut mutation = ShortcutFile::open(&source, true).unwrap();
        let identity = mutation.identity();
        assert!(mutation.matches(identity, &digest).unwrap());
        assert!(mutation.rename_to(&target).is_err());
        let moved = join(&dir.path, "c.lnk");
        mutation.rename_to(&moved).unwrap();
        drop(mutation);
        let mut replacement = ShortcutFile::open(&moved, true).unwrap();
        assert!(replacement.matches(identity, &digest).unwrap());
        replacement.delete().unwrap();
        drop(replacement);
        assert!(!std::path::Path::new(&moved).exists());
    }

    #[test]
    fn distinguishes_identical_bytes_in_another_file() {
        let dir = TempDir::new("identity");
        let (one, two) = (join(&dir.path, "one"), join(&dir.path, "two"));
        std::fs::write(&one, b"same").unwrap();
        std::fs::write(&two, b"same").unwrap();
        let mut first = ShortcutFile::open(&one, false).unwrap();
        let digest = first.digest().unwrap();
        let mut second = ShortcutFile::open(&two, false).unwrap();
        assert!(!second.matches(first.identity(), &digest).unwrap());
    }

    #[test]
    fn refuses_directories_through_the_handle() {
        let dir = TempDir::new("dir-handle");
        assert!(ShortcutFile::open(&dir.path, false).is_err());
    }

    #[test]
    fn generates_version_four_names() {
        let id = new_quarantine_id().unwrap();
        assert_eq!(id.len(), 32);
        assert!(id.bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()));
        assert_ne!(id, new_quarantine_id().unwrap());
    }

    #[test]
    fn reports_each_ownership_mismatch() {
        let expected = Expected {
            executable: r"C:\Ave\Ave.exe".into(),
            directory: r"C:\Ave".into(),
            name: "Ave".into(),
            app_user_model_id: "ai.example".into(),
        };
        let exact = ShortcutRecord {
            target: r"c:\ave\AVE.exe".into(),
            working_directory: r"C:\Ave\".into(),
            arguments: String::new(),
            description: "Ave".into(),
            app_user_model_id: "ai.example".into(),
            toast_clsid: "{62FD3EFB-B3D2-4235-9402-6979F52C0286}".into(),
        };
        assert!(ownership_mismatches(&exact, &expected).is_empty());
        let wrong = ShortcutRecord {
            target: r"C:\Other\Ave.exe".into(),
            working_directory: String::new(),
            arguments: " ".into(),
            description: "ave".into(),
            app_user_model_id: "AI.example".into(),
            toast_clsid: "{00000000-0000-0000-0000-000000000000}".into(),
        };
        assert_eq!(
            ownership_mismatches(&wrong, &expected),
            vec!["target", "workingDirectory", "arguments", "description", "appUserModelId", "toastClsid"]
        );
    }
}
