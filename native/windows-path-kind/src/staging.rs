// Staging lease (feasibility mode, not wired into admission): hold an issued staging chain S\...\terminal so that no
// edge from S down can be renamed, deleted or turned into a reparse point while the lease is live. Separate from the
// CWD/image hold protocols in hold.rs.
//
// Arguments: <S> <terminal> <absent names joined by '|', or '-'> <volume serial hex> <file id hex>...
// One file id per route component from the volume root to the terminal, then one for the terminal's witness file.
// Protocol: "ready" on stdout once held; each '?' on stdin rechecks and answers "ready" or "lost <reason>"; EOF releases.
use crate::pin::{child_name, components, read_facts};
use crate::windows::*;

pub const WITNESS: &str = ".ave-staging-witness";
const DIRECTORY_ACCESS: u32 = TRAVERSE | READ_ATTRIBUTES;
// Without FILE_SHARE_DELETE nothing else can open an edge for rename or delete. TRAVERSE is share-accounted.
const DIRECTORY_SHARE: u32 = SHARE_READ | SHARE_WRITE;
const STATUS_DELETE_PENDING: i32 = 0xc0000056_u32 as i32;
const STATUS_OBJECT_PATH_NOT_FOUND: i32 = 0xc000003a_u32 as i32;
const SEPARATOR: u16 = 92;
type LeaseError = String;

fn ntstatus(status: i32) -> LeaseError {
    format!("ntstatus:0x{:08x}", status as u32)
}

fn staging_name(name: &[u16]) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && !matches!(name.last(), Some(32 | 46))
        && std::char::decode_utf16(name.iter().copied()).all(|unit| unit.is_ok())
        && !name.iter().any(|unit| matches!(unit, 0..=31 | 34 | 42 | 47 | 58 | 60 | 62 | 63 | 92 | 124))
}

/// A drive-letter path whose every component is a plain name (no `.`/`..`, streams or device syntax).
fn staging_components(input: &[u16]) -> Option<Vec<Vec<u16>>> {
    if !matches!(input, [65..=90 | 97..=122, 58, SEPARATOR, ..])
        || input[3..].split(|unit| *unit == SEPARATOR).any(|name| !staging_name(name))
    {
        return None;
    }
    let route = components(input)?;
    (route.last()?.as_slice() == input).then_some(route)
}

/// The volume behind a drive root, only for a local fixed disk volume.
fn staging_volume(root: &[u16]) -> Option<(Vec<u16>, Vec<u16>)> {
    let device = dos_device_mapping(root.strip_suffix(&[SEPARATOR])?).ok()?;
    let suffix = device.strip_prefix(ascii(r"\Device\HarddiskVolume").as_slice())?;
    if suffix.is_empty() || !suffix.iter().all(|unit| matches!(unit, 48..=57)) {
        return None;
    }
    let volume = volume_guid(&device)?;
    (unsafe { GetDriveTypeW(c_wide(&volume).as_ptr()) } == 3).then_some((device, volume))
}

pub fn verify_object(handle: Raw, expected: FileId, directory: bool, spelling: Option<&[u16]>) -> Result<(), &'static str> {
    let attributes = tag(handle).map_err(|_| "tag-query")?;
    if attributes.attributes & REPARSE != 0 || attributes.reparse != 0 {
        return Err("reparse");
    }
    let info = standard(handle).map_err(|_| "standard-query")?;
    if info.delete_pending != 0 {
        return Err("delete-pending");
    }
    if (info.directory != 0) != directory || (attributes.attributes & DIRECTORY != 0) != directory {
        return Err("type");
    }
    if !directory && (info.links != 1 || info.end_of_file != 0) {
        return Err("witness-shape");
    }
    if file_id(handle).map_err(|_| "id-query")? != expected {
        return Err("identity");
    }
    if let Some(spelling) = spelling {
        // The normalized name must equal the issued spelling, which rules out an 8.3 alias or a case variant.
        let facts = read_facts(handle).map_err(|_| "path-query")?;
        if facts.canonical.strip_prefix(ascii(r"\\?\").as_slice()) != Some(spelling) {
            return Err("spelling");
        }
    }
    Ok(())
}

struct Route {
    paths: Vec<Vec<u16>>,
    first_held: usize,
    ids: Vec<FileId>,
    absent: Vec<Vec<u16>>,
}

impl Route {
    fn from_args(args: &[Vec<u16>]) -> Option<Self> {
        let [stage, terminal, absent, volume, ids @ ..] = args else {
            return None;
        };
        let stage_route = staging_components(stage)?;
        let paths = staging_components(terminal)?;
        if stage_route.len() < 2 || !paths.starts_with(&stage_route) || ids.len() != paths.len() + 1 {
            return None;
        }
        let absent = if eq(absent, "-") {
            vec![]
        } else {
            let names = absent.split(|unit| *unit == 124).map(<[u16]>::to_vec).collect::<Vec<_>>();
            if !names.iter().all(|name| staging_name(name) && !eq(name, WITNESS)) {
                return None;
            }
            names
        };
        let volume = u64::from_str_radix(&String::from_utf16(volume).ok()?, 16).ok()?;
        let ids = ids
            .iter()
            .map(|id| {
                let mut bytes = decode_hex(id, 16)?;
                bytes.reverse();
                Some(FileId { volume, bytes: bytes.try_into().ok()? })
            })
            .collect::<Option<Vec<_>>>()?;
        Some(Self { paths, first_held: stage_route.len() - 1, ids, absent })
    }

