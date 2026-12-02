use crate::facts::{MAX_REPLY, facts_json, held_read_descriptor_json, json};
use crate::hold::process_creation_time;
use crate::pin::{HeldReadPath, hold_read_path, read_facts};
use crate::security::Descriptor;
use crate::windows::*;
use std::fmt::Write;
use std::ptr::{null, null_mut};

const MAX_REQUEST: usize = 1024 * 1024;
const MAX_PATHS: usize = 64;
const MAX_FILE_BYTES: i64 = 1024 * 1024 * 1024;
const GLOBAL_ROOT: &str = r"\\.\GLOBALROOT";
const SYSTEM_DOS_MAP: &str = r"\\?\GLOBALROOT\GLOBAL??\";
const MACHINE_PROGRAM_FILES: Guid = Guid(
    0x905e63b6,
    0xc1bf,
    0x494e,
    [0xb2, 0x9c, 0x65, 0xb7, 0x32, 0xd3, 0xd2, 0x1a],
);

#[link(name = "bcrypt")]
unsafe extern "system" {
    fn BCryptOpenAlgorithmProvider(
        algorithm: *mut Raw,
        name: *const u16,
        implementation: *const u16,
        flags: u32,
    ) -> i32;
    fn BCryptCloseAlgorithmProvider(algorithm: Raw, flags: u32) -> i32;
    fn BCryptCreateHash(
        algorithm: Raw,
        hash: *mut Raw,
        object: Raw,
        object_size: u32,
        secret: Raw,
        secret_size: u32,
        flags: u32,
    ) -> i32;
    fn BCryptDestroyHash(hash: Raw) -> i32;
    fn BCryptHashData(hash: Raw, input: *const u8, length: u32, flags: u32) -> i32;
    fn BCryptFinishHash(hash: Raw, digest: *mut u8, length: u32, flags: u32) -> i32;
}

struct Algorithm(Raw);

impl Drop for Algorithm {
    fn drop(&mut self) {
        unsafe { BCryptCloseAlgorithmProvider(self.0, 0) };
    }
}

struct Hash(Raw);

impl Drop for Hash {
    fn drop(&mut self) {
        unsafe { BCryptDestroyHash(self.0) };
    }
}

fn sha256(handle: Raw, budget: &mut i64) -> Option<String> {
    let mut algorithm = null_mut();
    if unsafe {
        BCryptOpenAlgorithmProvider(&mut algorithm, c_wide(&ascii("SHA256")).as_ptr(), null(), 0)
    } != 0
    {
        return None;
    }
    let algorithm = Algorithm(algorithm);
    let mut hash = null_mut();
    if unsafe { BCryptCreateHash(algorithm.0, &mut hash, null_mut(), 0, null_mut(), 0, 0) } != 0 {
        return None;
    }
    let hash = Hash(hash);
    let mut remaining = size(handle).ok()?;
    if !(0..=*budget).contains(&remaining)
        || unsafe { SetFilePointerEx(handle, 0, null_mut(), 0) } == 0
    {
        return None;
    }
    *budget -= remaining;
    let mut buffer = vec![0; 128 * 1024];
    while remaining != 0 {
        let count = remaining.min(buffer.len() as i64) as usize;
        read_exact(handle, &mut buffer[..count]).ok()?;
        if unsafe { BCryptHashData(hash.0, buffer.as_ptr(), count as u32, 0) } != 0 {
            return None;
        }
        remaining -= count as i64;
    }
    let mut digest = [0; 32];
    (read(handle, &mut [0]) == Ok(0)
        && unsafe { BCryptFinishHash(hash.0, digest.as_mut_ptr(), digest.len() as u32, 0) } == 0)
        .then(|| hex(digest))
}

struct Request {
    nonce: [u8; 16],
    paths: Vec<Operand>,
}

struct Operand {
    path: Vec<u16>,
    content: bool,
}

