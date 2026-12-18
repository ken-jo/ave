use super::{descriptor::*, identity::Identity, root::*};
use crate::{security::Descriptor, windows::*};
use std::ptr::null_mut;

const ANCESTOR_ACCESS: u32 = SYNCHRONIZE | READ_ATTRIBUTES | TRAVERSE;
const HOME_ACCESS: u32 = ANCESTOR_ACCESS | READ_CONTROL;
const WRITE_DAC: u32 = 0x40000;
const PINNED_SHARE: u32 = SHARE_READ | SHARE_WRITE;
const BACKUP_SEMANTICS: u32 = 0x02000000;

#[link(name = "ntdll")]
unsafe extern "system" {
    fn NtSetSecurityObject(handle: Raw, info: u32, descriptor: *const u32) -> i32;
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetLongPathNameW(path: *const u16, output: *mut u16, capacity: u32) -> u32;
    fn CompareStringOrdinal(
        left: *const u16,
        left_len: i32,
        right: *const u16,
        right_len: i32,
        ignore_case: i32,
    ) -> i32;
}

pub(super) type Result<T> = std::result::Result<T, String>;

fn win32(operation: &str) -> impl FnOnce(u32) -> String + '_ {
    move |error| format!("{operation} ({error})")
}

fn nt(operation: &str) -> impl FnOnce(i32) -> String + '_ {
    move |status| match status as u32 {
        0xc0000033 => "Directory leaf is invalid".into(),
        0xc000050b => "Directory is a link or junction".into(),
        0xc0000103 => "Path is not a directory".into(),
        _ => format!("{operation} ({:08X})", status as u32),
    }
}

pub(super) fn full_path(path: &[u16]) -> Result<Vec<u16>> {
    if path.is_empty() || path.contains(&0) {
        return Err("Home path is invalid".into());
    }
    // Extended/device paths are preserved by full-path normalization and rejected by admission.
    if path.starts_with(&ascii(r"\\?\")) || path.starts_with(&ascii(r"\\.\")) {
        return Ok(path.to_vec());
    }
    let input = c_wide(path);
    let mut output = vec![0; 32768];
    let length = unsafe {
        GetFullPathNameW(
            input.as_ptr(),
            output.len() as u32,
            output.as_mut_ptr(),
            null_mut(),
        )
    } as usize;
    if length == 0 || length >= output.len() {
        return Err("Home path is invalid".into());
    }
    output.truncate(length);
    // The managed caller validates path characters before the relative open.
    // Wildcards are also rejected by its path permission checks.
    if output.iter().any(|unit| matches!(unit, 0..=31 | 34 | 42 | 60 | 62 | 63 | 124))
        || output.split(|unit| *unit == 92).any(|part| part.len() > 255)
    {
        return Err("Home path is invalid".into());
    }
    if output.contains(&126) {
        // Expansion is best effort. A missing leaf still needs its existing
        // parent expanded. The walk subsequently opens each component without
        // following reparse points, whether the name is long or short.
        if let Some(long) = long_path(&output) {
            output = long;
        } else if let Some(index) = output.iter().rposition(|unit| *unit == 92) {
            if let Some(mut parent) = long_path(&output[..index]) {
                parent.extend_from_slice(&output[index..]);
                output = parent;
            }
        }
    }
    Ok(output)
}

fn long_path(path: &[u16]) -> Option<Vec<u16>> {
    let input = c_wide(path);
    let mut output = vec![0; 32768];
    let length = unsafe {
        GetLongPathNameW(input.as_ptr(), output.as_mut_ptr(), output.len() as u32)
    } as usize;
    if length == 0 || length >= output.len() {
        return None;
    }
    output.truncate(length);
    Some(output)
}

pub(super) struct FixtureContainment {
    depth: usize,
    _scratch: Handle,
    id: FileId,
}

impl FixtureContainment {
    pub fn check(scratch: &[u16], path: &[u16]) -> Result<Self> {
        let error = || "Fixture containment: expected a home-primitives fixture under AVE_TEST_TMP_ROOT".to_string();
        let (head, tail) = path.split_at_checked(scratch.len()).ok_or_else(error)?;
        let fixture_prefix = ascii(r"\home-primitives-");
        if !tail.get(..fixture_prefix.len()).is_some_and(|name| {
            name.iter().zip(&fixture_prefix).all(|(&left, &right)| {
                left <= 127 && (left as u8).eq_ignore_ascii_case(&(right as u8))
            })
        }) {
            return Err(error());
        }
        let length = i32::try_from(scratch.len()).map_err(|_| error())?;
        // The ordinal comparison filters spelling. The handle walk verifies containment by identity.
        const CSTR_EQUAL: i32 = 2;
        if unsafe { CompareStringOrdinal(head.as_ptr(), length, scratch.as_ptr(), length, 1) }
            != CSTR_EQUAL
        {
            return Err(error());
        }
        let handle = open_extended(scratch, READ_ATTRIBUTES, PINNED_SHARE, BACKUP_SEMANTICS | OPEN_REPARSE)
            .map_err(|_| error())?;
        directory(&handle).map_err(|_| error())?;
        let id = identity(&handle).map_err(|_| error())?;
        Ok(Self {
            depth: scratch.iter().filter(|unit| **unit == 92).count(),
            _scratch: handle,
            id,
        })
    }
}

pub(super) fn identity_key(id: FileId) -> String {
    format!("0x{:016x}:0x{}", id.volume, hex(id.bytes.into_iter().rev()))
}

pub(super) fn identity(handle: &Handle) -> Result<FileId> {
    let id = file_id(handle.raw()).map_err(win32("Home identity is unverified"))?;
    if id.bytes == [0; 16] {
        return Err("Home identity is unverified".into());
    }
    Ok(id)
}

// Step 2 must resolve and reopen the parent before using this comparator and
// return false if the resolved parent is missing.
#[allow(dead_code)]
pub(super) fn legacy_parent_matches(expected: &Handle, actual: &Handle) -> Result<bool> {
    let message = "File identity is unavailable";
    let expected = legacy(expected.raw()).map_err(win32(message))?;
    let actual = legacy(actual.raw()).map_err(win32(message))?;
    Ok(expected.volume == actual.volume && expected.index() == actual.index())
}

pub(super) fn directory(handle: &Handle) -> Result<()> {
    let attributes = tag(handle.raw()).map_err(win32("Directory attributes could not be read"))?;
    if attributes.attributes & (REPARSE | DIRECTORY) != DIRECTORY {
        return Err("Home is a link or junction or is not a directory".into());
    }
    Ok(())
}

fn refuse_profile(home: &Handle, user: &Identity) -> Result<()> {
    let path = user
        .profile()
        .map_err(win32("Account profile is unverified"))?;
    let profile = open_extended(&path, READ_ATTRIBUTES, SHARE_ALL, BACKUP_SEMANTICS)
        .map_err(win32("Account profile is unverified"))?;
    if identity(&profile)? == identity(home)? {
        return Err("Home cannot be the account profile directory".into());
    }
    Ok(())
}

struct BootPath<'a> {
    drive: &'a [u16],
    device: Vec<u16>,
    chain: Vec<(Handle, FileId)>,
}

