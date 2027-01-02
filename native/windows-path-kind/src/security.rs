use crate::windows::*;
use std::mem::size_of;
use std::ptr::{null, null_mut};

pub const SE_DACL_PROTECTED: u16 = 0x1000;

#[repr(C)]
struct SidAndAttributes {
    sid: Raw,
    attributes: u32,
}

#[repr(C)]
pub(crate) struct Acl {
    revision: u8,
    reserved: u8,
    size: u16,
    count: u16,
    reserved2: u16,
}

#[link(name = "advapi32")]
unsafe extern "system" {
    pub(crate) fn GetSecurityInfo(
        handle: Raw,
        kind: i32,
        info: u32,
        owner: *mut Raw,
        group: *mut Raw,
        dacl: *mut *mut Acl,
        sacl: *mut Raw,
        descriptor: *mut Raw,
    ) -> u32;
    fn IsValidSecurityDescriptor(descriptor: Raw) -> i32;
    fn GetSecurityDescriptorControl(descriptor: Raw, control: *mut u16, revision: *mut u32) -> i32;
    fn GetSecurityDescriptorSacl(
        descriptor: Raw,
        present: *mut i32,
        sacl: *mut *mut Acl,
        defaulted: *mut i32,
    ) -> i32;
    fn IsValidAcl(acl: *const Acl) -> i32;
    pub(crate) fn GetAce(acl: *const Acl, index: u32, ace: *mut Raw) -> i32;
    fn IsValidSid(sid: Raw) -> i32;
    pub fn EqualSid(first: Raw, second: Raw) -> i32;
    fn ConvertSidToStringSidW(sid: Raw, text: *mut *mut u16) -> i32;
    fn ConvertStringSidToSidW(text: *const u16, sid: *mut Raw) -> i32;
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
        text: *const u16,
        revision: u32,
        descriptor: *mut Raw,
        length: *mut u32,
    ) -> i32;
    fn LookupAccountSidW(
        system: *const u16,
        sid: Raw,
        name: *mut u16,
        name_len: *mut u32,
        domain: *mut u16,
        domain_len: *mut u32,
        kind: *mut i32,
    ) -> i32;
    fn OpenProcessToken(process: Raw, access: u32, token: *mut Raw) -> i32;
    fn GetTokenInformation(token: Raw, class: i32, out: Raw, len: u32, returned: *mut u32) -> i32;
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn LocalSize(memory: Raw) -> usize;
}

// Compute the readable tail before dereferencing any FFI-returned pointer.
fn backing_extent(base: Raw, size: usize, value: Raw) -> Option<usize> {
    let offset = value.addr().checked_sub(base.addr())?;
    size.checked_sub(offset).filter(|length| *length != 0)
}

fn acl_length(header: &[u8], backing: usize) -> Option<usize> {
    let length = usize::from(u16::from_le_bytes(header.get(2..4)?.try_into().ok()?));
    (header.len() >= size_of::<Acl>() && length >= size_of::<Acl>() && length <= backing
        && length % 4 == 0).then_some(length)
}

fn sid_length(header: &[u8], backing: usize) -> Option<usize> {
    let [1, count @ 0..=15, _, _, _, _, _, _, ..] = header else {
        return None;
    };
    let length = 8 + 4 * usize::from(*count);
    (length <= backing).then_some(length)
}

// The caller provides a readable allocation and the SID's readable tail.
unsafe fn bounded_sid(sid: Raw, extent: usize) -> Option<usize> {
    if extent < 8 || sid.addr() % 4 != 0 {
        return None;
    }
    let header = unsafe { std::slice::from_raw_parts(sid.cast(), 8) };
    let length = sid_length(header, extent)?;
    (unsafe { IsValidSid(sid) } != 0).then_some(length)
}

pub struct Descriptor {
    owner: Raw,
    group: Raw,
    pub control: u16,
    acl: *const Acl,
    allocation: Local,
    size: usize,
}

