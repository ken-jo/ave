//! Bounded, handle-relative scan of the surviving entries under the root and their open-file holders.

use super::format::*;
use super::process::{created_of, image_of, parent_of, snapshot_exe_name};
use super::win32::*;
use super::{DENY_LIMIT, FILE_OUTPUT_LIMIT, EvidenceWriter, HOLDER_OUTPUT_LIMIT, RESULT_LIMIT, Root};
use crate::security::{Descriptor, sid_text};
use crate::windows::{CreateFileW, Handle, READ_ATTRIBUTES, READ_CONTROL, READ_DATA, Raw, SHARE_ALL, SYNCHRONIZE, ascii, c_wide};
use std::collections::VecDeque;
use std::ptr::null_mut;

const SCAN_LIMIT: usize = 128;
const MAX_HOLDERS: usize = 128;
const KIND_MASK: u32 = FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT;

/// Hook points around the live filesystem reads. The probe's hooks do nothing.
pub(crate) trait ProbeHooks {
    fn before_open(&self, path: &str);
    fn before_pin(&self, path: &str);
    fn allow_pin(&self, path: &str) -> bool;
    fn during_holder_query(&self, path: &str);
    fn allow_process_progress(&self) -> bool;
}

pub(crate) struct NoopHooks;

impl ProbeHooks for NoopHooks {
    fn before_open(&self, _path: &str) {}
    fn before_pin(&self, _path: &str) {}
    fn allow_pin(&self, _path: &str) -> bool {
        true
    }
    fn during_holder_query(&self, _path: &str) {}
    fn allow_process_progress(&self) -> bool {
        true
    }
}

/// NtOpenFile relative to a directory handle, opening a final link itself.
fn open_relative(parent: Raw, name: &[u16], access: u32, share: u32) -> Result<Handle, i32> {
    let bytes = u16::try_from(name.len() * 2).map_err(|_| 0xc0000033_u32 as i32)?;
    let unicode = Unicode { len: bytes, capacity: bytes, text: name.as_ptr() };
    let attributes = ObjectAttributes {
        len: size_of::<ObjectAttributes>() as u32,
        root: parent,
        name: &unicode,
        flags: OBJECT_FLAGS,
        security: null_mut(),
        quality: null_mut(),
    };
    let mut status = IoStatus::default();
    let mut raw = null_mut();
    let result = unsafe { NtOpenFile(&mut raw, access | SYNCHRONIZE, &attributes, &mut status, share, OPEN_OPTIONS) };
    if result != 0 {
        return Err(result);
    }
    unsafe { Handle::from_raw(raw) }.map_err(|_| 0xc0000008_u32 as i32)
}

fn query_file(handle: &Handle, buffer: &mut [u8], class: i32) -> i32 {
    let mut status = IoStatus::default();
    unsafe { NtQueryInformationFile(handle.raw(), &mut status, buffer.as_mut_ptr().cast(), buffer.len() as u32, class) }
}

struct BasicInformation {
    attributes: u32,
    created: Option<String>,
    last_write: Option<String>,
}

fn read_i64(bytes: &[u8], offset: usize) -> i64 {
    i64::from_le_bytes(bytes[offset..offset + 8].try_into().unwrap_or_default())
}

fn read_u32(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap_or_default())
}

/// FileBasicInformation.
fn read_basic(handle: &Handle) -> Result<BasicInformation, String> {
    let mut bytes = [0u8; 40];
    let status = query_file(handle, &mut bytes, 4);
    if status != 0 {
        return Err(format!("FileBasicInformation status={status}"));
    }
    Ok(BasicInformation {
        attributes: read_u32(&bytes, 32),
        created: file_time_text(read_i64(&bytes, 0)),
        last_write: file_time_text(read_i64(&bytes, 16)),
    })
}

