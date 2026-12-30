use super::{descriptor::Snapshot, handles::{self, Category, Creation, Error, Result}, identity::Identity, recovery::Fault, root::*};
use crate::{security::Descriptor, windows::*};
use std::ptr::null_mut;

const ANCESTOR_ACCESS: u32 = SYNCHRONIZE | READ_ATTRIBUTES | TRAVERSE;
const HOME_ACCESS: u32 = ANCESTOR_ACCESS | READ_CONTROL;
const WRITE_DAC: u32 = 0x40000;
const PINNED_SHARE: u32 = SHARE_READ | SHARE_WRITE;
const BACKUP_SEMANTICS: u32 = 0x02000000;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetLongPathNameW(path: *const u16, output: *mut u16, capacity: u32) -> u32;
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
    #[cfg(feature = "fixture")]
    depth: usize,
    #[cfg(feature = "fixture")]
    _scratch: Handle,
    #[cfg(feature = "fixture")]
    id: FileId,
}

#[cfg(feature = "fixture")]
impl FixtureContainment {
    pub fn check(scratch: &[u16], path: &[u16], prefix: &str) -> Result<Self> {
        let error = || Error::from("Fixture containment: expected a named fixture under AVE_TEST_TMP_ROOT");
        let (head, tail) = path.split_at_checked(scratch.len()).ok_or_else(error)?;
        let fixture_prefix = ascii(prefix);
        if !tail.get(..fixture_prefix.len()).is_some_and(|name| {
            name.iter().zip(&fixture_prefix).all(|(&left, &right)| {
                left <= 127 && (left as u8).eq_ignore_ascii_case(&(right as u8))
            })
        }) {
            return Err(error());
        }
        // The ordinal comparison filters spelling. The handle walk verifies containment by identity.
        if !handles::ordinal(head, scratch).is_eq() {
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
    let id = file_id(handle.raw()).map_err(Error::system("Home identity is unverified"))?;
    if id.bytes == [0; 16] {
        return Err("Home identity is unverified".into());
    }
    Ok(id)
}

pub(super) fn legacy_parent_matches(expected: &Handle, actual: &Handle) -> Result<bool> {
    let message = "File identity is unavailable";
    let expected = legacy(expected.raw()).map_err(Error::system(message))?;
    let actual = legacy(actual.raw()).map_err(Error::system(message))?;
    Ok(expected.volume == actual.volume && expected.index() == actual.index())
}

pub(super) fn parent_matches(home: &Handle, child: &[u16], creation: &Creation) -> Result<bool> {
    let full = full_path(child)?;
    let parent = |path: &[u16]| path.iter().rposition(|unit| *unit == 92);
    let Some(end) = parent(&full) else { return Ok(false) };
    let parent_path = full_path(&full[..end])?;
    let split = parent(&parent_path).ok_or("Directory path is invalid")?;
    let leaf = &parent_path[split + 1..];
    if leaf.is_empty() { return Err("Directory path is invalid".into()); }
    let grandparent = open_absolute(&parent_path[..if split == 2 { 3 } else { split }],
        0x00100001, SHARE_ALL, BACKUP_SEMANTICS)
        .map_err(Error::system("Directory parent handle could not be opened"))?;
    let options = HomeOpen { access: handles::READ_ONLY, share: SHARE_ALL, disposition: OPEN,
        directory: true, no_reparse: true };
    let Some(reopened) = creation.relative(&options, &grandparent, leaf, true,
        "Directory permission handle could not be opened")? else { return Ok(false) };
    legacy_parent_matches(home, &reopened)
}

pub(super) fn directory(handle: &Handle) -> Result<()> {
    let attributes = tag(handle.raw()).map_err(Error::system("Directory attributes could not be read"))?;
    if attributes.attributes & REPARSE != 0 {
        return Err(Error::classified(Category::Reparse, "Directory is a link or junction"));
    }
    if attributes.attributes & DIRECTORY == 0 { return Err("Path is not a directory".into()); }
    Ok(())
}

fn refuse_profile(home: &Handle, user: &Identity) -> Result<()> {
    let path = user
        .profile()
        .map_err(Error::system("Account profile is unverified"))?;
    let profile = open_extended(&path, READ_ATTRIBUTES, SHARE_ALL, BACKUP_SEMANTICS)
        .map_err(Error::system("Account profile is unverified"))?;
    if identity(&profile)? == identity(home)? {
        return Err("Home cannot be the account profile directory".into());
    }
    Ok(())
}

pub(super) struct BootPath<'a> {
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
            || volume_flags(volume.raw()).map_err(Error::system("Home volume is unverified"))? & 8 == 0
        {
            return Err("Home volume is unverified".into());
        }
        Ok(())
    }

    pub(super) fn home(&self) -> &Handle {
        &self.chain.last().expect("home is pinned").0
    }