const OWNER_GROUP_DACL_SECURITY_INFORMATION: u32 = 7;
const LABEL_SECURITY_INFORMATION: u32 = 0x10;
const ATTRIBUTE_SECURITY_INFORMATION: u32 = 0x20;
const SCOPE_SECURITY_INFORMATION: u32 = 0x40;
const SYSTEM_MANDATORY_LABEL_ACE_TYPE: u8 = 0x11;
const SYSTEM_RESOURCE_ATTRIBUTE_ACE_TYPE: u8 = 0x12;
const SYSTEM_SCOPED_POLICY_ID_ACE_TYPE: u8 = 0x13;
const SYSTEM_MANDATORY_LABEL_VALID_MASK: u32 = 0x07;

pub struct IntegrityLabel {
    pub sid: Vec<u16>,
    pub policy: u32,
    pub flags: u8,
}

pub(crate) enum DescriptorReadError {
    System(u32),
    Invalid,
}

impl Descriptor {
    fn extent(&self, value: Raw) -> Option<usize> {
        backing_extent(self.allocation.0, self.size, value)
    }

    fn checked_acl_size(&self, acl: *const Acl) -> Option<usize> {
        let extent = self.extent(acl.cast_mut().cast())?;
        if extent < size_of::<Acl>() || acl.addr() % 4 != 0 {
            return None;
        }
        let header = unsafe { std::slice::from_raw_parts(acl.cast(), size_of::<Acl>()) };
        acl_length(header, extent)
    }

    pub(crate) fn raw_dacl(&self) -> Option<&[u8]> {
        let size = self.checked_acl_size(self.acl)?;
        Some(unsafe { std::slice::from_raw_parts(self.acl.cast(), size) })
    }

    pub fn owner_text(&self) -> Option<Vec<u16>> {
        sid_text(self.owner).ok()
    }

    pub fn group_text(&self) -> Option<Vec<u16>> {
        sid_text(self.group).ok()
    }

    pub fn has_group(&self) -> bool {
        !self.group.is_null()
    }

    pub(crate) fn sids(&self) -> Option<(Option<Vec<u8>>, Option<Vec<u8>>)> {
        let copy = |sid: Raw| {
            if sid.is_null() {
                Some(None)
            } else {
                Some(Some(unsafe { copy_sid(sid, self.extent(sid)?) }?))
            }
        };
        Some((copy(self.owner)?, copy(self.group)?))
    }

    pub fn read(handle: Raw) -> Option<Self> {
        Self::read_security(handle, OWNER_GROUP_DACL_SECURITY_INFORMATION).ok()
    }

    // Only the job-root probe reads the owner and DACL without the group.
    #[allow(dead_code)]
    pub(crate) fn read_owner_dacl(handle: Raw) -> Option<Self> {
        Self::read_security(handle, 5).ok()
    }

    pub(crate) fn read_home(handle: Raw) -> Result<Self, DescriptorReadError> {
        Self::read_security(handle, OWNER_GROUP_DACL_SECURITY_INFORMATION)
    }

    pub fn read_file_access(handle: Raw) -> Option<(Self, Option<IntegrityLabel>, bool)> {
        let descriptor = Self::read_security(
            handle,
            OWNER_GROUP_DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION
                | ATTRIBUTE_SECURITY_INFORMATION | SCOPE_SECURITY_INFORMATION,
        ).ok()?;
        let (label, dynamic_access_control) = descriptor.file_sacl()?;
        Some((descriptor, label, dynamic_access_control))
    }