/// FileInternalInformation is unique on this volume while the original handle is open.
fn read_file_identity(handle: &Handle) -> Option<i64> {
    let mut bytes = [0u8; 8];
    (query_file(handle, &mut bytes, 6) == 0).then(|| i64::from_le_bytes(bytes))
}

struct Child {
    name: Vec<u16>,
    attributes: u32,
}

/// FileDirectoryInformation entries other than `.` and `..`, at most `limit`. The error flag
/// reports a failed query after the entries already read.
fn read_children(handle: &Handle, mut limit: usize) -> (Vec<Child>, bool) {
    let mut buffer = vec![0u64; 16384 / 8];
    let mut children = Vec::new();
    while limit > 0 {
        let mut status = IoStatus::default();
        let result = unsafe {
            NtQueryDirectoryFile(
                handle.raw(),
                null_mut(),
                null_mut(),
                null_mut(),
                &mut status,
                buffer.as_mut_ptr().cast(),
                16384,
                1,
                0,
                null_mut(),
                0,
            )
        };
        if result == NO_MORE_FILES {
            return (children, false);
        }
        if result != 0 {
            return (children, true);
        }
        let bytes = unsafe { std::slice::from_raw_parts(buffer.as_ptr().cast::<u8>(), 16384) };
        let mut offset = 0usize;
        loop {
            let Some(header) = bytes.get(offset..offset + 64) else {
                return (children, true);
            };
            let name_length = read_u32(header, 60) as usize;
            let Some(name) = bytes.get(offset + 64..offset + 64 + name_length) else {
                return (children, true);
            };
            let name: Vec<u16> = name.chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect();
            if name != [46] && name != [46, 46] {
                children.push(Child { name, attributes: read_u32(header, 56) });
                limit -= 1;
                if limit == 0 {
                    return (children, false);
                }
            }
            let advance = read_u32(header, 0) as usize;
            if advance == 0 {
                break;
            }
            offset += advance;
        }
    }
    (children, false)
}

#[derive(Clone)]
struct EntryAcl {
    owner: Option<String>,
    delete_rights: u32,
    omitted: usize,
    deny: Vec<(String, String)>,
}

impl EntryAcl {
    fn deny_json(&self) -> String {
        let rules: Vec<String> = self
            .deny
            .iter()
            .map(|(sid, rights)| format!("{{\"sid\":{},\"rights\":{}}}", json_text(sid), json_text(rights)))
            .collect();
        format!("[{}]", rules.join(","))
    }
}

fn deny_fields(acl: Option<&EntryAcl>) -> (String, String) {
    acl.map_or_else(|| ("null".to_owned(), "null".to_owned()), |acl| (acl.deny_json(), acl.omitted.to_string()))
}

/// The owner, the first deny rules and the delete rights denied by rules that apply to the entry itself.
fn read_entry_acl(handle: &Handle) -> Option<EntryAcl> {
    const INHERIT_ONLY: u8 = 0x08;
    let descriptor = Descriptor::read_owner_dacl(handle.raw())?;
    let mut denies = Vec::new();
    let mut delete_rights = 0u32;
    for ace in descriptor.aces() {
        let ace = ace?;
        // ACCESS_DENIED, ACCESS_DENIED_OBJECT, ACCESS_DENIED_CALLBACK and ACCESS_DENIED_CALLBACK_OBJECT.
        let sid_offset = match ace.kind() {
            1 | 10 => 8,
            6 | 12 => 12 + 16 * ace.object_flags()?.count_ones() as usize,
            _ => continue,
        };
        let mask = ace.mask()?;
        if ace.flags() & INHERIT_ONLY == 0 {
            delete_rights |= mask;
        }
        let sid = String::from_utf16_lossy(&sid_text(ace.sid(sid_offset)?).ok()?);
        denies.push((sid, rights_text(mask)));
    }
    let omitted = denies.len().saturating_sub(DENY_LIMIT);
    denies.truncate(DENY_LIMIT);
    Some(EntryAcl {
        owner: descriptor.owner_text().map(|owner| String::from_utf16_lossy(&owner)),
        delete_rights,
        omitted,
        deny: denies,
    })
}

