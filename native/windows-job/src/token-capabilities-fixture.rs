// Test fixture: ave-job-token-capabilities-fixture.exe runs the shared TOKEN_GROUPS parser over
// synthetic buffers and prints the token route table, one result per line.

#[allow(dead_code)]
mod token;
mod win32;

use core::ffi::c_void;
use core::mem::size_of;
use core::ptr::null_mut;
use token::{GROUP_STRIDE, GROUPS_OFFSET, Route, json_array, parse_and_format_token_groups, route};

struct Sid(*mut c_void);
impl Sid {
    fn new(text: &str) -> Self {
        let mut sid = null_mut();
        // SAFETY: on success the OS allocates `sid`, freed by Drop.
        assert!(unsafe { win32::ConvertStringSidToSidW(win32::wide(text).as_ptr(), &mut sid) } != 0, "{text}");
        Self(sid)
    }
}
impl Drop for Sid {
    fn drop(&mut self) {
        // SAFETY: frees the allocation from ConvertStringSidToSidW once.
        unsafe { win32::LocalFree(self.0) };
    }
}

/// A TOKEN_GROUPS buffer claiming `count` entries, holding `pointers`, cut to `length` bytes.
fn groups(count: u32, pointers: &[*mut c_void], length: Option<usize>) -> Vec<u8> {
    let mut bytes = vec![0u8; GROUPS_OFFSET + pointers.len() * GROUP_STRIDE];
    bytes[..4].copy_from_slice(&count.to_ne_bytes());
    for (index, pointer) in pointers.iter().enumerate() {
        let at = GROUPS_OFFSET + index * GROUP_STRIDE;
        bytes[at..at + size_of::<usize>()].copy_from_slice(&(*pointer as usize).to_ne_bytes());
        bytes[at + size_of::<usize>()..at + size_of::<usize>() + 4].copy_from_slice(&4u32.to_ne_bytes());
    }
    bytes.truncate(length.unwrap_or(bytes.len()));
    bytes
}

/// # Safety
///
/// The same contract as `parse_and_format_token_groups`: every non-null SID pointer in `buffer`
/// must point to a complete SID, 8 + 4 * SubAuthorityCount readable bytes.
unsafe fn case(name: &str, buffer: &[u8]) {
    // SAFETY: forwarded from this function's contract.
    match unsafe { parse_and_format_token_groups(buffer) } {
        Ok(sids) => print!("{name} {}", json_array(&sids)),
        Err(()) => println!("{name} ERR"),
    }
}

fn main() {
    let internet = Sid::new("S-1-15-3-1");
    let private = Sid::new("S-1-15-3-3");
    let custom = Sid::new("S-1-15-3-1024-1-2-3-4-5-6-7");
    // Revision and SubAuthorityCount 0xff: sized for 255 sub-authorities so all its claimed bytes are readable.
    let mut not_a_sid = [0xffu8; 8 + 4 * 255];
    // SAFETY: every non-null pointer below is a live `Sid` from ConvertStringSidToSidW or `not_a_sid`; each
    // holds all 8 + 4 * SubAuthorityCount bytes its header claims and stays alive until `main` returns.
    unsafe {
        case("empty", &groups(0, &[], None));
        case("one", &groups(1, &[internet.0], None));
        case("many", &groups(3, &[internet.0, private.0, custom.0], None));
        case("null-sid", &groups(2, &[internet.0, null_mut()], None));
        case("invalid-sid", &groups(1, &[not_a_sid.as_mut_ptr().cast()], None));
        case("short", &groups(0, &[], Some(3)));
        case("truncated", &groups(2, &[internet.0, private.0], Some(GROUPS_OFFSET + GROUP_STRIDE + 4)));
        case("count-overflow", &groups(u32::MAX, &[internet.0], None));
    }
    for (token_flag, argc, is_app_container) in [
        (true, 2, Some(1)), (true, 2, Some(0)), (true, 2, None), (true, 2, Some(2)), (true, 1, Some(1)), (true, 3, Some(1)),
        (false, 2, Some(1)), (false, 4, Some(1)), (false, 4, None), (false, 4, Some(0)),
    ] {
        let label = match route(token_flag, argc, is_app_container) {
            Route::TokenCapabilities => "token-capabilities",
            Route::Refused => "refused-125",
            Route::HostRefused => "refused-126",
            Route::Host => "host",
        };
        let token = if token_flag { "token" } else { "other" };
        let container = is_app_container.map_or("failed".to_string(), |value| value.to_string());
        println!("route {token} argc={argc} appcontainer={container} {label}");
    }
}
