//! Text forms that match the .NET Framework values the JS parser reads.

pub(crate) const FILE_ATTRIBUTE_READONLY: u32 = 0x1;
pub(crate) const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
pub(crate) const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
const FILE_ATTRIBUTE_OFFLINE: u32 = 0x1000;
pub(crate) const RIGHT_DELETE_CHILD: u32 = 0x40;
pub(crate) const RIGHT_DELETE: u32 = 0x10000;

// [IO.FileAttributes] in ascending value order.
const ATTRIBUTE_NAMES: &[(u32, &str)] = &[
    (FILE_ATTRIBUTE_READONLY, "ReadOnly"),
    (0x2, "Hidden"),
    (0x4, "System"),
    (FILE_ATTRIBUTE_DIRECTORY, "Directory"),
    (0x20, "Archive"),
    (0x40, "Device"),
    (0x80, "Normal"),
    (0x100, "Temporary"),
    (0x200, "SparseFile"),
    (FILE_ATTRIBUTE_REPARSE_POINT, "ReparsePoint"),
    (0x800, "Compressed"),
    (FILE_ATTRIBUTE_OFFLINE, "Offline"),
    (0x2000, "NotContentIndexed"),
    (0x4000, "Encrypted"),
    (0x8000, "IntegrityStream"),
    (0x20000, "NoScrubData"),
];

// [Security.AccessControl.FileSystemRights] in ascending value order. For a repeated value
// .NET names the later declaration (ReadData, CreateFiles, AppendData, ExecuteFile).
const RIGHT_NAMES: &[(u32, &str)] = &[
    (0x1, "ReadData"),
    (0x2, "CreateFiles"),
    (0x4, "AppendData"),
    (0x8, "ReadExtendedAttributes"),
    (0x10, "WriteExtendedAttributes"),
    (0x20, "ExecuteFile"),
    (RIGHT_DELETE_CHILD, "DeleteSubdirectoriesAndFiles"),
    (0x80, "ReadAttributes"),
    (0x100, "WriteAttributes"),
    (0x116, "Write"),
    (RIGHT_DELETE, "Delete"),
    (0x20000, "ReadPermissions"),
    (0x20089, "Read"),
    (0x200a9, "ReadAndExecute"),
    (0x301bf, "Modify"),
    (0x40000, "ChangePermissions"),
    (0x80000, "TakeOwnership"),
    (0x100000, "Synchronize"),
    (0x1f01ff, "FullControl"),
];

/// .NET [Flags] Enum.ToString: names from the highest value down, decimal when bits remain.
fn flags_text(value: u32, names: &[(u32, &str)]) -> String {
    if value == 0 {
        return "0".to_owned();
    }
    let mut rest = value;
    let mut parts = Vec::new();
    for &(bits, name) in names.iter().rev() {
        if rest & bits == bits {
            rest -= bits;
            parts.push(name);
        }
    }
    if rest != 0 {
        return (value as i32).to_string();
    }
    parts.reverse();
    parts.join(", ")
}

pub(crate) fn attributes_text(value: u32) -> String {
    flags_text(value, ATTRIBUTE_NAMES)
}

pub(crate) fn rights_text(value: u32) -> String {
    flags_text(value, RIGHT_NAMES)
}

// DateTime.MaxValue as a FILETIME.
const MAX_FILE_TIME: i64 = 2_650_467_743_999_999_999;
const TICKS_PER_DAY: i64 = 864_000_000_000;
// Days from 1601-01-01 to 1970-01-01.
const UNIX_EPOCH_DAYS: i64 = 134_774;

/// DateTime.FromFileTimeUtc(value).ToString('o'), or None where .NET throws.
pub(crate) fn file_time_text(value: i64) -> Option<String> {
    if !(0..=MAX_FILE_TIME).contains(&value) {
        return None;
    }
    let days = value / TICKS_PER_DAY;
    let ticks = value % TICKS_PER_DAY;
    let (year, month, day) = civil_from_days(days - UNIX_EPOCH_DAYS);
    let seconds = ticks / 10_000_000;
    Some(format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:07}Z",
        seconds / 3600,
        seconds / 60 % 60,
        seconds % 60,
        ticks % 10_000_000,
    ))
}

/// True for the round-trip shape `file_time_text` writes: `YYYY-MM-DDTHH:MM:SS.fffffffZ`.
pub(crate) fn is_round_trip_time(text: &str) -> bool {
    let shape = b"dddd-dd-ddTdd:dd:dd.dddddddZ";
    text.len() == shape.len()
        && text.bytes().zip(shape.iter()).all(|(byte, &want)| if want == b'd' { byte.is_ascii_digit() } else { byte == want })
}

// Howard Hinnant's days-to-civil conversion for the proleptic Gregorian calendar.
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

/// A JSON string with RFC 8259 minimal escaping.
pub(crate) fn json_text(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            ch if u32::from(ch) < 0x20 => out.push_str(&format!("\\u{:04x}", u32::from(ch))),
            ch => out.push(ch),
        }
    }
    out.push('"');
    out
}

pub(crate) fn json_optional(value: Option<&str>) -> String {
    value.map_or_else(|| "null".to_owned(), json_text)
}

pub(crate) const PROCESS_PATH_LIMIT: usize = 256;

/// The first 256 UTF-16 units, or None for a missing or empty path.
pub(crate) fn limit_process_path(path: Option<&str>) -> Option<String> {
    let path = path.filter(|path| !path.is_empty())?;
    let mut units: Vec<u16> = path.encode_utf16().take(PROCESS_PATH_LIMIT).collect();
    if units.last().is_some_and(|unit| (0xd800..0xdc00).contains(unit)) {
        units.pop();
    }
    Some(String::from_utf16_lossy(&units))
}

/// [IO.Path]::GetFileName.
pub(crate) fn file_name(path: &str) -> &str {
    path.rfind(['\\', '/', ':']).map_or(path, |index| &path[index + 1..])
}
