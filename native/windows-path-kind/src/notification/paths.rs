//! Path, name and GUID rules of the Windows PowerShell implementation this
//! transaction replaces (.NET Framework `Path` and `Guid` semantics).

use std::ptr::null_mut;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetFullPathNameW(name: *const u16, length: u32, buffer: *mut u16, file: *mut *mut u16) -> u32;
}

pub fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(Some(0)).collect()
}

fn invalid_path_character(character: char) -> bool {
    matches!(character, '"' | '<' | '>' | '|') || (character as u32) < 0x20
}

/// `Path.IsPathRooted`: a leading separator or a drive designator.
pub fn is_rooted(value: &str) -> bool {
    let bytes = value.as_bytes();
    matches!(bytes.first(), Some(b'\\' | b'/')) || (bytes.len() >= 2 && bytes[1] == b':')
}

/// `Path.GetFullPath`: rejects the framework's invalid path forms, then lets
/// Windows resolve the path without touching the filesystem.
pub fn full_path(value: &str) -> Result<String, String> {
    if value.trim().is_empty() || value.chars().any(invalid_path_character) {
        return Err("Illegal characters in path.".into());
    }
    let device = value.starts_with(r"\\?\") || value.starts_with(r"\\.\");
    if !device && value.char_indices().any(|(index, character)| character == ':' && index != 1) {
        return Err("The given path's format is not supported.".into());
    }
    let name = wide(value);
    let mut buffer = vec![0u16; 260];
    loop {
        // The buffer length is passed with the buffer; the API writes at most that many units.
        let length = unsafe {
            GetFullPathNameW(name.as_ptr(), buffer.len() as u32, buffer.as_mut_ptr(), null_mut())
        } as usize;
        if length == 0 {
            return Err(format!("The path is not valid: {}", std::io::Error::last_os_error()));
        }
        if length < buffer.len() {
            return String::from_utf16(&buffer[..length]).map_err(|_| "The path is not valid Unicode.".into());
        }
        buffer.resize(length.checked_add(1).ok_or("The path is too long.")?, 0);
    }
}

/// `Get-NormalizedPath`: full path without trailing separators beyond a root.
pub fn normalized(value: &str) -> Result<String, String> {
    let mut full = full_path(value)?;
    while full.chars().count() > 3 && (full.ends_with('\\') || full.ends_with('/')) {
        full.pop();
    }
    Ok(full)
}

/// .NET `OrdinalIgnoreCase`: compares UTF-16 units after simple uppercasing.
pub fn equals_ignore_case(left: &str, right: &str) -> bool {
    let fold = |value: &str| -> Vec<u16> {
        value
            .encode_utf16()
            .map(|unit| match char::from_u32(unit as u32) {
                Some(character) => {
                    let mut upper = character.to_uppercase();
                    match (upper.next(), upper.next()) {
                        (Some(single), None) if (single as u32) <= 0xffff => single as u32 as u16,
                        _ => unit,
                    }
                }
                None => unit,
            })
            .collect()
    };
    fold(left) == fold(right)
}

/// `Test-SamePath`: false for blank or unparseable values.
pub fn same_path(left: &str, right: &str) -> bool {
    if left.trim().is_empty() {
        return false;
    }
    match (normalized(left), normalized(right)) {
        (Ok(left), Ok(right)) => equals_ignore_case(&left, &right),
        _ => false,
    }
}

/// `Path.GetDirectoryName` of an already full path.
pub fn directory_name(full: &str) -> Option<String> {
    let index = full.rfind(['\\', '/'])?;
    let directory = &full[..index];
    if directory.len() == 2 && directory.as_bytes()[1] == b':' {
        return Some(format!("{directory}\\"));
    }
    if directory.is_empty() {
        return None;
    }
    Some(directory.to_string())
}

pub fn file_name(path: &str) -> &str {
    path.rsplit(['\\', '/']).next().unwrap_or(path)
}

/// `Join-Path`: one separator between the parts.
pub fn join(parent: &str, child: &str) -> String {
    if parent.ends_with('\\') || parent.ends_with('/') {
        format!("{parent}{child}")
    } else {
        format!("{parent}\\{child}")
    }
}

/// `Path.GetInvalidFileNameChars` and the one-segment rule.
pub fn is_single_file_name(value: &str) -> bool {
    !value.chars().any(|character| {
        invalid_path_character(character) || matches!(character, ':' | '*' | '?' | '\\' | '/')
    })
}

fn lowercase(value: &str) -> String {
    value.chars().flat_map(char::to_lowercase).collect()
}

/// `^\.<name>\.ave-uninstall-[0-9a-f]{32}\.lnk$`, case-insensitive.
pub fn is_quarantine_name(file: &str, shortcut_name: &str) -> bool {
    let (file, prefix) = (lowercase(file), lowercase(&format!(".{shortcut_name}.ave-uninstall-")));
    let Some(rest) = file.strip_prefix(&prefix) else {
        return false;
    };
    let Some(id) = rest.strip_suffix(".lnk") else {
        return false;
    };
    id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit())
}