    fn open_directory(&self, parent: Raw, index: usize) -> Result<Handle, LeaseError> {
        // Above S the opens only bind the route; they restrict nothing.
        let share = if index >= self.first_held { DIRECTORY_SHARE } else { SHARE_ALL };
        let path = &self.paths[index];
        let handle = open_relative_no_follow(parent, child_name(&self.paths[index - 1], path), DIRECTORY_ACCESS, share, DIRECTORY_FILE)
            .map_err(|status| match status {
                STATUS_OBJECT_NAME_NOT_FOUND | STATUS_OBJECT_PATH_NOT_FOUND => format!("missing-parent {}", ntstatus(status)),
                _ => ntstatus(status),
            })?;
        verify_object(handle.raw(), self.ids[index], true, Some(path))?;
        Ok(handle)
    }

    fn open_witness(&self, parent: Raw) -> Result<Handle, LeaseError> {
        let name = ascii(WITNESS);
        // FILE_SHARE_READ only: the entry can be neither removed nor replaced while held.
        let handle = open_relative_no_follow(parent, &name, READ_DATA | READ_ATTRIBUTES, SHARE_READ, NOT_DIRECTORY)
            .map_err(|status| format!("witness {}", ntstatus(status)))?;
        let mut path = self.paths.last().unwrap().clone();
        path.push(SEPARATOR);
        path.extend(name);
        verify_object(handle.raw(), self.ids[self.paths.len()], false, Some(&path))?;
        Ok(handle)
    }

    /// Each absent name must be exactly "not found" relative to the held terminal; anything else is not a proof.
    fn verify_absence(&self, parent: Raw) -> Result<(), LeaseError> {
        for name in &self.absent {
            match open_relative_no_follow(parent, name, READ_ATTRIBUTES, SHARE_ALL, 0) {
                Err(STATUS_OBJECT_NAME_NOT_FOUND) => {}
                Err(STATUS_DELETE_PENDING) => return Err("leaf-delete-pending".into()),
                Err(status) => return Err(format!("leaf-indeterminate {}", ntstatus(status))),
                Ok(_) => return Err("leaf-present".into()),
            }
        }
        Ok(())
    }
}

struct Lease<'a> {
    route: &'a Route,
    device: Vec<u16>,
    directories: Vec<Handle>,
    witness: Handle,
}

impl<'a> Lease<'a> {
    fn acquire(route: &'a Route) -> Result<Self, LeaseError> {
        let (device, volume) = staging_volume(&route.paths[0]).ok_or("volume")?;
        let seed = open_volume_root(&volume, DIRECTORY_ACCESS | SYNCHRONIZE, SHARE_ALL).map_err(|code| format!("win32:{code}"))?;
        let filesystem = read_facts(seed.raw()).map_err(|code| format!("win32:{code}"))?.filesystem;
        if !volume_root_matches(seed.raw(), &device) || !eq(&filesystem, "NTFS") {
            return Err("volume".into());
        }
        verify_object(seed.raw(), route.ids[0], true, None)?;
        let mut directories = vec![seed];
        for index in 1..route.paths.len() {
            directories.push(route.open_directory(directories[index - 1].raw(), index)?);
        }
        let witness = route.open_witness(directories.last().unwrap().raw())?;
        let lease = Self { route, device, directories, witness };
        lease.recheck()?;
        Ok(lease)
    }

    fn recheck(&self) -> Result<(), LeaseError> {
        if dos_device_mapping(&self.route.paths[0][..2]).map_err(|code| format!("win32:{code}"))? != self.device {
            return Err("volume".into());
        }
        for (index, handle) in self.directories.iter().enumerate() {
            let spelling = (index != 0).then_some(self.route.paths[index].as_slice());
            verify_object(handle.raw(), self.route.ids[index], true, spelling)?;
            if index != 0 {
                // The name must still lead to the held object.
                self.route.open_directory(self.directories[index - 1].raw(), index)?;
            }
        }
        let parent = self.directories.last().unwrap().raw();
        verify_object(self.witness.raw(), self.route.ids[self.directories.len()], false, None)?;
        self.route.open_witness(parent)?;
        self.route.verify_absence(parent)
    }
}

pub fn run(args: &[Vec<u16>]) -> u8 {
    let Some(route) = Route::from_args(args) else {
        return 2;
    };
    let lease = match Lease::acquire(&route) {
        Ok(lease) => lease,
        Err(error) => {
            let _ = emit(&format!("refused {error}"));
            return 4;
        }
    };
    if emit("ready").is_err() {
        return 4;
    }
    // Feasibility channel: the lease lives until EOF. Production lifetime needs the independent owner of design §2.6.
    let mut command = [0];
    let mut lost = None;
    loop {
        match read(input(), &mut command) {
            Ok(0) | Err(109) => return 0,
            Ok(1) if command == *b"?" => {
                if lost.is_none() {
                    lost = lease.recheck().err().map(|error| format!("lost {error}"));
                }
                if emit(lost.as_deref().unwrap_or("ready")).is_err() {
                    return 4;
                }
            }
            Ok(1) if matches!(command, [b'\r' | b'\n']) => {}
            _ => return 4,
        }
    }
}

#[cfg(test)]
mod tests;
