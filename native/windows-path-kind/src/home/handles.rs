use super::{descriptor::*, root::private_acl};
use crate::{
    security::{Descriptor, DescriptorReadError},
    windows::*,
};
use std::{cmp::Ordering, ptr::null_mut};

#[link(name = "ntdll")]
unsafe extern "system" {
    fn NtSetSecurityObject(handle: Raw, info: u32, descriptor: *const u32) -> i32;
    fn NtQueryDirectoryFile(
        handle: Raw,
        event: Raw,
        apc: Raw,
        context: Raw,
        status: *mut IoStatus,
        buffer: Raw,
        length: u32,
        class: i32,
        single: u8,
        name: Raw,
        restart: u8,
    ) -> i32;
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CompareStringOrdinal(
        left: *const u16,
        left_len: i32,
        right: *const u16,
        right_len: i32,
        ignore_case: i32,
    ) -> i32;
}

#[derive(Clone, Copy, Debug)]
pub(super) enum Category {
    Directory,
    Reparse,
    Owner,
    OwnerClaim,
    ReadBack,
}

impl Category {
    pub fn text(self) -> &'static str {
        match self {
            Self::Directory => "directory-failed",
            Self::Reparse => "reparse-point",
            Self::Owner => "invalid-owner-grant",
            Self::OwnerClaim => "owner-claim-failed",
            Self::ReadBack => "read-back-failed",
        }
    }
}

#[derive(Debug)]
pub(super) struct Error {
    pub category: Category,
    pub message: &'static str,
    pub step: Option<&'static str>,
    pub status: Option<i32>,
    pub win32: Option<u32>,
}

pub(super) type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn classified(category: Category, message: &'static str) -> Self {
        Self {
            category,
            message,
            step: None,
            status: None,
            win32: None,
        }
    }

    pub fn nt(message: &'static str) -> impl FnOnce(i32) -> Self {
        move |status| Self {
            status: Some(status),
            win32: Some(unsafe { RtlNtStatusToDosError(status) }),
            ..message.into()
        }
    }

    pub fn system(message: &'static str) -> impl FnOnce(u32) -> Self {
        move |code| Self {
            win32: Some(code),
            ..message.into()
        }
    }

    pub fn vanished(&self) -> bool {
        matches!(
            self.status.map(|code| code as u32),
            Some(0xc0000034 | 0xc000003a | 0xc0000056 | 0xc0000123)
        )
    }
}

impl From<&'static str> for Error {
    fn from(message: &'static str) -> Self {
        Self::classified(Category::Directory, message)
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str(self.message)?;
        if let Some(status) = self.status {
            if !matches!(status as u32, 0xc0000033 | 0xc000050b | 0xc0000103) {
                write!(out, " ({:08X})", status as u32)?;
            }
        } else if let Some(code) = self.win32 {
            write!(out, " ({code})")?;
        }
        Ok(())
    }
}

pub(super) const MUTABLE: u32 = 0x02100000;
pub(super) const READ_ONLY: u32 = 0x00120089;
pub(super) const PINNED_SHARE: u32 = SHARE_READ | SHARE_WRITE;

pub(super) struct Creation {
    owner: HomeSecurityDescriptor,
    private: HomeSecurityDescriptor,
}

impl Creation {
    pub fn new(user: &[u8]) -> Result<Self> {
        Ok(Self {
            owner: HomeSecurityDescriptor::new(Some(user), None, 0)
                .ok_or("Home owner descriptor could not be serialized")?,
            private: HomeSecurityDescriptor::new(
                Some(user),
                Some(&private_acl(user)),
                DACL_PROTECTED,
            )
            .ok_or("Home private descriptor could not be serialized")?,
        })
    }

    pub fn relative(
        &self,
        options: &HomeOpen,
        parent: &Handle,
        leaf: &[u16],
        boundary: bool,
        message: &'static str,
    ) -> Result<Option<Handle>> {
        let descriptor = if boundary { &self.private } else { &self.owner };
        Self::open(options, parent, leaf, descriptor, false, message)
    }

    pub fn private_stage(
        &self,
        parent: &Handle,
        leaf: &[u16],
        write_through: bool,
        message: &'static str,
    ) -> Result<Handle> {
        let options = HomeOpen {
            access: READ_ONLY | WRITE_DATA | DELETE,
            share: 0,
            disposition: CREATE,
            directory: false,
            no_reparse: true,
        };
        Self::open(
            &options,
            parent,
            leaf,
            &self.private,
            write_through,
            message,
        )?
        .ok_or_else(|| message.into())
    }