pub fn quarantine_name(shortcut_name: &str, id: &str) -> String {
    format!(".{shortcut_name}.ave-uninstall-{id}.lnk")
}

/// `Guid.TryParse` for the D, N, B and P formats after trimming whitespace.
pub fn parse_guid(value: &str) -> Option<[u8; 16]> {
    let value = value.trim();
    let inner = match (value.chars().next(), value.chars().last()) {
        (Some('{'), Some('}')) | (Some('('), Some(')')) if value.len() == 38 => &value[1..37],
        _ => value,
    };
    let hex: String = match inner.len() {
        36 => {
            let bytes = inner.as_bytes();
            if [8, 13, 18, 23].iter().any(|&index| bytes[index] != b'-') {
                return None;
            }
            inner.chars().filter(|&character| character != '-').collect()
        }
        32 if value.len() == 32 => inner.to_string(),
        _ => return None,
    };
    if hex.len() != 32 || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let mut guid = [0u8; 16];
    for (index, byte) in guid.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&hex[index * 2..index * 2 + 2], 16).ok()?;
    }
    Some(guid)
}

/// `Guid.ToString("B")`.
pub fn format_guid(guid: &[u8; 16]) -> String {
    let hex: String = guid.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("{{{}-{}-{}-{}-{}}}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..32])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_like_the_framework() {
        assert_eq!(normalized(r"C:\Program Files\Ave\\").unwrap(), r"C:\Program Files\Ave");
        assert_eq!(normalized(r"C:\").unwrap(), r"C:\");
        assert_eq!(normalized(r"C:/a/./b/../Ave.exe").unwrap(), r"C:\a\Ave.exe");
        assert!(normalized(r"C:\a|b").is_err());
        assert!(normalized(r"C:\a:b").is_err());
        assert!(same_path(r"c:\PROGRAM files\ave\AVE.EXE", r"C:\Program Files\Ave\Ave.exe"));
        assert!(!same_path(" ", r"C:\x"));
        assert!(!same_path(r"C:\a<b", r"C:\a<b"));
        assert!(same_path(r"C:\Ünï\x", r"c:\üNÏ\X"));
    }

    #[test]
    fn splits_paths() {
        assert_eq!(directory_name(r"C:\Ave.exe").unwrap(), r"C:\");
        assert_eq!(directory_name(r"C:\a\Ave.exe").unwrap(), r"C:\a");
        assert_eq!(directory_name(r"\\server\share\Ave.exe").unwrap(), r"\\server\share");
        assert_eq!(join(r"C:\", "m"), r"C:\m");
        assert_eq!(join(r"C:\a", "m"), r"C:\a\m");
        assert_eq!(file_name(r"C:\a\Ave.exe"), "Ave.exe");
        assert!(is_rooted(r"\x") && is_rooted("C:x") && !is_rooted("x"));
    }

    #[test]
    fn validates_shortcut_names() {
        assert!(is_single_file_name("Ave"));
        assert!(is_single_file_name("Ave Beta"));
        for name in ["a\\b", "a/b", "a:b", "a*", "a?", "a|b", "a\"", "a\u{1}"] {
            assert!(!is_single_file_name(name), "{name}");
        }
    }

    #[test]
    fn matches_quarantine_names() {
        let id = "0123456789abcdef0123456789ABCDEF";
        assert!(is_quarantine_name(&format!(".Ave.ave-uninstall-{id}.lnk"), "Ave"));
        assert!(is_quarantine_name(&format!(".AVE.AVE-UNINSTALL-{id}.LNK"), "ave"));
        assert!(!is_quarantine_name(&format!(".Ave.ave-uninstall-{id}x.lnk"), "Ave"));
        assert!(!is_quarantine_name(&format!("Ave.ave-uninstall-{id}.lnk"), "Ave"));
        assert!(!is_quarantine_name(".Ave.ave-uninstall-0123456789abcdef0123456789abcdeg.lnk", "Ave"));
        assert_eq!(quarantine_name("Ave", "ab"), ".Ave.ave-uninstall-ab.lnk");
    }

    #[test]
    fn parses_guid_formats() {
        let expected = "{62fd3efb-b3d2-4235-9402-6979f52c0286}";
        for value in [
            "{62FD3EFB-B3D2-4235-9402-6979F52C0286}",
            " 62fd3efb-b3d2-4235-9402-6979f52c0286 ",
            "62fd3efbb3d2423594026979f52c0286",
            "(62fd3efb-b3d2-4235-9402-6979f52c0286)",
        ] {
            assert_eq!(format_guid(&parse_guid(value).unwrap()), expected, "{value}");
        }
        for value in ["", "{62fd3efb-b3d2-4235-9402-6979f52c0286", "62fd3efb_b3d2-4235-9402-6979f52c0286", "zzfd3efbb3d2423594026979f52c0286"] {
            assert!(parse_guid(value).is_none(), "{value}");
        }
        assert_eq!(parse_guid("{00000000-0000-0000-0000-000000000000}"), Some([0; 16]));
    }
}
