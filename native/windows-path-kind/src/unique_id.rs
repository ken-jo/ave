//! Compact UUIDv4 for unique staging and quarantine names. File creation
//! still requires exclusive creation under a verified directory handle.
use std::ffi::c_void;

#[link(name = "bcrypt")]
unsafe extern "system" {
    fn BCryptGenRandom(algorithm: *mut c_void, buffer: *mut u8, length: u32, flags: u32) -> i32;
}

pub(super) fn generate() -> Option<String> {
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 2;
    let mut bytes = [0u8; 16];
    // SAFETY: the system provider takes a null handle and fills this array.
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            bytes.as_mut_ptr(),
            bytes.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status < 0 {
        return None;
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Some(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

#[cfg(test)]
#[test]
fn compact_names_preserve_the_existing_layout() {
    let first = generate().unwrap();
    assert_eq!(first.len(), 32);
    assert!(first.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
    assert_eq!(first.as_bytes()[12], b'4');
    assert!(matches!(first.as_bytes()[16], b'8' | b'9' | b'a' | b'b'));
    assert_ne!(first, generate().unwrap());
}