    fn read_security(handle: Raw, security_information: u32) -> Result<Self, DescriptorReadError> {
        use DescriptorReadError::{Invalid, System};
        let mut owner = null_mut();
        let mut group = null_mut();
        let mut acl = null_mut();
        let mut control = 0;
        let mut revision = 0;
        let mut allocation = Local(null_mut());
        let result = unsafe {
            GetSecurityInfo(
                handle,
                1,
                security_information,
                &mut owner,
                &mut group,
                &mut acl,
                null_mut(),
                &mut allocation.0,
            )
        };
        if result != 0 {
            return Err(System(result));
        }
        if allocation.0.is_null()
            || unsafe { LocalSize(allocation.0) } < 20
            || unsafe { GetSecurityDescriptorControl(allocation.0, &mut control, &mut revision) }
                == 0
        {
            return Err(Invalid);
        }
        let descriptor = Self {
            size: unsafe { LocalSize(allocation.0) },
            owner,
            group,
            acl,
            control,
            allocation,
        };
        for sid in [owner, group] {
            if !sid.is_null() {
                unsafe { bounded_sid(sid, descriptor.extent(sid).ok_or(Invalid)?) }.ok_or(Invalid)?;
            }
        }
        if !acl.is_null() {
            descriptor.checked_acl_size(acl).ok_or(Invalid)?;
            if unsafe { IsValidAcl(acl) } == 0 {
                return Err(Invalid);
            }
        }
        descriptor.check_sacl().ok_or(Invalid)?;
        (unsafe { IsValidSecurityDescriptor(descriptor.allocation.0) } != 0)
            .then_some(descriptor).ok_or(Invalid)
    }

    pub fn null_dacl(&self) -> bool {
        self.acl.is_null()
    }

    pub fn dacl_revision(&self) -> Option<u8> {
        // The ACL is validated and lives in the descriptor's allocation.
        unsafe { self.acl.as_ref() }.map(|acl| acl.revision)
    }

    pub fn aces(&self) -> impl Iterator<Item = Option<Ace<'_>>> {
        self.aces_in(self.acl)
    }

    fn aces_in(&self, acl: *const Acl) -> impl Iterator<Item = Option<Ace<'_>>> {
        let count = if acl.is_null() {
            0
        } else {
            unsafe { (*acl).count }
        };
        (0..u32::from(count)).map(move |index| {
            let mut raw = null_mut();
            check(unsafe { GetAce(acl, index, &mut raw) }).ok()?;
            // GetAce returns an aligned ACE within the validated descriptor.
            let len = unsafe { *raw.cast::<u16>().add(1) } as usize;
            if len < 4 {
                return None;
            }
            Some(Ace(unsafe { std::slice::from_raw_parts(raw.cast(), len) }))
        })
    }

    fn check_sacl(&self) -> Option<*const Acl> {
        let mut present = 0;
        let mut acl = null_mut();
        let mut defaulted = 0;
        if unsafe { GetSecurityDescriptorSacl(self.allocation.0, &mut present, &mut acl, &mut defaulted) } == 0 {
            return None;
        }
        if present == 0 || acl.is_null() {
            return Some(null());
        }
        self.checked_acl_size(acl)?;
        (unsafe { IsValidAcl(acl) } != 0).then_some(acl)
    }

    fn file_sacl(&self) -> Option<(Option<IntegrityLabel>, bool)> {
        let acl = self.check_sacl()?;
        let mut label = None;
        let mut dynamic_access_control = false;
        for ace in self.aces_in(acl) {
            let ace = ace?;
            if matches!(ace.kind(), SYSTEM_RESOURCE_ATTRIBUTE_ACE_TYPE | SYSTEM_SCOPED_POLICY_ID_ACE_TYPE) {
                dynamic_access_control = true;
            }
            if ace.kind() != SYSTEM_MANDATORY_LABEL_ACE_TYPE {
                continue;
            }
            let policy = ace.mask()?;
            let flags = ace.flags();
            // A mandatory label carries precisely one RID under the mandatory label authority.
            if label.is_some() || ace.bytes().len() != 20
                || ace.bytes()[8..16] != [1, 1, 0, 0, 0, 0, 0, 16]
                || policy & !SYSTEM_MANDATORY_LABEL_VALID_MASK != 0 || flags & !0x1f != 0
            {
                return None;
            }
            label = Some(IntegrityLabel { sid: sid_text(ace.sid(8)?).ok()?, policy, flags });
        }
        Some((label, dynamic_access_control))
    }
}

