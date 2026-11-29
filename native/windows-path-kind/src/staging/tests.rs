use super::*;
use std::ffi::c_void;
use std::fs;
use std::mem::{offset_of, size_of};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;

// The mutation worker re-runs this test binary in a separate process: the chain (S first, terminal last) joined by '|'.
const WORKER_CHAIN: &str = "AVE_TEST_STAGING_CHAIN";
const WRITE_ATTRIBUTES: u32 = 0x100;
const FSCTL_SET_REPARSE_POINT: u32 = 0x000900a4;
const FSCTL_DELETE_REPARSE_POINT: u32 = 0x000900ac;
const FILE_RENAME_INFO_EX: i32 = 22;
const FILE_DISPOSITION_INFO: i32 = 4;
const FILE_DISPOSITION_INFO_EX: i32 = 21;
const POSIX_SEMANTICS: u32 = 2;
const REPLACE_OR_DELETE: u32 = 1;
const BACKUP_SEMANTICS: u32 = 0x02000000;
const DELETE_ON_CLOSE: u32 = 0x04000000;
const MOVEFILE_REPLACE_EXISTING: u32 = 1;
// Non-Microsoft tags, one plain and one with the directory bit (allowed on a nonempty directory by the file system).
const THIRD_PARTY_TAG: u32 = 0x0000_0ff1;
const THIRD_PARTY_DIRECTORY_TAG: u32 = 0x1000_0ff1;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn SetFileInformationByHandle(handle: Raw, class: i32, data: *const c_void, len: u32) -> i32;
    fn MoveFileExW(from: *const u16, to: *const u16, flags: u32) -> i32;
    fn CreateHardLinkW(link: *const u16, existing: *const u16, security: Raw) -> i32;
}

#[link(name = "ntdll")]
unsafe extern "system" {
    fn RtlGetLastNtStatus() -> i32;
}

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().collect()
}

/// Win32 code plus the NTSTATUS the kernel returned for it.
type Outcome = Result<(), (u32, u32)>;

fn win32(result: Result<(), u32>) -> Outcome {
    result.map_err(|code| (code, unsafe { RtlGetLastNtStatus() } as u32))
}

fn record(operation: &str, result: Outcome) {
    match result {
        Ok(()) => println!("{operation}:0"),
        Err((code, status)) => println!("{operation}:{code}:0x{status:08x}"),
    }
}

struct Fixture(PathBuf);

