//! The SID of the user this process runs as.

use std::ffi::c_void;
use std::ptr::null_mut;

type Raw = *mut c_void;

fn os_error(code: u32) -> String {
    std::io::Error::from_raw_os_error(code as i32).to_string()
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetCurrentProcess() -> Raw;
    fn CloseHandle(handle: Raw) -> i32;
    fn LocalFree(memory: Raw) -> Raw;
    fn GetLastError() -> u32;
}

#[link(name = "advapi32")]
unsafe extern "system" {
    fn OpenProcessToken(process: Raw, access: u32, token: *mut Raw) -> i32;
    fn GetTokenInformation(token: Raw, class: u32, information: *mut c_void, length: u32, returned: *mut u32) -> i32;
    fn ConvertSidToStringSidW(sid: Raw, text: *mut *mut u16) -> i32;
}

pub fn token_user_sid(token: Raw) -> Result<String, String> {
    const TOKEN_USER: u32 = 1;
    let mut length = 0;
    unsafe { GetTokenInformation(token, TOKEN_USER, null_mut(), 0, &mut length) };
    let mut buffer = vec![0u64; (length as usize).div_ceil(8).max(1)];
    if unsafe { GetTokenInformation(token, TOKEN_USER, buffer.as_mut_ptr().cast(), length, &mut length) } == 0 {
        return Err(format!("could not read the token user: {}", os_error(unsafe { GetLastError() })));
    }
    // TOKEN_USER starts with the SID pointer, which points into `buffer`.
    let sid = buffer[0] as usize as Raw;
    let mut text = null_mut();
    if unsafe { ConvertSidToStringSidW(sid, &mut text) } == 0 {
        return Err(format!("could not format the token user: {}", os_error(unsafe { GetLastError() })));
    }
    let mut units = 0;
    // The returned string is NUL-terminated and owned until LocalFree.
    while unsafe { *text.add(units) } != 0 {
        units += 1;
    }
    let value = String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(text, units) });
    unsafe { LocalFree(text.cast()) };
    Ok(value)
}

pub fn current_user_sid() -> Result<String, String> {
    struct Token(Raw);
    impl Drop for Token {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }
    const TOKEN_QUERY: u32 = 8;
    let mut raw = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw) } == 0 {
        return Err(format!("could not open the process token: {}", os_error(unsafe { GetLastError() })));
    }
    let token = Token(raw);
    token_user_sid(token.0)
}
