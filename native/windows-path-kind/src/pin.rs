use crate::windows::*;
use std::cell::Cell;
use std::collections::BTreeMap;
use std::ptr::null_mut;
use std::rc::Rc;

const SEPARATOR: u16 = b'\\' as u16;
const MOUNT_POINT: u32 = 0xa0000003;
const SYMLINK: u32 = 0xa000000c;

#[derive(Default)]
pub struct Facts {
    pub exists: Option<bool>,
    pub canonical: Vec<u16>,
    pub id: FileId,
    pub legacy_only: bool,
    pub legacy: Legacy,
    pub change: i64,
    pub filesystem: Vec<u16>,
    pub tag: Tag,
    pub target: Vec<u16>,
}

pub struct PinnedPath {
    pub handles: Vec<Handle>,
    pub facts: Vec<Facts>,
}

fn dos_absolute(path: &[u16]) -> bool {
    matches!(path, [_, 58, SEPARATOR, ..])
}

pub fn components(input: &[u16]) -> Option<Vec<Vec<u16>>> {
    if input.starts_with(&ascii(r"\\.\")) {
        return None;
    }
    let mut path = if let Some(tail) = input.strip_prefix(ascii(r"\\?\UNC\").as_slice()) {
        [vec![SEPARATOR, SEPARATOR], tail.to_vec()].concat()
    } else {
        input
            .strip_prefix(ascii(r"\\?\").as_slice())
            .unwrap_or(input)
            .to_vec()
    };
    for unit in &mut path {
        if *unit == 47 {
            *unit = SEPARATOR;
        }
    }
    if !dos_absolute(&path) && !path.starts_with(&[SEPARATOR, SEPARATOR]) {
        return None;
    }
    let original = c_wide(&path);
    let length = unsafe { GetFullPathNameW(original.as_ptr(), 0, null_mut(), null_mut()) };
    if length == 0 || length > 32768 {
        return None;
    }
    path.resize(length as usize, 0);
    let written =
        unsafe { GetFullPathNameW(original.as_ptr(), length, path.as_mut_ptr(), null_mut()) };
    if written == 0 || written >= length {
        return None;
    }
    path.truncate(written as usize);

    let root = if dos_absolute(&path) {
        3
    } else if matches!(path.as_slice(), [SEPARATOR, SEPARATOR, first, ..] if *first != 46) {
        let server = path[2..].iter().position(|unit| *unit == SEPARATOR)? + 2;
        if server == 2 {
            return None;
        }
        let share_start = server + 1;
        let root_end = path[share_start..]
            .iter()
            .position(|unit| *unit == SEPARATOR)
            .map_or(path.len(), |offset| share_start + offset + 1);
        if root_end <= share_start {
            return None;
        }
        root_end
    } else {
        return None;
    };
    while path.len() > root && path.last() == Some(&SEPARATOR) {
        path.pop();
    }
    if path[root..].contains(&58) {
        return None;
    }

    let mut components = vec![path[..root].to_vec()];
    let mut end = root;
    for name in path[root..].split(|unit| *unit == SEPARATOR) {
        end += name.len();
        if !name.is_empty() {
            components.push(path[..end].to_vec());
        }
        end += 1;
    }
    Some(components)
}

pub fn child_name<'a>(above: &[u16], component: &'a [u16]) -> &'a [u16] {
    &component[above.len() + usize::from(above.last() != Some(&SEPARATOR))..]
}

fn final_path(handle: Raw, flags: u32) -> Result<Vec<u16>, u32> {
    let mut path = vec![0; 512];
    let mut length = unsafe { GetFinalPathNameByHandleW(handle, path.as_mut_ptr(), path.len() as u32, flags) } as usize;
    // A buffer that is too small reports the size to ask for.
    if length >= path.len() && length <= 32768 {
        path.resize(length + 1, 0);
        length = unsafe { GetFinalPathNameByHandleW(handle, path.as_mut_ptr(), path.len() as u32, flags) } as usize;
    }
    if length == 0 || length >= path.len() {
        return Err(last_error());
    }
    path.truncate(length);
    Ok(path)
}

pub(crate) fn read_facts(handle: Raw) -> Result<Facts, u32> {
    read_facts_with(handle, false)
}

fn read_facts_with(handle: Raw, capture: bool) -> Result<Facts, u32> {
    let tag = tag(handle)?;
    let identity = file_id(handle);
    #[cfg(feature = "fixture")]
    let identity = if capture { capture_identity_fixture::file_id_result(identity) } else { identity };
    let (id, legacy_only) = match identity {
        Ok(id) => (id, capture && id.bytes == [0; 16]),
        // The legacy identity is meaningful here only while this handle is held.
        Err(1 | 50 | 87 | 120 | 124) if capture => (FileId::default(), true),
        Err(error) => return Err(error),
    };
    let change = basic(handle)?.change;
    let legacy = legacy(handle)?;
    let mut filesystem = vec![0; 261];
    if unsafe {
        GetVolumeInformationByHandleW(
            handle,
            null_mut(),
            0,
            null_mut(),
            null_mut(),
            null_mut(),
            filesystem.as_mut_ptr(),
            filesystem.len() as u32,
        )
    } != 0
    {
        filesystem.truncate(before_nul(&filesystem).len());
    } else {
        filesystem.clear();
    }

    // Use the opened NT name, independent of DOS drive letters and normalization.
    let canonical = final_path(handle, if capture { 2 | 8 } else { 0 })?;
    Ok(Facts {
        exists: Some(true),
        canonical,
        id,
        legacy_only,
        legacy,
        change,
        filesystem,
        tag,
        target: vec![],
    })
}

fn reparse_target(handle: Raw, tag: u32) -> Option<Vec<u16>> {
    if tag != MOUNT_POINT && tag != SYMLINK {
        return Some(vec![]);
    }
    let mut bytes = vec![0; 16 * 1024];
    let mut returned = 0;
    check(unsafe {
        DeviceIoControl(
            handle,
            0x900a8,
            null_mut(),
            0,
            bytes.as_mut_ptr().cast(),
            bytes.len() as u32,
            &mut returned,
            null_mut(),
        )
    })
    .ok()?;
    if returned < 16 || u32::from_le_bytes(bytes[..4].try_into().ok()?) != tag {
        return None;
    }
    let field = |start| u16::from_le_bytes([bytes[start], bytes[start + 1]]) as usize;
    let length = field(4) + 8;
    let offset = field(8);
    let size = field(10);
    let start = if tag == SYMLINK { 20 } else { 16 };
    if length > returned as usize
        || size == 0
        || offset % 2 != 0
        || size % 2 != 0
        || start + offset + size > length
    {
        return None;
    }
    let target: Vec<_> = bytes[start + offset..start + offset + size]
        .chunks_exact(2)
        .map(|unit| u16::from_le_bytes([unit[0], unit[1]]))
        .collect();
    if target.contains(&0) {
        return None;
    }
    let flags = if tag == SYMLINK {
        u32::from_le_bytes(bytes[16..20].try_into().ok()?)
    } else {
        0
    };
    match flags {
        1 => {
            return (!matches!(target.first().copied(), Some(47 | SEPARATOR))
                && !target.contains(&58))
            .then_some(target);
        }
        0 => {}
        _ => return None,
    }
    let mut target = target;
    if target.starts_with(&ascii(r"\??\UNC\")) {
        target.splice(..8, [SEPARATOR, SEPARATOR]);
    } else if target.starts_with(&ascii(r"\??\")) {
        target.drain(..4);
    }
    (target.starts_with(&[SEPARATOR, SEPARATOR]) || dos_absolute(&target)).then_some(target)
}

pub fn verify(pinned: &PinnedPath) -> bool {
    verify_with(pinned, false)
}

pub fn verify_capture(pinned: &PinnedPath) -> bool {
    verify_with(pinned, true)
}

fn verify_with(pinned: &PinnedPath, capture: bool) -> bool {
    pinned.handles.iter().zip(&pinned.facts).all(|(handle, previous)| unchanged(handle, previous, capture))
}

fn unchanged(handle: &Handle, previous: &Facts, capture: bool) -> bool {
    read_facts_with(handle.raw(), capture).is_ok_and(|current| {
        current.id == previous.id
            && current.legacy_only == previous.legacy_only
            && (!current.legacy_only || (current.legacy.volume == previous.legacy.volume
                && current.legacy.index() == previous.legacy.index()))
            && current.tag == previous.tag
            && current.canonical == previous.canonical
    })
}

/// The normalized on-disk name of the final component behind `handle`.
pub fn final_name(handle: Raw) -> Result<Vec<u16>, u32> {
    // VOLUME_NAME_NT with FILE_NAME_NORMALIZED expands short names without DOS drive letters.
    let mut path = final_path(handle, 2)?;
    let start = path.iter().rposition(|unit| *unit == 92).map_or(0, |at| at + 1);
    Ok(path.split_off(start))
}

pub fn redirects(tag: Tag) -> bool {
    tag.attributes & REPARSE != 0 && (tag.reparse == 0 || tag.reparse & 0x20000000 != 0)
}

pub fn pin(input: &[u16], content: bool) -> Option<PinnedPath> {
    let components = components(input)?;
    pin_components(&components, content, false, false, open_root)
}

/// The parent directories of one batched request, opened once and kept open until it ends.
#[derive(Default)]
pub struct SharedParents(BTreeMap<Vec<u16>, (Handle, Rc<Facts>)>);

impl SharedParents {
    /// Facts from the root to the leaf. The caller must `verify` after the last path and before it answers.
    pub fn pin(&mut self, input: &[u16]) -> Option<Vec<Rc<Facts>>> {
        let components = components(input)?;
        let (_, parents) = components.split_last()?;
        let (mut facts, mut above) = (vec![], None);
        for (handle, known) in parents.iter().map_while(|parent| self.0.get(parent)) {
            facts.push(known.clone());
            above = Some(handle.raw());
        }
        let known = facts.len();
        let mut walked = walk_components(&components, known, above, false, false, false, open_root)?;
        // Only an unbroken run of plain directories is shared; a link or placeholder is looked at again for every path.
        let plain = walked.facts.iter().zip(&walked.handles).zip(&parents[known..])
            .take_while(|((facts, _), _)| facts.tag.attributes & (DIRECTORY | REPARSE) == DIRECTORY)
            .count();
        let shared = walked.handles.drain(..plain).zip(walked.facts.drain(..plain));
        for (parent, (handle, found)) in parents[known..].iter().zip(shared) {
            let found = Rc::new(found);
            facts.push(found.clone());
            self.0.insert(parent.clone(), (handle, found));
        }
        if !verify(&walked) {
            return None;
        }
        facts.extend(walked.facts.into_iter().map(Rc::new));
        Some(facts)
    }

    pub fn verify(&self) -> bool {
        self.0.values().all(|(handle, facts)| unchanged(handle, facts, false))
    }
}

pub fn pin_local(input: &[u16], content: bool) -> Option<PinnedPath> {
    pin_local_with(input, content, dos_device_mapping, open_volume_root)
}

const MAX_SUBST_DEPTH: usize = 8;

#[derive(Clone, Copy, Debug)]
#[repr(u8)]
pub enum CaptureRefusal {
    StaleObject = 3,
    MappingChanged = 6,
    VolumeEvidence = 7,
    RemoteTarget = 8,
}

pub struct CapturePath {
    pub pinned: PinnedPath,
    bindings: Vec<(Vec<u16>, Vec<u16>)>,
}

impl CapturePath {
    pub(crate) fn still_bound_with<E>(&self, mapping: impl Fn(&[u16]) -> Result<Vec<u16>, E>) -> bool {
        self.bindings.iter().fold(true, |bound, (drive, device)| {
            bound & mapping(drive).is_ok_and(|current| current == *device)
        })
    }
}

pub fn pin_capture(input: &[u16], expected: &[Vec<u16>]) -> Result<CapturePath, CaptureRefusal> {
    pin_capture_with(input, |drive| {
        let current = dos_device_mapping(drive).map_err(|_| CaptureRefusal::MappingChanged)?;
        if expected.is_empty() || expected.iter().any(|entry| entry.starts_with(drive) && entry[2..] == current) {
            Ok(current)
        } else {
            Err(CaptureRefusal::MappingChanged)
        }
    })
}

pub(crate) fn pin_capture_with(
    input: &[u16],
    mapping: impl Fn(&[u16]) -> Result<Vec<u16>, CaptureRefusal>,
) -> Result<CapturePath, CaptureRefusal> {
    use CaptureRefusal::{MappingChanged, RemoteTarget, StaleObject, VolumeEvidence};
    let entered = components(input).ok_or(StaleObject)?;
    let root = entered.first().ok_or(StaleObject)?;
    if root.starts_with(&[SEPARATOR, SEPARATOR]) {
        return Err(RemoteTarget);
    }
    let mut drive = root.strip_suffix(&[SEPARATOR]).ok_or(StaleObject)?.to_vec();
    let mut suffix = entered.last().and_then(|part| part.get(3..)).ok_or(StaleObject)?.to_vec();
    let mut bindings = Vec::<(Vec<u16>, Vec<u16>)>::new();
    let device = loop {
        if !matches!(drive.as_slice(), [65..=90 | 97..=122, 58]) {
            return Err(StaleObject);
        }
        drive[0] &= !32;
        if bindings.iter().any(|(prior, _)| *prior == drive) {
            return Err(MappingChanged);
        }
        let device = mapping(&drive)?;
        bindings.push((drive, device.clone()));
        let Some(target) = device.strip_prefix(ascii(r"\??\").as_slice()) else {
            break device;
        };
        if target.get(..4).is_some_and(|prefix| {
            String::from_utf16_lossy(prefix).eq_ignore_ascii_case("UNC\\")
        }) {
            return Err(RemoteTarget);
        }
        if bindings.len() > MAX_SUBST_DEPTH || !matches!(target, [65..=90 | 97..=122, 58, ..]) {
            return Err(StaleObject);
        }
        drive = target[..2].to_vec();
        let prefix = match &target[2..] {
            [] => &[][..],
            [SEPARATOR, prefix @ ..] => prefix.strip_suffix(&[SEPARATOR]).unwrap_or(prefix),
            _ => return Err(StaleObject),
        };
        if prefix.split(|unit| *unit == SEPARATOR).any(|name| {
            (!prefix.is_empty() && name.is_empty())
                || matches!(name, [46] | [46, 46])
                || name.iter().any(|unit| matches!(unit, 0..=31 | 47 | 58))
        }) {
            return Err(StaleObject);
        }
        if !prefix.is_empty() {
            suffix = if suffix.is_empty() {
                prefix.to_vec()
            } else {
                [prefix, &[SEPARATOR], &suffix].concat()
            };
        }
    };
    let device_name = String::from_utf16_lossy(&device).to_ascii_lowercase();
    if [r"\device\mup", r"\device\lanmanredirector", r"\device\webdavredirector"]
        .iter()
        .any(|prefix| device_name.strip_prefix(*prefix).is_some_and(|suffix| suffix.is_empty() || suffix.starts_with('\\')))
    {
        return Err(RemoteTarget);
    }

    let mut path = bindings.last().ok_or(StaleObject)?.0.clone();
    path.push(SEPARATOR);
    path.extend(suffix);
    let resolved = components(&path).ok_or(StaleObject)?;
    // A device must belong to the local volume enumeration and the opened root
    // must name that device. No open traverses the mutable drive letters.
    let volume = volume_guid(&device).ok_or(VolumeEvidence)?;
    let refusal = Cell::new(StaleObject);
    let pinned = pin_components(&resolved, true, false, true, |_, access, share| {
        let handle = open_volume_root(&volume, access, share).inspect_err(|_| refusal.set(VolumeEvidence))?;
        if !volume_root_matches(handle.raw(), &device) {
            refusal.set(VolumeEvidence);
            return Err(21);
        }
        if !bindings.iter().all(|(drive, expected)| mapping(drive).is_ok_and(|now| now == *expected)) {
            refusal.set(MappingChanged);
            return Err(21);
        }
        Ok(handle)
    }).ok_or_else(|| refusal.get())?;
    let held = CapturePath { pinned, bindings };
    if !held.still_bound_with(mapping) {
        return Err(MappingChanged);
    }
    Ok(held)
}

fn pin_local_with(
    input: &[u16],
    content: bool,
    mapping: impl Fn(&[u16]) -> Result<Vec<u16>, u32>,
    open: impl Fn(&[u16], u32, u32) -> Result<Handle, u32>,
) -> Option<PinnedPath> {
    let components = components(input)?;
    let drive = components.first()?.strip_suffix(&[SEPARATOR])?;
    if !matches!(drive, [65..=90 | 97..=122, 58]) {
        return None;
    }
    let device = mapping(drive).ok()?;
    let local = [r"\Device\HarddiskVolume", r"\Device\CdRom", r"\Device\Floppy"]
        .into_iter()
        .any(|prefix| {
            device.strip_prefix(ascii(prefix).as_slice()).is_some_and(|suffix| {
                !suffix.is_empty() && suffix.iter().all(|unit| matches!(unit, 48..=57))
            })
        });
    if !local {
        return None;
    }
    let volume = volume_guid(&device)?;
    let pinned = pin_components(&components, content, false, false, |_, access, share| {
        let handle = open(&volume, access, share)?;
        // Check for a changed alias before the first relative child open.
        if !volume_root_matches(handle.raw(), &device) || mapping(drive)? != device {
            return Err(21);
        }
        Ok(handle)
    })?;
    (mapping(drive).ok()? == device).then_some(pinned)
}

pub fn hold(input: &[u16]) -> Option<(PinnedPath, Vec<u16>)> {
    let mut components = components(input)?;
    let pinned = pin_components(&components, false, true, false, open_root)?;
    let leaf = pinned.facts.last()?;
    if pinned.handles.len() != components.len() || leaf.tag.attributes & DIRECTORY == 0 {
        return None;
    }
    Some((pinned, components.pop()?))
}

pub fn leaf_still_pinned(pinned: &PinnedPath, leaf: &[u16]) -> bool {
    verify(pinned)
        && open_root(leaf, READ_ATTRIBUTES, SHARE_ALL)
            .and_then(|handle| read_facts(handle.raw()))
            .is_ok_and(|current| {
                pinned
                    .facts
                    .last()
                    .is_some_and(|issued| current.id == issued.id)
                    && current.tag.attributes & REPARSE == 0
            })
}

fn pin_components(
    components: &[Vec<u16>],
    content: bool,
    hold: bool,
    capture: bool,
    open: impl Fn(&[u16], u32, u32) -> Result<Handle, u32>,
) -> Option<PinnedPath> {
    walk_components(components, 0, None, content, hold, capture, open)
        .filter(|pinned| !goes_below_a_file(pinned) && verify_with(pinned, capture))
}

/// Descriptor, hold and capture requests refuse such a path; only a `--pin` row reports it as missing.
fn goes_below_a_file(pinned: &PinnedPath) -> bool {
    let opened = pinned.handles.len();
    pinned.facts.get(opened).is_some_and(|next| next.exists == Some(false))
        && pinned.facts[..opened].last().is_some_and(|facts| facts.tag.attributes & DIRECTORY == 0)
}

/// Opens the components from `start` on, the first of them below `above`. The caller verifies the result.
fn walk_components(
    components: &[Vec<u16>],
    start: usize,
    above: Option<Raw>,
    content: bool,
    hold: bool,
    capture: bool,
    open: impl Fn(&[u16], u32, u32) -> Result<Handle, u32>,
) -> Option<PinnedPath> {
    // Hold permits writes and traversal while denying delete sharing on every component.
    let (access, share) = if hold {
        (TRAVERSE, SHARE_READ | SHARE_WRITE)
    } else {
        (0, SHARE_READ)
    };
    let mut pinned = PinnedPath {
        handles: vec![],
        facts: vec![],
    };
    let mut blocked = false;
    let mut missing = false;
    for (index, component) in components.iter().enumerate().skip(start) {
        if blocked || missing {
            pinned.facts.push(Facts {
                exists: missing.then_some(false),
                ..Facts::default()
            });
            continue;
        }
        let last = index + 1 == components.len();
        let access =
            access | READ_ATTRIBUTES | READ_CONTROL | if content && last { READ_DATA } else { 0 };
        let opened = if index == 0 {
            open(component, access, share)
        } else {
            open_relative(
                pinned.handles.last().map(Handle::raw).or(above)?,
                child_name(&components[index - 1], component),
                access,
                share,
                OPEN,
                OPEN_REPARSE | BACKUP,
                null_mut(),
            )
            .map_err(|status| match status as u32 {
                0xc0000034 => 2,
                0xc000003a => 3,
                _ => 110,
            })
        };
        let handle = match opened {
            Ok(handle) => handle,
            Err(2 | 3) => {
                missing = true;
                pinned.facts.push(Facts {
                    exists: Some(false),
                    ..Facts::default()
                });
                continue;
            }
            Err(_) => return None,
        };
        let mut facts = read_facts_with(handle.raw(), capture).ok()?;
        if capture {
            blocked = facts.tag.attributes & REPARSE != 0;
        } else {
            facts.target = reparse_target(handle.raw(), facts.tag.reparse)?;
            blocked = redirects(facts.tag);
        }
        // Nothing can lie below a file.
        missing = !blocked && !last && facts.tag.attributes & DIRECTORY == 0;
        pinned.handles.push(handle);
        pinned.facts.push(facts);
    }
    Some(pinned)
}

#[cfg(feature = "fixture")]
pub(crate) mod capture_identity_fixture {
    use crate::windows::FileId;
    use std::sync::OnceLock;

    enum Fault {
        Unavailable,
        Zero,
        HighWord,
    }

    static FAULT: OnceLock<Fault> = OnceLock::new();

    pub fn configure(name: &str) -> bool {
        let fault = match name {
            "capture-file-id-unavailable" => Fault::Unavailable,
            "capture-file-id-zero" => Fault::Zero,
            "capture-file-id-high" => Fault::HighWord,
            _ => return false,
        };
        FAULT.set(fault).is_ok()
    }

    pub fn file_id_result(result: Result<FileId, u32>) -> Result<FileId, u32> {
        match FAULT.get() {
            Some(Fault::Unavailable) => Err(50),
            Some(Fault::Zero) => result.map(|id| FileId { bytes: [0; 16], ..id }),
            Some(Fault::HighWord) => result.map(|mut id| {
                id.bytes[15] = 128;
                id
            }),
            None => result,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::windows::ffi::OsStrExt;

    fn current_path_and_device() -> (Vec<u16>, Vec<u16>) {
        let path: Vec<_> = std::env::current_dir().unwrap().as_os_str().encode_wide().collect();
        let parts = components(&path).unwrap();
        let device = dos_device_mapping(&parts[0][..2]).unwrap();
        (path, device)
    }

    #[test]
    fn local_pin_opens_the_proved_volume_guid() {
        let (path, device) = current_path_and_device();
        let volume = volume_guid(&device).unwrap();
        let pinned = pin_local_with(&path, false, dos_device_mapping, |root, access, share| {
            assert_eq!(root, volume);
            assert!(root.starts_with(&ascii(r"\\?\Volume{")));
            open_volume_root(root, access, share)
        })
        .unwrap();
        assert_eq!(pinned.handles.len(), components(&path).unwrap().len());
    }

    #[test]
    fn local_pin_refuses_a_mapping_change_during_root_open() {
        let (path, device) = current_path_and_device();
        let volume = volume_guid(&device).unwrap();
        let changed = std::cell::Cell::new(false);
        let mapping = |_: &[u16]| Ok(if changed.get() { ascii(r"\Device\Mup\example\share") } else { device.clone() });
        let pinned = pin_local_with(&path, false, mapping, |root, access, share| {
            changed.set(true);
            assert_eq!(root, volume);
            open_volume_root(root, access, share)
        });
        assert!(changed.get());
        assert!(pinned.is_none());
    }

    #[test]
    fn local_pin_refuses_an_initial_remote_mapping_without_a_root_open() {
        let (path, _) = current_path_and_device();
        let pinned = pin_local_with(&path, false, |_| Ok(ascii(r"\Device\Mup\example\share")), |_, _, _| {
            panic!("a remote mapping reached the root open")
        });
        assert!(pinned.is_none());
    }

    #[test]
    fn capture_refuses_inner_rebind_after_pinning() {
        let (path, device) = current_path_and_device();
        let physical_drive = path[..2].to_vec();
        let aliases: Vec<_> = (b'A'..=b'Z')
            .map(|letter| vec![u16::from(letter), 58])
            .filter(|drive| *drive != physical_drive)
            .take(2)
            .collect();
        let inner = &aliases[0];
        let outer = &aliases[1];
        let inner_target = [ascii(r"\??\"), path].concat();
        let outer_target = [ascii(r"\??\"), inner.clone(), vec![SEPARATOR]].concat();
        let rebound = std::cell::Cell::new(false);
        let mapping = |drive: &[u16]| {
            if drive == physical_drive {
                Ok(device.clone())
            } else if drive == outer {
                Ok(outer_target.clone())
            } else if drive == inner && !rebound.get() {
                Ok(inner_target.clone())
            } else {
                Err(CaptureRefusal::MappingChanged)
            }
        };
        let input = [outer.clone(), vec![SEPARATOR]].concat();
        let capture = pin_capture_with(&input, mapping).unwrap();
        assert!(capture.still_bound_with(mapping));
        rebound.set(true);
        assert!(verify_capture(&capture.pinned));
        assert!(!capture.still_bound_with(mapping));
    }

    #[test]
    fn hold_refuses_missing_paths_and_files_and_rechecks_the_issued_directory() {
        let current = std::env::current_dir().unwrap();
        let (held, leaf) = hold(&wide(&current)).unwrap();
        assert!(leaf_still_pinned(&held, &leaf));
        assert!(hold(&wide(&current.join("Cargo.toml"))).is_none());
        assert!(!leaf_still_pinned(
            &held,
            &wide(&current.join("Cargo.toml"))
        ));
        assert!(hold(&wide(&current.join("missing").join("directory"))).is_none());
        assert!(open_root(&leaf, DELETE, SHARE_ALL).is_err());
        assert!(open_root(&leaf, WRITE_DATA, SHARE_ALL).is_ok());
    }

    struct Tree(std::path::PathBuf);

    impl Tree {
        fn new(name: &str) -> Self {
            let root = std::env::temp_dir().join(format!("shared-parents-{name}-{}", std::process::id()));
            std::fs::create_dir_all(root.join("parent")).unwrap();
            Self(root)
        }
    }

    impl Drop for Tree {
        fn drop(&mut self) {
            let _ = crate::faults::remove_fixture_tree(&self.0);
        }
    }

    fn wide(path: &std::path::Path) -> Vec<u16> {
        path.as_os_str().encode_wide().collect()
    }

    fn junction(link: &std::path::Path, target: &std::path::Path) {
        let native = |path: &std::path::Path| path.to_string_lossy().replace('/', r"\");
        let made = std::process::Command::new("cmd.exe").args(["/d", "/c", "mklink", "/J"])
            .arg(native(link)).arg(native(target)).output().unwrap();
        assert!(made.status.success());
    }

    #[test]
    fn shared_parents_refuse_a_parent_renamed_or_replaced_by_a_junction_during_the_request() {
        for replace in [false, true] {
            let tree = Tree::new(if replace { "junction" } else { "rename" });
            let (parent, moved) = (tree.0.join("parent"), tree.0.join("moved"));
            for name in ["first", "second"] {
                std::fs::write(parent.join(name), name).unwrap();
            }
            let mut parents = SharedParents::default();
            let first = parents.pin(&wide(&parent.join("first"))).unwrap();
            assert!(parents.verify());
            crate::faults::move_fixture_entry(&parent, &moved).unwrap();
            if replace {
                junction(&parent, &moved);
            }
            // The next path still walks the directory opened first, never what now has its name.
            let second = parents.pin(&wide(&parent.join("second"))).unwrap();
            assert!(Rc::ptr_eq(&first[first.len() - 2], &second[second.len() - 2]));
            assert!(!parents.verify());
            if replace {
                crate::faults::remove_fixture_directory(&parent).unwrap();
            }
        }
    }

    #[test]
    fn shared_parents_look_again_at_missing_and_redirecting_components() {
        let tree = Tree::new("again");
        let (late, link) = (tree.0.join("late"), tree.0.join("link"));
        let mut parents = SharedParents::default();
        let leaf = |parents: &mut SharedParents, path: &std::path::Path| parents.pin(&wide(path)).unwrap().pop().unwrap().exists;
        assert_eq!(leaf(&mut parents, &late.join("child")), Some(false));
        std::fs::create_dir_all(late.join("child")).unwrap();
        assert_eq!(leaf(&mut parents, &late.join("child")), Some(true));
        junction(&link, &late);
        assert_eq!(leaf(&mut parents, &link.join("child")), None);
        crate::faults::remove_fixture_directory(&link).unwrap();
        std::fs::create_dir_all(link.join("child")).unwrap();
        assert_eq!(leaf(&mut parents, &link.join("child")), Some(true));
        assert!(parents.verify());
    }

    #[test]
    fn a_name_below_a_file_is_missing_in_a_batch_and_refused_elsewhere() {
        let tree = Tree::new("below");
        let file = tree.0.join("file");
        std::fs::write(&file, "x").unwrap();
        let below = wide(&file.join("name").join("deeper"));
        let mut parents = SharedParents::default();
        let facts = parents.pin(&below).unwrap();
        let exists: Vec<_> = facts[facts.len() - 3..].iter().map(|part| part.exists).collect();
        assert_eq!(exists, [Some(true), Some(false), Some(false)]);
        assert!(parents.verify());
        assert!(pin(&below, false).is_none());
        assert!(pin_local(&below, false).is_none());
        assert!(hold(&below).is_none());
        // The file itself and a missing name in a folder stay readable for all.
        assert!(pin(&wide(&file), false).is_some());
        assert!(pin(&wide(&tree.0.join("missing").join("name")), false).is_some());
    }

    #[test]
    fn a_path_longer_than_the_first_buffer_keeps_its_whole_name() {
        let tree = Tree::new("long");
        let root = std::fs::canonicalize(&tree.0).unwrap();
        for length in [500 - wide(&root).len(), 700] {
            // Each side of the first buffer, then well past it.
            for extra in 0..24 {
                let mut path = root.clone();
                let mut left = length + extra;
                while left > 0 {
                    let part = left.min(200);
                    path.push("x".repeat(part));
                    left -= part;
                }
                std::fs::create_dir_all(&path).unwrap();
                let handle = open_root(&wide(&path)[4..], READ_ATTRIBUTES, SHARE_ALL).unwrap();
                assert_eq!(read_facts(handle.raw()).unwrap().canonical, wide(&path));
            }
        }
    }

    #[test]
    fn unc_root_preserves_the_separator_after_the_share() {
        for root in [r"\\server\share", r"\\server\share\"] {
            assert_eq!(components(&ascii(root)), Some(vec![ascii(root)]));
        }
    }

    #[test]
    fn unc_descendants_keep_the_root_separator_and_resolve_relative_child_names() {
        let root = ascii(r"\\server\share\");
        let child = ascii(r"\\server\share\child");
        let descendant = ascii(r"\\server\share\child\file");
        for (input, expected) in [
            (r"\\server\share\child\", vec![root.clone(), child.clone()]),
            (
                r"\\?\UNC\server\share\child\file",
                vec![root, child, descendant],
            ),
        ] {
            let parts = components(&ascii(input)).unwrap();
            assert_eq!(parts, expected);
            assert_eq!(child_name(&parts[0], &parts[1]), ascii("child"));
            if parts.len() == 3 {
                assert_eq!(child_name(&parts[1], &parts[2]), ascii("file"));
            }
        }
    }
}