    fn open(
        options: &HomeOpen,
        parent: &Handle,
        leaf: &[u16],
        descriptor: &HomeSecurityDescriptor,
        write_through: bool,
        message: &'static str,
    ) -> Result<Option<Handle>> {
        // Creation descriptors are validated and aligned by the serializer.
        unsafe { options.relative(parent, leaf, descriptor.as_ptr(), write_through) }.map_err(
            |status| {
                let mut error = Error::nt(message)(status);
                match status as u32 {
                    0xc0000033 => error.message = "Directory leaf is invalid",
                    0xc000050b => {
                        error.message = "Directory is a link or junction";
                        error.category = Category::Reparse;
                    }
                    0xc0000103 => error.message = "Path is not a directory",
                    code if code >> 16 == 0xc007 => {
                        return Error::system(
                            "Directory attributes could not be read on the permission handle",
                        )(code & 0xffff);
                    }
                    _ => {}
                }
                error
            },
        )
    }
}

pub(super) fn reopen(directory: &Handle) -> Result<Handle> {
    HomeOpen::reopen_directory(directory).map_err(Error::nt("Directory could not be reopened"))
}

pub(super) fn attributes(handle: &Handle) -> Result<u32> {
    tag(handle.raw())
        .map(|tag| tag.attributes)
        .map_err(Error::system(
            "Directory attributes could not be read on the permission handle",
        ))
}

pub(super) fn read_descriptor(handle: &Handle) -> Result<(Descriptor, Snapshot)> {
    let raw = Descriptor::read_home(handle.raw()).map_err(|error| match error {
        DescriptorReadError::System(code) => {
            Error::system("Directory security could not be read")(code)
        }
        DescriptorReadError::Invalid => "Directory security is invalid".into(),
    })?;
    let parsed = snapshot(&raw).ok_or("Directory security is invalid")?;
    Ok((raw, parsed))
}

pub(super) fn write_acl(
    handle: &Handle,
    acl: &RawAcl,
    flags: u16,
    message: &'static str,
) -> Result<()> {
    let bytes = HomeSecurityDescriptor::new(None, Some(acl), flags)
        .ok_or("Directory DACL could not be serialized")?;
    let status = unsafe { NtSetSecurityObject(handle.raw(), 4, bytes.as_ptr()) };
    if status < 0 {
        return Err(Error::nt(message)(status));
    }
    Ok(())
}

#[repr(C)]
struct IoStatus(usize, usize);

// FileNamesInformation chains LONG-aligned records. Only the reported bytes
// belong to this query, even when a previous batch filled more of the buffer.
fn visit_batch(
    mut buffer: &[u32],
    mut remaining: usize,
    visit: &mut impl FnMut(&[u16]) -> Result<()>,
) -> Result<()> {
    const HEADER: usize = 12;
    const INVALID: &str = "Repair directory entry is invalid";
    if remaining > std::mem::size_of_val(buffer) || remaining % 2 != 0 {
        return Err(INVALID.into());
    }
    loop {
        if remaining < HEADER {
            return Err(INVALID.into());
        }
        let next = buffer[0] as usize;
        let length = buffer[2] as usize;
        let extent = if next == 0 { remaining } else { next };
        if next % 4 != 0 || extent > remaining || length == 0 || length % 2 != 0
            || length > extent.saturating_sub(HEADER)
            // Padding may round the record to an 8-byte boundary.
            || extent - HEADER - length >= 8
        {
            return Err(INVALID.into());
        }
        // The initialized words are aligned for u16. The name fits this
        // record, not just the batch. Preserve raw UTF-16 and directory order.
        let name =
            unsafe { std::slice::from_raw_parts(buffer.as_ptr().add(3).cast::<u16>(), length / 2) };
        if !matches!(name, [46] | [46, 46]) {
            visit(name)?;
        }
        if next == 0 {
            return Ok(());
        }
        remaining -= next;
        buffer = &buffer[next / 4..];
    }
}

