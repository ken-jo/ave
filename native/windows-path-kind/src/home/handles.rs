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

pub(super) fn entries(handle: &Handle) -> Result<Vec<Vec<u16>>> {
    let mut buffer = vec![0u32; 65536 / 4];
    let mut names = Vec::new();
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
                1,
                null_mut(),
                restart,
            )
        };
        if status as u32 == 0x80000006 {
            break;
        }
        if status < 0 {
            return Err(Error::nt("Repair directory enumeration failed")(status));
        }
        restart = 0;
        let length = buffer[2] as usize;
        if length % 2 != 0 || length > 65536 - 12 || length + 12 > io.1 {
            return Err("Repair directory entry is invalid".into());
        }
        // The initialized u32 buffer is aligned, and the name is bounded by both returned extents.
        let name =
            unsafe { std::slice::from_raw_parts(buffer.as_ptr().add(3).cast::<u16>(), length / 2) };
        if !matches!(name, [46] | [46, 46]) {
            names.push(name.to_vec());
        }
    }
    Ok(names)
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
