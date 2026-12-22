// --mxc-token-capabilities: prints the AppContainer token's capability SIDs for the MXC raw-IP probe.

use crate::win32;
use core::ffi::c_void;
use core::mem::{offset_of, size_of};
use core::ptr::null_mut;

/// Any refusal or failure: exit 125 with nothing on stdout or stderr.
pub const REFUSED: u32 = 125;
// A SID string is at most "S-" plus 15 sub-authorities of 10 digits; anything longer is not a SID string.
const MAX_SID_TEXT: usize = 2 + 20 + 16 * 11;
// TokenCapabilities for an AppContainer holds a handful of SIDs; refuse absurd sizes before allocating.
const MAX_TOKEN_GROUPS_BYTES: u32 = 64 * 1024;

#[repr(C)]
pub struct SidAndAttributes {
    pub sid: *mut c_void,
    pub attributes: u32,
}

#[repr(C)]
pub struct TokenGroups {
    pub count: u32,
    pub groups: [SidAndAttributes; 1],
}

pub const GROUPS_OFFSET: usize = offset_of!(TokenGroups, groups);
pub const GROUP_STRIDE: usize = size_of::<SidAndAttributes>();
const _: () = assert!(GROUPS_OFFSET == size_of::<usize>() && GROUP_STRIDE == 2 * size_of::<usize>());

struct LocalText(*mut u16);
impl Drop for LocalText {
    fn drop(&mut self) {
        // SAFETY: the pointer came from ConvertSidToStringSidW and is freed once.
        unsafe { win32::LocalFree(self.0.cast()) };
    }
}

/// # Safety
///
/// `sid` must be non-null and point to a complete SID that stays readable for the call: at least
/// 8 + 4 * SubAuthorityCount bytes, where SubAuthorityCount is the byte at offset 1. `IsValidSid`
/// checks only the revision and the sub-authority count; it does not make a short SID safe.
unsafe fn sid_text(sid: *const c_void) -> Result<String, ()> {
    // SAFETY: the caller guarantees `sid` points to a complete, readable SID.
    if unsafe { win32::IsValidSid(sid) } == 0 {
        return Err(());
    }
    let mut text = null_mut();
    // SAFETY: the caller guarantees all 8 + 4 * SubAuthorityCount bytes of `sid` are readable; on success the
    // OS allocates `text`, which LocalText frees.
    if unsafe { win32::ConvertSidToStringSidW(sid, &mut text) } == 0 || text.is_null() {
        return Err(());
    }
    let text = LocalText(text);
    let mut units = Vec::new();
    loop {
        // SAFETY: the string is NUL-terminated; the length cap stops before reading past a SID string.
        let unit = unsafe { *text.0.add(units.len()) };
        if unit == 0 {
            break;
        }
        if units.len() == MAX_SID_TEXT {
            return Err(());
        }
        units.push(unit);
    }
    let valid = units.len() > 2 && units.starts_with(&[b'S' as u16, b'-' as u16])
        && units[2..].iter().all(|&unit| unit == b'-' as u16 || (b'0' as u16..=b'9' as u16).contains(&unit));
    if !valid {
        return Err(());
    }
    String::from_utf16(&units).map_err(|_| ())
}