impl Fixture {
    fn new(name: &str) -> Self {
        let root = std::env::temp_dir().join(format!("ave-staging-lease-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir(&root).unwrap();
        let root = fs::canonicalize(root).unwrap();
        Self(PathBuf::from(root.to_str().unwrap().strip_prefix(r"\\?\").unwrap()))
    }

    fn stage(&self) -> PathBuf {
        self.0.join("stage")
    }

    /// Create S\<terminal...> with the witness and return the issued route for it.
    fn create_route(&self, terminal: &[&str], absent: &[&str]) -> Route {
        let terminal = terminal.iter().fold(self.stage(), |path, name| path.join(name));
        fs::create_dir_all(&terminal).unwrap();
        fs::write(terminal.join(WITNESS), []).unwrap();
        self.route(&terminal, absent)
    }

    fn route(&self, terminal: &Path, absent: &[&str]) -> Route {
        let paths = staging_components(&wide(terminal)).unwrap();
        let ids = paths
            .iter()
            .cloned()
            .chain([wide(&terminal.join(WITNESS))])
            .map(|path| file_id(open_root(&path, READ_ATTRIBUTES, SHARE_ALL).unwrap().raw()).unwrap())
            .collect();
        Route {
            paths,
            first_held: staging_components(&wide(&self.stage())).unwrap().len() - 1,
            ids,
            absent: absent.iter().map(|name| ascii(name)).collect(),
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if let Err(error) = fs::remove_dir_all(&self.0) {
            eprintln!("fixture {} not removed: {error}", self.0.display());
        }
    }
}

fn rename_ex(handle: Raw, target: &Path, flags: u32) -> Result<(), u32> {
    #[repr(C)]
    struct Rename {
        flags: u32,
        root: Raw,
        bytes: u32,
        name: [u16; 1024],
    }
    let name = wide(target);
    let mut buffer = Rename { flags, root: std::ptr::null_mut(), bytes: (2 * name.len()) as u32, name: [0; 1024] };
    buffer.name[..name.len()].copy_from_slice(&name);
    check(unsafe {
        SetFileInformationByHandle(handle, FILE_RENAME_INFO_EX, (&raw const buffer).cast(), offset_of!(Rename, name) as u32 + buffer.bytes)
    })
}

fn disposition(handle: Raw, extended: bool) -> Result<(), u32> {
    let mut flags = REPLACE_OR_DELETE;
    let (class, len) = if extended {
        flags |= POSIX_SEMANTICS;
        (FILE_DISPOSITION_INFO_EX, size_of::<u32>())
    } else {
        (FILE_DISPOSITION_INFO, 1)
    };
    check(unsafe { SetFileInformationByHandle(handle, class, (&raw const flags).cast(), len as u32) })
}

fn ioctl(handle: Raw, code: u32, mut data: Vec<u8>) -> Result<(), u32> {
    check(unsafe {
        DeviceIoControl(handle, code, data.as_mut_ptr().cast(), data.len() as u32, std::ptr::null_mut(), 0, &mut 0, std::ptr::null_mut())
    })
}

/// Symbolic-link reparse data as the system writes it: read back from a real directory link at `link`.
fn system_symlink_data(link: &Path, target: &Path) -> Option<Vec<u8>> {
    const FSCTL_GET_REPARSE_POINT: u32 = 0x000900a8;
    std::os::windows::fs::symlink_dir(target, link).ok()?;
    let handle = open_root(&wide(link), READ_ATTRIBUTES, SHARE_ALL).ok()?;
    let mut data = vec![0_u8; 16 * 1024];
    let mut read = 0;
    let got = check(unsafe {
        DeviceIoControl(handle.raw(), FSCTL_GET_REPARSE_POINT, std::ptr::null_mut(), 0, data.as_mut_ptr().cast(), data.len() as u32, &mut read, std::ptr::null_mut())
    });
    drop(handle);
    fs::remove_dir(link).ok()?;
    got.ok()?;
    data.truncate(read as usize);
    Some(data)
}

/// Mount point (junction) reparse data aimed at `target`.
fn link_data(tag: u32, target: &Path) -> Vec<u8> {
    let mut substitute = ascii(r"\??\");
    substitute.extend(wide(target));
    let bytes = (substitute.len() * 2) as u16;
    let header: &[u16] = &[0, bytes, bytes + 2, 0];
    let mut body = Vec::new();
    for word in header {
        body.extend(word.to_le_bytes());
    }
    for unit in substitute.into_iter().chain([0, 0]) {
        body.extend(unit.to_le_bytes());
    }
    let mut data = Vec::new();
    data.extend(tag.to_le_bytes());
    data.extend((body.len() as u16).to_le_bytes());
    data.extend(0_u16.to_le_bytes());
    data.extend(body);
    data
}

/// REPARSE_GUID_DATA_BUFFER for a non-Microsoft tag.
fn guid_data(tag: u32) -> Vec<u8> {
    let mut data = Vec::new();
    data.extend(tag.to_le_bytes());
    data.extend(4_u16.to_le_bytes());
    data.extend(0_u16.to_le_bytes());
    data.extend(*b"ave-staging-test");
    data.extend(*b"data");
    data
}


fn set_reparse(path: &Path, data: Vec<u8>) -> Result<(), u32> {
    let handle = open_root(&wide(path), WRITE_ATTRIBUTES, SHARE_ALL)?;
    ioctl(handle.raw(), FSCTL_SET_REPARSE_POINT, data)
}

/// Set a third-party tag and remove it again on the same handle (a reopen of a tagged object may be refused).
/// `during` runs while the tag is in place.
fn with_third_party_tag(path: &Path, tag: u32, during: impl FnOnce()) -> Result<(), u32> {
    let handle = open_root(&wide(path), WRITE_ATTRIBUTES, SHARE_ALL)?;
    ioctl(handle.raw(), FSCTL_SET_REPARSE_POINT, guid_data(tag))?;
    during();
    let mut header = guid_data(tag);
    header[4..6].copy_from_slice(&0_u16.to_le_bytes());
    header.truncate(24);
    ioctl(handle.raw(), FSCTL_DELETE_REPARSE_POINT, header).expect("remove the test tag");
    Ok(())
}

fn id_of(path: &Path) -> Result<FileId, u32> {
    file_id(open_absolute(&wide(path), READ_ATTRIBUTES, SHARE_ALL, BACKUP_SEMANTICS)?.raw())
}

fn open_delete(path: &Path) -> Result<Handle, u32> {
    open_root(&wide(path), DELETE, SHARE_ALL)
}

fn move_file(from: &Path, to: &Path, flags: u32) -> Result<(), u32> {
    check(unsafe { MoveFileExW(c_wide(&wide(from)).as_ptr(), c_wide(&wide(to)).as_ptr(), flags) })
}

fn chain_from(paths: &[PathBuf]) -> String {
    paths.iter().map(|path| path.to_str().unwrap()).collect::<Vec<_>>().join("|")
}

/// Attempt every mutation of the chain, then ordinary work beside and inside it. Prints one line per operation.
#[test]
fn mutation_worker() {
    let Some(chain) = std::env::var_os(WORKER_CHAIN) else {
        return;
    };
    let chain: Vec<PathBuf> = chain.to_str().unwrap().split('|').map(PathBuf::from).collect();
    let stage = chain[0].clone();
    let terminal = chain.last().unwrap().clone();
    let witness = terminal.join(WITNESS);
    // AVE_TEST_STAGING_REDIRECT lets a confined run aim the junction at a directory it can write.
    let redirect = std::env::var_os("AVE_TEST_STAGING_REDIRECT").map_or_else(|| stage.parent().unwrap().join("redirect"), PathBuf::from);
    // Calibrated against a real link; None when this account cannot create symbolic links at all.
    let symlink = system_symlink_data(&stage.parent().unwrap().join("calibration-link"), &redirect);
    println!("symlink-calibration:{}", if symlink.is_some() { "created" } else { "unavailable" });
    let mut targets: Vec<(String, PathBuf)> = chain.iter().enumerate().map(|(index, path)| (format!("edge{index}"), path.clone())).collect();
    targets.push(("witness".into(), witness.clone()));
    // Inside a container some objects are unreadable to the worker: those rows record the refusal instead.
    for (index, (name, path)) in targets.iter().enumerate() {
        let directory = path != &witness;
        let target = path.with_extension("moved");
        let restore = |label: &str| {
            if target.exists() {
                println!("{name}-{label}-restored");
                fs::rename(&target, path).unwrap();
            }
        };
        record(&format!("{name}-rename"), win32(move_file(path, &target, 0)));
        restore("rename");
        record(&format!("{name}-posix-rename"), win32(open_delete(path).and_then(|handle| rename_ex(handle.raw(), &target, POSIX_SEMANTICS))));
        restore("posix-rename");
        for (label, extended) in [("delete", false), ("posix-delete", true)] {
            record(&format!("{name}-{label}"), win32(open_delete(path).and_then(|handle| disposition(handle.raw(), extended))));
        }
        let on_close = open_absolute(&wide(path), DELETE, SHARE_ALL, OPEN_REPARSE | BACKUP_SEMANTICS | DELETE_ON_CLOSE).map(drop);
        record(&format!("{name}-delete-on-close"), win32(on_close));
        // Replace the held entry with another object of the same kind.
        let substitute = path.with_extension("substitute");
        let made = if directory { fs::create_dir(&substitute) } else { fs::write(&substitute, []) };
        if let Err(error) = made {
            println!("{name}-substitute-unavailable:{}", error.raw_os_error().unwrap_or(-1));
        } else {
            record(&format!("{name}-replace-rename"), win32(move_file(&substitute, path, MOVEFILE_REPLACE_EXISTING)));
            let posix_replace = open_delete(&substitute).and_then(|handle| rename_ex(handle.raw(), path, POSIX_SEMANTICS | REPLACE_OR_DELETE));
            record(&format!("{name}-posix-replace-rename"), win32(posix_replace));
        }
        if substitute.exists() {
            if directory { fs::remove_dir(&substitute).unwrap() } else { fs::remove_file(&substitute).unwrap() }
        }
        record(&format!("{name}-attributes-open"), win32(open_root(&wide(path), WRITE_ATTRIBUTES, SHARE_ALL).map(drop)));
        if directory {
            record(&format!("{name}-junction"), win32(set_reparse(path, link_data(0xa000_0003, &redirect))));
            if let Some(data) = &symlink {
                record(&format!("{name}-symlink-tag"), win32(set_reparse(path, data.clone())));
            }
        }
        // In place, not a redirect: no filter owns the tag. A lookup below it must still reach the same object.
        let tag = if directory { THIRD_PARTY_DIRECTORY_TAG } else { THIRD_PARTY_TAG };
        let below = targets.get(index + 1).map_or(path.clone(), |(_, next)| next.clone());
        let original = match id_of(&below) {
            Ok(id) => id,
            Err(code) => {
                println!("{name}-lookup-baseline:{code}");
                FileId::default()
            }
        };
        let mut through = None;
        let set = with_third_party_tag(path, tag, || through = Some(id_of(&below)));
        record(&format!("{name}-third-party-tag"), win32(set));
        if let Some(through) = through {
            match through {
                Ok(id) => println!("{name}-lookup-through-tag:{}", if id == original { "same-object" } else { "OTHER-OBJECT" }),
                Err(code) => println!("{name}-lookup-through-tag:{code}"),
            }
        }
    }

    // Ordinary work beside the chain (in S) and inside the terminal.
    for (name, parent) in [("sibling", &stage), ("inside", &terminal)] {
        let result = (|| -> std::io::Result<()> {
            let child = parent.join("control");
            let moved = parent.join("control-moved");
            fs::create_dir(&child)?;
            fs::write(child.join("file"), b"initial")?;
            fs::write(child.join("file"), b"changed")?;
            fs::rename(child.join("file"), child.join("renamed"))?;
            assert_eq!(fs::read(child.join("renamed"))?, b"changed");
            fs::rename(&child, &moved)?;
            fs::remove_file(moved.join("renamed"))?;
            fs::remove_dir(moved)
        })();
        record(name, win32(result.map_err(|error| error.raw_os_error().unwrap() as u32)));
    }

    // Last, because the extra link cannot be removed while the witness is held: the lease must then report it lost.
    let link = stage.join("witness-link");
    record("witness-hard-link", win32(check(unsafe { CreateHardLinkW(c_wide(&wide(&link)).as_ptr(), c_wide(&wide(&witness)).as_ptr(), std::ptr::null_mut()) })));
}

fn run_worker(chain: &[PathBuf]) -> String {
    let result = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "staging::tests::mutation_worker", "--nocapture", "--test-threads=1"])
        .env(WORKER_CHAIN, chain_from(chain))
        .creation_flags(0x08000000)
        .output()
        .unwrap();
    let output = String::from_utf8(result.stdout).unwrap();
    println!("{output}");
    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
    output
}

fn assert_line(output: &str, prefix: &str) {
    // The first line carries the libtest prefix.
    assert!(output.lines().any(|line| line.rsplit("... ").next().unwrap().starts_with(prefix)), "expected {prefix}");
}

/// Every edge from S and the witness resists rename, delete and replacement, and no edge takes a redirect.
fn assert_chain_held(output: &str, edges: usize) {
    let names = (0..edges).map(|index| format!("edge{index}")).chain(["witness".to_string()]);
    for name in names {
        for operation in ["rename", "posix-rename", "delete", "posix-delete", "delete-on-close"] {
            assert_line(output, &format!("{name}-{operation}:32:"));
        }
        assert!(!output.contains(&format!("{name}-replace-rename:0")), "{name} replaced");
        assert!(!output.contains(&format!("{name}-posix-replace-rename:0")), "{name} replaced");
        assert!(!output.contains("-restored"), "a held edge moved");
        if name != "witness" {
            assert_line(output, &format!("{name}-attributes-open:0"));
            assert_line(output, &format!("{name}-junction:145:"));
            if output.contains("symlink-calibration:created") {
                assert_line(output, &format!("{name}-symlink-tag:145:"));
            }
            assert!(!output.contains(&format!("{name}-lookup-through-tag:OTHER-OBJECT")), "{name} redirected");
        }
    }
    assert_line(output, "sibling:0");
    assert_line(output, "inside:0");
}

fn post_release_controls(fixture: &Fixture, terminal: &Path) {
    let stage = fixture.stage();
    let retired = fixture.0.join("retired");
    fs::rename(&stage, &retired).unwrap();
    fs::rename(&retired, &stage).unwrap();
    let control = terminal.join("extended-control");
    let renamed = terminal.join("extended-control-renamed");
    fs::write(&control, []).unwrap();
    rename_ex(open_delete(&control).unwrap().raw(), &renamed, POSIX_SEMANTICS).unwrap();
    disposition(open_delete(&renamed).unwrap().raw(), true).unwrap();
    assert!(!renamed.exists());
    let witness = terminal.join(WITNESS);
    fs::rename(&witness, terminal.join("witness-moved")).unwrap();
    fs::rename(terminal.join("witness-moved"), &witness).unwrap();
    println!("post-release-rename-delete:0");
}

#[test]
fn carrier_with_absent_names_is_held_against_a_separate_process() {
    let fixture = Fixture::new("carrier");
    let route = fixture.create_route(&[".ave"], &["commands", "hooks"]);
    fs::create_dir(fixture.0.join("redirect")).unwrap();
    let stage = fixture.stage();
    let terminal = stage.join(".ave");

    // A delete-capable handle opened before the lease (rename, delete-on-close) refuses acquisition.
    let preopened = open_delete(&stage).unwrap();
    assert_eq!(Lease::acquire(&route).err().as_deref(), Some("ntstatus:0xc0000043"));
    drop(preopened);
    let preopened = open_delete(&terminal.join(WITNESS)).unwrap();
    assert_eq!(Lease::acquire(&route).err().as_deref(), Some("witness ntstatus:0xc0000043"));
    drop(preopened);
    println!("preopened-delete:0xc0000043");

    let lease = Lease::acquire(&route).unwrap();
    // Absent-to-present and back is observed on every recheck.
    for name in ["commands", "hooks"] {
        fs::create_dir(terminal.join(name)).unwrap();
        assert_eq!(lease.recheck().err().as_deref(), Some("leaf-present"));
        fs::remove_dir(terminal.join(name)).unwrap();
        assert!(lease.recheck().is_ok());
    }
    fs::write(terminal.join("hooks"), []).unwrap();
    assert_eq!(lease.recheck().err().as_deref(), Some("leaf-present"));
    fs::remove_file(terminal.join("hooks")).unwrap();

    // Detection is by recheck (poll): an in-place tag on a held edge or the witness loses the live lease, and its
    // removal restores it.
    for (path, tag) in [(&stage, THIRD_PARTY_DIRECTORY_TAG), (&terminal, THIRD_PARTY_DIRECTORY_TAG), (&terminal.join(WITNESS), THIRD_PARTY_TAG)] {
        let mut during = None;
        with_third_party_tag(path, tag, || during = Some(lease.recheck())).unwrap();
        let during = during.unwrap();
        println!("recheck-while-tagged {}:{}", path.display(), during.as_ref().err().map(String::as_str).unwrap_or("ready"));
        assert!(during.is_err());
        assert!(lease.recheck().is_ok());
    }

    let output = run_worker(&[stage.clone(), terminal.clone()]);
    assert_chain_held(&output, 2);
    let after = lease.recheck();
    println!("recheck-after-worker:{}", after.as_ref().err().map(String::as_str).unwrap_or("ready"));
    if output.contains("witness-hard-link:0") {
        assert_eq!(after.err().as_deref(), Some("witness-shape"));
    } else {
        assert!(after.is_ok());
    }
    drop(lease);
    let _ = fs::remove_file(stage.join("witness-link"));
    post_release_controls(&fixture, &terminal);
}

#[test]
fn nested_existing_deny_is_held_against_a_separate_process() {
    let fixture = Fixture::new("nested");
    let route = fixture.create_route(&["data", "worker", "protected"], &[]);
    fs::create_dir(fixture.0.join("redirect")).unwrap();
    let stage = fixture.stage();
    let chain = [stage.clone(), stage.join("data"), stage.join("data").join("worker"), stage.join("data").join("worker").join("protected")];
    let lease = Lease::acquire(&route).unwrap();
    let output = run_worker(&chain);
    assert_chain_held(&output, chain.len());
    drop(lease);
    let _ = fs::remove_file(stage.join("witness-link"));
    post_release_controls(&fixture, &chain[3]);
}

#[test]
fn changed_identity_spelling_and_missing_parent_are_refused() {
    let fixture = Fixture::new("identity");
    let mut route = fixture.create_route(&["data", "protected"], &[]);
    let stage = fixture.stage();
    let data = stage.join("data");

    route.ids[route.first_held].bytes[0] ^= 1;
    assert_eq!(Lease::acquire(&route).err().as_deref(), Some("identity"));
    route.ids[route.first_held].bytes[0] ^= 1;

    // A real same-name swap of an intermediate directory before acquisition.
    fs::rename(&data, fixture.0.join("data-original")).unwrap();
    fs::create_dir_all(data.join("protected")).unwrap();
    fs::write(data.join("protected").join(WITNESS), []).unwrap();
    assert_eq!(Lease::acquire(&route).err().as_deref(), Some("identity"));
    fs::remove_dir_all(&data).unwrap();
    fs::rename(fixture.0.join("data-original"), &data).unwrap();
    assert!(Lease::acquire(&route).is_ok());

    // A case variant of an issued component is a different spelling.
    let mut variant = route.paths.clone();
    let last = variant.len() - 1;
    let upper = ascii(&String::from_utf16(&variant[last]).unwrap().replace("protected", "PROTECTED"));
    variant[last] = upper;
    let respelled = Route { paths: variant, first_held: route.first_held, ids: route.ids.clone(), absent: vec![] };
    assert_eq!(Lease::acquire(&respelled).err().as_deref(), Some("spelling"));

    fs::rename(&data, fixture.0.join("missing-parent")).unwrap();
    assert_eq!(Lease::acquire(&route).err().as_deref(), Some("missing-parent ntstatus:0xc0000034"));
    fs::rename(fixture.0.join("missing-parent"), &data).unwrap();
}

#[test]
fn delete_pending_reparse_and_invalid_witness_are_refused() {
    let fixture = Fixture::new("refusals");
    let route = fixture.create_route(&[".ave"], &["commands"]);
    let terminal = fixture.stage().join(".ave");
    let witness = terminal.join(WITNESS);
    let redirect = fixture.0.join("redirect");
    fs::create_dir(&redirect).unwrap();

    // Delete-pending: the open handle reports it; a relative open of the name returns STATUS_DELETE_PENDING.
    let pending = open_delete(&redirect).unwrap();
    let expected = file_id(pending.raw()).unwrap();
    disposition(pending.raw(), false).unwrap();
    assert_eq!(verify_object(pending.raw(), expected, true, None), Err("delete-pending"));
    let parent = open_root(&wide(&fixture.0), DIRECTORY_ACCESS, SHARE_ALL).unwrap();
    let relative = open_relative_no_follow(parent.raw(), &ascii("redirect"), READ_ATTRIBUTES, SHARE_ALL, DIRECTORY_FILE).err();
    assert_eq!(relative, Some(STATUS_DELETE_PENDING));
    println!("delete-pending-relative-open:0x{:08x}", relative.unwrap() as u32);
    drop(pending);
    fs::create_dir(&redirect).unwrap();

    // A delete-pending witness or absent name refuses acquisition.
    let pending = open_delete(&witness).unwrap();
    disposition(pending.raw(), false).unwrap();
    assert_eq!(Lease::acquire(&route).err().as_deref(), Some("witness ntstatus:0xc0000056"));
    drop(pending);
    fs::write(&witness, []).unwrap();
    let route = fixture.route(&terminal, &["commands"]);
    fs::create_dir(terminal.join("commands")).unwrap();
    let pending = open_delete(&terminal.join("commands")).unwrap();
    disposition(pending.raw(), false).unwrap();
    assert_eq!(Lease::acquire(&route).err().as_deref(), Some("leaf-delete-pending"));
    drop(pending);
    assert!(Lease::acquire(&route).is_ok());

    let copy = terminal.join("witness-link");
    fs::hard_link(&witness, &copy).unwrap();
    assert_eq!(Lease::acquire(&route).err().as_deref(), Some("witness-shape"));
    fs::remove_file(copy).unwrap();
    fs::write(&witness, b"not empty").unwrap();
    assert_eq!(Lease::acquire(&route).err().as_deref(), Some("witness-shape"));
    fs::remove_file(&witness).unwrap();
    assert_eq!(Lease::acquire(&route).err().as_deref(), Some("witness ntstatus:0xc0000034"));

    // Once empty, the terminal takes a junction, and a third-party tag where the file system allows it; both refuse.
    set_reparse(&terminal, link_data(0xa000_0003, &redirect)).unwrap();
    assert_eq!(Lease::acquire(&route).err().as_deref(), Some("reparse"));
    let handle = open_root(&wide(&terminal), WRITE_ATTRIBUTES, SHARE_ALL).unwrap();
    let mut delete = link_data(0xa000_0003, &redirect);
    delete.truncate(8);
    delete[4..6].copy_from_slice(&0_u16.to_le_bytes());
    ioctl(handle.raw(), FSCTL_DELETE_REPARSE_POINT, delete).unwrap();
    drop(handle);
    fs::write(&witness, []).unwrap();
    let route = fixture.route(&terminal, &["commands"]);
    // A tag on the nonempty terminal refuses acquisition.
    let mut acquired = None;
    with_third_party_tag(&terminal, THIRD_PARTY_DIRECTORY_TAG, || acquired = Some(Lease::acquire(&route).err())).unwrap();
    assert_eq!(acquired.unwrap().as_deref(), Some("reparse"));
    assert!(Lease::acquire(&route).is_ok());
}

#[test]
fn arguments_name_a_plain_issued_chain() {
    let fixture = Fixture::new("arguments");
    let route = fixture.create_route(&[".ave"], &["commands", "hooks"]);
    let stage = wide(&fixture.stage());
    let terminal = route.paths.last().unwrap().clone();
    let volume = ascii(&format!("{:x}", route.ids[0].volume));
    let ids: Vec<Vec<u16>> = route
        .ids
        .iter()
        .map(|id| ascii(&id.bytes.iter().rev().map(|byte| format!("{byte:02x}")).collect::<String>()))
        .collect();
    let args = |stage: &[u16], terminal: &[u16], absent: &str, ids: &[Vec<u16>]| {
        [vec![stage.to_vec(), terminal.to_vec(), ascii(absent), volume.clone()], ids.to_vec()].concat()
    };
    let parsed = Route::from_args(&args(&stage, &terminal, "commands|hooks", &ids)).unwrap();
    assert!(parsed.ids == route.ids && parsed.paths == route.paths && parsed.absent.len() == 2);
    assert!(Lease::acquire(&parsed).is_ok());
    let dotted = [terminal.clone(), ascii(r"\..")].concat();
    let stream = [terminal.clone(), ascii(":x")].concat();
    for (stage, terminal, absent, ids) in [
        (stage.clone(), dotted, "-", ids.clone()),
        (stage.clone(), stream, "-", ids.clone()),
        (ascii("stage"), terminal.clone(), "-", ids.clone()),
        (stage.clone(), terminal.clone(), WITNESS, ids.clone()),
        (stage.clone(), terminal.clone(), "a|", ids.clone()),
        (stage.clone(), terminal.clone(), "-", ids[1..].to_vec()),
        (terminal.clone(), stage.clone(), "-", ids.clone()),
    ] {
        assert!(Route::from_args(&args(&stage, &terminal, absent, &ids)).is_none());
    }
}