pub struct Ace<'a>(&'a [u8]);

impl Ace<'_> {
    pub fn bytes(&self) -> &[u8] {
        self.0
    }

    pub fn kind(&self) -> u8 {
        self.0[0]
    }
    pub fn flags(&self) -> u8 {
        self.0[1]
    }

    pub fn mask(&self) -> Option<u32> {
        Some(u32::from_le_bytes(self.0.get(4..8)?.try_into().ok()?))
    }

    pub fn sid(&self, offset: usize) -> Option<Raw> {
        let bytes = self.0.get(offset..)?;
        let size = 8 + 4 * usize::from(*bytes.get(1)?);
        if bytes.len() < size {
            return None;
        }
        let sid = bytes.as_ptr().cast_mut().cast();
        (unsafe { IsValidSid(sid) } != 0).then_some(sid)
    }

    pub fn object_flags(&self) -> Option<u32> {
        let flags = u32::from_le_bytes(self.0.get(8..12)?.try_into().ok()?);
        (flags & !3 == 0).then_some(flags)
    }
}

pub fn sid_text(sid: Raw) -> Result<Vec<u16>, u32> {
    if sid.is_null() || unsafe { IsValidSid(sid) } == 0 {
        return Err(1337);
    }
    let mut text = null_mut();
    check(unsafe { ConvertSidToStringSidW(sid, &mut text) })?;
    let _allocation = Local(text.cast());
    Ok(unsafe { wide_z(text) })
}

pub fn parse_sid(text: &[u16]) -> Option<Local> {
    let mut sid = Local(null_mut());
    check(unsafe { ConvertStringSidToSidW(c_wide(text).as_ptr(), &mut sid.0) }).ok()?;
    Some(sid)
}

pub fn account_text(sid: Raw) -> Option<Vec<u16>> {
    let (mut name_len, mut domain_len, mut kind) = (0, 0, 0);
    unsafe {
        LookupAccountSidW(
            null(),
            sid,
            null_mut(),
            &mut name_len,
            null_mut(),
            &mut domain_len,
            &mut kind,
        );
    }
    if name_len == 0 {
        return None;
    }
    let mut name = vec![0; name_len as usize];
    let mut domain = vec![0; domain_len as usize];
    check(unsafe {
        LookupAccountSidW(
            null(),
            sid,
            name.as_mut_ptr(),
            &mut name_len,
            domain.as_mut_ptr(),
            &mut domain_len,
            &mut kind,
        )
    })
    .ok()?;
    domain.truncate(before_nul(&domain).len());
    if domain_len != 0 {
        domain.push(92);
    }
    domain.extend_from_slice(before_nul(&name));
    Some(domain)
}

pub(crate) fn token() -> Result<Handle, u32> {
    let mut raw = null_mut();
    check(unsafe { OpenProcessToken(GetCurrentProcess(), 8, &mut raw) })?;
    unsafe { Handle::from_raw(raw) }
}

fn with_user_sid<T>(token: Raw, read: impl FnOnce(Raw, usize) -> Result<T, u32>) -> Result<T, u32> {
    let mut needed = 0;
    unsafe {
        GetTokenInformation(token, 1, null_mut(), 0, &mut needed);
    }
    if (needed as usize) < size_of::<SidAndAttributes>() {
        return Err(last_error());
    }
    let capacity = needed;
    let mut storage = vec![0_usize; (capacity as usize).div_ceil(size_of::<usize>())];
    let base: Raw = storage.as_mut_ptr().cast();
    check(unsafe { GetTokenInformation(token, 1, base, capacity, &mut needed) })?;
    if needed > capacity || (needed as usize) < size_of::<SidAndAttributes>() {
        return Err(1337);
    }
    let sid = unsafe { (*storage.as_ptr().cast::<SidAndAttributes>()).sid };
    let extent = backing_extent(base, needed as usize, sid).ok_or(1337_u32)?;
    unsafe { bounded_sid(sid, extent) }.ok_or(1337_u32)?;
    read(sid, extent)
}

