use crate::windows::*;
use std::ptr::null_mut;

const SEPARATOR: u16 = b'\\' as u16;
const MOUNT_POINT: u32 = 0xa0000003;
const SYMLINK: u32 = 0xa000000c;

#[derive(Default)]
pub struct Facts {
    pub exists: Option<bool>,
    pub canonical: Vec<u16>,
    pub id: FileId,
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

pub(crate) fn read_facts(handle: Raw) -> Result<Facts, u32> {
    let tag = tag(handle)?;
    let id = file_id(handle)?;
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

    let length = unsafe { GetFinalPathNameByHandleW(handle, null_mut(), 0, 0) };
    if length == 0 || length > 32768 {
        return Err(last_error());
    }
    let mut canonical = vec![0; length as usize + 1];
    let written = unsafe {
        GetFinalPathNameByHandleW(handle, canonical.as_mut_ptr(), canonical.len() as u32, 0)
    } as usize;
    if written == 0 || written >= canonical.len() {
        return Err(last_error());
    }
    canonical.truncate(written);
    Ok(Facts {
        exists: Some(true),
        canonical,
        id,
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
    pinned
        .handles
        .iter()
        .zip(&pinned.facts)
        .all(|(handle, previous)| {
            read_facts(handle.raw()).is_ok_and(|current| {
                current.id == previous.id
                    && current.tag == previous.tag
                    && current.canonical == previous.canonical
            })
        })
}

pub fn redirects(tag: Tag) -> bool {
    tag.attributes & REPARSE != 0 && (tag.reparse == 0 || tag.reparse & 0x20000000 != 0)
}

pub fn pin(input: &[u16], content: bool) -> Option<PinnedPath> {
    let components = components(input)?;
    pin_components(&components, content, false, open_root)
}

pub fn pin_local(input: &[u16], content: bool) -> Option<PinnedPath> {
    pin_local_with(input, content, dos_device_mapping, open_volume_root)
}

pub struct HeldReadPath {
    pub pinned: PinnedPath,
    pub names: Vec<Vec<u16>>,
    pub device: Vec<u16>,
    pub volume: Vec<u16>,
    content: bool,
}

fn exact_dos_components(input: &[u16]) -> Option<Vec<Vec<u16>>> {
    if !matches!(input, [65..=90 | 97..=122, 58, SEPARATOR, ..])
        || input.len() >= 32768
    {
        return None;
    }
    if input.len() > 3 && input[3..].split(|unit| *unit == SEPARATOR).any(|name| {
        name.is_empty()
            || matches!(name.last(), Some(32 | 46))
            || name.iter().any(|unit| matches!(unit, 0..=31 | 34 | 42 | 47 | 58 | 60 | 62 | 63 | 124))
    }) {
        return None;
    }
    let names = components(input)?;
    ordinal_path_eq(names.last()?, input).then_some(names)
}

fn hold_read_components(
    names: &[Vec<u16>],
    device: &[u16],
    volume: &[u16],
    content: bool,
) -> Option<PinnedPath> {
    let root = names.first()?;
    let drive = &root[..2];
    // The caller's drive and the system drive must refer to the same volume root.
    let system_root = [ascii(r"\\?\GLOBALROOT\GLOBAL??\"), root.clone()].concat();
    let system = open_volume_root(&system_root, READ_ATTRIBUTES, SHARE_ALL).ok()?;
    let system_id = file_id(system.raw()).ok()?;
    if !volume_root_matches(system.raw(), device) {
        return None;
    }
    let caller = open_root(root, READ_ATTRIBUTES, SHARE_ALL).ok()?;
    if file_id(caller.raw()).ok()? != system_id || !volume_root_matches(caller.raw(), device) {
        return None;
    }
    let pinned = pin_components(names, content, false, |_, access, share| {
        let handle = open_volume_root(volume, access, share)?;
        if file_id(handle.raw())? != system_id || !volume_root_matches(handle.raw(), device) {
            return Err(21);
        }
        Ok(handle)
    })?;
    if dos_device_mapping(drive).ok()? != device || !verify_held_read_names(&pinned, names, device, volume) {
        return None;
    }
    let leaf = pinned.facts.last()?;
    if content && (leaf.exists != Some(true) || leaf.tag.attributes & DIRECTORY != 0) {
        return None;
    }
    Some(pinned)
}

fn verify_held_read_names(
    pinned: &PinnedPath,
    names: &[Vec<u16>],
    device: &[u16],
    volume: &[u16],
) -> bool {
    // A non-redirection reparse tag is insufficient for a reviewed launch too.
    let Some(root) = pinned.facts.first() else {
        return false;
    };
    pinned.facts.len() == names.len()
        && !root.id.bytes.iter().all(|byte| *byte == 0)
        && pinned.handles.iter().zip(&pinned.facts).zip(names).all(|((handle, issued), name)| {
            let suffix = &name[3..];
            let expected_guid = [volume, suffix].concat();
            let expected_native = [device, &[SEPARATOR], suffix].concat();
            tag(handle.raw()) == Ok(issued.tag)
                && file_id(handle.raw()) == Ok(issued.id)
                && issued.tag.attributes & REPARSE == 0
                && issued.id.volume == root.id.volume
                && issued.id.bytes.iter().any(|byte| *byte != 0)
                && final_path(handle.raw(), 1).is_some_and(|path| ordinal_path_eq(&path, &expected_guid))
                && final_path(handle.raw(), 2).is_some_and(|path| ordinal_path_eq(&path, &expected_native))
        })
        && pinned.facts[pinned.handles.len()..].iter().all(|fact| fact.exists == Some(false))
}

impl HeldReadPath {
    pub fn recheck(&self) -> bool {
        verify_held_read_names(&self.pinned, &self.names, &self.device, &self.volume)
            && hold_read_components(&self.names, &self.device, &self.volume, self.content)
                .is_some_and(|fresh| {
                    self.pinned.facts.iter().zip(fresh.facts).all(|(before, after)| {
                        before.id == after.id && before.exists == after.exists && before.tag == after.tag
                    })
                })
    }
}

/// Open a fixed-volume spelling with anchored, read-shared handles. A vacant suffix
/// is an observation only. The caller still needs to prove its namespace cannot change.
pub fn hold_read_path(input: &[u16], content: bool) -> Option<HeldReadPath> {
    let names = exact_dos_components(input)?;
    let root = names.first()?;
    if unsafe { GetDriveTypeW(c_wide(root).as_ptr()) } != 3 {
        return None;
    }
    let device = dos_device_mapping(&root[..2]).ok()?;
    let suffix = device.strip_prefix(ascii(r"\Device\HarddiskVolume").as_slice())?;
    if suffix.is_empty() || !suffix.iter().all(|unit| matches!(unit, 48..=57)) {
        return None;
    }
    let volume = volume_guid(&device)?;
    let pinned = hold_read_components(&names, &device, &volume, content)?;
    Some(HeldReadPath { pinned, names, device, volume, content })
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
    let pinned = pin_components(&components, content, false, |_, access, share| {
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
    let pinned = pin_components(&components, false, true, open_root)?;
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
    for (index, component) in components.iter().enumerate() {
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
                pinned.handles.last()?.raw(),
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
        let mut facts = read_facts(handle.raw()).ok()?;
        facts.target = reparse_target(handle.raw(), facts.tag.reparse)?;
        blocked = redirects(facts.tag);
        if !blocked && !last && facts.tag.attributes & DIRECTORY == 0 {
            return None;
        }
        pinned.handles.push(handle);
        pinned.facts.push(facts);
    }
    verify(&pinned).then_some(pinned)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::windows::ffi::OsStrExt;

    #[test]
    fn held_read_keeps_the_file_and_records_a_vacant_suffix() {
        let base = std::env::temp_dir().join(format!("ave-held-read-{}", std::process::id()));
        std::fs::create_dir(&base).unwrap();
        let image = base.join("reviewed.exe");
        std::fs::write(&image, b"reviewed bytes").unwrap();
        let wide = |path: &std::path::Path| path.as_os_str().encode_wide().collect::<Vec<_>>();
        let file = hold_read_path(&wide(&image), true).unwrap();
        assert!(file.recheck());
        let handle = file.pinned.handles.last().unwrap().raw();
        let mut bytes = [0; 14];
        read_exact(handle, &mut bytes).unwrap();
        assert_eq!(&bytes, b"reviewed bytes");
        assert!(std::fs::write(&image, b"changed bytes").is_err());
        assert!(std::fs::rename(&image, base.join("replaced.exe")).is_err());

        let vacant = base.join("missing").join("reviewed.exe");
        let absent = hold_read_path(&wide(&vacant), false).unwrap();
        assert_eq!(absent.pinned.facts.last().unwrap().exists, Some(false));
        assert_eq!(absent.pinned.facts.len() - absent.pinned.handles.len(), 2);
        assert!(absent.recheck());
        assert!(hold_read_path(&wide(&vacant), true).is_none());
        std::fs::create_dir(base.join("missing")).unwrap();
        assert!(!absent.recheck());
        drop(absent);
        drop(file);
        std::fs::remove_dir(base.join("missing")).unwrap();
        std::fs::remove_file(image).unwrap();
        std::fs::remove_dir(base).unwrap();
    }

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
    fn hold_refuses_missing_paths_and_files_and_rechecks_the_issued_directory() {
        let current = std::env::current_dir().unwrap();
        let wide = |path: &std::path::Path| path.as_os_str().encode_wide().collect::<Vec<_>>();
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