impl<'a> BootPath<'a> {
    fn volume_verified(&self, volume: &Handle) -> Result<()> {
        let mut name = [0; 512];
        let length = unsafe {
            GetFinalPathNameByHandleW(volume.raw(), name.as_mut_ptr(), name.len() as u32, 10)
        } as usize;
        let reported = name.get(..length).unwrap_or_default();
        let last = reported.iter().rposition(|unit| *unit != 92);
        if length == 0
            || length >= name.len()
            || last.map(|index| &reported[..=index]) != Some(self.device.as_slice())
            || self.device != drive_device(self.drive)?
            || volume_flags(volume.raw()).map_err(win32("Home volume is unverified"))? & 8 == 0
        {
            return Err("Home volume is unverified".into());
        }
        Ok(())
    }

    fn verify(&self) -> Result<()> {
        self.volume_verified(&self.chain[0].0)?;
        for (handle, id) in &self.chain {
            directory(handle)?;
            if identity(handle)? != *id {
                return Err("Home boundary identity changed".into());
            }
        }
        Ok(())
    }
}

fn drive_device(drive: &[u16]) -> Result<Vec<u16>> {
    let drive = c_wide(drive);
    let mut device = vec![0; 32768];
    let length =
        unsafe { QueryDosDeviceW(drive.as_ptr(), device.as_mut_ptr(), device.len() as u32) };
    if length == 0 {
        return Err(win32("Home volume mapping is unverified")(last_error()));
    }
    device.truncate(before_nul(&device).len());
    Ok(device)
}

pub(super) fn read(home: &Handle) -> Result<(Descriptor, Snapshot)> {
    directory(home)?;
    let raw = Descriptor::read(home.raw()).ok_or("Home descriptor could not be read")?;
    let parsed = snapshot(&raw).ok_or("Home descriptor is unverified")?;
    Ok((raw, parsed))
}

fn repair_root(home: &Handle, user: &[u8], suppress_write: bool) -> Result<i32> {
    let (_, previous) = read(home)?;
    let repair = match Repair::plan(&previous, user) {
        Ok(repair) => repair,
        Err(outcome) => return Ok(outcome),
    };
    let bytes = HomeSecurityDescriptor::new(None, Some(&repair.acl), repair.flags)
        .ok_or("Home root replacement could not be serialized")?;
    // Only write the DACL of this handle. This API does not propagate to descendants.
    if !suppress_write {
        let status = unsafe { NtSetSecurityObject(home.raw(), 4, bytes.as_ptr()) };
        if status < 0 {
            return Err(nt("Home root repair failed")(status));
        }
    }
    let (_, current) = read(home)?;
    if !repair.verified(&previous, &current, user) {
        return Err("Home root repair protection is unverified".into());
    }
    Ok(repair.removed)
}

