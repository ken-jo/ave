use super::handles::*;
use crate::{
    directory::{discard_home_entry, move_home_entry},
    windows::*,
};

pub(super) const REPAIR_MARKER: &str = ".ave-repair-created";
pub(super) const NOTICE_MARKER: &str = ".ave-repair-notice-pending";
const MARKER_BYTES: &[u8] = b"ave-home-boundary-v1";
const COPY_EXCLUSIONS: [&str; 5] = [
    REPAIR_MARKER,
    NOTICE_MARKER,
    ".ave-config-migrated",
    ".ave-trust-manifest.json",
    ".ave-config-sources.json",
];

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Fault {
    None,
    RootReopen,
    RootWrite,
    UnlandedRootWrite,
    LiveMoved,
    LiveCreated,
    RepairMarked,
    CopyWritten,
    CopyFlushed,
    NoticeMarked,
    CompleteMoved,
    Deleting,
    BeforeReply,
    RepairBudget,
    StaleBudget,
}

impl Fault {
    pub fn stop(self, point: Self) {
        if self == point {
            std::process::exit(86);
        }
    }
}

#[link(name = "ole32")]
unsafe extern "system" {
    fn CoCreateGuid(guid: *mut Guid) -> i32;
}

pub(super) fn unique_suffix() -> Result<String> {
    let mut guid = Guid(0, 0, 0, [0; 8]);
    let status = unsafe { CoCreateGuid(&mut guid) };
    if status < 0 {
        return Err("Repair identifier could not be generated".into());
    }
    Ok(format!(
        "{:08x}{:04x}{:04x}{}",
        guid.0,
        guid.1,
        guid.2,
        hex(guid.3)
    ))
}

pub(super) fn move_entry(entry: &Handle, parent: &Handle, name: &[u16]) -> Result<()> {
    move_home_entry(entry, parent, name).map_err(Error::nt("Repair rename failed"))
}

pub(super) fn open(
    creation: &Creation,
    parent: &Handle,
    leaf: &[u16],
    disposition: u32,
    directory: bool,
    no_reparse: bool,
    boundary: bool,
) -> Result<Option<Handle>> {
    let options = HomeOpen {
        access: MUTABLE,
        share: PINNED_SHARE,
        disposition,
        directory,
        no_reparse,
    };
    creation.relative(
        &options,
        parent,
        leaf,
        boundary,
        "Directory permission handle could not be opened",
    )
}

pub(super) fn has_marker(creation: &Creation, directory: &Handle, name: &str) -> Result<bool> {
    Ok(verified_marker(creation, directory, name)?.is_some())
}

pub(super) fn verified_marker(
    creation: &Creation,
    directory: &Handle,
    name: &str,
) -> Result<Option<Handle>> {
    let Some(marker) = open(creation, directory, &ascii(name), OPEN, false, true, false)? else {
        return Ok(None);
    };
    Ok(marker_matches(&marker)?.then_some(marker))
}

pub(super) fn marker_matches(marker: &Handle) -> Result<bool> {
    if attributes(marker)? & (REPARSE | DIRECTORY) != 0 {
        return Ok(false);
    }
    if size(marker.raw()).map_err(Error::system("Repair marker size could not be read"))?
        != MARKER_BYTES.len() as i64
    {
        return Ok(false);
    }
    let mut bytes = [0; MARKER_BYTES.len()];
    let mut remaining = &mut bytes[..];
    while !remaining.is_empty() {
        let count = read(marker.raw(), remaining)
            .map_err(Error::system("Repair marker could not be read"))?;
        if count == 0 {
            return Ok(false);
        }
        remaining = &mut remaining[count..];
    }
    Ok(bytes == MARKER_BYTES)
}

pub(super) fn ensure_marker(creation: &Creation, directory: &Handle, name: &str) -> Result<()> {
    if has_marker(creation, directory, name)? {
        return Ok(());
    }
    let staged = ascii(&format!(".{name}.migration-{}", unique_suffix()?));
    let marker = open(creation, directory, &staged, CREATE, false, true, false)?
        .ok_or("Repair marker could not be created")?;
    write_all(marker.raw(), MARKER_BYTES)
        .map_err(Error::system("Repair marker could not be written"))?;
    flush(marker.raw()).map_err(Error::system("Repair marker could not be flushed"))?;
    move_entry(&marker, directory, &ascii(name))
}