struct PendingEntry {
    path: String,
    name: Vec<u16>,
    attributes: u32,
    parent: usize,
    parent_acl: Option<EntryAcl>,
    parent_pinned: bool,
}

struct FileEntry {
    path: String,
    parent: usize,
    name: Vec<u16>,
    parent_pinned: bool,
    identity: Option<i64>,
}

struct Scan {
    handles: Vec<Handle>,
    priority: Vec<String>,
    survivors: Vec<String>,
    files: Vec<FileEntry>,
    discovered: usize,
    failed: bool,
    changed: bool,
}

impl Scan {
    fn keep(&mut self, handle: Handle) -> usize {
        self.handles.push(handle);
        self.handles.len() - 1
    }

    fn raw(&self, index: usize) -> Raw {
        self.handles[index].raw()
    }
}

/// The volume root and each ancestor of the root, opened without following links.
fn open_job_parent(root: &[u16], scan: &mut Scan) -> Result<(usize, bool), String> {
    let separator = |unit: &u16| *unit == 92;
    if root.len() < 3 || !(root[0] < 128 && (root[0] as u8).is_ascii_alphabetic() && root[1] == 58 && root[2] == 92) {
        return Err("Expected a local drive path".to_owned());
    }
    let volume = &root[..3];
    let last = root.iter().rposition(separator).unwrap_or(0);
    if root.len() <= 3 {
        return Err("Expected a local drive path".to_owned());
    }
    let parent_path = if last <= 2 { &root[3..3] } else { &root[3..last] };
    let volume_access = if parent_path.is_empty() { READ_ATTRIBUTES | READ_CONTROL } else { READ_ATTRIBUTES };
    // OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS and FILE_FLAG_OPEN_REPARSE_POINT.
    let path = c_wide(&[ascii(r"\\?\"), volume.to_vec()].concat());
    let drive = unsafe {
        Handle::from_raw(CreateFileW(path.as_ptr(), volume_access, SHARE_WITHOUT_DELETE, null_mut(), 3, 0x0220_0000, null_mut()))
    }
    .map_err(|_| format!("CreateFileW could not open job volume {}", String::from_utf16_lossy(volume)))?;
    let mut parent = scan.keep(drive);
    let mut pinned = true;
    if read_basic(&scan.handles[parent])?.attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err("Job volume is a reparse point".to_owned());
    }
    if parent_path.is_empty() {
        return Ok((parent, pinned));
    }
    let ancestors: Vec<&[u16]> = parent_path.split(separator).collect();
    for (index, name) in ancestors.iter().enumerate() {
        let mut access = READ_ATTRIBUTES | READ_DATA;
        if index == ancestors.len() - 1 {
            access |= READ_CONTROL;
        }
        let mut ancestor = open_relative(scan.raw(parent), name, access, SHARE_WITHOUT_DELETE);
        if ancestor.is_err() && access & READ_CONTROL != 0 {
            ancestor = open_relative(scan.raw(parent), name, READ_ATTRIBUTES | READ_DATA, SHARE_WITHOUT_DELETE);
        }
        if ancestor.is_err() {
            pinned = false;
            ancestor = open_relative(scan.raw(parent), name, READ_ATTRIBUTES, SHARE_ALL);
        }
        let ancestor = ancestor.map_err(|status| {
            format!("NtOpenFile job ancestor {} status={status}", String::from_utf16_lossy(name))
        })?;
        parent = scan.keep(ancestor);
        if read_basic(&scan.handles[parent])?.attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(format!("Job ancestor {} is a reparse point", String::from_utf16_lossy(name)));
        }
    }
    Ok((parent, pinned))
}

fn join_path(parent: &str, name: &str) -> String {
    if parent.ends_with(['\\', '/', ':']) { format!("{parent}{name}") } else { format!("{parent}\\{name}") }
}

/// Breadth-first scan of at most 128 discovered entries, each opened relative to its parent handle.
fn find_surviving_entries<H: ProbeHooks>(root: &Root, root_text: &[u16], scan: &mut Scan, hooks: &H) -> Result<(), String> {
    let (parent, parent_pinned) = open_job_parent(root_text, scan)?;
    let name_start = root_text.iter().rposition(|unit| *unit == 92).map_or(0, |index| index + 1);
    let parent_acl = read_entry_acl(&scan.handles[parent]);
    if parent_acl.is_none() {
        scan.failed = true;
    }
    let mut queue = VecDeque::from([PendingEntry {
        path: root.text.clone(),
        name: root_text[name_start..].to_vec(),
        attributes: FILE_ATTRIBUTE_DIRECTORY,
        parent,
        parent_acl,
        parent_pinned,
    }]);
    while let Some(next) = queue.pop_front() {
        let is_root = next.path == root.text;
        let expected_kind = next.attributes & KIND_MASK;
        let mut can_list = expected_kind == FILE_ATTRIBUTE_DIRECTORY && scan.discovered < SCAN_LIMIT;
        let access = READ_ATTRIBUTES | READ_CONTROL;
        hooks.before_open(&next.path);
        let parent = scan.raw(next.parent);
        let mut handle = if can_list {
            open_relative(parent, &next.name, access | READ_DATA, SHARE_WITHOUT_DELETE).ok()
        } else {
            None
        };
        let is_file = expected_kind == 0;
        if handle.is_none() {
            if can_list {
                scan.failed = true;
            }
            can_list = false;
            handle = open_relative(parent, &next.name, access, SHARE_ALL).ok();
        }
        if handle.is_none() {
            handle = open_relative(parent, &next.name, READ_ATTRIBUTES, SHARE_ALL).ok();
        }
        let Some(handle) = handle else {
            scan.failed = true;
            continue;
        };
        let index = scan.keep(handle);
        let basic = read_basic(&scan.handles[index])?;
        let attributes = basic.attributes;
        if attributes & KIND_MASK != expected_kind {
            scan.changed = true;
            scan.failed = true;
            continue;
        }
        let acl = read_entry_acl(&scan.handles[index]);
        if acl.is_none() {
            scan.failed = true;
        }
        let (deny, deny_omitted) = deny_fields(acl.as_ref());
        let (parent_deny, parent_deny_omitted) = deny_fields(next.parent_acl.as_ref());
        let entry = format!(
            "{{\"kind\":\"candidate\",\"path\":{},\"attributes\":{},\"created\":{},\"lastWrite\":{},\"owner\":{},\
             \"deny\":{deny},\"denyOmitted\":{deny_omitted},\"parentDeny\":{parent_deny},\"parentDenyOmitted\":{parent_deny_omitted}}}",
            json_text(&next.path),
            json_text(&attributes_text(attributes)),
            json_optional(basic.created.as_deref()),
            json_optional(basic.last_write.as_deref()),
            json_optional(acl.as_ref().and_then(|acl| acl.owner.as_deref())),
        );
        let priority = is_root
            || acl.is_none()
            || attributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_READONLY) != 0
            || acl.as_ref().is_some_and(|acl| acl.delete_rights & RIGHT_DELETE != 0)
            || next.parent_acl.as_ref().is_some_and(|acl| acl.delete_rights & RIGHT_DELETE_CHILD != 0);
        if priority {
            scan.priority.push(entry);
        } else {
            scan.survivors.push(entry);
        }
        if is_file {
            let identity = read_file_identity(&scan.handles[index]);
            if identity.is_none() {
                scan.failed = true;
            }
            scan.files.push(FileEntry {
                path: next.path.clone(),
                parent: next.parent,
                name: next.name.clone(),
                parent_pinned: next.parent_pinned && identity.is_some(),
                identity,
            });
        }
        if can_list {
            let (children, failed) = read_children(&scan.handles[index], SCAN_LIMIT - scan.discovered);
            for child in children {
                if scan.discovered >= SCAN_LIMIT {
                    break;
                }
                queue.push_back(PendingEntry {
                    path: join_path(&next.path, &String::from_utf16_lossy(&child.name)),
                    name: child.name,
                    attributes: child.attributes,
                    parent: index,
                    parent_acl: acl.clone(),
                    parent_pinned: next.parent_pinned,
                });
                scan.discovered += 1;
            }
            if failed {
                scan.failed = true;
            }
        }
    }
    Ok(())
}