pub(super) fn entries(handle: &Handle) -> Result<Vec<Vec<u16>>> {
    let mut names = Vec::new();
    visit_entries(handle, |name| {
        names.push(name.to_vec());
        Ok(())
    })?;
    Ok(names)
}

pub(super) fn visit_entries(
    handle: &Handle,
    mut visit: impl FnMut(&[u16]) -> Result<()>,
) -> Result<()> {
    let mut buffer = vec![0u32; 65536 / 4];
    let mut restart = 1;
    loop {
        let mut io = IoStatus(0, 0);
        let status = unsafe {
            NtQueryDirectoryFile(
                handle.raw(),
                null_mut(),
                null_mut(),
                null_mut(),
                &mut io,
                buffer.as_mut_ptr().cast(),
                65536,
                12,
                0,
                null_mut(),
                restart,
            )
        };
        if status as u32 == 0x80000006 {
            break;
        }
        if status != 0 {
            return Err(Error::nt("Repair directory enumeration failed")(status));
        }
        restart = 0;
        visit_batch(&buffer, io.1, &mut visit)?;
    }
    Ok(())
}

pub(super) fn ordinal(left: &[u16], right: &[u16]) -> Ordering {
    // Native components are limited to a u16 byte length.
    let result = unsafe {
        CompareStringOrdinal(
            left.as_ptr(),
            left.len() as i32,
            right.as_ptr(),
            right.len() as i32,
            1,
        )
    };
    result.cmp(&2)
}

pub(super) fn named(name: &[u16], expected: &str) -> bool {
    ordinal(name, &ascii(expected)) == Ordering::Equal
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_stop_at_the_reported_length_and_keep_raw_utf16() {
        let records = [
            16,
            0,
            2,
            46, // .
            16,
            0,
            4,
            46 | (46 << 16), // ..
            20,
            0,
            6,
            0x0062_0061,
            0xffff_d800, // ab + lone surrogate, padding
            0,
            0,
            2,
            0xffff_007a, // z
            0,
            0,
            2,
            120, // stale bytes
        ];
        let mut names = Vec::new();
        visit_batch(&records, 66, &mut |name| {
            names.push(name.to_vec());
            Ok(())
        })
        .unwrap();
        assert_eq!(names, [vec![97, 98, 0xd800], vec![122]]);
    }

    #[test]
    fn rejects_malformed_or_truncated_directory_batches() {
        let mut records = [16, 0, 2, 120, 0, 0, 2, 121];
        for bytes in [0, 10, 12, 14, 16, 26, 28, 29, 31, 34, usize::MAX] {
            assert!(visit_batch(&records, bytes, &mut |_| Ok(())).is_err());
        }
        for next in [0, 4, 12, 14, 18, 28, 32, 36, u32::MAX - 3] {
            records[0] = next;
            assert!(visit_batch(&records, 30, &mut |_| Ok(())).is_err());
        }
        records[0] = 16;
        for length in [0, 1, 6, u32::MAX - 1] {
            records[2] = length;
            assert!(visit_batch(&records, 30, &mut |_| Ok(())).is_err());
        }
    }

    #[test]
    fn enumeration_restarts_and_crosses_batch_boundaries() -> std::io::Result<()> {
        use std::{fs, os::windows::ffi::OsStrExt, path::PathBuf};
        let Some(scratch) = std::env::var_os("AVE_TEST_TMP_ROOT") else {
            return Ok(());
        };
        let scratch = PathBuf::from(scratch);
        assert!(scratch.is_absolute());
        let path = scratch.join(format!(
            "ave-entries-{}",
            super::super::recovery::unique_suffix().unwrap()
        ));
        fs::create_dir(&path)?;
        let mut expected = Vec::new();
        for i in 0..400 {
            let name = format!("{i:03}-\u{1f600}-{}", "x".repeat(84));
            fs::File::create_new(path.join(&name))?;
            expected.push(name.encode_utf16().collect::<Vec<_>>());
        }
        let root = open_root(
            &path.as_os_str().encode_wide().collect::<Vec<_>>(),
            READ_ONLY,
            SHARE_ALL,
        )
        .unwrap();
        let mut first = entries(&root).unwrap();
        assert_eq!(entries(&root).unwrap(), first);
        drop(root);
        crate::faults::remove_fixture_tree(&path)?;
        first.sort();
        assert_eq!(first, expected);
        Ok(())
    }
}