/// Parses a TOKEN_GROUPS buffer and formats each SID with the OS. A short buffer, an entry
/// past its end, a null or invalid SID, or a failed conversion fails the whole list.
///
/// # Safety
///
/// Every non-null SID pointer among the first `count` entries of `buffer` must point to a complete
/// SID that stays readable for the call: at least 8 + 4 * SubAuthorityCount bytes, where
/// SubAuthorityCount is the byte at offset 1. A buffer that `GetTokenInformation` filled for a live
/// token meets this. The bounds of `buffer` itself are checked here.
pub unsafe fn parse_and_format_token_groups(buffer: &[u8]) -> Result<Vec<String>, ()> {
    let count = u32::from_ne_bytes(buffer.get(..4).ok_or(())?.try_into().map_err(|_| ())?) as usize;
    let end = count.checked_mul(GROUP_STRIDE).and_then(|bytes| bytes.checked_add(GROUPS_OFFSET)).ok_or(())?;
    if end > buffer.len() {
        return Err(());
    }
    (0..count).map(|index| {
        let at = GROUPS_OFFSET + index * GROUP_STRIDE + offset_of!(SidAndAttributes, sid);
        // SAFETY: `at + size_of::<usize>()` is inside the checked range; the read is unaligned-safe.
        let sid = unsafe { buffer.as_ptr().add(at).cast::<*const c_void>().read_unaligned() };
        // SAFETY: non-null, and the caller guarantees every SID pointer in the buffer points to a complete SID.
        if sid.is_null() { Err(()) } else { unsafe { sid_text(sid) } }
    }).collect()
}

/// The compact JSON array the probe reads, with a trailing LF.
pub fn json_array(sids: &[String]) -> String {
    let items: Vec<String> = sids.iter().map(|sid| format!("\"{sid}\"")).collect();
    format!("[{}]\n", items.join(","))
}

/// The DWORD a token class reports for this process, or `None` if the query fails or is short.
pub fn token_dword(class: i32) -> Option<u32> {
    let mut value = 0u32;
    let mut returned = 0u32;
    // SAFETY: the class returns one DWORD for the pseudo token.
    let ok = unsafe {
        win32::GetTokenInformation(win32::CURRENT_PROCESS_TOKEN, class, (&raw mut value).cast(), 4, &mut returned)
    } != 0;
    (ok && returned == 4).then_some(value)
}

#[derive(Debug, PartialEq, Eq)]
pub enum Route {
    TokenCapabilities,
    Refused,
    HostRefused,
    Host,
}

/// Where `ave-job.exe` goes after the holder dispatch. The capabilities mode needs exactly
/// `argv` of two and an AppContainer token; every host mode needs a token that is not one.
pub fn route(token_flag: bool, argc: usize, is_app_container: Option<u32>) -> Route {
    if token_flag {
        return if argc == 2 && is_app_container == Some(1) { Route::TokenCapabilities } else { Route::Refused };
    }
    if is_app_container == Some(0) { Route::Host } else { Route::HostRefused }
}

fn capabilities() -> Result<Vec<String>, ()> {
    let mut size = 0u32;
    // SAFETY: the sizing call writes only `size`.
    let sized = unsafe { win32::GetTokenInformation(win32::CURRENT_PROCESS_TOKEN, win32::TOKEN_CAPABILITIES, null_mut(), 0, &mut size) };
    if sized != 0 || win32::last_error() != win32::ERROR_INSUFFICIENT_BUFFER || size < 4 || size > MAX_TOKEN_GROUPS_BYTES {
        return Err(());
    }
    let mut storage = vec![0u64; (size as usize).div_ceil(8)];
    let mut returned = 0u32;
    // SAFETY: storage holds at least `size` bytes, aligned for TOKEN_GROUPS.
    if unsafe {
        win32::GetTokenInformation(win32::CURRENT_PROCESS_TOKEN, win32::TOKEN_CAPABILITIES, storage.as_mut_ptr().cast(), size, &mut returned)
    } == 0 || returned < 4 || returned > size {
        return Err(());
    }
    // SAFETY: the first `returned` bytes of storage were written by the call.
    let bytes = unsafe { core::slice::from_raw_parts(storage.as_ptr().cast::<u8>(), returned as usize) };
    // SAFETY: the OS wrote this buffer for the current token; its SID pointers point into `storage`, which
    // outlives the call.
    unsafe { parse_and_format_token_groups(bytes) }
}

/// Prints the capability SIDs; the caller has already routed an AppContainer token here.
pub fn run() -> u32 {
    match capabilities() {
        Ok(sids) if win32::write_all(win32::std_handle(win32::STD_OUTPUT_HANDLE), json_array(&sids).as_bytes()) => 0,
        _ => REFUSED,
    }
}