enum HolderOutput {
    Holder(String),
    Failure { line: String, limited: bool },
}

fn holder_failure(path: &str, operation: &str) -> HolderOutput {
    HolderOutput::Failure {
        line: format!("{{\"kind\":\"holderFailure\",\"path\":{},\"operation\":{}}}", json_text(path), json_text(operation)),
        limited: false,
    }
}

/// The handle still names a regular file with the identity the scan recorded.
fn test_file_identity(file: &FileEntry, handle: Option<&Handle>) -> Result<bool, ()> {
    let Some(handle) = handle else {
        return Ok(false);
    };
    let kind = read_basic(handle).map_err(|_| ())?.attributes & KIND_MASK;
    Ok(kind == 0 && read_file_identity(handle).ok_or(())? == file.identity.ok_or(())?)
}

fn holder_record(path: &str, pid: usize) -> String {
    let (mut parent, mut image, mut created) = (None, None, None);
    if let Ok(process) = unsafe { Handle::from_raw(crate::windows::OpenProcess(QUERY_LIMITED, 0, pid as u32)) } {
        created = created_of(&process);
        if created.is_some() {
            image = limit_process_path(image_of(&process).as_deref());
            parent = parent_of(&process);
        }
    }
    let image = image.or_else(|| snapshot_exe_name(pid as u32));
    let app = image.as_deref().map(file_name);
    format!(
        "{{\"kind\":\"holder\",\"path\":{},\"pid\":{pid},\"unresolvedParentPid\":{},\"image\":{},\"created\":{},\"app\":{},\"service\":null}}",
        json_text(path),
        parent.map_or_else(|| "null".to_owned(), |parent| parent.to_string()),
        json_optional(image.as_deref()),
        json_optional(created.as_deref()),
        json_optional(app),
    )
}