pub(crate) fn user_sid(token: Raw) -> Result<Vec<u16>, u32> {
    with_user_sid(token, |sid, _| sid_text(sid))
}

pub(crate) fn token_sid_bytes(token: Raw) -> Result<Vec<u8>, u32> {
    with_user_sid(token, |sid, extent| unsafe { copy_sid(sid, extent) }.ok_or(1337))
}

/// The SID pointer must have at least extent readable bytes.
unsafe fn copy_sid(sid: Raw, extent: usize) -> Option<Vec<u8>> {
    let length = unsafe { bounded_sid(sid, extent) }?;
    Some(unsafe { std::slice::from_raw_parts(sid.cast(), length) }.to_vec())
}

#[allow(dead_code)]
pub fn current_user_sid() -> Result<Vec<u16>, u32> {
    user_sid(token()?.raw())
}

pub fn private_descriptor(rights: &str) -> Result<Local, u32> {
    let token = token()?;
    let sid = user_sid(token.raw())?;
    let text = [ascii(&format!("D:P(A;;{rights};;;")), sid, vec![41, 0]].concat();
    let mut descriptor = Local(null_mut());
    check(unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            text.as_ptr(),
            1,
            &mut descriptor.0,
            null_mut(),
        )
    })?;
    Ok(descriptor)
}

pub struct TokenContext {
    pub user: Vec<u16>,
    pub elevated: bool,
    pub default_owner_is_user: Option<bool>,
}

// TOKEN_OWNER has one pointer followed by a SID of at most 15 subauthorities.
// Keep the buffer aligned, and never dereference a pointer outside the reply.
fn default_owner_is_user(token: Raw, user: Raw) -> Option<bool> {
    const TOKEN_OWNER: i32 = 4;
    const SID_BYTES: usize = 8 + 15 * 4;
    let mut storage = [0_usize; 1 + SID_BYTES.div_ceil(size_of::<usize>())];
    let capacity = size_of_val(&storage) as u32;
    let base: Raw = storage.as_mut_ptr().cast();
    let mut returned = 0;
    check(unsafe { GetTokenInformation(token, TOKEN_OWNER, base, capacity, &mut returned) })
        .ok()?;
    if returned > capacity || (returned as usize) < size_of::<Raw>() {
        return None;
    }
    let owner = unsafe { *base.cast::<Raw>() };
    let extent = backing_extent(base, returned as usize, owner)?;
    if extent > returned as usize - size_of::<Raw>() {
        return None;
    }
    unsafe { bounded_sid(owner, extent) }?;
    Some(unsafe { EqualSid(owner, user) } != 0)
}

pub fn context(read_owner: bool) -> Option<TokenContext> {
    let token = token().ok()?;
    let (user, default_owner_is_user) = with_user_sid(token.raw(), |sid, _| {
        let owner = if read_owner {
            default_owner_is_user(token.raw(), sid)
        } else {
            None
        };
        Ok((sid_text(sid)?, owner))
    })
    .ok()?;
    Some(TokenContext {
        user,
        elevated: token_is_elevated(token.raw()).ok()?,
        default_owner_is_user,
    })
}

pub(crate) fn token_is_elevated(token: Raw) -> Result<bool, u32> {
    let mut elevated = 0_u32;
    let mut needed = 0;
    check(unsafe {
        GetTokenInformation(
            token,
            20,
            (&mut elevated as *mut u32).cast(),
            4,
            &mut needed,
        )
    })?;
    Ok(elevated != 0)
}