fn relative(
    options: &HomeOpen,
    parent: &Handle,
    leaf: &[u16],
    descriptor: &HomeSecurityDescriptor,
) -> std::result::Result<Option<Handle>, i32> {
    // Only the descriptor serializer can construct this aligned storage.
    unsafe { options.relative(parent, leaf, descriptor.as_ptr()) }
}

pub(super) fn open(
    path: &[u16],
    user: &Identity,
    repair: bool,
    fixture: &FixtureContainment,
    suppress_write: bool,
) -> Result<(Handle, Option<i32>)> {
    let [65..=90 | 97..=122, 58, 92, names @ ..] = path else {
        return Err("Home must be a local directory below a drive root".into());
    };
    if names.is_empty() || names.contains(&58) {
        return Err("Home must be a local directory below a drive root".into());
    }
    let drive = &path[..2];
    let device = drive_device(drive)?;
    let digits = device.strip_prefix(ascii(r"\Device\HarddiskVolume").as_slice());
    if !digits
        .is_some_and(|digits| !digits.is_empty() && digits.iter().all(|c| (48..=57).contains(c)))
    {
        return Err("Home volume mapping is unverified".into());
    }
    let mut boot = BootPath {
        drive,
        device,
        chain: Vec::new(),
    };
    let volume_path = [ascii(r"\\?\GLOBALROOT"), boot.device.clone(), vec![92]].concat();
    let volume = open_extended(
        &volume_path,
        ANCESTOR_ACCESS,
        PINNED_SHARE,
        BACKUP_SEMANTICS | OPEN_REPARSE,
    )
    .map_err(win32("Home volume could not be opened"))?;
    boot.volume_verified(&volume)?;
    let volume_id = identity(&volume)?;
    boot.chain.push((volume, volume_id));

    let acl = private_acl(&user.sid);
    let owner = HomeSecurityDescriptor::new(Some(&user.sid), None, 0)
        .ok_or("Home owner descriptor could not be serialized")?;
    let private = HomeSecurityDescriptor::new(Some(&user.sid), Some(&acl), DACL_PROTECTED)
        .ok_or("Home private descriptor could not be serialized")?;
    let mut components = names.split(|unit| *unit == 92).peekable();
    let mut leaf = &[][..];
    while let Some(name) = components.next() {
        let last = components.peek().is_none();
        if last {
            boot.verify()?;
            leaf = name;
        }
        let parent = &boot.chain.last().expect("volume is pinned").0;
        let mut options = HomeOpen {
            access: if last { HOME_ACCESS } else { ANCESTOR_ACCESS },
            share: PINNED_SHARE,
            disposition: OPEN,
            directory: true,
            no_reparse: true,
        };
        let descriptor = if last { &private } else { &owner };
        let open = relative(&options, parent, name, descriptor)
            .map_err(nt("Home ancestor could not be opened"))?;
        let handle = match open {
            None if last && repair => {
                options.disposition = CREATE;
                relative(&options, parent, name, descriptor)
                    .map_err(nt("Home could not be created"))?
            }
            other => other,
        }
        .ok_or("Home ancestor could not be opened")?;
        let attributes = tag(handle.raw()).map_err(win32("Directory attributes could not be read"))?;
        if attributes.attributes & REPARSE != 0 {
            return Err("Directory is a link or junction".into());
        }
        let id = identity(&handle)?;
        if boot.chain.len() == fixture.depth && id != fixture.id {
            return Err("Fixture containment: scratch directory identity changed".into());
        }
        boot.chain.push((handle, id));
    }
    let (home, home_id) = boot.chain.last().expect("home is pinned");
    refuse_profile(home, user)?;
    let (removed, attempted_repair) = if repair {
        let (_, before) = read(home)?;
        match Root::classify(&before, &user.sid) {
            Root::Refused => (Some(-1), false),
            Root::Strict => (Some(-2), false),
            _ => {
                let parent = &boot.chain[boot.chain.len() - 2].0;
                let options = HomeOpen {
                    access: HOME_ACCESS | WRITE_DAC,
                    share: PINNED_SHARE,
                    disposition: OPEN,
                    directory: true,
                    no_reparse: true,
                };
                let writable = relative(&options, parent, leaf, &private)
                .map_err(nt("Home repair handle could not be opened"))?
                .ok_or("Home repair identity changed")?;
                if identity(&writable)? != *home_id {
                    return Err("Home repair identity changed".into());
                }
                boot.verify()?;
                (Some(repair_root(&writable, &user.sid, suppress_write)?), true)
            }
        }
    } else {
        (None, false)
    };
    boot.verify()?;
    if attempted_repair && removed == Some(-1) {
        return Err("Home root repair protection is unverified".into());
    }
    Ok((boot.chain.pop().expect("home is pinned").0, removed))
}