/// FileProcessIdsUsingFileInformation: a count followed by aligned ULONG_PTR PIDs.
fn read_file_holders(handle: &Handle, path: &str) -> Result<Vec<HolderOutput>, ()> {
    let mut info = vec![0usize; MAX_HOLDERS + 1];
    let bytes = info.len() * size_of::<usize>();
    let mut status = IoStatus::default();
    let result =
        unsafe { NtQueryInformationFile(handle.raw(), &mut status, info.as_mut_ptr().cast(), bytes as u32, 47) };
    let count = (info[0] & 0xffff_ffff) as usize;
    if result != 0 || count > MAX_HOLDERS {
        let limited = count > MAX_HOLDERS;
        return Ok(vec![HolderOutput::Failure {
            line: format!(
                "{{\"kind\":\"handleQuery\",\"path\":{},\"status\":{result},\"limited\":{limited}}}",
                json_text(path)
            ),
            limited,
        }]);
    }
    let current = unsafe { GetCurrentProcessId() } as usize;
    let mut rows = Vec::new();
    for &pid in &info[1..=count] {
        if pid == current {
            continue;
        }
        if pid == 0 || pid > i32::MAX as usize {
            return Err(());
        }
        rows.push(HolderOutput::Holder(holder_record(path, pid)));
    }
    Ok(rows)
}