fn decode_request(mut body: &[u8]) -> Option<Request> {
    let nonce = body.split_off(..16)?.try_into().ok()?;
    let count = u32::from_le_bytes(body.split_off(..4)?.try_into().ok()?) as usize;
    if !(3..=MAX_PATHS).contains(&count) {
        return None;
    }
    let mut paths = Vec::with_capacity(count);
    for _ in 0..count {
        let flag = *body.split_off(..1)?.first()?;
        if flag > 1 {
            return None;
        }
        let size = u32::from_le_bytes(body.split_off(..4)?.try_into().ok()?) as usize;
        let path: Vec<_> = std::str::from_utf8(body.split_off(..size)?)
            .ok()?
            .encode_utf16()
            .collect();
        if !(3..32768).contains(&path.len()) || path.contains(&0) {
            return None;
        }
        paths.push(Operand {
            path,
            content: flag == 1,
        });
    }
    if !body.is_empty() || paths[0].content || !paths[1].content || paths[2].content {
        return None;
    }
    Some(Request { nonce, paths })
}

fn boot_drive() -> Option<Vec<u16>> {
    let mut directory = vec![0; 32768];
    let count =
        unsafe { GetSystemWindowsDirectoryW(directory.as_mut_ptr(), directory.len() as u32) }
            as usize;
    if !(4..directory.len()).contains(&count) {
        return None;
    }
    directory.truncate(count);
    if !matches!(directory.as_slice(), [65..=90 | 97..=122, 58, 92, ..]) {
        return None;
    }
    let identify = |name: &[u16]| {
        let held = open_volume_root(name, READ_ATTRIBUTES, SHARE_ALL).ok()?;
        let attributes = tag(held.raw()).ok()?.attributes;
        (attributes & (REPARSE | DIRECTORY) == DIRECTORY).then_some(file_id(held.raw()).ok()?)
    };
    let system = [ascii(SYSTEM_DOS_MAP), directory.clone()].concat();
    let caller = [ascii(r"\\?\"), directory.clone()].concat();
    let boot = identify(&ascii(r"\\?\GLOBALROOT\SystemRoot"))?;
    (identify(&system)? == boot && identify(&caller)? == boot).then(|| directory[..3].to_vec())
}

fn is_descendant(root: &[u16], path: &[u16]) -> bool {
    path.get(root.len()) == Some(&92) && ordinal_path_eq(root, &path[..root.len()])
}

struct Lease {
    install_root: Vec<u16>,
    image_token: Vec<u16>,
    paths: Vec<(HeldReadPath, bool)>,
}

fn prepare(request: &Request) -> Option<Lease> {
    let host = &request.paths[0].path;
    let image = &request.paths[1].path;
    let install = &host[..host.iter().rposition(|unit| *unit == 92)?];
    let program_files = crate::known_folder(&MACHINE_PROGRAM_FILES)?;
    let boot = boot_drive()?;
    let extension = image.get(image.len().checked_sub(4)?..)?;
    if !is_descendant(&program_files, install)
        || !is_descendant(install, image)
        || !ordinal_path_eq(image.get(..3)?, &boot)
        || !(ordinal_path_eq(extension, &ascii(".exe"))
            || ordinal_path_eq(extension, &ascii(".com")))
    {
        return None;
    }
    let lease = hold_request(request, install)?;
    verify_install_image(&lease)?;
    Some(lease)
}

fn hold_request(request: &Request, install: &[u16]) -> Option<Lease> {
    let mut paths = Vec::with_capacity(request.paths.len());
    for operand in &request.paths {
        paths.push((
            hold_read_path(&operand.path, operand.content)?,
            operand.content,
        ));
    }
    let leaf = |index: usize| paths[index].0.pinned.facts.last();
    if leaf(0)?.tag.attributes & DIRECTORY != 0
        || leaf(0)?.exists != Some(true)
        || leaf(2)?.tag.attributes & DIRECTORY == 0
        || leaf(2)?.exists != Some(true)
    {
        return None;
    }
    let image_handle = paths[1].0.pinned.handles.last()?.raw();
    let image_token = [ascii(GLOBAL_ROOT), final_path(image_handle, 2)?].concat();
    Some(Lease {
        install_root: install.to_vec(),
        image_token,
        paths,
    })
}

fn verify_install_image(lease: &Lease) -> Option<()> {
    let target = &lease.paths[1].0;
    if !ordinal_path_eq(target.names.first()?, &boot_drive()?) {
        return None;
    }
    let root_index = target
        .names
        .iter()
        .position(|path| ordinal_path_eq(path, &lease.install_root))?;
    let system_root = [ascii(SYSTEM_DOS_MAP), lease.install_root.clone()].concat();
    let held = open_volume_root(&system_root, READ_ATTRIBUTES, SHARE_READ).ok()?;
    let root = target.pinned.facts.get(root_index)?;
    let anchor = target.pinned.handles.get(root_index)?.raw();
    if root.tag.attributes & DIRECTORY == 0
        || tag(held.raw()).ok()? != root.tag
        || file_id(held.raw()).ok()? != root.id
        || final_path(held.raw(), 1)? != final_path(anchor, 1)?
        || final_path(held.raw(), 2)? != final_path(anchor, 2)?
    {
        return None;
    }
    let target_handle = target.pinned.handles.last()?.raw();
    let native = final_path(target_handle, 2)?;
    let exact = open_volume_root(
        &lease.image_token,
        READ_DATA | READ_CONTROL | READ_ATTRIBUTES,
        SHARE_READ,
    )
    .ok()?;
    let image = target.pinned.facts.last()?;
    if file_id(exact.raw()).ok()? != image.id
        || tag(exact.raw()).ok()? != image.tag
        || final_path(exact.raw(), 1)? != final_path(target_handle, 1)?
        || final_path(exact.raw(), 2)? != native
    {
        return None;
    }
    Some(())
}

fn snapshot(nonce: [u8; 16], lease: &Lease) -> Option<String> {
    let mut budget = MAX_FILE_BYTES;
    let mut output = format!(
        r#"{{"nonce":"{}","creationTime":"{}","installRoot":{},"imageToken":{},"paths":["#,
        hex(nonce),
        process_creation_time()?,
        json(&lease.install_root),
        json(&lease.image_token)
    );
    for (index, (held, content)) in lease.paths.iter().enumerate() {
        if !held.recheck() {
            return None;
        }
        if index != 0 {
            output.push(',');
        }
        let digest = if *content {
            format!(
                "\"{}\"",
                sha256(held.pinned.handles.last()?.raw(), &mut budget)?
            )
        } else {
            "null".to_owned()
        };
        write!(output, r#"{{"digest":{digest},"rows":["#).ok()?;
        for (index, (fact, path)) in held.pinned.facts.iter().zip(&held.names).enumerate() {
            if index != 0 {
                output.push(',');
            }
            let evidence = if let Some(handle) = held.pinned.handles.get(index) {
                let raw = handle.raw();
                let current = read_facts(raw).ok()?;
                if current.id != fact.id || current.tag != fact.tag {
                    return None;
                }
                let security = Descriptor::read(raw)?;
                let dacl = held_read_descriptor_json(&security, &current)?;
                if basic(raw).ok()?.change != current.change {
                    return None;
                }
                format!(
                    r#"{},"handle":"{}","dacl":{},"native":{},"guid":{},"security":"{}""#,
                    facts_json(&current),
                    raw as usize,
                    dacl,
                    json(&final_path(raw, 2)?),
                    json(&final_path(raw, 1)?),
                    hex(security.relative_bytes()?.iter().copied())
                )
            } else {
                format!(
                    r#"{},"handle":null,"dacl":null,"native":null,"guid":null,"security":null"#,
                    facts_json(fact)
                )
            };
            write!(output, r#"{{"path":{},"facts":{evidence}}}"#, json(path)).ok()?;
            if output.len() + 4 > MAX_REPLY {
                return None;
            }
        }
        output.push_str("]}");
    }
    output.push_str("]}");
    if output.len() + 4 > MAX_REPLY {
        return None;
    }
    Some(output)
}

fn publish(request: &Request, lease: &Lease, verify: bool) -> Option<()> {
    if verify {
        verify_install_image(lease)?;
    }
    let output = snapshot(request.nonce, lease)?;
    let stdout = unsafe { GetStdHandle(STDOUT) };
    write_all(stdout, &(output.len() as u32).to_le_bytes()).ok()?;
    write_all(stdout, output.as_bytes()).ok()
}

fn run_lease(prepare: fn(&Request) -> Option<Lease>, verify: bool) -> Option<()> {
    let control = input();
    let mut header = [0; 8];
    read_exact(control, &mut header).ok()?;
    if &header[..4] != b"AVR1" {
        return None;
    }
    let size = u32::from_le_bytes(header[4..].try_into().ok()?) as usize;
    if !(20..=MAX_REQUEST).contains(&size) {
        return None;
    }
    let mut body = vec![0; size];
    read_exact(control, &mut body).ok()?;
    let request = decode_request(&body)?;
    let lease = prepare(&request)?;
    publish(&request, &lease, verify)?;
    let mut command = [0];
    while read_exact(control, &mut command).is_ok() {
        match command[0] {
            b'Q' => publish(&request, &lease, verify)?,
            b'R' => {
                for (held, _) in lease.paths {
                    for handle in held.pinned.handles.into_iter().rev() {
                        handle.close().ok()?;
                    }
                }
                return write_all(unsafe { GetStdHandle(STDOUT) }, &[0; 4]).ok();
            }
            _ => break,
        }
    }
    None
}

pub(crate) fn run() -> u8 {
    if run_lease(prepare, true).is_some() { 0 } else { 4 }
}

#[cfg(feature = "fixture")]
pub(crate) fn run_fixture() -> u8 {
    fn prepare_fixture(request: &Request) -> Option<Lease> {
        let host = &request.paths[0].path;
        let install = &host[..host.iter().rposition(|unit| *unit == 92)?];
        hold_request(request, install)
    }
    if run_lease(prepare_fixture, false).is_some() { 0 } else { 4 }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::windows::ffi::OsStrExt;

    #[test]
    fn request_checks_frame_boundaries_and_required_operands() {
        let mut frame = [1; 16].to_vec();
        frame.extend(3_u32.to_le_bytes());
        for (index, name) in [r"C:\host.exe", r"C:\target.exe", r"C:\cwd"]
            .iter()
            .enumerate()
        {
            frame.push(u8::from(index == 1));
            frame.extend((name.len() as u32).to_le_bytes());
            frame.extend(name.as_bytes());
        }
        let request = decode_request(&frame).unwrap();
        assert_eq!(request.nonce, [1; 16]);
        assert!(request.paths[1].content);
        for end in 0..frame.len() {
            assert!(decode_request(&frame[..end]).is_none());
        }
        frame.push(0);
        assert!(decode_request(&frame).is_none());
    }

    #[test]
    fn hashing_reads_the_held_file_and_respects_the_total_budget() {
        let path = std::env::temp_dir().join(format!("ave-held-hash-{}", std::process::id()));
        std::fs::write(&path, b"abc").unwrap();
        let wide = path.as_os_str().encode_wide().collect::<Vec<_>>();
        let held = hold_read_path(&wide, true).unwrap();
        let handle = held.pinned.handles.last().unwrap().raw();
        let mut budget = 3;
        assert_eq!(
            sha256(handle, &mut budget).as_deref(),
            Some("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        );
        assert_eq!(budget, 0);
        assert!(sha256(handle, &mut budget).is_none());
        drop(held);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn boot_drive_matches_the_native_system_root() {
        assert!(boot_drive().is_some());
    }
}
