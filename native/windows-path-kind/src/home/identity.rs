use super::root::ADMINISTRATORS;
use crate::{security, windows::*};
use std::ptr::null_mut;

#[link(name = "advapi32")]
unsafe extern "system" {
    fn CheckTokenMembership(token: Raw, sid: Raw, member: *mut i32) -> i32;
}

#[link(name = "userenv")]
unsafe extern "system" {
    fn GetUserProfileDirectoryW(token: Raw, path: *mut u16, length: *mut u32) -> i32;
}

pub(super) struct Identity {
    token: Handle,
    pub sid: Vec<u8>,
    pub sid_text: Vec<u16>,
    pub administrator: bool,
    pub elevated: bool,
}

impl Identity {
    pub fn current() -> Result<Self, u32> {
        let token = security::token()?;
        let sid = security::token_sid_bytes(token.raw())?;
        let sid_text = security::user_sid(token.raw())?;
        let elevated = security::token_is_elevated(token.raw())?;
        let mut member = 0;
        // Use the effective token, for which the API supplies the impersonation token as needed.
        let administrators = super::aligned(ADMINISTRATORS);
        check(unsafe {
            CheckTokenMembership(
                null_mut(),
                administrators.as_ptr().cast_mut().cast(),
                &mut member,
            )
        })?;
        Ok(Self {
            token,
            sid,
            sid_text,
            administrator: member != 0,
            elevated,
        })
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