#[cfg(feature = "fixture")]
#[link(name = "advapi32")]
unsafe extern "system" {
    fn InitializeAcl(acl: *mut Acl, len: u32, revision: u32) -> i32;
    fn AddAce(acl: *mut Acl, revision: u32, index: u32, bytes: *const u8, len: u32) -> i32;
    fn AddAccessAllowedAceEx(acl: *mut Acl, revision: u32, flags: u32, mask: u32, sid: Raw) -> i32;
    fn SetSecurityInfo(
        file: Raw,
        kind: i32,
        info: u32,
        owner: Raw,
        group: Raw,
        dacl: *mut Acl,
        sacl: Raw,
    ) -> u32;
    fn GetLengthSid(sid: Raw) -> u32;
}

#[cfg(feature = "fixture")]
pub fn add_fixture_ace(file: Raw) -> Option<()> {
    let token = token().ok()?;
    let sid = parse_sid(&user_sid(token.raw()).ok()?)?;
    let previous = Descriptor::read(file)?;
    if previous.null_dacl() {
        return None;
    }
    let (size, revision) = unsafe { ((*previous.acl).size, (*previous.acl).revision) };
    let revision = u32::from(revision);
    let len = u32::from(size) + 8 + unsafe { GetLengthSid(sid.0) };
    let mut storage = vec![0_u32; (len as usize).div_ceil(4)];
    let acl = storage.as_mut_ptr().cast();
    check(unsafe { InitializeAcl(acl, len, revision) }).ok()?;
    for ace in previous.aces() {
        let ace = ace?;
        check(unsafe { AddAce(acl, revision, u32::MAX, ace.0.as_ptr(), ace.0.len() as u32) })
            .ok()?;
    }
    check(unsafe { AddAccessAllowedAceEx(acl, revision, 0, READ_ATTRIBUTES, sid.0) }).ok()?;
    let status = unsafe { SetSecurityInfo(file, 1, 4, null_mut(), null_mut(), acl, null_mut()) };
    (status == 0).then_some(())
}

#[cfg(test)]
mod extent_tests {
    use super::*;

    #[test]
    fn token_owner_is_optional_and_uses_the_existing_user_token() {
        assert!(context(false).unwrap().default_owner_is_user.is_none());
        let token = token().unwrap();
        let sid = parse_sid(&user_sid(token.raw()).unwrap()).unwrap();
        let same = default_owner_is_user(token.raw(), sid.0).unwrap();
        assert_eq!(context(true).unwrap().default_owner_is_user, Some(same));
        let other = parse_sid(&ascii("S-1-0-0")).unwrap();
        assert_eq!(default_owner_is_user(token.raw(), other.0), Some(false));
    }

    #[test]
    fn acl_size_must_fit_the_backing_extent() {
        let header = [2, 0, 16, 0, 0, 0, 0, 0];
        assert_eq!(acl_length(&header[..4], 16), None);
        assert_eq!(acl_length(&header, 15), None);
        assert_eq!(acl_length(&header, 16), Some(16));
        assert_eq!(acl_length(&[2, 0, 4, 0, 0, 0, 0, 0], 16), None);
    }

    #[test]
    fn sid_must_fit_the_reported_token_bytes() {
        let buffer = [0_u32, 0, 0x0101, 0x05000000, 18, 0];
        let base: Raw = buffer.as_ptr().cast_mut().cast();
        let sid: Raw = buffer[2..].as_ptr().cast_mut().cast();
        assert_eq!(backing_extent(base, 8, sid), None);
        for returned in [12, 16, 19, 20, 24] {
            let extent = backing_extent(base, returned, sid).unwrap();
            assert_eq!(unsafe { bounded_sid(sid, extent) }, (returned >= 20).then_some(12));
        }
        assert_eq!(sid_length(&[1, 16, 0, 0, 0, 0, 0, 5], 24), None);
    }
}