struct CopyFrame<'a> {
    source: Object<'a>,
    destination: Object<'a>,
    entries: std::vec::IntoIter<Vec<u16>>,
}

enum Object<'a> {
    Borrowed(&'a Handle),
    Held(Handle),
}

impl Object<'_> {
    fn handle(&self) -> &Handle {
        match self {
            Self::Borrowed(handle) => handle,
            Self::Held(handle) => handle,
        }
    }
}

pub(super) fn copy_tree(
    creation: &Creation,
    source: &Handle,
    destination: &Handle,
    fault: Fault,
) -> Result<u64> {
    let mut stack = vec![CopyFrame {
        source: Object::Borrowed(source),
        destination: Object::Borrowed(destination),
        entries: entries(source)?.into_iter(),
    }];
    let mut skipped = 0;
    let mut buffer = vec![0u8; 81920];
    while let Some(frame) = stack.last_mut() {
        let Some(name) = frame.entries.next() else {
            stack.pop();
            continue;
        };
        if COPY_EXCLUSIONS
            .iter()
            .any(|expected| named(&name, expected))
        {
            continue;
        }
        let child = open(
            creation,
            frame.source.handle(),
            &name,
            OPEN,
            false,
            false,
            false,
        )?
        .ok_or("Repair entry disappeared during copy")?;
        let tag = attributes(&child)?;
        if tag & REPARSE != 0 {
            skipped += 1;
            continue;
        }
        let directory = tag & DIRECTORY != 0;
        let copy = open(
            creation,
            frame.destination.handle(),
            &name,
            CREATE,
            directory,
            true,
            false,
        )?
        .ok_or("Repair copy could not be created")?;
        if directory {
            let entries = entries(&child)?.into_iter();
            stack.push(CopyFrame {
                source: Object::Held(child),
                destination: Object::Held(copy),
                entries,
            });
        } else {
            loop {
                let count = read(child.raw(), &mut buffer)
                    .map_err(Error::system("Repair source could not be read"))?;
                if count == 0 {
                    break;
                }
                write_all(copy.raw(), &buffer[..count])
                    .map_err(Error::system("Repair copy could not be written"))?;
                fault.stop(Fault::CopyWritten);
            }
            flush(copy.raw()).map_err(Error::system("Repair copy could not be flushed"))?;
            fault.stop(Fault::CopyFlushed);
        }
    }
    Ok(skipped)
}

struct DeleteFrame<'a> {
    entry: Object<'a>,
    names: std::vec::IntoIter<Vec<u16>>,
}

impl<'a> DeleteFrame<'a> {
    fn new(entry: Object<'a>) -> Result<Self> {
        let handle = entry.handle();
        let names = if attributes(handle)? & (DIRECTORY | REPARSE) == DIRECTORY {
            entries(handle)?
        } else {
            vec![]
        };
        Ok(Self {
            entry,
            names: names.into_iter(),
        })
    }
}

pub(super) fn delete_tree(creation: &Creation, handle: &Handle, fault: Fault) -> Result<bool> {
    let mut stack = vec![DeleteFrame::new(Object::Borrowed(handle))?];
    while let Some(frame) = stack.last_mut() {
        if let Some(name) = frame.names.next() {
            let child = open(
                creation,
                frame.entry.handle(),
                &name,
                OPEN,
                false,
                false,
                false,
            )?
            .ok_or("Repair entry disappeared during deletion")?;
            stack.push(DeleteFrame::new(Object::Held(child))?);
        } else {
            let deleted = discard_home_entry(frame.entry.handle());
            fault.stop(Fault::Deleting);
            stack.pop();
            // As in the original cleanup, only the outer directory's disposition
            // is returned. An undeleted child can cause that disposition to fail.
            if stack.is_empty() {
                return Ok(deleted);
            }
        }
    }
    unreachable!("the root frame returns its disposition")
}

pub(super) struct Warning {
    pub prefix: &'static str,
    pub name: String,
    pub error: Option<String>,
}

pub(super) fn cleanup(
    creation: &Creation,
    handle: &Handle,
    name: String,
    fault: Fault,
) -> Option<Warning> {
    let (prefix, error) = match delete_tree(creation, handle, fault) {
        Ok(true) => return None,
        Ok(false) => ("Aside retained without changing attributes: ", None),
        Err(error) => ("Aside cleanup failed: ", Some(error.to_string())),
    };
    Some(Warning {
        prefix,
        name,
        error,
    })
}
