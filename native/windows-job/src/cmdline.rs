// Raw command-line and path parsing over UTF-16 units, matching the MSVC runtime calls launcher.cpp used.

use crate::win32;

pub const SPACE: u16 = b' ' as u16;
const TAB: u16 = b'\t' as u16;
const QUOTE: u16 = b'"' as u16;
const BACKSLASH: u16 = b'\\' as u16;
const SLASH: u16 = b'/' as u16;
const COLON: u16 = b':' as u16;

/// The process command line, without its terminating NUL.
pub fn command_line() -> &'static [u16] {
    // SAFETY: GetCommandLineW returns a NUL-terminated buffer that lives for the whole process.
    unsafe {
        let start = win32::GetCommandLineW();
        let mut length = 0;
        while *start.add(length) != 0 {
            length += 1;
        }
        core::slice::from_raw_parts(start, length)
    }
}

/// The UTF-16 argv the process sees, parsed by the Rust runtime with the MSVC rules.
pub fn arguments() -> Vec<Vec<u16>> {
    use std::os::windows::ffi::OsStrExt;
    std::env::args_os().map(|argument| argument.encode_wide().collect()).collect()
}

fn ctype(unit: u16) -> u16 {
    let mut kind = 0u16;
    // SAFETY: reads one unit and writes one WORD.
    if unsafe { win32::GetStringTypeW(win32::CT_CTYPE1, &unit, 1, &mut kind) } == 0 {
        return 0;
    }
    kind
}

/// `iswspace`: ASCII white space, otherwise the system character type.
pub fn is_space(unit: u16) -> bool {
    if unit < 0x80 {
        return unit == SPACE || (0x09..=0x0d).contains(&unit);
    }
    ctype(unit) & win32::C1_SPACE != 0
}

/// `iswalpha`: ASCII letters, otherwise the system character type.
pub fn is_alpha(unit: u16) -> bool {
    if unit < 0x80 {
        return (b'A' as u16..=b'Z' as u16).contains(&unit) || (b'a' as u16..=b'z' as u16).contains(&unit);
    }
    ctype(unit) & (win32::C1_ALPHA | win32::C1_UPPER | win32::C1_LOWER) != 0
}

fn ascii_lower(unit: u16) -> u16 {
    if (b'A' as u16..=b'Z' as u16).contains(&unit) { unit + 32 } else { unit }
}

/// `_wcsnicmp(text, prefix, prefix.len()) == 0` in the C locale.
pub fn starts_with_ignore_case(text: &[u16], prefix: &str) -> bool {
    let prefix: Vec<u16> = prefix.encode_utf16().collect();
    text.len() >= prefix.len() && text.iter().zip(&prefix).all(|(&a, &b)| ascii_lower(a) == ascii_lower(b))
}

/// `_wcsicmp` equality in the C locale.
pub fn equals_ignore_case(text: &[u16], other: &str) -> bool {
    text.len() == other.encode_utf16().count() && starts_with_ignore_case(text, other)
}

pub fn equals(text: &[u16], other: &str) -> bool {
    text.iter().copied().eq(other.encode_utf16())
}

fn at(text: &[u16], index: usize) -> u16 {
    text.get(index).copied().unwrap_or(0)
}

/// A drive-absolute (`X:\` or `X:/`) or UNC-shaped (`\\`) path.
pub fn absolute_path(path: &[u16]) -> bool {
    (is_alpha(at(path, 0)) && at(path, 1) == COLON && (at(path, 2) == BACKSLASH || at(path, 2) == SLASH))
        || (at(path, 0) == BACKSLASH && at(path, 1) == BACKSLASH)
}

/// Skips one command-line token starting at `index`; a token that does not spell `expected` clears `same`.
pub fn skip_argument(command: &[u16], mut index: usize, expected: Option<&[u16]>, same: &mut bool) -> usize {
    let mut token = Vec::new();
    let mut quoted = false;
    while index < command.len() && (quoted || !is_space(command[index])) {
        if command[index] == QUOTE {
            quoted = !quoted;
        } else {
            token.push(command[index]);
        }
        index += 1;
    }
    while index < command.len() && is_space(command[index]) {
        index += 1;
    }
    if let Some(expected) = expected
        && token != expected
    {
        *same = false;
    }
    index
}

/// The end of the token at `start` in the holder grammar, or `None` when it is malformed.
pub fn token_end(text: &[u16], start: usize) -> Option<usize> {
    if at(text, start) == QUOTE {
        let end = (start + 1..text.len()).find(|&index| text[index] == QUOTE)?;
        let next = at(text, end + 1);
        return if next != SPACE && next != 0 { None } else { Some(end + 1) };
    }
    let mut end = start;
    while end < text.len() && ![SPACE, TAB, QUOTE].contains(&text[end]) {
        end += 1;
    }
    let next = at(text, end);
    if end == start || (next != 0 && next != SPACE) { None } else { Some(end) }
}

/// The holder's strict drive-absolute Windows path.
pub fn holder_absolute_path(path: &[u16]) -> bool {
    if path.len() < 4
        || !(b'A' as u16..=b'Z' as u16).contains(&path[0]) && !(b'a' as u16..=b'z' as u16).contains(&path[0])
        || path[1] != COLON
        || path[2] != BACKSLASH
        || path[3..].iter().any(|unit| "<>:\"/|?*".encode_utf16().any(|invalid| invalid == *unit))
    {
        return false;
    }
    let mut start = 3;
    while start < path.len() {
        let end = path[start..].iter().position(|&unit| unit == BACKSLASH).map_or(path.len(), |offset| start + offset);
        if end == start || path[end - 1] == b'.' as u16 || path[end - 1] == SPACE {
            return false;
        }
        if path[start..end].iter().any(|&unit| unit < SPACE) {
            return false;
        }
        if end == path.len() {
            return true;
        }
        start = end + 1;
    }
    false
}

fn nibble(digit: u16) -> Option<u8> {
    match digit {
        0x30..=0x39 => Some((digit - 0x30) as u8),
        0x61..=0x66 => Some((digit - 0x61 + 10) as u8),
        _ => None,
    }
}

/// Decodes the 48 lowercase hex digits of FILE_ID_INFO (LE volume serial, then FileId) at `start`.
/// Returns the identity and the index after the following space.
pub fn decode_image_identity(text: &[u16], start: usize) -> Option<([u8; 24], usize)> {
    let span = text[start.min(text.len())..].iter().position(|&unit| unit == SPACE).unwrap_or(text.len() - start.min(text.len()));
    if span != 48 {
        return None;
    }
    let mut identity = [0u8; 24];
    for (index, byte) in identity.iter_mut().enumerate() {
        let high = nibble(text[start + 2 * index])?;
        let low = nibble(text[start + 2 * index + 1])?;
        *byte = (high << 4) | low;
    }
    if at(text, start + 48) == SPACE { Some((identity, start + 49)) } else { None }
}
