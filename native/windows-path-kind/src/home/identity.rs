use super::root::ADMINISTRATORS;
use crate::{security, windows::*};
use std::ptr::null_mut;

#[link(name = "advapi32")]
unsafe extern "system" {
    fn OpenThreadToken(thread: Raw, access: u32, open_as_self: i32, token: *mut Raw) -> i32;
    fn OpenProcessToken(process: Raw, access: u32, token: *mut Raw) -> i32;
    fn DuplicateTokenEx(
        token: Raw,
        access: u32,
        attributes: Raw,
        level: i32,
        kind: i32,
        out: *mut Raw,
    ) -> i32;
    fn CheckTokenMembership(token: Raw, sid: Raw, member: *mut i32) -> i32;
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetCurrentThread() -> Raw;
}

const TOKEN_QUERY: u32 = 8;
const TOKEN_DUPLICATE: u32 = 2;
const ERROR_NO_TOKEN: u32 = 1008;

fn effective_token() -> Result<(Handle, Option<Handle>), u32> {
    let mut raw = null_mut();
    match check(unsafe { OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, 1, &mut raw) }) {
        Ok(()) => return Ok((unsafe { Handle::from_raw(raw) }?, None)),
        Err(ERROR_NO_TOKEN) => {}
        Err(error) => return Err(error),
    }
    check(unsafe {
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_DUPLICATE, &mut raw)
    })?;
    let primary = unsafe { Handle::from_raw(raw) }?;
    let mut impersonation = null_mut();
    // Membership requires an impersonation token even when the identity is primary.
    check(unsafe {
        DuplicateTokenEx(
            primary.raw(),
            TOKEN_QUERY,
            null_mut(),
            2,
            2,
            &mut impersonation,
        )
    })?;
    Ok((primary, Some(unsafe { Handle::from_raw(impersonation) }?)))
}

#[link(name = "userenv")]
unsafe extern "system" {
    fn GetUserProfileDirectoryW(token: Raw, path: *mut u16, length: *mut u32) -> i32;
}

pub(super) struct Identity {
    token: Handle,
    pub sid: Vec<u8>,
    #[cfg(feature = "fixture")]
    pub sid_text: Vec<u16>,
    pub administrator: bool,
}

impl Identity {
    pub fn current() -> Result<Self, u32> {
        let (token, membership_token) = effective_token()?;
        let sid = security::token_sid_bytes(token.raw())?;
        #[cfg(feature = "fixture")]
        let sid_text = security::user_sid(token.raw())?;
        let mut member = 0;
        let administrators = super::aligned(ADMINISTRATORS);
        check(unsafe {
            CheckTokenMembership(
                membership_token.as_ref().unwrap_or(&token).raw(),
                administrators.as_ptr().cast_mut().cast(),
                &mut member,
            )
        })?;
        Ok(Self {
            token,
            sid,
            #[cfg(feature = "fixture")]
            sid_text,
            administrator: member != 0,
        })
    }

    #[cfg(feature = "fixture")]
    pub fn elevation(&self) -> Result<bool, u32> {
        security::token_is_elevated(self.token.raw())
    }

    pub fn principal(&self) -> Result<Vec<u16>, u32> {
        security::user_sid(self.token.raw())
    }

    pub fn profile(&self) -> Result<Vec<u16>, u32> {
        let mut length = 32768;
        let mut path = vec![0; length as usize];
        check(unsafe {
            GetUserProfileDirectoryW(self.token.raw(), path.as_mut_ptr(), &mut length)
        })?;
        path.truncate(before_nul(&path).len());
        if path.len() < 3 || path[1] != 58 {
            return Err(123);
        }
        Ok(path)
    }
}
