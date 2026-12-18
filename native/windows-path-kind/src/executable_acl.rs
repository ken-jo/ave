use crate::windows::*;
use std::io::{BufRead, Read};
use std::ptr::null_mut;

#[link(name = "advapi32")]
unsafe extern "system" {
    fn GetSecurityDescriptorLength(descriptor: Raw) -> u32;
    fn FreeSid(sid: Raw) -> Raw;
}

#[link(name = "userenv")]
unsafe extern "system" {
    fn DeriveAppContainerSidFromAppContainerName(name: *const u16, sid: *mut Raw) -> i32;
}

struct PackageSid(Raw);

impl Drop for PackageSid {
    fn drop(&mut self) {
        unsafe { FreeSid(self.0) };
    }
}

pub fn open(path: &[u16], access: u32) -> Result<Handle, u32> {
    unsafe {
        Handle::from_raw(CreateFileW(
            c_wide(path).as_ptr(),
            access,
            SHARE_ALL,
            null_mut(),
            3,
            0x02200000,
            null_mut(),
        ))
    }
}

pub fn security(handle: &Handle, info: u32) -> Result<(Local, Raw), u32> {
    let (mut owner, mut group, mut dacl, mut sacl) =
        (null_mut(), null_mut(), null_mut(), null_mut());
    let mut descriptor = Local(null_mut());
    let result = unsafe {
        crate::security::GetSecurityInfo(
            handle.raw(),
            1,
            info,
            &mut owner,
            &mut group,
            &mut dacl,
            &mut sacl,
            &mut descriptor.0,
        )
    };
    if result != 0 {
        return Err(result);
    }
    if descriptor.0.is_null() {
        return Err(1338);
    }
    Ok((descriptor, owner))
}

fn descriptor(path: &[u16]) -> Result<String, u32> {
    let handle = open(path, READ_CONTROL)?;
    let (descriptor, _) = security(&handle, 5)?;
    let size = unsafe { GetSecurityDescriptorLength(descriptor.0) };
    // The managed adapter decodes exactly the bytes returned by the OS.
    let bytes = unsafe { std::slice::from_raw_parts(descriptor.0.cast::<u8>(), size as usize) };
    Ok(base64(bytes))
}

fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for group in bytes.chunks(3) {
        let [a, b, c] = [
            group[0],
            *group.get(1).unwrap_or(&0),
            *group.get(2).unwrap_or(&0),
        ];
        output.push(ALPHABET[(a >> 2) as usize] as char);
        output.push(ALPHABET[((a & 3) << 4 | b >> 4) as usize] as char);
        output.push(if group.len() > 1 {
            ALPHABET[((b & 15) << 2 | c >> 6) as usize] as char
        } else {
            '='
        });
        output.push(if group.len() > 2 {
            ALPHABET[(c & 63) as usize] as char
        } else {
            '='
        });
    }
    output
}

fn package_sid(name: &[u16]) -> Result<String, u32> {
    let mut raw = null_mut();
    let result =
        unsafe { DeriveAppContainerSidFromAppContainerName(c_wide(name).as_ptr(), &mut raw) };
    if result != 0 {
        return Err(result as u32);
    }
    let sid = PackageSid(raw);
    let text = crate::security::sid_text(sid.0).map_err(hresult_from_win32)?;
    String::from_utf16(&text).map_err(|_| hresult_from_win32(1337))
}

// Encode Win32 errors as HRESULTs so the receiver can distinguish them from
// successful HRESULTs. Preserve zero so the receiver rejects it.
fn hresult_from_win32(code: u32) -> u32 {
    if code == 0 || code >= 0x8000_0000 {
        return code;
    }
    0x8007_0000 | (code & 0xffff)
}

// Each request carries one hex-encoded UTF-16LE operand. No ACL state survives the reply.
pub fn serve() -> u8 {
    serve_requests(|operation, argument| {
        if argument.contains(&0) {
            return None;
        }
        match operation {
            "descriptor" => Some(descriptor_reply(argument)),
            "package" => Some(match package_sid(argument) {
                Ok(value) => format!(r#"{{"value":"{value}"}}"#),
                Err(code) => error_reply(code),
            }),
            _ => None,
        }
    })
}

pub fn error_reply(code: u32) -> String {
    format!(r#"{{"error":{code}}}"#)
}

pub fn descriptor_reply(path: &[u16]) -> String {
    match descriptor(path) {
        Ok(value) => format!(r#"{{"value":"{value}"}}"#),
        Err(code) => error_reply(code),
    }
}

pub fn serve_requests(mut dispatch: impl FnMut(&str, &[u16]) -> Option<String>) -> u8 {
    const MAX_LINE: u64 = 32767 * 4 + 32;
    if emit("READY").is_err() {
        return 3;
    }
    let mut input = std::io::stdin().lock();
    let mut previous = 0;
    loop {
        let mut line = String::new();
        match (&mut input).take(MAX_LINE).read_line(&mut line) {
            Ok(0) => return 0,
            Ok(_) if line.ends_with('\n') => {}
            _ => return 2,
        }
        let Some((id, body)) = line.trim_end_matches('\n').split_once(' ') else {
            return 2;
        };
        let Ok(id) = id.parse::<u64>() else { return 2 };
        if id <= previous {
            return 2;
        }
        previous = id;
        let Some((operation, encoded)) = body.split_once(' ') else {
            return 2;
        };
        let Some(argument) = operand(encoded) else {
            return 2;
        };
        let Some(reply) = dispatch(operation, &argument) else {
            return 2;
        };
        if emit(&reply)
            .and_then(|()| emit(&format!("END {id}")))
            .is_err()
        {
            return 3;
        }
    }
}

fn operand(encoded: &str) -> Option<Vec<u16>> {
    if encoded.is_empty() || encoded.len() % 4 != 0 {
        return None;
    }
    encoded
        .as_bytes()
        .chunks_exact(4)
        .map(|unit| {
            let low = u8::from_str_radix(std::str::from_utf8(&unit[..2]).ok()?, 16).ok()?;
            let high = u8::from_str_radix(std::str::from_utf8(&unit[2..]).ok()?, 16).ok()?;
            Some(u16::from_le_bytes([low, high]))
        })
        .collect()
}