fn read_verified_holders<H: ProbeHooks>(file: &FileEntry, scan: &Scan, hooks: &H) -> Vec<HolderOutput> {
    if !file.parent_pinned {
        return vec![holder_failure(&file.path, "unverified-path")];
    }
    hooks.before_pin(&file.path);
    // Data access makes the handle participate in delete sharing.
    let pin = if hooks.allow_pin(&file.path) {
        open_relative(scan.raw(file.parent), &file.name, READ_DATA | READ_ATTRIBUTES, SHARE_WITHOUT_DELETE).ok()
    } else {
        None
    };
    let result = (|| {
        if !test_file_identity(file, pin.as_ref())? {
            return Ok(vec![holder_failure(&file.path, "unverified-path")]);
        }
        let Some(handle) = pin.as_ref() else {
            return Err(());
        };
        hooks.during_holder_query(&file.path);
        let rows = read_file_holders(handle, &file.path)?;
        if !test_file_identity(file, pin.as_ref())? {
            return Ok(vec![holder_failure(&file.path, "unverified-path")]);
        }
        Ok(rows)
    })();
    result.unwrap_or_else(|()| vec![holder_failure(&file.path, "query")])
}

/// The full report's file and holder phases, written before the process scan.
pub(crate) fn report_files_and_holders<H: ProbeHooks>(root: &Root, hooks: &H, writer: &mut EvidenceWriter) {
    let root_text: Vec<u16> = root.text.encode_utf16().map(|unit| if unit == 47 { 92 } else { unit }).collect();
    let mut scan = Scan {
        handles: Vec::new(),
        priority: Vec::new(),
        survivors: Vec::new(),
        files: Vec::new(),
        discovered: 0,
        failed: false,
        changed: false,
    };
    let mut reason = None;
    if let Err(message) = find_surviving_entries(root, &root_text, &mut scan, hooks) {
        scan.failed = true;
        reason = Some(message);
    }
    let total = scan.priority.len() + scan.survivors.len();
    let entries: Vec<&String> = scan.priority.iter().chain(&scan.survivors).take(RESULT_LIMIT).collect();
    let mut file_limited = total > RESULT_LIMIT || scan.discovered >= SCAN_LIMIT;
    for entry in &entries {
        if !writer.write(entry, FILE_OUTPUT_LIMIT) {
            file_limited = true;
        }
    }
    writer.write(
        &format!(
            "{{\"kind\":\"files\",\"failed\":{},\"changed\":{},\"limited\":{file_limited},\"empty\":{},\"reason\":{}}}",
            scan.failed,
            scan.changed,
            entries.is_empty(),
            json_optional(reason.as_deref()),
        ),
        FILE_OUTPUT_LIMIT + 256,
    );

    // A holder lookup costs about 15 ms per file, so look up only as many files as the report lists.
    let lookup_limited = scan.files.len() > RESULT_LIMIT;
    let (mut record_limited, mut byte_limited) = (false, false);
    let mut failures = Vec::new();
    for file in scan.files.iter().take(RESULT_LIMIT) {
        for output in read_verified_holders(file, &scan, hooks) {
            match output {
                HolderOutput::Holder(line) => {
                    if !writer.write(&line, HOLDER_OUTPUT_LIMIT) {
                        byte_limited = true;
                    }
                }
                HolderOutput::Failure { line, limited } => {
                    record_limited |= limited;
                    failures.push(line);
                }
            }
        }
    }
    for line in &failures {
        if !writer.write(line, HOLDER_OUTPUT_LIMIT) {
            byte_limited = true;
        }
    }
    drop(scan);
    writer.write(
        &format!(
            "{{\"kind\":\"holders\",\"limited\":{},\"failed\":false,\"recordLimited\":{record_limited},\
             \"byteLimited\":{byte_limited},\"lookupLimited\":{lookup_limited}}}",
            record_limited || byte_limited,
        ),
        HOLDER_OUTPUT_LIMIT + 256,
    );
}