    pub(super) fn verify(&self) -> Result<()> {
        self.volume_verified(&self.chain[0].0)?;
        for (handle, id) in &self.chain {
            let attributes = tag(handle.raw())
                .map_err(Error::system("Directory attributes could not be read"))?;
            if attributes.attributes & (REPARSE | DIRECTORY) != DIRECTORY || identity(handle)? != *id {
                return Err(Error::classified(Category::ReadBack, "Home boundary identity changed"));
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
        return Err(Error::system("Home volume mapping is unverified")(last_error()));
    }
    device.truncate(before_nul(&device).len());
    Ok(device)
}

pub(super) fn read(home: &Handle) -> Result<(Descriptor, Snapshot)> {
    directory(home)?;
    handles::read_descriptor(home)
}

fn repair_root(home: &Handle, user: &[u8], fault: Fault) -> Result<i32> {
    let (_, previous) = read(home)?;
    let repair = match Repair::plan(&previous, user) {
        Ok(repair) => repair,
        Err(outcome) => return Ok(outcome),
    };
    fault.stop(Fault::RootWrite);
    if fault != Fault::UnlandedRootWrite {
        handles::write_acl(home, &repair.acl, repair.flags, "Home root repair failed")?;
    }
    let (_, current) = read(home)?;
    if !repair.verified(&previous, &current, user) {
        return Err(Error::classified(Category::ReadBack, "Home root repair protection is unverified"));
    }
    Ok(repair.removed)
}

// A replacement must retain every directory through the final relative rename.
// FILE_LIST_DIRECTORY participates in share checks, preventing an ancestor move.
pub(super) fn pin_existing<'a>(path: &'a [u16], user: &Identity) -> Result<BootPath<'a>> {
    pin(path, user, false, READ_DATA, None)
}

fn pin<'a>(
    path: &'a [u16], user: &Identity, repair: bool, access: u32, _fixture: Option<&FixtureContainment>,
) -> Result<BootPath<'a>> {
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
    .map_err(Error::system("Home volume could not be opened"))?;
    boot.volume_verified(&volume)?;
    let volume_id = identity(&volume)?;
    boot.chain.push((volume, volume_id));

    let creation = Creation::new(&user.sid)?;
    let mut components = names.split(|unit| *unit == 92).peekable();
    while let Some(name) = components.next() {
        let last = components.peek().is_none();
        if last {
            boot.verify()?;
        }
        let parent = &boot.chain.last().expect("volume is pinned").0;
        let mut options = HomeOpen {
            access: (if last { HOME_ACCESS } else { ANCESTOR_ACCESS }) | access,
            share: PINNED_SHARE,
            disposition: OPEN,
            directory: true,
            no_reparse: true,
        };
        let open = creation.relative(&options, parent, name, last, "Home ancestor could not be opened")?;
        let handle = match open {
            None if last && repair => {
                options.disposition = CREATE;
                creation.relative(&options, parent, name, true, "Home could not be created")?
            }
            other => other,
        }
        .ok_or("Home ancestor could not be opened")?;
        let attributes = tag(handle.raw()).map_err(Error::system("Directory attributes could not be read"))?;
        if attributes.attributes & REPARSE != 0 {
            return Err(Error::classified(Category::Reparse, "Directory is a link or junction"));
        }
        let id = identity(&handle)?;
        #[cfg(feature = "fixture")]
        if _fixture.is_some_and(|fixture| boot.chain.len() == fixture.depth && id != fixture.id) {
            return Err("Fixture containment: scratch directory identity changed".into());
        }
        boot.chain.push((handle, id));
    }
    Ok(boot)
}

pub(super) fn open(
    path: &[u16],
    user: &Identity,
    repair: bool,
    _fixture: &FixtureContainment,
    fault: Fault,
) -> Result<(Handle, Option<i32>)> {
    let mut boot = pin(path, user, repair, 0, Some(_fixture))?;
    let leaf = path.rsplit(|unit| *unit == 92).next().ok_or("Directory leaf is invalid")?;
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
                let creation = Creation::new(&user.sid)?;
                let writable = creation.relative(&options, parent, leaf, true, "Home repair handle could not be opened")?
                .ok_or_else(|| Error::classified(Category::ReadBack, "Home repair identity changed"))?;
                if identity(&writable)? != *home_id {
                    return Err(Error::classified(Category::ReadBack, "Home repair identity changed"));
                }
                fault.stop(Fault::RootReopen);
                boot.verify()?;
                (Some(repair_root(&writable, &user.sid, fault)?), true)
            }
        }
    } else {
        (None, false)
    };
    boot.verify()?;
    if attempted_repair && removed == Some(-1) {
        return Err(Error::classified(Category::ReadBack, "Home root repair protection is unverified"));
    }
    Ok((boot.chain.pop().expect("home is pinned").0, removed))
}
