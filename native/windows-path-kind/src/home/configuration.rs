use super::{
    admission,
    descriptor::*,
    handles::*,
    identity::Identity,
    managed::configuration_acl,
    protocol::quote,
    recovery::{ensure_marker, has_marker, open, unique_suffix},
    root::ADMINISTRATORS,
};
use crate::{
    directory::{discard_home_entry, rename_home_entry},
    windows::*,
};
use std::{
    fmt::Write as _,
    io::{Read, Seek, Write},
    mem::ManuallyDrop,
    os::windows::io::FromRawHandle,
};

const NAMES: [&str; 3] = ["settings.json", "policy.json", "ave-secrets.json"];
const DIRECTORY_NAME: &str = "config";
const MARKER: &str = ".ave-config-migrated";
const SOURCES: &str = ".ave-config-sources.json";
const TRUST: &str = ".ave-trust-manifest.json";
const WIRE: &str = r#"{"version":1,"operation":"commit-home-config""#;
const REPLY_PREFIX: &str = r#"{"version":1,"operation":"commit-home-config","rows":["#;

struct Request {
    home: Vec<u16>,
    commit: Option<([Vec<u8>; 3], Vec<u8>)>,
}

fn parse(input: &str) -> Option<Request> {
    let (home, fields) = input
        .strip_prefix(WIRE)?
        .strip_prefix(r#","home":""#)?
        .split_once('"')?;
    if home.is_empty() || home.len() % 4 != 0 || home.len() / 4 > 32767 {
        return None;
    }
    let home = unhex(home)?
        .chunks_exact(2)
        .map(|unit| u16::from_le_bytes([unit[0], unit[1]]))
        .collect::<Vec<_>>();
    if home.contains(&0) {
        return None;
    }
    let commit = if fields == "}" {
        None
    } else {
        let fields = fields
            .strip_prefix(r#","documents":[""#)?
            .strip_suffix(r#""}"#)?;
        let (docs, manifest) = fields.split_once(r#""],"manifest":""#)?;
        let [first, second, third]: [&str; 3] =
            docs.split(r#"",""#).collect::<Vec<_>>().try_into().ok()?;
        Some((
            [unhex(first)?, unhex(second)?, unhex(third)?],
            unhex(manifest)?,
        ))
    };
    Some(Request { home, commit })
}

fn unhex(text: &str) -> Option<Vec<u8>> {
    decode_hex(&ascii(text), text.len() / 2)
}

pub(crate) fn run(args: &[Vec<u16>]) -> u8 {
    if matches!(args, [mode] if mode == &ascii("--replace-v1")) {
        return super::replace::run();
    }
    if !args.is_empty() {
        return 2;
    }
    let mut bytes = Vec::new();
    let mut buffer = [0; 8192];
    loop {
        match read(input(), &mut buffer) {
            Ok(0) | Err(109) => break,
            Ok(count) => bytes.extend_from_slice(&buffer[..count]),
            Err(_) => return 2,
        }
    }
    let Some(request) = std::str::from_utf8(&bytes).ok().and_then(parse) else {
        return 2;
    };
    let stdout = unsafe { GetStdHandle(STDOUT) };
    if write_all(stdout, REPLY_PREFIX.as_bytes()).is_err() {
        return 3;
    }
    let output = transact_rows(request, false);
    if write_all(stdout, output.as_bytes()).is_err()
        || write_all(stdout, STDOUT_LINE_ENDING.as_bytes()).is_err()
    {
        return 3;
    }
    0
}

/// Compare the exact decoded UTF-16 units against the launch authority before
/// performing even path expansion. Never resolve relative or device paths.
pub(super) fn bound_home(home_hex: &str, path: &[u16]) -> bool {
    matches!(path, [65..=90 | 97..=122, 58, 92, _, ..])
        && !path[3..].contains(&58)
        && path.last() != Some(&92)
        && hex(path.iter().flat_map(|unit| unit.to_le_bytes())) == home_hex
        && admission::full_path(path).is_ok_and(|canonical| canonical == path)
}

#[allow(dead_code)] // The library entry is not used by the standalone CLI.
pub fn commit_configuration(home_hex: &str, input: &str) -> Option<String> {
    let request = parse(input)?;
    if !bound_home(home_hex, &request.home) {
        return None;
    }
    Some(format!(
        "{REPLY_PREFIX}{}{STDOUT_LINE_ENDING}",
        transact_rows(request, true),
    ))
}

fn transact_rows(request: Request, bind_chain: bool) -> String {
    let mut output = String::new();
    let mut rows = Vec::new();
    if let Err(error) = transact(request, bind_chain, &mut rows) {
        rows.push(Row::Failed("refused", None, error));
    }
    if rows.is_empty() {
        rows.push(Row::Complete);
    }
    for (index, row) in rows.into_iter().enumerate() {
        if index != 0 {
            output.push(',');
        }
        row.encode(&mut output);
    }
    output.push_str("]}");
    output
}

enum Row {
    Complete,
    Recovery(usize),
    Link(usize),
    Preserved(Vec<u16>),
    DeleteFailed(usize),
    Failed(&'static str, Option<usize>, Error),
}

impl Row {
    fn encode(self, out: &mut String) {
        match self {
            Self::Complete => out.push_str(r#"{"code":"complete"}"#),
            Self::Recovery(index) => {
                write!(out, r#"{{"code":"recovery","index":{index}}}"#).unwrap()
            }
            Self::Link(index) => write!(out, r#"{{"code":"link","index":{index}}}"#).unwrap(),
            Self::DeleteFailed(index) => {
                write!(out, r#"{{"code":"delete-failed","index":{index}}}"#).unwrap()
            }
            Self::Preserved(name) => {
                out.push_str(r#"{"code":"preserved","name":"#);
                quote(out, name);
                out.push('}');
            }
            Self::Failed(code, index, error) => {
                write!(out, r#"{{"code":"{code}""#).unwrap();
                if let Some(index) = index {
                    write!(out, r#","index":{index}"#).unwrap();
                }
                let reason = match error.message {
                    "Configuration home protection is unverified" => "home",
                    "Configuration boundary protection is unverified" => "boundary",
                    "Committed configuration protection is unverified" => "committed",
                    "Configuration migration marker is invalid" => "marker",
                    "Configuration source record is not a regular file" => "source-record",
                    "Legacy configuration source deletion failed" => "source-deletion",
                    "Directory is a link or junction" => "reparse",
                    "Path is not a directory" => "not-directory",
                    "Directory path is invalid" | "Home path is invalid" => "invalid-path",
                    "Repair rename failed" => "rename",
                    "Directory permission handle could not be opened" => "open",
                    "Directory parent handle could not be opened" => "parent-open",
                    "Directory attributes could not be read on the permission handle" => {
                        "attributes"
                    }
                    "Directory security could not be read" | "Directory security is invalid" => {
                        "security"
                    }
                    "Repair directory enumeration failed" => "enumerate",
                    _ => "io",
                };
                write!(out, r#","reason":"{reason}""#).unwrap();
                if let Some(win32) = error.win32 {
                    write!(out, r#","win32":{win32}"#).unwrap();
                }
                out.push('}');
            }
        }
    }
}

struct Transaction<'a> {
    path: &'a [u16],
    chain: Option<admission::BootPath<'a>>,
    user: Identity,
    creation: Creation,
}

fn transact(request: Request, bind_chain: bool, rows: &mut Vec<Row>) -> Result<()> {
    let user = Identity::current().map_err(Error::system("Token is unverified"))?;
    let creation = Creation::new(&user.sid)?;
    let path = if bind_chain {
        request.home
    } else {
        admission::full_path(&request.home)?
    };
    let transaction = Transaction {
        path: &path,
        chain: bind_chain
            .then(|| admission::pin_existing(&path, &user))
            .transpose()?,
        user,
        creation,
    };
    if let Some((documents, manifest)) = request.commit {
        transaction.commit(&documents, &manifest, rows)?;
        if !rows.is_empty() {
            return Ok(());
        }
    }
    if let Err(error) = transaction.cleanup(rows) {
        rows.push(Row::Failed("cleanup-refused", None, error));
    }
    Ok(())
}

impl Transaction<'_> {
    fn home(&self) -> Result<Handle> {
        let home = if let Some(chain) = &self.chain {
            // Keep migration and cleanup on the same no-follow handle chain.
            chain.verify()?;
            reopen(chain.home())?
        } else {
            self.open_standalone_home()?
        };
        if !self.protected(&home, true)? {
            return Err("Configuration home protection is unverified".into());
        }
        Ok(home)
    }

    fn open_standalone_home(&self) -> Result<Handle> {
        let split = self
            .path
            .iter()
            .rposition(|unit| *unit == 92)
            .ok_or("Directory path is invalid")?;
        let leaf = &self.path[split + 1..];
        if leaf.is_empty() {
            return Err("Directory path is invalid".into());
        }
        let parent = open_absolute(
            &self.path[..if split == 2 { 3 } else { split }],
            0x00100001,
            SHARE_ALL,
            0x02000000,
        )
        .map_err(Error::system("Directory parent handle could not be opened"))?;
        open(&self.creation, &parent, leaf, OPEN, true, true, true)?
            .ok_or_else(|| "Configuration home protection is unverified".into())
    }

    fn protected(&self, dir: &Handle, root: bool) -> Result<bool> {
        let (_, raw) = admission::read(dir)?;
        let owner = raw.owner.as_deref();
        if (owner != Some(&self.user.sid)
            && !(self.user.administrator && owner == Some(ADMINISTRATORS)))
            || raw.control & DACL_PROTECTED == 0
        {
            return Ok(false);
        }
        let Dacl::Present(acl) = &raw.dacl else {
            return Ok(false);
        };
        configuration_acl(acl, &self.user.sid, root).ok_or("Directory security is invalid".into())
    }

    fn open_read(
        &self,
        parent: &Handle,
        name: &[u16],
        directory: bool,
        share: u32,
    ) -> Result<Option<Handle>> {
        self.creation.relative(
            &HomeOpen {
                access: READ_ONLY,
                share,
                disposition: OPEN,
                directory,
                no_reparse: true,
            },
            parent,
            name,
            directory,
            "Directory permission handle could not be opened",
        )
    }

    fn commit(&self, documents: &[Vec<u8>; 3], manifest: &[u8], rows: &mut Vec<Row>) -> Result<()> {
        let home = self.home()?;
        let destination = open(
            &self.creation,
            &home,
            &ascii(DIRECTORY_NAME),
            OPEN,
            true,
            true,
            true,
        )?
        .ok_or("Configuration boundary protection is unverified")?;
        if !self.protected(&destination, false)? {
            return Err("Configuration boundary protection is unverified".into());
        }
        let mut absent = [false; NAMES.len()];
        let mut verified_documents = Vec::new();
        for (index, name) in NAMES.iter().enumerate() {
            let Some(handle) = self.open_read(&destination, &ascii(name), false, SHARE_READ)?
            else {
                absent[index] = true;
                continue;
            };
            if attributes(&handle)? & (REPARSE | DIRECTORY) != 0
                || read_bytes(&handle)? != documents[index]
            {
                rows.push(Row::Recovery(index));
            } else {
                verified_documents.push(handle);
            }
        }
        if !rows.is_empty() {
            return Ok(());
        }
        for (index, name) in NAMES.iter().enumerate() {
            if absent[index] {
                self.stage(&destination, name, &documents[index])?;
            }
        }
        self.stage(&destination, SOURCES, b"{}")?;
        self.stage(&destination, TRUST, manifest)?;
        ensure_marker(&self.creation, &destination, MARKER)?;
        if !has_marker(&self.creation, &destination, MARKER)? {
            return Err("Configuration migration marker is invalid".into());
        }
        drop(verified_documents);
        Ok(())
    }

    fn stage(&self, dest: &Handle, name: &str, contents: &[u8]) -> Result<()> {
        let staged = ascii(&format!(".{name}.migration-{}", unique_suffix()?));
        let file = open(&self.creation, dest, &staged, CREATE, false, true, false)?
            .ok_or("Configuration staged file could not be created")?;
        write_all(file.raw(), contents).map_err(Error::system(
            "Configuration staged file could not be written",
        ))?;
        flush(file.raw()).map_err(Error::system(
            "Configuration staged file could not be flushed",
        ))?;
        rename_home_entry(&file, dest, &ascii(name), true)
            .map_err(Error::nt("Repair rename failed"))
    }

    fn cleanup(&self, rows: &mut Vec<Row>) -> Result<()> {
        let home = self.home()?;
        let boundary = self
            .open_read(&home, &ascii(DIRECTORY_NAME), true, PINNED_SHARE)?
            .ok_or("Committed configuration protection is unverified")?;
        if !self.protected(&boundary, false)? || !has_marker(&self.creation, &boundary, MARKER)? {
            return Err("Committed configuration protection is unverified".into());
        }
        let manifest = match self.open_read(&boundary, &ascii(SOURCES), false, PINNED_SHARE)? {
            Some(handle) => {
                if attributes(&handle)? & (REPARSE | DIRECTORY) != 0 {
                    return Err("Configuration source record is not a regular file".into());
                }
                stream_text(&read_bytes(&handle)?)
            }
            None => String::new(),
        };
        for (index, name) in NAMES.iter().enumerate() {
            match self.cleanup_one(&home, index, name, &manifest) {
                Ok(Some(row)) => rows.push(row),
                Ok(None) => (),
                Err(error) => rows.push(Row::Failed("cleanup-failed", Some(index), error)),
            }
        }
        Ok(())
    }

    fn cleanup_one(
        &self,
        home: &Handle,
        index: usize,
        name: &str,
        manifest: &str,
    ) -> Result<Option<Row>> {
        let Some(source) = self.creation.relative(
            &HomeOpen {
                access: MUTABLE,
                share: SHARE_READ,
                disposition: OPEN,
                directory: false,
                no_reparse: false,
            },
            home,
            &ascii(name),
            false,
            "Directory permission handle could not be opened",
        )?
        else {
            return Ok(None);
        };
        if attributes(&source)? & (REPARSE | DIRECTORY) != 0 {
            return Ok(Some(Row::Link(index)));
        }
        let mut input = borrowed_file(&source);
        let length = size(source.raw()).map_err(Error::system(
            "Configuration source length could not be read",
        ))?;
        if length == 0 {
            return Ok(None);
        }
        let hash = digest(&mut input)?;
        if recorded_hash(manifest, name) == Some(&hash) {
            return Ok((!discard_home_entry(&source)).then_some(Row::DeleteFailed(index)));
        }
        let identity =
            legacy(source.raw()).map_err(Error::system("File identity is unavailable"))?;
        let prefix = ascii(&format!("{name}.post-migration-"));
        let mut reusable_copy = None;
        for candidate in entries(home)?
            .into_iter()
            .filter(|entry| entry.starts_with(&prefix))
        {
            if let Ok(Some(handle)) =
                self.open_matching_backup_copy(home, &candidate, &identity, length, &mut input)
            {
                reusable_copy = Some((candidate, handle));
                break;
            }
        }
        let (backup_copy, copy_handle) = match reusable_copy {
            Some(copy) => copy,
            None => {
                let mut backup_copy = prefix;
                backup_copy.extend(ascii(&timestamp()?));
                let copy = open(
                    &self.creation,
                    home,
                    &backup_copy,
                    CREATE,
                    false,
                    true,
                    false,
                )?
                .ok_or("Configuration backup copy could not be created")?;
                let mut output = borrowed_file(&copy);
                input.rewind().map_err(io_error)?;
                std::io::copy(&mut *input, &mut *output).map_err(io_error)?;
                output.flush().map_err(io_error)?;
                output.sync_all().map_err(io_error)?;
                (backup_copy, copy)
            }
        };
        if !discard_home_entry(&source) {
            return Err("Legacy configuration source deletion failed".into());
        }
        drop(copy_handle);
        Ok(Some(Row::Preserved(backup_copy)))
    }

    fn open_matching_backup_copy(
        &self,
        home: &Handle,
        candidate: &[u16],
        source: &Legacy,
        length: i64,
        input: &mut std::fs::File,
    ) -> Result<Option<Handle>> {
        let Some(handle) = self.open_read(home, candidate, false, SHARE_READ)? else {
            return Ok(None);
        };
        if attributes(&handle)? & (REPARSE | DIRECTORY) != 0 {
            return Ok(None);
        }
        let id = legacy(handle.raw()).map_err(Error::system("File identity is unavailable"))?;
        if id.links != 1 || (id.volume == source.volume && id.index() == source.index()) {
            return Ok(None);
        }
        let (_, raw) = read_descriptor(&handle)?;
        let Dacl::Present(acl) = raw.dacl else {
            return Ok(None);
        };
        if raw.owner.as_deref() != Some(&self.user.sid)
            || acl.aces.iter().any(|ace| ace.0[1] & 16 == 0)
            || size(handle.raw()).map_err(Error::system(
                "Configuration backup copy length could not be read",
            ))? != length
        {
            return Ok(None);
        }
        input.rewind().map_err(io_error)?;
        let mut prior = borrowed_file(&handle);
        let mut remaining = length;
        let mut current = [0; 8192];
        let mut old = [0; 8192];
        while remaining > 0 {
            let count = remaining.min(current.len() as i64) as usize;
            input.read_exact(&mut current[..count]).map_err(io_error)?;
            prior.read_exact(&mut old[..count]).map_err(io_error)?;
            if current[..count] != old[..count] {
                return Ok(None);
            }
            remaining -= count as i64;
        }
        Ok(Some(handle))
    }
}

pub(super) fn borrowed_file(handle: &Handle) -> ManuallyDrop<std::fs::File> {
    // The original handle owns the resource and outlives all uses of this view.
    ManuallyDrop::new(unsafe { std::fs::File::from_raw_handle(handle.raw()) })
}

fn io_error(error: std::io::Error) -> Error {
    Error::system("Configuration file I/O failed")(error.raw_os_error().unwrap_or(0) as u32)
}

fn read_bytes(handle: &Handle) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    borrowed_file(handle)
        .read_to_end(&mut bytes)
        .map_err(io_error)?;
    Ok(bytes)
}

fn stream_text(bytes: &[u8]) -> String {
    for (bom, little) in [([0xff, 0xfe], true), ([0xfe, 0xff], false)] {
        if let Some(rest) = bytes.strip_prefix(&bom) {
            if little && rest.starts_with(&[0, 0]) {
                return utf32(&rest[2..], true);
            }
            let mut units = rest.chunks_exact(2);
            let text = String::from_utf16_lossy(
                &units
                    .by_ref()
                    .map(|unit| {
                        if little {
                            u16::from_le_bytes([unit[0], unit[1]])
                        } else {
                            u16::from_be_bytes([unit[0], unit[1]])
                        }
                    })
                    .collect::<Vec<_>>(),
            );
            return if units.remainder().is_empty() {
                text
            } else {
                text + "\u{fffd}"
            };
        }
    }
    if let Some(rest) = bytes.strip_prefix(&[0, 0, 0xfe, 0xff]) {
        return utf32(rest, false);
    }
    String::from_utf8_lossy(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes)).into_owned()
}

fn utf32(bytes: &[u8], little: bool) -> String {
    bytes
        .chunks(4)
        .map(|unit| {
            let Ok(unit) = <[u8; 4]>::try_from(unit) else {
                return char::REPLACEMENT_CHARACTER;
            };
            let value = if little {
                u32::from_le_bytes(unit)
            } else {
                u32::from_be_bytes(unit)
            };
            char::from_u32(value).unwrap_or(char::REPLACEMENT_CHARACTER)
        })
        .collect()
}

fn recorded_hash<'a>(manifest: &'a str, name: &str) -> Option<&'a str> {
    // The source record was always searched as text. The first matching hash wins.
    let key = format!("\"{name}\"");
    for (offset, _) in manifest.match_indices('"') {
        let Some(tail) = manifest[offset..].strip_prefix(&key) else {
            continue;
        };
        let Some(value) = tail
            .trim_start()
            .strip_prefix(':')
            .and_then(|tail| tail.trim_start().strip_prefix('"'))
            .and_then(|tail| tail.split_once('"').map(|(value, _)| value))
        else {
            continue;
        };
        if !value.is_empty()
            && value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"+/=".contains(&byte))
        {
            return Some(value);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn configuration_request_preserves_path_units_and_document_bytes() {
        let valid = format!(
            r#"{WIRE},"home":"44003a005c0000d8","documents":["00","c3a9",""],"manifest":"7b7d"}}"#
        );
        let request = parse(&valid).unwrap();
        assert_eq!(request.home, [68, 58, 92, 0xd800]);
        assert_eq!(
            request.commit.unwrap(),
            ([vec![0], "é".as_bytes().to_vec(), vec![]], b"{}".to_vec())
        );
        assert!(parse(&valid.replace("00d8", "0000")).is_none());
        assert!(parse(&valid.replace("7b7d", "7b7")).is_none());
        assert!(parse(&valid.replace(r#""c3a9","#, "")).is_none());
        assert!(parse(&valid.replace(r#""manifest""#, r#""unknown""#)).is_none());
    }
}

pub(super) fn digest(input: &mut std::fs::File) -> Result<String> {
    Ok(digest_base64(
        crate::directory::hash_config_source(input).map_err(io_error)?,
    ))
}

pub(super) fn digest_base64(bytes: [u8; 32]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut text = String::with_capacity(44);
    for part in bytes.chunks(3) {
        let a = part[0];
        let b = part.get(1).copied().unwrap_or(0);
        let c = part.get(2).copied().unwrap_or(0);
        text.push(ALPHABET[(a >> 2) as usize] as char);
        text.push(ALPHABET[((a & 3) << 4 | b >> 4) as usize] as char);
        text.push(if part.len() > 1 {
            ALPHABET[((b & 15) << 2 | c >> 6) as usize] as char
        } else {
            '='
        });
        text.push(if part.len() > 2 {
            ALPHABET[(c & 63) as usize] as char
        } else {
            '='
        });
    }
    text
}

fn timestamp() -> Result<String> {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetSystemTimePreciseAsFileTime(time: *mut [u32; 2]);
        fn FileTimeToSystemTime(time: *const [u32; 2], system_time: *mut [u16; 8]) -> i32;
    }
    let mut time = [0; 2];
    let mut utc = [0; 8];
    // The arrays have the layout of FILETIME and SYSTEMTIME.
    unsafe { GetSystemTimePreciseAsFileTime(&mut time) };
    check(unsafe { FileTimeToSystemTime(&time, &mut utc) })
        .map_err(Error::system("Configuration timestamp is unavailable"))?;
    let [year, month, _, day, hour, minute, second, _] = utc;
    let fraction = ((u64::from(time[1]) << 32) | u64::from(time[0])) % 10_000_000;
    Ok(format!(
        "{year:04}{month:02}{day:02}T{hour:02}{minute:02}{second:02}{fraction:07}Z"
    ))
}
